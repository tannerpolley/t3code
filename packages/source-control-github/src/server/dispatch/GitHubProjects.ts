import {
  IssueTrackerKind,
  addMissingTemplateStatuses,
  countProjectStatus,
  dispatchWorkflowKey,
  resolveDispatchWorkflow,
  templateStatusOptions,
  templateWorkflow,
  uniqueStatusOption,
  type DispatchRoleMove,
  type DispatchTemplate,
  type DispatchWorkflowSettings,
  type DispatchWorkflows,
  type ProjectBoard,
  type ProjectBoardItem,
  type ProjectBoardMoveInput,
  type ProjectBoardResult,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type ProjectIssueMove,
} from "@t3tools/source-control-core/server/IssueTracker";
import { Cache, Effect, Equal, Exit, PubSub, Result, Schema, Semaphore, Stream } from "effect";
import { GraphQLClient } from "effect/graphql";
import * as GraphQl from "../gitHubGraphQlClient.ts";
import * as Policy from "../GitHubRequestPolicy.ts";
import { GitHubRest } from "../GitHubRest.ts";
import {
  ProjectsGraphQLGroup,
  type DispatchField,
  type DispatchFieldId,
  type DispatchPullRequest,
  type DispatchStatus,
  type DispatchProjectTargetRepositoryProjectsV2NodesProjectV2,
  type ItemsNodesProjectV2Item,
  type ProjectV2View,
} from "./projects.graphql.ts";

const host = "github.com";
const decodeNodeId = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ node_id: Schema.String })),
);
const isResponseError = Schema.is(Policy.GitHubApiResponseError);
const grantsRequired = (error: unknown) =>
  isResponseError(error) &&
  (error.githubErrorTypes?.includes("INSUFFICIENT_SCOPES") === true ||
    error.githubErrors?.some((message) =>
      /resource not accessible|requires? .*project.*scope|required scopes/i.test(message),
    ) === true);

const statusField = (project: DispatchStatus) =>
  project.field && "options" in project.field ? project.field : undefined;

function targetFields(
  project: DispatchProjectTargetRepositoryProjectsV2NodesProjectV2,
): ProjectBoard["fields"] {
  const builtIn = statusField(project);
  return project.fields
    ? present(project.fields.nodes).flatMap(toField)
    : builtIn
      ? [{ ...builtIn, name: "Status", type: "SINGLE_SELECT" }]
      : [];
}

function workflowFor(
  project: DispatchProjectTargetRepositoryProjectsV2NodesProjectV2,
  workflows: DispatchWorkflows,
) {
  return resolveDispatchWorkflow(
    { fields: targetFields(project) },
    workflows[dispatchWorkflowKey(host, project.id)],
  );
}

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

