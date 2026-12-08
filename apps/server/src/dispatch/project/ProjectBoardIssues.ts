import {
  dispatchRoleMove,
  dispatchWorkflowKey,
  IssueOperationError,
  IssueTrackerKind,
  projectBoardStatusField,
  projectStatusValue,
  projectWorkflow,
  resolveDispatchWorkflow,
  type DispatchRoleMove,
  type DispatchWorkflowSettings,
  type DispatchWorkflows,
  type IssueError,
  type IssueRef,
  type IssueScopeRef,
  type IssueSetStateInput,
  type ProjectBoardAddStatusesInput,
  type ProjectBoardCreateInput,
  type ProjectBoardCreateResult,
  type ProjectBoardMoveInput,
  type ProjectBoardMoveResult,
  type ProjectBoardResult,
  type ProjectBoardWorkflowInput,
  type ProjectId,
} from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type ProjectIssueMove,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../../serverSettings.ts";

/** The Dispatch GitHub Project methods IssueService exposes. */
export interface ProjectBoardIssueMethods {
  readonly projectBoard?: (projectId: ProjectId) => Effect.Effect<ProjectBoardResult, IssueError>;
  readonly watchProjectBoard?: (
    projectId: ProjectId,
  ) => Stream.Stream<ProjectBoardResult, IssueError>;
  readonly createProjectBoard?: (
    input: ProjectBoardCreateInput,
  ) => Effect.Effect<ProjectBoardCreateResult, IssueError>;
  readonly addProjectBoardStatuses?: (
    input: ProjectBoardAddStatusesInput,
  ) => Effect.Effect<ProjectBoardCreateResult, IssueError>;
  readonly configureProjectBoard?: (
    input: ProjectBoardWorkflowInput,
  ) => Effect.Effect<void, IssueError>;
  readonly setProjectRole?: (
    input: IssueRef,
    move: DispatchRoleMove,
  ) => Effect.Effect<boolean, IssueError>;
  readonly moveProjectIssue?: (
    input: IssueRef,
    move: ProjectIssueMove,
  ) => Effect.Effect<boolean, IssueError>;
  readonly completeProjectCard?: (input: IssueRef) => Effect.Effect<boolean, IssueError>;
  readonly startIssue?: (input: IssueRef) => Effect.Effect<void, IssueError>;
  readonly issueProjectStatuses?: (
    input: IssueRef,
    url: string,
  ) => Effect.Effect<
    | {
        readonly current: string | null;
        readonly options: readonly string[];
        readonly activeCapacity?: {
          readonly name: string;
          readonly count: number;
          readonly limit: number;
        };
      }
    | undefined,
    IssueError
  >;
  readonly scopeProjectStatuses?: (
    input: IssueScopeRef,
  ) => Effect.Effect<ReadonlyMap<string, string>, IssueError>;
  readonly moveProjectBoardItem?: (
    input: ProjectBoardMoveInput,
  ) => Effect.Effect<ProjectBoardMoveResult, IssueError>;
}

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

