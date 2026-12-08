import {
  dispatchRoleMove,
  dispatchWorkflowKey,
  IssueOperationError,
  IssueTrackerKind,
  projectBoardStatusField,
  projectStatusValue,
  projectWorkflow,
  resolveDispatchWorkflow,
  uniqueStatusOption,
  type DispatchRoleMove,
  type DispatchWorkflowSettings,
  type DispatchWorkflows,
  type IssueCreateInput,
  type IssueCreateResult,
  type IssueError,
  type IssueRef,
  type IssueScopeRef,
  type IssueSetStateInput,
  type ProjectBoardAddStatusesInput,
  type ProjectBoardCreateInput,
  type ProjectBoardMoveInput,
  type ProjectBoardWorkflowInput,
  type ProjectId,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTarget,
  type IssueTrackerApi,
  type ProjectIssueMove,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../../serverSettings.ts";

interface BoardProject {
  readonly host: string;
  readonly scope: string;
  readonly writable: boolean;
  readonly project: { readonly workspaceRoot: string };
  readonly api: IssueTrackerApi;
}

const interactive =
  <Args extends readonly unknown[], A>(call: (...args: Args) => Effect.Effect<A, IssueError>) =>
  (...args: Args) =>
    call(...args).pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));

const failure = (operation: string, detail: string) =>
  new IssueOperationError({ operation, detail });