function toItem(
  item: ItemsNodesProjectV2Item,
  scope: string,
  projectUrl: string,
): ProjectBoardItem[] {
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
  const withGrant = <A>(effect: Effect.Effect<A, IssueTrackerError>, operation: string) =>
    effect.pipe(
      Effect.catchIf(
        (error) => grantsRequired(error.cause),
        () =>
          policy.credential(host).pipe(
            Effect.map(
              ({ source }) => ({ status: "grant-access", credential: source ?? null }) as const,
            ),
            Effect.mapError(mutationError(operation)),
          ),
      ),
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
      const response: import("./projects.graphql.ts").DispatchBoard.Result = yield* client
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

  const invalidate = Effect.fn("GitHubProjects.invalidate")(function* (
    scope: string,
    boardId?: string,
  ) {
    const canonical = scope.toLowerCase();
    const scopeOf = (key: string) => key.slice(0, key.indexOf("\0"));
    const entries = [...(yield* Cache.entries(cache))];
    const linkedIds = new Set(
      entries.flatMap(([key, result]) =>
        scopeOf(key) === canonical && result.status === "ready" ? [result.board.id] : [],
      ),
    );
    if (boardId) linkedIds.add(boardId);
    const related = new Set([
      canonical,
      ...entries.flatMap(([key, result]) =>
        result.status === "ready" && linkedIds.has(result.board.id) ? [scopeOf(key)] : [],
      ),
    ]);
    const keys = [...(yield* Cache.keys(cache))].filter((key) => related.has(scopeOf(key)));
    yield* Effect.forEach(keys, (key) => Cache.invalidate(cache, key), { discard: true });
    yield* PubSub.publishAll(changes, related);
  });

  const target = Effect.fn("GitHubProjects.target")(function* (
    scope: string,
    { strict = false, fields = false } = {},
  ) {
    const result = yield* client
      .DispatchProjectTarget({
        ...repo(scope),
        workflow: fields,
      })
      .pipe(
        call("projectTarget"),
        Effect.catchIf(
          (error) => !strict && grantsRequired(error),
          () => Effect.succeed(null),
        ),
        Effect.mapError(mutationError("projectTarget")),
      );
    const nodes = result?.repository?.projectsV2.nodes;
    if (strict && (!nodes || nodes.includes(null)))
      return yield* boardError(
        "projectTarget",
        "GitHub could not read the linked Projects for this repository.",
      );
    return nodes?.[0] ?? undefined;
  });

  const projectResult = (
    scope: string,
    result: ProjectBoardResult,
    workflows: DispatchWorkflows,
  ) => {
    if (result.status !== "ready") return result;
    const { board } = result;
    const workflow = resolveDispatchWorkflow(board, workflows[dispatchWorkflowKey(host, board.id)]);
    return {
      status: "ready",
      board: {
        ...board,
        items: board.items.filter(
          ({ repository }) => repository.toLowerCase() === scope.toLowerCase(),
        ),
        workflow: { ...workflow, counts: countProjectStatus(board.items, workflow.fieldId) },
      },
    } as const;
  };

  const add = Effect.fn("GitHubProjects.add")(function* (projectId: string, contentId: string) {
    const added = yield* client
      .DispatchAddIssue({ input: { projectId, contentId } })
      .pipe(call("addProjectItem"), Effect.mapError(mutationError("addProjectItem")));
    const itemId = added.addProjectV2ItemById?.item?.id;
    if (!itemId)
      return yield* boardError("addProjectItem", "GitHub did not return the Project item.");
    return itemId;
  });

  const put = Effect.fn("GitHubProjects.put")(function* (
    projectId: string,
    issueId: string,
    fieldId: string,
    optionId: string,
  ) {
    const itemId = yield* add(projectId, issueId);
    yield* writeStatus(projectId, itemId, fieldId, optionId);
  });

  const findItem = Effect.fn("GitHubProjects.findItem")(function* (
    lookup:
      | { readonly issueId: string; readonly from?: { fieldId: string; optionId: string } }
      | { readonly itemId: string; readonly scope: string },
    projectId: string,
  ) {
    const nodeId = "issueId" in lookup ? lookup.issueId : lookup.itemId;
    const from = "issueId" in lookup ? lookup.from : undefined;
    let cursor: string | null = null;
    do {
      const response: import("./projects.graphql.ts").DispatchIssueProjectItems.Result =
        yield* client
          .DispatchIssueProjectItems({
            nodeId,
            cursor,
            withStatus: from !== undefined,
          })
          .pipe(
            call("findProjectItem"),
            Effect.catchTag("GitHubApiNotFoundError", () => Effect.succeed({ node: null })),
            Effect.mapError(mutationError("findProjectItem")),
          );
      const { node } = response;
      if (!node) return;
      if ("itemId" in lookup) {
        if (!("isArchived" in node) || node.isArchived || node.project.id !== projectId) return;
        const { content } = node;
        if (
          content &&
          (content.__typename === "DraftIssue" ||
            ("repository" in content &&
              content.repository.nameWithOwner.toLowerCase() === lookup.scope.toLowerCase()))
        )
          return node.id;
        return;
      }
      const items = "projectItems" in node ? node.projectItems : null;
      if (!items?.nodes || items.nodes.includes(null))
        return yield* boardError(
          "findProjectItem",
          "GitHub returned incomplete issue Project items.",
        );
      const item = items.nodes.find((item) => item?.project.id === projectId);
      if (item) {
        if (
          from &&
          !item.fieldValues?.nodes?.some(
            (value) =>
              value?.__typename === "ProjectV2ItemFieldSingleSelectValue" &&
              value.field.__typename === "ProjectV2SingleSelectField" &&
              value.field.id === from.fieldId &&
              value.optionId === from.optionId,
          )
        )
          return;
        return item.id;
      }
      const { hasNextPage, endCursor } = items.pageInfo;
      if (hasNextPage && (!endCursor || endCursor === cursor))
        return yield* boardError("findProjectItem", "GitHub did not return the next page cursor.");
      cursor = hasNextPage ? endCursor : null;
    } while (cursor !== null);
  });

  const setRole = Effect.fn("GitHubProjects.setRole")(function* (
    scope: string,
    issueId: string,
    expected: DispatchRoleMove,
    workflows: DispatchWorkflows,
  ) {
    const project = yield* target(scope, {
      strict: true,
      fields: Object.keys(workflows).length > 0,
    });
    const workflow = project && workflowFor(project, workflows);
    const fieldId = workflow?.fieldId;
    const optionId = workflow?.roles[expected.role].optionId;
    if (
      !project ||
      !workflow ||
      project.id !== expected.boardId ||
      fieldId !== expected.fieldId ||
      optionId !== expected.optionId
    )
      return yield* boardError(
        "setProjectStatus",
        "The Dispatch workflow changed. Read the board and try again.",
      );
    const fromOptionId = expected.fromRole ? workflow.roles[expected.fromRole].optionId : undefined;
    if (fromOptionId === null) return false;
    return yield* moveIssueCard(scope, issueId, project.id, fieldId, optionId, fromOptionId);
  });

  const writeStatus = Effect.fn("GitHubProjects.writeStatus")(function* (
    projectId: string,
    itemId: string,
    fieldId: string,
    optionId: string,
  ) {
    const moved = yield* client
      .DispatchMoveIssue({
        input: {
          projectId,
          itemId,
          fieldId,
          value: { singleSelectOptionId: optionId },
        },
      })
      .pipe(call("setProjectStatus"), Effect.mapError(mutationError("setProjectStatus")));
    if (!moved.updateProjectV2ItemFieldValue?.projectV2Item)
      return yield* boardError("setProjectStatus", "GitHub did not confirm the Status change.");
  });

  const moveIssueCard = Effect.fn("GitHubProjects.moveIssueCard")(function* (
    scope: string,
    issueId: string,
    projectId: string,
    fieldId: string,
    optionId: string,
    fromOptionId?: string,
  ) {
    const itemId = yield* findItem(
      {
        issueId,
        ...(fromOptionId === undefined ? {} : { from: { fieldId, optionId: fromOptionId } }),
      },
      projectId,
    );
    if (!itemId) return false;
    yield* writeStatus(projectId, itemId, fieldId, optionId).pipe(
      Effect.ensuring(invalidate(scope, projectId)),
    );
    return true;
  });

  const completeCard = Effect.fn("GitHubProjects.completeCard")(function* (
    scope: string,
    issueId: string,
    workflows: DispatchWorkflows,
  ) {
    const project = yield* target(scope, {
      strict: true,
      fields: Object.keys(workflows).length > 0,
    });
    if (!project) return false;
    const { fieldId, roles } = workflowFor(project, workflows);
    if (fieldId && roles.done.optionId)
      yield* moveIssueCard(scope, issueId, project.id, fieldId, roles.done.optionId);
    return true;
  });

  const liveStatusField = Effect.fn("GitHubProjects.liveStatusField")(function* (
    scope: string,
    { boardId, fieldId, optionId }: Pick<ProjectBoardMoveInput, "boardId" | "fieldId" | "optionId">,
    workflows: DispatchWorkflows,
  ) {
    const project = yield* target(scope, {
      strict: true,
      fields: Object.keys(workflows).length > 0,
    });
    const liveFieldId = project && workflowFor(project, workflows).fieldId;
    const options = project && targetFields(project).find(({ id }) => id === liveFieldId)?.options;
    if (
      project?.id !== boardId ||
      !liveFieldId ||
      (fieldId !== undefined && fieldId !== liveFieldId) ||
      !options?.some(({ id }) => id === optionId)
    )
      return yield* boardError(
        "setProjectStatus",
        "This Status option is no longer on the linked GitHub Project.",
      );
    return liveFieldId;
  });

  const moveIssue = Effect.fn("GitHubProjects.moveIssue")(function* (
    scope: string,
    issueId: string,
    move: ProjectIssueMove,
    workflows: DispatchWorkflows,
  ) {
    const fieldId = yield* liveStatusField(scope, move, workflows);
    return yield* moveIssueCard(
      scope,
      issueId,
      move.boardId,
      fieldId,
      move.optionId,
      move.fromOptionId,
    );
  });

  const move = Effect.fn("GitHubProjects.move")(
    function* (
      scope: string,
      input: Omit<ProjectBoardMoveInput, "projectId">,
      workflows: DispatchWorkflows = {},
    ) {
      const { boardId, itemId, optionId } = input;
      const liveFieldId = yield* liveStatusField(scope, input, workflows);
      const liveItemId = yield* findItem({ itemId, scope }, boardId);
      if (!liveItemId) {
        yield* invalidate(scope, boardId);
        return yield* boardError(
          "setProjectStatus",
          "This card is no longer on the linked GitHub Project.",
        );
      }
      return yield* writeStatus(boardId, liveItemId, liveFieldId, optionId).pipe(
        Effect.as({ status: "moved" } as const),
        Effect.ensuring(invalidate(scope, boardId)),
      );
    },
    (effect) => withGrant(effect, "setProjectStatus"),
  );

  const configure = Effect.fn("GitHubProjects.configure")(function* (
    field: NonNullable<ReturnType<typeof statusField>>,
    options: NonNullable<
      import("./projects.graphql.ts").DispatchConfigureStatus.Variables["input"]["singleSelectOptions"]
    >,
  ) {
    if (
      options.length === field.options.length &&
      options.every((option, index) => Equal.equals(option, field.options[index]))
    )
      return field;
    const response = yield* client
      .DispatchConfigureStatus({ input: { fieldId: field.id, singleSelectOptions: options } })
      .pipe(call("configureProject"), Effect.mapError(mutationError("configureProject")));
    const configured = response.updateProjectV2Field?.projectV2Field;
    if (
      !configured ||
      !("options" in configured) ||
      configured.id !== field.id ||
      configured.options.length !== options.length ||
      options.some(
        ({ id, name }, index) =>
          configured.options[index]?.name !== name ||
          (id !== undefined && configured.options[index]?.id !== id),
      )
    )
      return yield* boardError(
        "configureProject",
        "GitHub did not confirm the Status options and their existing IDs.",
      );
    return configured;
  });

  const addStatuses = Effect.fn("GitHubProjects.addStatuses")(
    function* (scope: string, boardId: string) {
      const project = yield* target(scope, { strict: true });
      if (!project || project.id !== boardId)
        return yield* boardError("configureProject", "The linked GitHub Project changed.");
      const field = statusField(project);
      if (!field)
        return yield* boardError("configureProject", "The linked Project has no Status field.");
      yield* configure(field, addMissingTemplateStatuses("dispatch", field.options)).pipe(
        Effect.ensuring(invalidate(scope, project.id)),
      );
      return { status: "created" } as const;
    },
    (effect) => withGrant(effect, "configureProject"),
  );

  const readOpenIssues = Effect.fn("GitHubProjects.readOpenIssues")(function* (scope: string) {
    const openIssues: string[] = [];
    let cursor: string | null = null;
    do {
      const page: import("./projects.graphql.ts").DispatchProjectOpenIssues.Result = yield* client
        .DispatchProjectOpenIssues({ ...repo(scope), cursor })
        .pipe(call("projectOpenIssues"), Effect.mapError(mutationError("projectOpenIssues")));
      const issues = page.repository?.issues;
      if (!issues?.nodes || issues.nodes.includes(null))
        return yield* boardError("projectOpenIssues", "GitHub returned incomplete open issues.");
      openIssues.push(...present(issues.nodes).map(({ id }) => id));
      const { hasNextPage, endCursor } = issues.pageInfo;
      if (hasNextPage && (!endCursor || endCursor === cursor))
        return yield* boardError(
          "projectOpenIssues",
          "GitHub did not return the next page cursor.",
        );
      cursor = hasNextPage ? endCursor : null;
    } while (cursor !== null);
    return openIssues;
  });

  const creationTarget = Effect.fn("GitHubProjects.creationTarget")(function* (scope: string) {
    const { repository, viewer } = yield* client
      .DispatchProjectTarget({ ...repo(scope), workflow: false })
      .pipe(call("projectTarget"), Effect.mapError(mutationError("projectTarget")));
    if (!repository || !writable(repository.viewerPermission))
      return yield* boardError(
        "createProject",
        "Creating a board requires write access to this repository.",
      );
    const projects = repository.projectsV2.nodes;
    if (!projects || projects.includes(null))
      return yield* boardError("createProject", "GitHub returned incomplete linked Projects.");
    return { ownerId: viewer.id, repositoryId: repository.id, project: projects[0] ?? undefined };
  });

  const create = Effect.fn("GitHubProjects.create")(function* (
    scope: string,
    template: DispatchTemplate,
    save: (
      boardId: string,
      settings: DispatchWorkflowSettings,
    ) => Effect.Effect<void, IssueTrackerError>,
  ) {
    // Creation targets the viewer's personal account, where Projects access needs a classic token.
    if (
      (yield* policy.credential(host).pipe(Effect.mapError(mutationError("createProject"))))
        .source === "app"
    )
      return { status: "grant-access", credential: "app" } as const;
    const alreadyLinked = boardError(
      "createProject",
      "A GitHub Project is already linked. Configure the linked board directly, or delete it and try again.",
    );
    if ((yield* creationTarget(scope)).project) return yield* alreadyLinked;
    const openIssues = yield* readOpenIssues(scope);
    const { ownerId, repositoryId, project: existing } = yield* creationTarget(scope);
    if (existing) return yield* alreadyLinked;
    const response = yield* client
      .DispatchCreateProject({
        input: { ownerId, repositoryId, title: repo(scope).name },
      })
      .pipe(call("createProject"), Effect.mapError(mutationError("createProject")));
    const project = response.createProjectV2?.projectV2;
    if (!project)
      return yield* boardError("createProject", "GitHub did not return the created Project.");
    yield* Effect.gen(function* () {
      const field = statusField(project);
      if (!field)
        return yield* boardError("configureProject", "The linked Project has no Status field.");
      const configured = yield* configure(field, templateStatusOptions(template, field.options));
      const settings = templateWorkflow(template, configured);
      if (!settings)
        return yield* boardError(
          "configureProject",
          "GitHub did not return the selected workflow options.",
        );
      yield* save(project.id, settings);
      const seedOptionId = settings.roles.intake;
      if (!seedOptionId)
        return yield* boardError("configureProject", "GitHub did not return the initial Status.");
      for (const id of openIssues) yield* put(project.id, id, configured.id, seedOptionId);
    }).pipe(
      Effect.mapError(
        (error) =>
          new IssueTrackerError({
            tracker: error.tracker,
            operation: "createProject",
            reason: error.reason,
            retryAt: error.retryAt,
            detail: `Setup of ${project.url} stopped. Reconfigure the board or delete it and try again. ${error.detail}`,
            cause: error,
          }),
      ),
    );
    return { status: "created" } as const;
  });

  const fileIssue = Effect.fn("GitHubProjects.fileIssue")(function* (
    input: Parameters<NonNullable<IssueTrackerApi["create"]>>[0],
    { owner, name }: { readonly owner: string; readonly name: string },
    project: DispatchProjectTargetRepositoryProjectsV2NodesProjectV2 | undefined,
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
    yield* invalidate(input.scope, project.id);
    const { fieldId, roles } = workflowFor(project, input.dispatchWorkflows ?? {});
    const optionId = roles.intake.optionId;
    if (!fieldId || !optionId)
      return {
        ...issue,
        projectWarning:
          "The issue was linked. Set an intake status in Dispatch Workflow settings to move new cards.",
      };
    const moved = yield* put(project.id, created.id, fieldId, optionId).pipe(
      Effect.result,
      Effect.ensuring(invalidate(input.scope, project.id)),
    );
    return Result.isFailure(moved) ? { ...issue, projectWarning: moved.failure.detail } : issue;
  });

  const createLock = yield* Semaphore.make(1);
  const subscribeRaw = (scope: string) =>
    Stream.merge(
      Stream.tick("60 seconds"),
      Stream.fromPubSub(changes).pipe(Stream.filter((changed) => changed === scope.toLowerCase())),
    ).pipe(Stream.mapEffect(() => getRaw(scope)));
  return {
    get: (scope: string, workflows: DispatchWorkflows = {}) =>
      getRaw(scope).pipe(Effect.map((result) => projectResult(scope, result, workflows))),
    // Reads only settled cache entries: never loads, waits or resolves a credential.
    peek: Effect.fn("GitHubProjects.peek")(function* (
      scope: string,
      workflows: DispatchWorkflows = {},
    ) {
      const canonical = scope.toLowerCase();
      for (const [key, result] of yield* Cache.entries(cache)) {
        if (key.slice(0, key.indexOf("\0")) === canonical && result.status === "ready")
          return projectResult(scope, result, workflows);
      }
      return undefined;
    }),
    subscribe: <E>(
      scope: string,
      workflows: Stream.Stream<DispatchWorkflows, E> = Stream.make({}),
    ) =>
      Stream.zipLatestWith(subscribeRaw(scope), workflows, (result, settings) =>
        projectResult(scope, result, settings),
      ).pipe(
        Stream.changesWith((previous, next) =>
          previous.status === "ready" && next.status === "ready"
            ? Equal.equals(previous.board, { ...next.board, cost: previous.board.cost })
            : Equal.equals(previous, next),
        ),
      ),
    invalidate,
    target,
    setRole,
    completeCard,
    namedOption: (
      project: DispatchProjectTargetRepositoryProjectsV2NodesProjectV2,
      state: string,
      workflows: DispatchWorkflows,
    ) => {
      const { fieldId } = workflowFor(project, workflows);
      const field = targetFields(project).find(({ id }) => id === fieldId);
      const option = uniqueStatusOption(field?.options, state);
      return option && fieldId ? { fieldId, optionId: option.id } : undefined;
    },
    moveIssueCard,
    moveIssue,
    move,
    addStatuses: (scope: string, boardId: string) =>
      createLock.withPermits(1)(addStatuses(scope, boardId)),
    create: (
      scope: string,
      template: DispatchTemplate = "dispatch",
      save: Parameters<typeof create>[2] = () => Effect.void,
    ) =>
      withGrant(
        createLock
          .withPermits(1)(create(scope, template, save))
          .pipe(Effect.ensuring(invalidate(scope))),
        "createProject",
      ),
    fileIssue,
  };
});