/** Builds the board methods from IssueService's own project resolution. */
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
  const {
    listProjects,
    requireProject,
    requireWritable,
    invalidateDetail,
    toIssueError,
    unsupported,
    setState,
  } = deps;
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

  const projectBoardTarget = Effect.fn("IssueService.projectBoardTarget")(function* (
    projectId: ProjectId,
  ) {
    if (!(yield* dispatchEnabled)) return null;
    const { supported } = yield* listProjects({ projectId });
    const project = supported.find(
      (project) => project.host === "github.com" && project.api.projectBoard !== undefined,
    );
    return project?.api.projectBoard
      ? { scope: project.scope, host: project.host, api: project.api.projectBoard }
      : null;
  });

  const requireProjectBoardTarget = (projectId: ProjectId) =>
    projectBoardTarget(projectId).pipe(
      Effect.filterOrFail(
        (target) => target !== null,
        () => unsupported("projectBoard", "GitHub Projects"),
      ),
    );

  const issueBoard = Effect.fn("IssueService.issueBoard")(function* (input: IssueScopeRef) {
    const project = yield* requireProject(input);
    if (
      project.host !== "github.com" ||
      !project.writable ||
      !project.api.projectBoard ||
      !(yield* dispatchEnabled)
    )
      return { status: "missing", canCreate: false } as const;
    return yield* project.api.projectBoard.get(project.scope, yield* workflowsFor(input.projectId));
  });

  const setProjectRole = Effect.fn("IssueService.setProjectRole")(function* (
    input: IssueRef,
    move: DispatchRoleMove,
  ) {
    const project = yield* requireWritable(input, "setProjectRole");
    if (project.host !== "github.com" || !project.api.projectBoard || !(yield* dispatchEnabled))
      return yield* unsupported("setProjectRole", "Dispatch workflow roles");
    return yield* project.api.projectBoard
      .setRole({
        cwd: project.project.workspaceRoot,
        host: project.host,
        scope: project.scope,
        key: input.key,
        move,
        dispatchWorkflows: yield* workflowsFor(input.projectId),
      })
      .pipe(
        Effect.mapError(toIssueError("setProjectRole")),
        Effect.ensuring(invalidateDetail(project, input.key)),
      );
  });

  const moveProjectIssue = Effect.fn("IssueService.moveProjectIssue")(function* (
    input: IssueRef,
    move: ProjectIssueMove,
  ) {
    const project = yield* requireWritable(input, "moveProjectIssue");
    if (project.host !== "github.com" || !project.api.projectBoard || !(yield* dispatchEnabled))
      return yield* unsupported("moveProjectIssue", "GitHub Projects");
    return yield* project.api.projectBoard
      .moveIssue({
        cwd: project.project.workspaceRoot,
        host: project.host,
        scope: project.scope,
        key: input.key,
        move,
        dispatchWorkflows: yield* workflowsFor(input.projectId),
      })
      .pipe(
        Effect.mapError(toIssueError("moveProjectIssue")),
        Effect.ensuring(invalidateDetail(project, input.key)),
      );
  });

  const startIssue = Effect.fn("IssueService.startDispatchIssue")(function* (input: IssueRef) {
    const result = yield* issueBoard(input);
    if (result.status === "missing") return yield* setState({ ...input, state: "In progress" });
    if (result.status !== "ready")
      return yield* new IssueOperationError({
        operation: "setProjectRole",
        detail:
          result.status === "grant-access"
            ? "Grant GitHub Projects access before starting the issue."
            : result.detail,
      });
    const move = dispatchRoleMove(result.board, "active");
    if (!move)
      return yield* new IssueOperationError({
        operation: "setProjectRole",
        detail: "Set an active status in Dispatch Workflow settings before moving the card.",
      });
    yield* setProjectRole(input, move);
  });

  const completeProjectCard = Effect.fn("IssueService.completeProjectCard")(function* (
    input: IssueRef,
  ) {
    const project = yield* requireWritable(input, "completeProjectCard");
    if (project.host !== "github.com" || !project.api.projectBoard || !(yield* dispatchEnabled))
      return false;
    return yield* project.api.projectBoard
      .completeCard({
        cwd: project.project.workspaceRoot,
        host: project.host,
        scope: project.scope,
        key: input.key,
        dispatchWorkflows: yield* workflowsFor(input.projectId),
      })
      .pipe(
        Effect.mapError(toIssueError("completeProjectCard")),
        Effect.ensuring(invalidateDetail(project, input.key)),
      );
  });

  const methods: ProjectBoardIssueMethods = {
    projectBoard: Effect.fn("IssueService.projectBoard")(function* (projectId: ProjectId) {
      const target = yield* projectBoardTarget(projectId);
      if (!target) return { status: "missing", canCreate: false } as const;
      return yield* target.api.get(target.scope, yield* workflowsFor(projectId));
    }),
    watchProjectBoard: (projectId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { api, scope } = yield* requireProjectBoardTarget(projectId);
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
        const { api, scope, host } = yield* requireProjectBoardTarget(projectId);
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
        const { api, scope } = yield* requireProjectBoardTarget(projectId);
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
        const { api, scope, host } = yield* requireProjectBoardTarget(projectId);
        const result = yield* api.get(scope);
        if (result.status !== "ready" || result.board.id !== boardId)
          return yield* new IssueOperationError({
            operation: "projectBoard",
            detail: "The linked GitHub Project changed.",
          });
        const resolved = resolveDispatchWorkflow(result.board, workflow);
        if (
          !resolved.fieldId ||
          Object.values(resolved.roles).some(({ problem }) => problem === "conflict")
        )
          return yield* new IssueOperationError({
            operation: "projectBoard",
            detail: "Choose an available field and distinct statuses for the workflow roles.",
          });
        yield* saveWorkflow(projectId, host, boardId, workflow);
      }),
    ),
    moveProjectBoardItem: interactive(
      Effect.fn("IssueService.moveProjectBoardItem")(function* ({
        projectId,
        ...move
      }: ProjectBoardMoveInput) {
        const { api, scope } = yield* requireProjectBoardTarget(projectId);
        return yield* api
          .move(scope, move, yield* workflowsFor(projectId))
          .pipe(Effect.mapError(toIssueError("moveProjectBoardItem")));
      }),
    ),
    startIssue: interactive(startIssue),
    setProjectRole: interactive(setProjectRole),
    moveProjectIssue: interactive(moveProjectIssue),
    completeProjectCard: interactive(completeProjectCard),
    issueProjectStatuses: Effect.fn("IssueService.issueProjectStatuses")(function* (
      input: IssueRef,
      url: string,
    ) {
      const result = yield* issueBoard(input);
      if (result.status !== "ready") return undefined;
      const field = projectBoardStatusField(result.board);
      if (!field) return undefined;
      const value = projectStatusValue(
        result.board.items.find((item) => item.url.toLowerCase() === url.toLowerCase()),
        field.id,
      );
      const workflow = projectWorkflow(result.board);
      const active = workflow.roles.active.optionId;
      const option = field.options.find(({ id }) => id === active);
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
      const result = yield* issueBoard(input);
      if (result.status !== "ready") return statuses;
      const field = projectBoardStatusField(result.board);
      if (!field) return statuses;
      const optionNames = new Map(field.options.map((option) => [option.id, option.name]));
      for (const item of result.board.items) {
        if (item.kind !== "issue") continue;
        const value = projectStatusValue(item, field.id);
        const name = typeof value === "string" ? optionNames.get(value) : undefined;
        if (name !== undefined) statuses.set(item.url.toLowerCase(), name);
      }
      return statuses;
    }),
  };
  return { methods, dispatchEnabled, workflowsFor };
});
