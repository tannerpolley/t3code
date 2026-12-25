import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  projectBoardStatusField,
  type ProjectBoard,
  type ProjectBoardItem,
  type ProjectBoardMoveInput,
  type ProjectBoardResult,
} from "@t3tools/contracts/dispatch/projectBoard";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as GraphQLClient from "effect/graphql/GraphQLClient";
import * as GraphQl from "../gitHubGraphQlClient.ts";
import * as Policy from "../GitHubRequestPolicy.ts";
import {
  ProjectsGraphQLGroup,
  type DispatchBoard,
  type DispatchField,
  type DispatchFieldId,
  type DispatchPullRequest,
  type NodesProjectV2Item,
  type ProjectV2View,
} from "./projects.graphql.ts";

const host = "github.com";
const isResponseError = Schema.is(Policy.GitHubApiResponseError);
const grantsRequired = (error: unknown) =>
  isResponseError(error) &&
  (error.githubErrorTypes?.includes("INSUFFICIENT_SCOPES") === true ||
    error.githubErrors?.some((message) =>
      /resource not accessible|requires? .*project.*scope|required scopes/i.test(message),
    ) === true);

const present = <A>(items: ReadonlyArray<A | null> | null | undefined): A[] =>
  (items ?? []).filter((item): item is A => item !== null);

const writable = (permission: string | null) =>
  permission === "ADMIN" || permission === "MAINTAIN" || permission === "WRITE";

function toField(field: DispatchField): ProjectBoard["fields"][number][] {
  if (!("id" in field)) return [];
  const options =
    "options" in field
      ? field.options
      : "configuration" in field
        ? [...field.configuration.completedIterations, ...field.configuration.iterations].map(
            ({ id, title, startDate, duration }) => ({
              id,
              name: title,
              color: null,
              starts: startDate,
              duration,
            }),
          )
        : [];
  return [{ id: field.id, name: field.name, type: field.dataType, options }];
}

function toView(view: ProjectV2View): ProjectBoard["views"][number] {
  const fieldIds = (nodes: readonly (DispatchFieldId | null)[] | null | undefined) =>
    present(nodes).flatMap((field) => ("id" in field ? [field.id] : []));
  const groupBy = fieldIds(view.groupByFields?.nodes)[0] ?? null;
  const verticalGroupBy = fieldIds(view.verticalGroupByFields?.nodes)[0] ?? null;
  const isBoard = view.layout === "BOARD_LAYOUT";
  return {
    id: view.id,
    name: view.name,
    filter: view.filter,
    settings: {
      fields: view.fields === null ? null : fieldIds(view.fields.nodes),
      columnBy: isBoard ? verticalGroupBy : groupBy,
      swimlanes: isBoard ? groupBy : null,
      sortBy: present(view.sortByFields?.nodes).flatMap(({ field, direction }) =>
        "id" in field ? [{ field: field.id, descending: direction === "DESC" }] : [],
      ),
    },
  };
}

function pullRequest(pr: DispatchPullRequest) {
  return {
    number: pr.number,
    url: pr.url,
    title: pr.title,
    state: pr.pullRequestState,
    ...(pr.isDraft ? { isDraft: true } : {}),
    checks: pr.statusCheckRollup?.state ?? null,
  };
}

