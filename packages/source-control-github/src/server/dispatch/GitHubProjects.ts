import {
  IssueTrackerKind,
  addMissingTemplateStatuses,
  countProjectStatus,
  dispatchWorkflowKey,
  resolveDispatchWorkflow,
  templateStatusOptions,
  templateWorkflow,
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
  type IssueTarget,
  type IssueTrackerApi,
  type ProjectIssueMove,
} from "@t3tools/source-control-core/server/IssueTracker";
import { Cache, Effect, Equal, Exit, PubSub, Schema, Semaphore, Stream } from "effect";
import { GraphQLClient } from "effect/graphql";
import * as GraphQl from "../gitHubGraphQlClient.ts";
import * as Policy from "../GitHubRequestPolicy.ts";
import {
  ProjectsGraphQLGroup,
  type DispatchConfigureStatus,
  type DispatchField,
  type DispatchPullRequest,
  type DispatchStatus,
  type DispatchStatusValues,
  type ItemsNodesProjectV2Item,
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

const toField = (field: DispatchField): ProjectBoard["fields"][number][] =>
  "options" in field
    ? [{ id: field.id, name: field.name, type: "SINGLE_SELECT", options: field.options }]
    : [];

const statusField = (project: DispatchStatus) =>
  project.field && "options" in project.field ? project.field : undefined;

const statusValues = (item: DispatchStatusValues) =>
  present(item.fieldValues.nodes).flatMap((value) =>
    "optionId" in value && "id" in value.field && value.optionId !== null
      ? [{ fieldId: value.field.id, values: [value.optionId] }]
      : [],
  );

const pullRequest = (pr: DispatchPullRequest) => ({
  number: pr.number,
  url: pr.url,
  state: pr.pullRequestState,
  ...(pr.isDraft ? { isDraft: true } : {}),
});

function toItem(
  item: ItemsNodesProjectV2Item,
  scope: string,
  projectUrl: string,
): ProjectBoardItem[] {
  const { content } = item;
  if (content === null || !("title" in content)) return [];
  const fields = statusValues(item);
  if (content.__typename === "DraftIssue")
    return [
      {
        id: item.id,
        kind: "draft",
        title: content.title,
        url: projectUrl,
        number: null,
        state: "open",
        repository: scope,
        labels: [],
        pullRequests: [],
        updatedAt: item.updatedAt,
        fields,
      },
    ];
  const issue = content.__typename === "Issue";
  const state = issue ? content.state : content.pullRequestState;
  return [
    {
      id: item.id,
      kind: issue ? "issue" : "pr",
      title: content.title,
      url: content.url,
      number: content.number,
      state: state === "OPEN" ? "open" : state === "MERGED" ? "merged" : "closed",
      ...(issue && state === "CLOSED" && content.stateReason
        ? { closeReason: content.stateReason.toLowerCase().replace("_", "-") }
        : {}),
      repository: content.repository.nameWithOwner,
      labels: present(content.labels?.nodes),
      pullRequests: issue
        ? present(content.closedByPullRequestsReferences?.nodes).map(pullRequest)
        : [pullRequest(content)],
      updatedAt: content.updatedAt,
      fields,
    },
  ];
}

function boardError(operation: string, detail: string, cause?: unknown) {
  const tagged = typeof cause === "object" && cause !== null ? cause : {};
  return new IssueTrackerError({
    tracker: IssueTrackerKind.make("github"),
    operation,
    reason:
      "_tag" in tagged &&
      (tagged._tag === "GitHubApiRateLimitError" ||
        tagged._tag === "SourceControlRateLimitPausedError")
        ? "rate-limited"
        : "failed",
    detail,
    ...("retryAt" in tagged && typeof tagged.retryAt === "number"
      ? { retryAt: tagged.retryAt }
      : {}),
    ...(cause === undefined ? {} : { cause }),
  });
}

const nextCursor = (
  operation: string,
  cursor: string | null,
  { hasNextPage, endCursor }: { hasNextPage: boolean; endCursor: string | null },
) =>
  !hasNextPage
    ? Effect.succeed(null)
    : endCursor && endCursor !== cursor
      ? Effect.succeed(endCursor)
      : Effect.fail(boardError(operation, "GitHub did not return the next page cursor."));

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
    let partial = false;
    do {
      const response: import("./projects.graphql.ts").DispatchBoard.Result = yield* client
        .DispatchBoard({ ...repo(scope), cursor, metadata: board === undefined })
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
        return { status: "missing", canCreate: writable(repository.viewerPermission) } as const;
      if (!project || (board !== undefined && project.id !== board.id))
        return yield* boardError("projectBoard", "The linked Project changed during refresh.");
      board ??= {
        id: project.id,
        title: project.title,
        url: project.url,
        fields: present(project.fields?.nodes).flatMap(toField),
        items,
      };
      const nodes = project.items.nodes;
      partial ||= nodes === null;
      for (const item of nodes ?? []) {
        partial ||=
          !item ||
          item.content === null ||
          !("title" in item.content) ||
          item.fieldValues.nodes === null;
        if (item) items.push(...toItem(item, scope, project.url));
      }
      cursor = yield* nextCursor("projectBoard", cursor, project.items.pageInfo);
    } while (cursor !== null);
    return { status: "ready", board: { ...board, ...(partial ? { partial } : {}) } } as const;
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

  const target = Effect.fn("GitHubProjects.target")(function* (scope: string, operation: string) {
    const { repository, viewer } = yield* client
      .DispatchProjectTarget(repo(scope))
      .pipe(call("projectTarget"), Effect.mapError(mutationError("projectTarget")));
    const projects = repository?.projectsV2.nodes;
    if (!repository || !projects || projects.includes(null))
      return yield* boardError(operation, "GitHub could not read the linked Projects.");
    return {
      ownerId: viewer.id,
      repositoryId: repository.id,
      writable: writable(repository.viewerPermission),
      project: projects[0] ?? undefined,
    };
  });

  /** The linked board's workflow read live, so a stale cached board never decides a move. */
  const liveWorkflow = Effect.fn("GitHubProjects.liveWorkflow")(function* (
    scope: string,
    workflows: DispatchWorkflows,
  ) {
    const { project } = yield* target(scope, "setProjectStatus");
    if (!project) return undefined;
    const fields = present(project.fields.nodes).flatMap(toField);
    const settings = workflows[dispatchWorkflowKey(host, project.id)];
    return { boardId: project.id, ...resolveDispatchWorkflow({ fields }, settings) };
  });

  const add = Effect.fn("GitHubProjects.add")(function* (projectId: string, contentId: string) {
    const added = yield* client
      .DispatchAddIssue({ input: { projectId, contentId } })
      .pipe(call("addProjectItem"), Effect.mapError(mutationError("addProjectItem")));
    const itemId = added.addProjectV2ItemById?.item?.id;
    if (!itemId)
      return yield* boardError("addProjectItem", "GitHub did not return the Project item.");
    return itemId;
  });

  const writeStatus = Effect.fn("GitHubProjects.writeStatus")(function* (
    projectId: string,
    itemId: string,
    fieldId: string,
    optionId: string,
  ) {
    const moved = yield* client
      .DispatchMoveIssue({
        input: { projectId, itemId, fieldId, value: { singleSelectOptionId: optionId } },
      })
      .pipe(call("setProjectStatus"), Effect.mapError(mutationError("setProjectStatus")));
    if (!moved.updateProjectV2ItemFieldValue?.projectV2Item)
      return yield* boardError("setProjectStatus", "GitHub did not confirm the Status change.");
  });

  /** The issue's card on the board, or undefined when it has none or left `from`. */
  const findItem = Effect.fn("GitHubProjects.findItem")(function* (
    issueId: string,
    projectId: string,
    from?: { readonly fieldId: string; readonly optionId: string },
  ) {
    let cursor: string | null = null;
    do {
      const response: import("./projects.graphql.ts").DispatchIssueProjectItems.Result =
        yield* client.DispatchIssueProjectItems({ nodeId: issueId, cursor }).pipe(
          call("findProjectItem"),
          Effect.catchTag("GitHubApiNotFoundError", () => Effect.succeed({ node: null })),
          Effect.mapError(mutationError("findProjectItem")),
        );
      const items = response.node && "projectItems" in response.node && response.node.projectItems;
      if (!items) return;
      if (!items.nodes || items.nodes.includes(null))
        return yield* boardError(
          "findProjectItem",
          "GitHub returned incomplete issue Project items.",
        );
      const item = present(items.nodes).find((item) => item.project.id === projectId);
      if (item)
        return from &&
          !statusValues(item).some(
            ({ fieldId, values }) => fieldId === from.fieldId && values[0] === from.optionId,
          )
          ? undefined
          : item.id;
      cursor = yield* nextCursor("findProjectItem", cursor, items.pageInfo);
    } while (cursor !== null);
  });

  const moveIssue = Effect.fn("GitHubProjects.moveIssue")(function* (
    scope: string,
    issueId: string,
    { boardId, fieldId, optionId, fromOptionId, add: adding }: ProjectIssueMove,
  ) {
    const itemId = adding
      ? yield* add(boardId, issueId)
      : yield* findItem(
          issueId,
          boardId,
          fromOptionId === undefined || fieldId === null
            ? undefined
            : { fieldId, optionId: fromOptionId },
        );
    if (!itemId) return false;
    yield* (
      fieldId === null || optionId === null
        ? Effect.void
        : writeStatus(boardId, itemId, fieldId, optionId)
    ).pipe(Effect.ensuring(invalidate(scope, boardId)));
    return true;
  });

  const setRole = Effect.fn("GitHubProjects.setRole")(function* (
    scope: string,
    issueId: string,
    expected: DispatchRoleMove,
    workflows: DispatchWorkflows,
  ) {
    const live = yield* liveWorkflow(scope, workflows);
    if (
      live?.boardId !== expected.boardId ||
      live.fieldId !== expected.fieldId ||
      live.roles[expected.role].optionId !== expected.optionId
    )
      return yield* boardError(
        "setProjectStatus",
        "The Dispatch workflow changed. Read the board and try again.",
      );
    const fromOptionId = expected.fromRole ? live.roles[expected.fromRole].optionId : undefined;
    if (fromOptionId === null) return false;
    const { boardId, fieldId, optionId } = expected;
    return yield* moveIssue(scope, issueId, { boardId, fieldId, optionId, fromOptionId });
  });

  const completeCard = Effect.fn("GitHubProjects.completeCard")(function* (
    scope: string,
    issueId: string,
    workflows: DispatchWorkflows,
  ) {
    const live = yield* liveWorkflow(scope, workflows);
    if (!live) return false;
    const { boardId, fieldId, roles } = live;
    if (fieldId && roles.done.optionId)
      yield* moveIssue(scope, issueId, { boardId, fieldId, optionId: roles.done.optionId });
    return true;
  });

  const move = Effect.fn("GitHubProjects.move")(
    function* (
      scope: string,
      { boardId, itemId, fieldId, optionId }: Required<Omit<ProjectBoardMoveInput, "projectId">>,
    ) {
      return yield* writeStatus(boardId, itemId, fieldId, optionId).pipe(
        Effect.as({ status: "moved" } as const),
        Effect.ensuring(invalidate(scope, boardId)),
      );
    },
    (effect) => withGrant(effect, "setProjectStatus"),
  );

  const configure = Effect.fn("GitHubProjects.configure")(function* (
    field: NonNullable<ReturnType<typeof statusField>>,
    options: NonNullable<DispatchConfigureStatus.Variables["input"]["singleSelectOptions"]>,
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
      const { project } = yield* target(scope, "configureProject");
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
      cursor = yield* nextCursor("projectOpenIssues", cursor, issues.pageInfo);
    } while (cursor !== null);
    return openIssues;
  });

  const creationTarget = Effect.fn("GitHubProjects.creationTarget")(function* (scope: string) {
    const found = yield* target(scope, "createProject");
    if (!found.writable)
      return yield* boardError(
        "createProject",
        "Creating a board requires write access to this repository.",
      );
    if (found.project)
      return yield* boardError(
        "createProject",
        "A GitHub Project is already linked. Configure the linked board directly, or delete it and try again.",
      );
    return found;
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
    yield* creationTarget(scope);
    const openIssues = yield* readOpenIssues(scope);
    const { ownerId, repositoryId } = yield* creationTarget(scope);
    const response = yield* client
      .DispatchCreateProject({ input: { ownerId, repositoryId, title: repo(scope).name } })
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
      const seedOptionId = settings?.roles.intake;
      if (!settings || !seedOptionId)
        return yield* boardError(
          "configureProject",
          "GitHub did not return the selected workflow options.",
        );
      yield* save(project.id, settings);
      for (const id of openIssues)
        yield* writeStatus(project.id, yield* add(project.id, id), configured.id, seedOptionId);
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

  const createLock = yield* Semaphore.make(1);
  const subscribeRaw = (scope: string) =>
    Stream.merge(
      Stream.tick("60 seconds"),
      Stream.fromPubSub(changes).pipe(Stream.filter((changed) => changed === scope.toLowerCase())),
    ).pipe(Stream.mapEffect(() => getRaw(scope)));
  const board = {
    get: (scope: string, workflows: DispatchWorkflows = {}) =>
      getRaw(scope).pipe(Effect.map((result) => projectResult(scope, result, workflows))),
    subscribe: <E>(
      scope: string,
      workflows: Stream.Stream<DispatchWorkflows, E> = Stream.make({}),
    ) =>
      Stream.zipLatestWith(subscribeRaw(scope), workflows, (result, settings) =>
        projectResult(scope, result, settings),
      ).pipe(Stream.changes),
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
  };
  /** Board methods that act on one issue, given the tracker's check that the key is an issue. */
  const issueMethods = (
    verified: (
      input: IssueTarget,
      operation: string,
    ) => Effect.Effect<{ id: string }, IssueTrackerError>,
  ) => {
    const byIssue =
      <I extends IssueTarget, A>(
        operation: string,
        run: (input: I, id: string) => Effect.Effect<A, IssueTrackerError>,
      ) =>
      (input: I) =>
        verified(input, operation).pipe(Effect.flatMap(({ id }) => run(input, id)));
    return {
      moveIssue: byIssue(
        "moveProjectIssue",
        (input: IssueTarget & { move: ProjectIssueMove }, id) =>
          moveIssue(input.scope, id, input.move),
      ),
      setRole: byIssue(
        "setProjectRole",
        (
          input: IssueTarget & { move: DispatchRoleMove; dispatchWorkflows: DispatchWorkflows },
          id,
        ) => setRole(input.scope, id, input.move, input.dispatchWorkflows),
      ),
      completeCard: byIssue(
        "completeProjectCard",
        (input: IssueTarget & { dispatchWorkflows: DispatchWorkflows }, id) =>
          completeCard(input.scope, id, input.dispatchWorkflows),
      ),
      addSubIssue: byIssue("addSubIssue", (input: IssueTarget & { url: string }, parentId) =>
        client
          .DispatchAddSubIssue({ input: { issueId: parentId, subIssueUrl: input.url } })
          .pipe(call("addSubIssue"), Effect.mapError(mutationError("addSubIssue")), Effect.asVoid),
      ),
    };
  };
  return {
    invalidate,
    board: (verified: Parameters<typeof issueMethods>[0]) =>
      ({ ...board, ...issueMethods(verified) }) satisfies IssueTrackerApi["projectBoard"],
  };
});