/** Builds the Dispatch GitHub Project methods from IssueService's own project resolution. */
export const makeProjectBoardIssues = Effect.fn("IssueService.makeProjectBoardIssues")(function* <
  P extends BoardProject,
>(deps: {
  readonly listProjects: (filter: {
    readonly projectId: ProjectId;
  }) => Effect.Effect<{ readonly supported: ReadonlyArray<Omit<P, "writable">> }, IssueError>;
  readonly requireProject: (ref: IssueScopeRef) => Effect.Effect<P, IssueError>;
  readonly requireWritable: (ref: IssueScopeRef, operation: string) => Effect.Effect<P, IssueError>;
  readonly invalidateDetail: (project: P, key: string) => Effect.Effect<void>;
  readonly toIssueError: (operation: string) => (error: IssueTrackerError) => IssueError;
  readonly unsupported: (operation: string, what: string) => IssueOperationError;
  readonly setState: (input: IssueSetStateInput) => Effect.Effect<void, IssueError>;
}) {
  const { requireProject, requireWritable, invalidateDetail, toIssueError, unsupported } = deps;
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const settingsReadError = (cause: unknown) =>
    new IssueOperationError({
      operation: "projectBoard",
      detail: "The server could not read the Dispatch setting.",
      cause,
    });
  const dispatchEnabled = Option.isSome(settings)
    ? settings.value.getSettings.pipe(
        Effect.map((settings) => settings.dispatchEnabled !== false),
        Effect.mapError(settingsReadError),
      )
    : Effect.succeed(false);

  const workflowsFor = (projectId: ProjectId) =>
    Option.isSome(settings)
      ? settings.value.getSettings.pipe(
          Effect.map(
            (current): DispatchWorkflows => current.dispatchProjectWorkflows[projectId] ?? {},
          ),
          Effect.mapError(settingsReadError),
        )
      : Effect.succeed({} as DispatchWorkflows);

  const saveWorkflow = Effect.fn("IssueService.saveDispatchWorkflow")(function* (
    projectId: ProjectId,
    host: string,
    boardId: string,
    workflow: DispatchWorkflowSettings,
  ) {
    if (Option.isNone(settings) || !settings.value.updateDispatchWorkflow)
      return yield* unsupported("projectBoard", "Dispatch settings");
    yield* settings.value
      .updateDispatchWorkflow(projectId, dispatchWorkflowKey(host, boardId), workflow)
      .pipe(
        Effect.mapError(
          (cause) =>
            new IssueOperationError({
              operation: "projectBoard",
              detail: "The server could not save the Dispatch workflow.",
              cause,
            }),
        ),
      );
  });

  /** The project's board RPC target: its first github.com scope. */
  const projectBoardTarget = Effect.fn("IssueService.projectBoardTarget")(function* (
    projectId: ProjectId,
  ) {
    if (!(yield* dispatchEnabled)) return undefined;
    const { supported } = yield* deps.listProjects({ projectId });
    const project = supported.find(({ host, api }) => host === "github.com" && api.projectBoard);
    const api = project?.api.projectBoard;
    return project && api && { scope: project.scope, host: project.host, api };
  });
  const requireTarget = (projectId: ProjectId) =>
    projectBoardTarget(projectId).pipe(
      Effect.flatMap((target) =>
        target
          ? Effect.succeed(target)
          : Effect.fail(unsupported("projectBoard", "GitHub Projects")),
      ),
    );

  /** The board an issue scope's cards live on, or undefined when Dispatch has none there. */
  const boardOf = Effect.fn("IssueService.boardOf")(function* (
    ref: IssueScopeRef,
    operation?: string,
  ) {
    const project = yield* operation ? requireWritable(ref, operation) : requireProject(ref);
    const api = project.host === "github.com" ? project.api.projectBoard : undefined;
    if (!api || !project.writable || !(yield* dispatchEnabled)) return undefined;
    return {
      project,
      api,
      result: yield* api.get(project.scope, yield* workflowsFor(ref.projectId)),
    };
  });

  type Found = NonNullable<Effect.Success<ReturnType<typeof boardOf>>>;
  const moveCard = (
    { project, api }: Found,
    input: IssueRef,
    move: ProjectIssueMove,
    operation: string,
  ) =>
    api
      .moveIssue({
        cwd: project.project.workspaceRoot,
        host: project.host,
        scope: project.scope,
        key: input.key,
        move,
      })
      .pipe(
        Effect.mapError(toIssueError(operation)),
        Effect.ensuring(invalidateDetail(project, input.key)),
      );

  /** Role and Done moves read the board live, so they act on the issue whatever the cache says. */
  const liveMove =
    <A>(
      operation: string,
      run: (
        api: NonNullable<IssueTrackerApi["projectBoard"]>,
        input: IssueTarget & { readonly dispatchWorkflows: DispatchWorkflows },
      ) => Effect.Effect<A, IssueTrackerError>,
      otherwise: Effect.Effect<A, IssueError>,
    ) =>
    (input: IssueRef) =>
      Effect.gen(function* () {
        const project = yield* requireWritable(input, operation);
        const api = project.host === "github.com" ? project.api.projectBoard : undefined;
        if (!api || !(yield* dispatchEnabled)) return yield* otherwise;
        return yield* run(api, {
          cwd: project.project.workspaceRoot,
          host: project.host,
          scope: project.scope,
          key: input.key,
          dispatchWorkflows: yield* workflowsFor(input.projectId),
        }).pipe(
          Effect.mapError(toIssueError(operation)),
          Effect.ensuring(invalidateDetail(project, input.key)),
        );
      });

  const setProjectRole = (input: IssueRef, move: DispatchRoleMove) =>
    liveMove(
      "setProjectRole",
      (api, target) => api.setRole({ ...target, move }),
      Effect.fail(unsupported("setProjectRole", "Dispatch workflow roles")),
    )(input);

  const completeProjectCard = liveMove(
    "completeProjectCard",
    (api, target) => api.completeCard(target),
    Effect.succeed(false),
  );

  const startIssue = Effect.fn("IssueService.startDispatchIssue")(function* (input: IssueRef) {
    const found = yield* boardOf(input, "setProjectRole");
    if (!found || found.result.status === "missing")
      return yield* deps.setState({ ...input, state: "In progress" });
    const { result } = found;
    if (result.status !== "ready")
      return yield* failure(
        "setProjectRole",
        result.status === "grant-access"
          ? "Grant GitHub Projects access before starting the issue."
          : result.detail,
      );
    const move = dispatchRoleMove(result.board, "active");
    if (!move)
      return yield* failure(
        "setProjectRole",
        "Set an active status in Dispatch Workflow settings before moving the card.",
      );
    yield* setProjectRole(input, move);
  });

  const statusesOf = (ref: IssueScopeRef) =>
    boardOf(ref).pipe(
      Effect.map((found) => {
        if (found?.result.status !== "ready") return undefined;
        const { board } = found.result;
        const field = projectBoardStatusField(board);
        return field && { board, field };
      }),
    );

  const methods = {
    projectBoard: Effect.fn("IssueService.projectBoard")(function* (projectId: ProjectId) {
      const target = yield* projectBoardTarget(projectId);
      if (!target) return { status: "missing", canCreate: false } as const;
      return yield* target.api.get(target.scope, yield* workflowsFor(projectId));
    }),
    watchProjectBoard: (projectId: ProjectId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { api, scope } = yield* requireTarget(projectId);
          const changes = Option.isSome(settings)
            ? yield* settings.value.subscribeChanges
            : Stream.empty;
          const workflows = Stream.concat(
            Stream.fromEffect(workflowsFor(projectId)),
            changes.pipe(
              Stream.map((current) => current.dispatchProjectWorkflows[projectId] ?? {}),
            ),
          ).pipe(Stream.changes);
          return api.subscribe(scope, workflows);
        }),
      ),
    createProjectBoard: interactive(
      Effect.fn("IssueService.createProjectBoard")(function* ({
        projectId,
        template,
      }: ProjectBoardCreateInput) {
        const { api, scope, host } = yield* requireTarget(projectId);
        return yield* api
          .create(scope, template, (boardId, workflow) =>
            saveWorkflow(projectId, host, boardId, workflow).pipe(
              Effect.mapError(
                (cause) =>
                  new IssueTrackerError({
                    tracker: IssueTrackerKind.make("github"),
                    operation: "configureProject",
                    reason: "failed",
                    detail: cause.message,
                    cause,
                  }),
              ),
            ),
          )
          .pipe(Effect.mapError(toIssueError("createProjectBoard")));
      }),
    ),
    addProjectBoardStatuses: interactive(
      Effect.fn("IssueService.addProjectBoardStatuses")(function* ({
        projectId,
        boardId,
      }: ProjectBoardAddStatusesInput) {
        const { api, scope } = yield* requireTarget(projectId);
        return yield* api
          .addStatuses(scope, boardId)
          .pipe(Effect.mapError(toIssueError("addProjectBoardStatuses")));
      }),
    ),
    configureProjectBoard: interactive(
      Effect.fn("IssueService.configureProjectBoard")(function* ({
        projectId,
        boardId,
        settings: workflow,
      }: ProjectBoardWorkflowInput) {
        const { api, scope, host } = yield* requireTarget(projectId);
        const result = yield* api.get(scope);
        if (result.status !== "ready" || result.board.id !== boardId)
          return yield* failure("projectBoard", "The linked GitHub Project changed.");
        const resolved = resolveDispatchWorkflow(result.board, workflow);
        if (
          !resolved.fieldId ||
          Object.values(resolved.roles).some(({ problem }) => problem === "conflict")
        )
          return yield* failure(
            "projectBoard",
            "Choose an available field and distinct statuses for the workflow roles.",
          );
        yield* saveWorkflow(projectId, host, boardId, workflow);
      }),
    ),
    /** Checked against the board this project shows, so a client moves only its own cards. */
    moveProjectBoardItem: interactive(
      Effect.fn("IssueService.moveProjectBoardItem")(function* ({
        projectId,
        ...move
      }: ProjectBoardMoveInput) {
        const { api, scope } = yield* requireTarget(projectId);
        const result = yield* api.get(scope, yield* workflowsFor(projectId));
        const board = result.status === "ready" ? result.board : undefined;
        const field = board && projectBoardStatusField(board);
        if (
          board?.id !== move.boardId ||
          !field ||
          (move.fieldId !== undefined && move.fieldId !== field.id) ||
          !field.options.some(({ id }) => id === move.optionId)
        )
          return yield* failure(
            "moveProjectBoardItem",
            "This Status option is no longer on the linked GitHub Project.",
          );
        if (!board.items.some(({ id }) => id === move.itemId))
          return yield* failure(
            "moveProjectBoardItem",
            "This card is no longer on the linked GitHub Project.",
          );
        return yield* api
          .move(scope, { ...move, fieldId: field.id })
          .pipe(Effect.mapError(toIssueError("moveProjectBoardItem")));
      }),
    ),
    startIssue: interactive(startIssue),
    setProjectRole: interactive(setProjectRole),
    moveProjectIssue: interactive(
      Effect.fn("IssueService.moveProjectIssue")(function* (
        input: IssueRef,
        move: ProjectIssueMove,
      ) {
        const found = yield* boardOf(input, "moveProjectIssue");
        if (!found) return yield* unsupported("moveProjectIssue", "GitHub Projects");
        return yield* moveCard(found, input, move, "moveProjectIssue");
      }),
    ),
    completeProjectCard: interactive(completeProjectCard),
    issueProjectStatuses: Effect.fn("IssueService.issueProjectStatuses")(function* (
      input: IssueRef,
      url: string,
    ) {
      const found = yield* statusesOf(input);
      if (!found) return undefined;
      const { board, field } = found;
      const value = projectStatusValue(
        board.items.find((item) => item.url.toLowerCase() === url.toLowerCase()),
        field.id,
      );
      const workflow = projectWorkflow(board);
      const option = field.options.find(({ id }) => id === workflow.roles.active.optionId);
      const limit = option && workflow.settings?.limits[option.id];
      return {
        current: field.options.find(({ id }) => id === value)?.name ?? null,
        options: field.options.map(({ name }) => name),
        ...(option && limit !== undefined
          ? {
              activeCapacity: {
                name: option.name,
                count: workflow.counts[option.id] ?? 0,
                limit,
              },
            }
          : {}),
      };
    }),
    scopeProjectStatuses: Effect.fn("IssueService.scopeProjectStatuses")(function* (
      input: IssueScopeRef,
    ) {
      const statuses = new Map<string, string>();
      const found = yield* statusesOf(input);
      if (!found) return statuses;
      const names = new Map(found.field.options.map((option) => [option.id, option.name]));
      for (const item of found.board.items) {
        const name = names.get(projectStatusValue(item, found.field.id) ?? "");
        if (item.kind === "issue" && name !== undefined) statuses.set(item.url.toLowerCase(), name);
      }
      return statuses;
    }),
  };

  /** Moves the issue's card to a Project status named `state`; false when the board has none. */
  const setStatus = Effect.fn("IssueService.setProjectStatus")(function* (
    input: IssueSetStateInput,
  ) {
    const found = yield* boardOf(input, "setState");
    if (found?.result.status !== "ready") return false;
    const { board } = found.result;
    const field = projectBoardStatusField(board);
    const option = uniqueStatusOption(field?.options, input.state);
    if (!field || !option) return false;
    yield* moveCard(
      found,
      input,
      { boardId: board.id, fieldId: field.id, optionId: option.id },
      "setState",
    );
    return true;
  });

  /** Files a new issue under its parent and on the board at its intake status. */
  const afterCreate = Effect.fn("IssueService.afterCreate")(function* (
    input: IssueCreateInput,
    created: IssueCreateResult,
  ) {
    const warnings: string[] = [];
    if (input.parent !== undefined) {
      const project = yield* requireWritable(input, "create");
      const api = project.host === "github.com" ? project.api.projectBoard : undefined;
      const linked = api
        ? yield* api
            .addSubIssue({
              cwd: project.project.workspaceRoot,
              host: project.host,
              scope: project.scope,
              key: String(input.parent),
              url: created.url,
            })
            .pipe(
              Effect.as(undefined),
              Effect.catch((error) => Effect.succeed(error.detail)),
            )
        : "parent issues need a github.com repository.";
      if (linked) warnings.push(`The issue was filed without its parent: ${linked}`);
    }
    const found = yield* boardOf(input, "create");
    const result = found?.result;
    if (found && result?.status === "ready") {
      const { fieldId, roles } = projectWorkflow(result.board);
      const optionId = fieldId && roles.intake.optionId;
      const added = yield* moveCard(
        found,
        { ...input, key: created.key },
        { boardId: result.board.id, fieldId, optionId: optionId ?? null, add: true },
        "create",
      ).pipe(Effect.result);
      if (added._tag === "Failure") warnings.push(added.failure.message);
      else if (!optionId)
        warnings.push(
          "The issue was linked. Set an intake status in Dispatch Workflow settings to move new cards.",
        );
    } else if (result && result.status !== "missing")
      warnings.push(
        result.status === "grant-access"
          ? "Grant GitHub Projects access to add new issues to the linked Project."
          : result.detail,
      );
    return warnings.length > 0 ? { ...created, projectWarning: warnings.join(" ") } : created;
  });

  const withProjectStatus =
    (setState: (input: IssueSetStateInput) => Effect.Effect<void, IssueError>) =>
    (input: IssueSetStateInput & { readonly projectStatus?: boolean }) =>
      input.projectStatus
        ? setStatus(input).pipe(Effect.flatMap((moved) => (moved ? Effect.void : setState(input))))
        : setState(input);

  return { methods, withProjectStatus, afterCreate };
});

export type ProjectBoardIssueMethods = Partial<
  Effect.Success<ReturnType<typeof makeProjectBoardIssues>>["methods"]
>;