function toItem(item: NodesProjectV2Item, scope: string, projectUrl: string): ProjectBoardItem[] {
  const { content } = item;
  if (content === null || !("title" in content)) return [];
  const fields = present(item.fieldValues.nodes).flatMap((field) => {
    if (!("field" in field) || !("id" in field.field)) return [];
    const values =
      "optionId" in field
        ? [field.optionId]
        : "iterationId" in field
          ? [field.iterationId]
          : "text" in field
            ? [field.text]
            : "date" in field
              ? [field.date]
              : "number" in field
                ? [field.number]
                : (field.options ?? []).map((option) => option.name);
    return [{ fieldId: field.field.id, values: values.filter((value) => value !== null) }];
  });
  const draft = content.__typename === "DraftIssue";
  const issue = content.__typename === "Issue";
  const linked = issue
    ? present(content.closedByPullRequestsReferences?.nodes).map(pullRequest)
    : [];
  const reviewers =
    content.__typename === "PullRequest"
      ? present(content.reviewRequests?.nodes).flatMap(({ requestedReviewer }) => {
          if (!requestedReviewer) return [];
          if ("login" in requestedReviewer) return [requestedReviewer.login];
          return "slug" in requestedReviewer ? [requestedReviewer.slug] : [];
        })
      : [];
  const state = draft ? "OPEN" : issue ? content.state : content.pullRequestState;
  return [
    {
      id: item.id,
      kind: draft ? "draft" : issue ? "issue" : "pr",
      title: content.title,
      url: draft ? projectUrl : content.url,
      number: draft ? null : content.number,
      state: state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed",
      ...(issue && state === "CLOSED" && content.stateReason
        ? { closeReason: content.stateReason.toLowerCase().replace("_", "-") }
        : {}),
      ...(issue && state === "OPEN" && content.issueDependenciesSummary.blockedBy > 0
        ? { blocked: true }
        : {}),
      repository: draft ? scope : content.repository.nameWithOwner,
      author: (draft ? content.creator : content.author)?.login ?? null,
      labels: draft ? [] : present(content.labels?.nodes),
      assignees: present(content.assignees.nodes).map(({ login }) => login),
      milestone: draft ? null : (content.milestone?.title ?? null),
      issueType: issue ? (content.issueType?.name ?? null) : null,
      subIssues: issue ? content.subIssuesSummary : null,
      pullRequest:
        content.__typename === "PullRequest" ? pullRequest(content) : (linked[0] ?? null),
      ...(linked.length > 1 ? { linkedPullRequests: linked } : {}),
      ...(reviewers.length > 0 ? { reviewers } : {}),
      ...(issue && content.parent ? { parentIssue: content.parent } : {}),
      ...(!draft && content.closedAt ? { closedAt: content.closedAt } : {}),
      createdAt: draft ? item.createdAt : content.createdAt,
      updatedAt: draft ? item.updatedAt : content.updatedAt,
      fields,
    },
  ];
}

function boardError(operation: string, detail: string, cause?: unknown) {
  return new IssueTrackerError({
    tracker: IssueTrackerKind.make("github"),
    operation,
    reason:
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      (cause._tag === "GitHubApiRateLimitError" ||
        cause._tag === "SourceControlRateLimitPausedError")
        ? "rate-limited"
        : "failed",
    detail,
    ...(typeof cause === "object" &&
    cause !== null &&
    "retryAt" in cause &&
    typeof cause.retryAt === "number"
      ? { retryAt: cause.retryAt }
      : {}),
    ...(cause === undefined ? {} : { cause }),
  });
}

