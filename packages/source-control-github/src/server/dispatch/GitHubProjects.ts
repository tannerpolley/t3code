import {
  IssueTrackerKind,
  PROJECT_STATUS,
  type ProjectBoard,
  type ProjectBoardItem,
  type ProjectBoardResult,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import { Cache, Effect, Exit, PubSub, Result, Schema, Semaphore, Stream } from "effect";
import { GraphQLClient } from "effect/graphql";
import * as GraphQl from "../gitHubGraphQlClient.ts";
import * as Policy from "../GitHubRequestPolicy.ts";
import { GitHubRest } from "../GitHubRest.ts";
import {
  ProjectsGraphQLGroup,
  type DispatchField,
  type DispatchPullRequest,
  type DispatchStatus,
  type NodesProjectV2Item,
} from "./projects.graphql.ts";

const host = "github.com";
const decodeNodeId = Schema.decodeUnknownEffect(Schema.Struct({ node_id: Schema.String }));
const colors = ["GRAY", "BLUE", "YELLOW", "PURPLE", "GREEN"] as const;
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

function pullRequest(pr: DispatchPullRequest) {
  return {
    number: pr.number,
    url: pr.url,
    title: pr.title,
    state: pr.pullRequestState,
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
  if (!draft && content.repository.nameWithOwner.toLowerCase() !== scope.toLowerCase()) return [];
  const linked = issue ? present(content.closedByPullRequestsReferences?.nodes)[0] : undefined;
  const state = draft ? "OPEN" : issue ? content.state : content.pullRequestState;
  return [
    {
      id: item.id,
      kind: draft ? "draft" : issue ? "issue" : "pr",
      title: content.title,
      url: draft ? projectUrl : content.url,
      number: draft ? null : content.number,
      state: state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed",
      repository: draft ? scope : content.repository.nameWithOwner,
      author: (draft ? content.creator : content.author)?.login ?? null,
      labels: draft ? [] : present(content.labels?.nodes),
      assignees: present(content.assignees.nodes).map(({ login }) => login),
      milestone: draft ? null : (content.milestone?.title ?? null),
      issueType: issue ? (content.issueType?.name ?? null) : null,
      subIssues: issue ? content.subIssuesSummary : null,
      pullRequest:
        content.__typename === "PullRequest"
          ? pullRequest(content)
          : linked
            ? pullRequest(linked)
            : null,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      fields,
    },
  ];
}

export function boardError(operation: string, detail: string, cause?: unknown) {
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

export const make = Effect.gen(function* () {
  const policy = yield* Policy.GitHubRequestPolicy;
  const rest = yield* GitHubRest;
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
    do {
      const response: import("./projects.graphql.ts").DispatchBoard.Result = yield* client
        .DispatchBoard({ ...repo(scope), cursor, metadata: board === undefined })
        .pipe(call("projectBoard"));
      const repository = response.repository;
      if (repository === null)
        return yield* boardError("projectBoard", "GitHub could not find this repository.");
      const project = present(repository.projectsV2.nodes)[0];
      if (!project && board === undefined)
        return { status: "missing", canCreate: writable(repository.viewerPermission) } as const;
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
          views: present(project.views?.nodes),
          labels: present(repository.labels?.nodes),
          assignees: present(repository.assignableUsers?.nodes).map(({ login }) => login),
          milestones: present(repository.milestones?.nodes).map(({ title }) => title),
          types: present(repository.issueTypes?.nodes).map(({ name }) => name),
        };
      }
      items.push(
        ...present(project.items.nodes).flatMap((item) => toItem(item, scope, project.url)),
      );
      const { hasNextPage, endCursor } = project.items.pageInfo;
      if (hasNextPage && (!endCursor || endCursor === cursor))
        return yield* boardError("projectBoard", "GitHub did not return the next page cursor.");
      cursor = hasNextPage ? endCursor : null;
    } while (cursor !== null);
    if (board === undefined)
      return yield* boardError("projectBoard", "GitHub returned an empty board response.");
    return { status: "ready", board: { ...board, cost } } as const;
  });

  const cache = yield* Cache.makeWith((key: string) => read(key.slice(0, key.indexOf("\0"))), {
    capacity: 32,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? "59 seconds" : "0 seconds"),
  });

  const get = Effect.fn("GitHubProjects.get")(
    function* (scope: string) {
      const credential = yield* policy.credential(host);
      return yield* Cache.get(cache, `${scope.toLowerCase()}\0${credential.fingerprint}`).pipe(
        Effect.catchIf(grantsRequired, () =>
          Effect.succeed({
            status: "grant-access",
            credential: credential.source ?? null,
          } as const),
        ),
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
    const keys = [...(yield* Cache.keys(cache))].filter((key) => key.startsWith(`${canonical}\0`));
    yield* Effect.forEach(keys, (key) => Cache.invalidate(cache, key), { discard: true });
    yield* PubSub.publish(changes, canonical);
  });

  const target = (scope: string) =>
    client
      .DispatchProjectTarget(repo(scope))
      .pipe(call("projectTarget"), Effect.mapError(mutationError("projectTarget")));
  // Filing and status moves fall back to the repo path when the credential can't read Projects.
  const optionalTarget = (scope: string) =>
    client.DispatchProjectTarget(repo(scope)).pipe(
      call("projectTarget"),
      Effect.catchIf(grantsRequired, () => Effect.succeed(null)),
      Effect.mapError(mutationError("projectTarget")),
    );

  const put = Effect.fn("GitHubProjects.put")(function* (
    project: DispatchStatus,
    id: string,
    state: string,
  ) {
    const field = project.field && "options" in project.field ? project.field : undefined;
    const option = field?.options.find(
      (option) => option.name.toLowerCase() === state.toLowerCase(),
    );
    if (!field || !option)
      return yield* boardError(
        "setState",
        `The linked GitHub Project has no Status option named "${state}".`,
      );
    const added = yield* client
      .DispatchAddIssue({ input: { projectId: project.id, contentId: id } })
      .pipe(call("addProjectItem"), Effect.mapError(mutationError("addProjectItem")));
    const itemId = added.addProjectV2ItemById?.item?.id;
    if (!itemId)
      return yield* boardError("addProjectItem", "GitHub did not return the Project item.");
    const moved = yield* client
      .DispatchMoveIssue({
        input: {
          projectId: project.id,
          itemId,
          fieldId: field.id,
          value: { singleSelectOptionId: option.id },
        },
      })
      .pipe(call("setProjectStatus"), Effect.mapError(mutationError("setProjectStatus")));
    if (!moved.updateProjectV2ItemFieldValue?.projectV2Item)
      return yield* boardError("setProjectStatus", "GitHub did not confirm the Status change.");
  });

  const create = Effect.fn("GitHubProjects.create")(function* (scope: string) {
    const { repository, viewer } = yield* target(scope);
    if (!repository || !writable(repository.viewerPermission))
      return yield* boardError(
        "createProject",
        "Creating a board requires write access to this repository.",
      );
    const existing = present(repository.projectsV2.nodes)[0];
    if (existing) return;
    const response = yield* client
      .DispatchCreateProject({
        input: { ownerId: viewer.id, repositoryId: repository.id, title: repo(scope).name },
      })
      .pipe(call("createProject"), Effect.mapError(mutationError("createProject")));
    const project = response.createProjectV2?.projectV2;
    if (!project)
      return yield* boardError("createProject", "GitHub did not return the created Project.");
    const configureAndSeed = Effect.gen(function* () {
      const field = project.field && "options" in project.field ? project.field : undefined;
      if (!field)
        return yield* boardError("configureProject", "GitHub did not create a Status field.");
      const response = yield* client
        .DispatchConfigureStatus({
          input: {
            fieldId: field.id,
            singleSelectOptions: PROJECT_STATUS.map((name, index) => ({
              name,
              color: colors[index] ?? "GRAY",
              description: "",
              id: field.options.find((option) => option.name.toLowerCase() === name.toLowerCase())
                ?.id,
            })),
          },
        })
        .pipe(call("configureProject"), Effect.mapError(mutationError("configureProject")));
      const configured = response.updateProjectV2Field?.projectV2Field;
      if (!configured || !("options" in configured))
        return yield* boardError("configureProject", "GitHub did not confirm the Status options.");
      let cursor: string | null = null;
      do {
        const page: import("./projects.graphql.ts").DispatchProjectOpenIssues.Result = yield* client
          .DispatchProjectOpenIssues({ ...repo(scope), cursor })
          .pipe(call("projectOpenIssues"), Effect.mapError(mutationError("projectOpenIssues")));
        const issues = page.repository?.issues;
        if (!issues)
          return yield* boardError("projectOpenIssues", "GitHub could not read the open issues.");
        for (const { id } of present(issues.nodes))
          yield* put({ ...project, field: configured }, id, "Backlog");
        const { hasNextPage, endCursor } = issues.pageInfo;
        if (hasNextPage && (!endCursor || endCursor === cursor))
          return yield* boardError(
            "projectOpenIssues",
            "GitHub did not return the next page cursor.",
          );
        cursor = hasNextPage ? endCursor : null;
      } while (cursor !== null);
    });
    yield* configureAndSeed.pipe(
      Effect.mapError((error) =>
        boardError(
          "createProject",
          `GitHub created ${project.url}, but setup stopped. ${error.detail}`,
          error,
        ),
      ),
    );
  });

  const fileIssue = Effect.fn("GitHubProjects.fileIssue")(function* (
    input: Parameters<NonNullable<IssueTrackerApi["create"]>>[0],
    { owner, name }: { readonly owner: string; readonly name: string },
    project: DispatchStatus | undefined,
  ) {
    const options = yield* client
      .DispatchIssueOptions({
        owner,
        name,
        type: input.type ?? "",
        milestone: input.milestone ?? 1,
        parent: input.parent ?? 1,
        withType: input.type !== undefined,
        withMilestone: input.milestone !== undefined,
        withParent: input.parent !== undefined,
      })
      .pipe(call("issueOptions"), Effect.mapError(mutationError("issueOptions")));
    const found = options.repository;
    if (!found) return yield* boardError("create", "GitHub could not find this repository.");
    if (input.type !== undefined && !found.issueType)
      return yield* boardError("create", `This repository has no "${input.type}" issue type.`);
    if (input.milestone !== undefined && found.milestone?.state !== "OPEN")
      return yield* boardError("create", "Choose an open milestone in this repository.");
    if (input.parent !== undefined && !found.issue)
      return yield* boardError("create", "The parent issue must belong to this repository.");
    const nodeId = (path: string) =>
      rest.rest({ host: input.host, operation: "issueOptions", path }).pipe(
        Effect.mapError(mutationError("issueOptions")),
        Effect.flatMap((response) =>
          decodeNodeId(response.body).pipe(
            Effect.mapError(() => boardError("issueOptions", "GitHub did not return a node ID.")),
          ),
        ),
        Effect.map(({ node_id }) => node_id),
      );
    const [labelIds, assigneeIds] = yield* Effect.all([
      Effect.forEach(
        input.labels,
        (label) => nodeId(`repos/${owner}/${name}/labels/${encodeURIComponent(label)}`),
        { concurrency: 4 },
      ),
      Effect.forEach(input.assignees, (login) => nodeId(`users/${encodeURIComponent(login)}`), {
        concurrency: 4,
      }),
    ]);
    const result = yield* client
      .DispatchCreateIssue({
        input: {
          repositoryId: found.id,
          title: input.title,
          body: input.body,
          labelIds,
          assigneeIds,
          issueTypeId: found.issueType?.id,
          milestoneId: found.milestone?.id,
          parentIssueId: found.issue?.id,
          ...(project ? { projectV2Ids: [project.id] } : {}),
        },
      })
      .pipe(call("createIssue"), Effect.mapError(mutationError("createIssue")));
    const created = result.createIssue?.issue;
    if (!created) return yield* boardError("create", "GitHub did not return the created issue.");
    const issue = {
      key: String(created.number),
      displayKey: `#${created.number}`,
      url: created.url,
    };
    if (!project) return issue;
    const moved = yield* put(project, created.id, "Backlog").pipe(
      Effect.result,
      Effect.ensuring(invalidate(input.scope)),
    );
    return Result.isFailure(moved) ? { ...issue, projectWarning: moved.failure.detail } : issue;
  });

  const createLock = yield* Semaphore.make(1);
  return {
    get,
    subscribe: (scope: string) =>
      Stream.merge(
        Stream.tick("60 seconds"),
        Stream.fromPubSub(changes).pipe(
          Stream.filter((changed) => changed === scope.toLowerCase()),
        ),
      ).pipe(
        Stream.mapEffect(() => get(scope)),
        Stream.changesWith(Object.is),
      ),
    invalidate,
    target,
    optionalTarget,
    put,
    create: (scope: string) =>
      createLock
        .withPermits(1)(create(scope))
        .pipe(
          Effect.ensuring(invalidate(scope)),
          Effect.as({ status: "created" } as const),
          Effect.catchIf(
            (error) => grantsRequired(error.cause),
            () =>
              policy.credential(host).pipe(
                Effect.map(
                  (credential) =>
                    ({ status: "grant-access", credential: credential.source ?? null }) as const,
                ),
                Effect.mapError(mutationError("createProject")),
              ),
          ),
        ),
    fileIssue,
  };
});