/** Read a repository's linked GitHub Project, live, and move its cards between Status options. */
export const make = Effect.gen(function* () {
  const policy = yield* Policy.GitHubRequestPolicy;
  const client = yield* GraphQLClient.make(
    ProjectsGraphQLGroup.middleware(GraphQl.GitHubGraphQlAuth),
  ).pipe(Effect.provide(GraphQl.layer));
  const changes = yield* PubSub.sliding<string>(32);
  const call = (operation: string) => GraphQl.call({ host, operation });
  const mutationError = (operation: string) => (cause: unknown) =>
    boardError(
      operation,
      grantsRequired(cause)
        ? "Grant Projects access to the GitHub credential used by T3 Code."
        : cause instanceof Error
          ? cause.message
          : "The GitHub Projects request failed.",
      cause,
    );
  const repo = (scope: string) => {
    const [owner = "", name = ""] = scope.split("/");
    return { owner, name };
  };

  const read = Effect.fn("GitHubProjects.read")(function* (scope: string) {
    let cursor: string | null = null;
    let board: ProjectBoard | undefined;
    const items: ProjectBoardItem[] = [];
    let cost = 0;
    let partial = false;
    do {
      const response: DispatchBoard.Result = yield* client
        .DispatchBoard({
          ...repo(scope),
          cursor,
          metadata: board === undefined,
        })
        .pipe(call("projectBoard"));
      const repository = response.repository;
      if (repository === null)
        return yield* boardError("projectBoard", "GitHub could not find this repository.");
      if (repository.projectsV2.nodes === null)
        return yield* boardError("projectBoard", "GitHub did not return the linked Projects.");
      const project = present(repository.projectsV2.nodes)[0];
      if (!project && repository.projectsV2.nodes.length > 0)
        return yield* boardError("projectBoard", "GitHub did not return the linked Project data.");
      if (!project && board === undefined)
        return {
          status: "missing",
          canCreate: writable(repository.viewerPermission),
        } as const;
      if (!project || (board !== undefined && project.id !== board.id))
        return yield* boardError("projectBoard", "The linked Project changed during refresh.");
      cost += response.rateLimit?.cost ?? 0;
      if (board === undefined) {
        board = {
          id: project.id,
          title: project.title,
          url: project.url,
          viewer: response.viewer.login,
          cost: 0,
          fields: present(project.fields?.nodes).flatMap(toField),
          items,
          views: present(project.views?.nodes).map(toView),
          labels: present(repository.labels?.nodes),
          assignees: present(repository.assignableUsers?.nodes).map(({ login }) => login),
          milestones: present(repository.milestones?.nodes).map(({ title }) => title),
          types: present(repository.issueTypes?.nodes).map(({ name }) => name),
        };
      }
      const nodes = project.items.nodes;
      partial ||= nodes === null;
      for (const item of nodes ?? []) {
        if (
          !item ||
          item.content === null ||
          !("title" in item.content) ||
          item.fieldValues.nodes === null
        )
          partial = true;
        if (item) items.push(...toItem(item, scope, project.url));
      }
      const { hasNextPage, endCursor } = project.items.pageInfo;
      if (hasNextPage && (!endCursor || endCursor === cursor))
        return yield* boardError("projectBoard", "GitHub did not return the next page cursor.");
      cursor = hasNextPage ? endCursor : null;
    } while (cursor !== null);
    if (board === undefined)
      return yield* boardError("projectBoard", "GitHub returned an empty board response.");
    return {
      status: "ready",
      board: { ...board, cost, ...(partial ? { partial } : {}) },
    } as const;
  });

  const cache = yield* Cache.makeWith((key: string) => read(key.slice(0, key.indexOf("\0"))), {
    capacity: 32,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? "59 seconds" : "0 seconds"),
  });

  const getRaw = Effect.fn("GitHubProjects.get")(
    function* (scope: string) {
      const credential = yield* policy.credential(host);
      const grant = { status: "grant-access", credential: credential.source ?? null } as const;
      return yield* Cache.get(cache, `${scope.toLowerCase()}\0${credential.fingerprint}`).pipe(
        Effect.catchIf(grantsRequired, () => Effect.succeed(grant)),
      );
    },
    (effect) =>
      effect.pipe(
        Effect.catch((cause) => {
          const error = boardError("projectBoard", cause.message, cause);
          return Effect.succeed({
            status: error.reason === "rate-limited" ? "rate-limited" : "failed",
            detail: error.detail,
            ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
          } satisfies ProjectBoardResult);
        }),
      ),
  );

  const invalidate = Effect.fn("GitHubProjects.invalidate")(function* (scope: string) {
    const canonical = scope.toLowerCase();
    const keys = [...(yield* Cache.keys(cache))].filter(
      (key) => key.slice(0, key.indexOf("\0")) === canonical,
    );
    yield* Effect.forEach(keys, (key) => Cache.invalidate(cache, key), { discard: true });
    yield* PubSub.publish(changes, canonical);
  });

  const forRepository = (scope: string, result: ProjectBoardResult): ProjectBoardResult =>
    result.status === "ready"
      ? {
          status: "ready",
          board: {
            ...result.board,
            items: result.board.items.filter(
              ({ repository }) => repository.toLowerCase() === scope.toLowerCase(),
            ),
          },
        }
      : result;

  const liveStatusField = Effect.fn("GitHubProjects.liveStatusField")(function* (
    scope: string,
    { boardId, fieldId, optionId }: Pick<ProjectBoardMoveInput, "boardId" | "fieldId" | "optionId">,
  ) {
    const result = yield* client
      .DispatchProjectTarget(repo(scope))
      .pipe(call("projectTarget"), Effect.mapError(mutationError("projectTarget")));
    const project = result.repository?.projectsV2.nodes?.[0];
    const status =
      project &&
      projectBoardStatusField({ fields: present(project.fields?.nodes).flatMap(toField) });
    if (
      project?.id !== boardId ||
      !status ||
      (fieldId !== undefined && fieldId !== status.id) ||
      !status.options.some(({ id }) => id === optionId)
    )
      return yield* boardError(
        "setProjectStatus",
        "This Status option is no longer on the linked GitHub Project.",
      );
    return status.id;
  });

  const liveItem = Effect.fn("GitHubProjects.liveItem")(function* (
    scope: string,
    boardId: string,
    itemId: string,
  ) {
    const { node } = yield* client
      .DispatchProjectItem({ nodeId: itemId })
      .pipe(
        call("findProjectItem"),
        Effect.catchTags({ GitHubApiNotFoundError: () => Effect.succeed({ node: null }) }),
        Effect.mapError(mutationError("findProjectItem")),
      );
    if (!node || !("isArchived" in node) || node.isArchived || node.project.id !== boardId) return;
    const { content } = node;
    if (
      content &&
      (content.__typename === "DraftIssue" ||
        ("repository" in content &&
          content.repository.nameWithOwner.toLowerCase() === scope.toLowerCase()))
    )
      return node.id;
  });

  const move = Effect.fn("GitHubProjects.move")(
    function* (scope: string, input: Omit<ProjectBoardMoveInput, "projectId">) {
      const { boardId, itemId, optionId } = input;
      const fieldId = yield* liveStatusField(scope, input);
      const liveItemId = yield* liveItem(scope, boardId, itemId);
      if (!liveItemId) {
        yield* invalidate(scope);
        return yield* boardError(
          "setProjectStatus",
          "This card is no longer on the linked GitHub Project.",
        );
      }
      const moved = yield* client
        .DispatchMoveIssue({
          input: {
            projectId: boardId,
            itemId: liveItemId,
            fieldId,
            value: { singleSelectOptionId: optionId },
          },
        })
        .pipe(
          call("setProjectStatus"),
          Effect.mapError(mutationError("setProjectStatus")),
          Effect.ensuring(invalidate(scope)),
        );
      if (!moved.updateProjectV2ItemFieldValue?.projectV2Item)
        return yield* boardError("setProjectStatus", "GitHub did not confirm the Status change.");
      return { status: "moved" } as const;
    },
    (effect) =>
      effect.pipe(
        Effect.catchIf(
          (error) => grantsRequired(error.cause),
          () =>
            policy.credential(host).pipe(
              Effect.map(
                ({ source }) => ({ status: "grant-access", credential: source ?? null }) as const,
              ),
              Effect.mapError(mutationError("setProjectStatus")),
            ),
        ),
      ),
  );

  return {
    subscribe: (scope: string) =>
      Stream.merge(
        Stream.tick("60 seconds"),
        Stream.fromPubSub(changes).pipe(
          Stream.filter((changed) => changed === scope.toLowerCase()),
        ),
      ).pipe(
        Stream.mapEffect(() => getRaw(scope)),
        Stream.map((result) => forRepository(scope, result)),
        Stream.changesWith((previous, next) =>
          previous.status === "ready" && next.status === "ready"
            ? Equal.equals(previous.board, { ...next.board, cost: previous.board.cost })
            : Equal.equals(previous, next),
        ),
      ),
    move,
  };
});
