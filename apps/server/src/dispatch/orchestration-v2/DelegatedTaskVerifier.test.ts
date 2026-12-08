import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestratorMcpTaskRole,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  RuntimeRequestId,
  type ServerProvider,
  type ServerSettings as ServerSettingsType,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { stalledTasks } from "./delegatedStall.ts";
import * as DelegatedTaskVerifier from "./DelegatedTaskVerifier.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const authorModelSelection = {
  instanceId,
  model: "gpt-5.1-codex",
} satisfies ModelSelection;
const reviewModel = "gpt-5.4";

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("unused session"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const defaultProvider: ServerProvider = {
  driver,
  instanceId,
  displayName: "Codex",
  checkedAt: "2026-06-01T00:00:00.000Z",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  models: [
    {
      slug: authorModelSelection.model,
      name: "GPT-5.1 Codex",
      isCustom: false,
      capabilities: null,
    },
    {
      slug: reviewModel,
      name: "GPT-5.4",
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    yield* git.execute({
      operation: "DelegatedTaskVerifierTest.git",
      cwd,
      args: [
        "-c",
        "user.name=Test User",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
    });
  });

const revParse = (cwd: string, rev = "HEAD") =>
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    return (yield* git.resolveCommit({ cwd, revision: rev })).commitSha;
  });

function makeVerifierTestLayer(options?: {
  readonly hasReviewRoleModel?: boolean;
  readonly unavailableComplexReviewer?: boolean;
  readonly uninstalledComplexReviewer?: boolean;
  readonly dispatchEnabled?: boolean;
}) {
  const runSetup = vi.fn(() => Effect.succeed({ status: "no-script" as const }));
  const renameBranch = vi.fn((input: { readonly newBranch: string }) =>
    Effect.succeed({ branch: input.newBranch }),
  );
  const removeWorktree = vi.fn(() => Effect.void);

  const layer = Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      const layerDatabase = Layer.succeed(SqlClient.SqlClient, sql);
      const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig("verifier").pipe(
        Effect.orDie,
      );
      const layerServerConfig = Layer.succeed(ServerConfig.ServerConfig, serverConfig);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
      const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
        { name: "delegated-task-verifier" },
        layerRegistry,
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );

      // The repo's own role-models.json; an unregistered antigravity slot is unavailable.
      const uninstalledComplexInstanceId = ProviderInstanceId.make("claudeAgent");
      const roleTable = {
        schemaVersion: 1,
        roles:
          options?.hasReviewRoleModel === false
            ? {}
            : {
                reviewer: {
                  routine: { provider: "codex", model: authorModelSelection.model, effort: null },
                  complex: {
                    provider: options?.unavailableComplexReviewer
                      ? "antigravity"
                      : options?.uninstalledComplexReviewer
                        ? "claude"
                        : "codex",
                    model: reviewModel,
                    effort: null,
                  },
                },
              },
      };
      const settingsOverrides: Partial<ServerSettingsType> = {
        dispatchEnabled: options?.dispatchEnabled ?? true,
      };
      const layerServerSettings = ServerSettings.layerTest(settingsOverrides);
      const layerInfra = Layer.mergeAll(
        layerDatabase,
        layerPlatform,
        layerServerConfig,
        layerServerSettings,
        IdAllocator.layer,
      );
      const layerStoresAndGit = Layer.mergeAll(
        GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer)),
        layerOrchestrator,
        ProjectionStore.layer,
        EffectOutbox.layer,
        CommandReceiptStore.layer,
      ).pipe(Layer.provideMerge(layerInfra));

      const projectId = ProjectId.make("project:verifier");
      const now = DateTime.makeUnsafe("2026-06-01T00:00:00.000Z");
      const repoRoot = path.join(serverConfig.baseDir, "repo");

      const layerInitRepo = Layer.effectDiscard(
        Effect.gen(function* () {
          yield* fs.makeDirectory(repoRoot, { recursive: true });
          yield* runGit(repoRoot, ["init", "-b", "main"]);
          yield* fs.writeFileString(path.join(repoRoot, "README.md"), "# Test Repo\n");
          yield* fs.makeDirectory(path.join(repoRoot, ".agents"));
          yield* fs.writeFileString(
            path.join(repoRoot, ".agents", "role-models.json"),
            JSON.stringify(roleTable),
          );
          yield* runGit(repoRoot, ["add", "."]);
          yield* runGit(repoRoot, ["commit", "-m", "initial"]);
        }),
      );

      const layerProjectServices = Layer.effectContext(
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const project = {
            id: projectId,
            title: "Verifier Repo",
            workspaceRoot: repoRoot,
            defaultModelSelection: authorModelSelection,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "echo should-not-run",
                icon: "build" as const,
                runOnWorktreeCreate: true,
              },
            ],
            createdAt: DateTime.formatIso(now),
            updatedAt: DateTime.formatIso(now),
            deletedAt: null,
          };
          return Context.empty().pipe(
            Context.add(ProjectService.ProjectService, {
              create: () => Effect.die("unused"),
              createFolderProjects: () => Effect.die("unused"),
              bootstrap: () => Effect.die("unused"),
              update: () => Effect.die("unused"),
              delete: () => Effect.die("unused"),
              listPage: () => Effect.die("unused"),
              getById: (id) =>
                Effect.succeed(id === projectId ? Option.some(project as never) : Option.none()),
              getByWorkspaceRoot: () => Effect.succeedSome(project as never),
              workspaceScanDirectory: () => Effect.die("unused"),
              snapshot: Effect.die("unused"),
              getShell: () => Effect.die("unused"),
              listShells: () => Effect.die("unused"),
            } as ProjectService.ProjectService["Service"]),
            Context.add(ProjectStore.ProjectStoreV2, {
              get: (id: ProjectId) =>
                Effect.succeed(
                  id === projectId
                    ? Option.some({
                        projectId,
                        title: project.title,
                        workspaceRoot: project.workspaceRoot,
                        defaultModelSelection: project.defaultModelSelection,
                        defaultThreadEnvMode: null,
                        hasCustomTitle: false,
                        autoPull: false,
                        faviconPath: null,
                        projectIcon: null,
                        scripts: project.scripts,
                        trackedFolders: [],
                        pinnedAt: null,
                        archivedAt: null,
                        createdAt: now,
                        updatedAt: now,
                        deletedAt: null,
                      })
                    : Option.none(),
                ),
              list: () => Effect.succeed([{ workspaceRoot: repoRoot }] as never),
              listShells: () =>
                Effect.succeed([{ id: projectId, workspaceRoot: repoRoot }] as never),
            } as unknown as ProjectStore.ProjectStoreV2["Service"]),
            Context.add(GitWorkflow.GitWorkflowService, {
              repositoryRoot: () => Effect.succeed(repoRoot),
              currentBranch: (cwd: string) =>
                git
                  .execute({
                    operation: "DelegatedTaskVerifierTest.currentBranch",
                    cwd,
                    args: ["symbolic-ref", "--quiet", "HEAD"],
                    allowNonZeroExit: true,
                  })
                  .pipe(
                    Effect.map((res) => {
                      const ref = res.stdout.trim();
                      return res.exitCode === 0 && ref.startsWith("refs/heads/")
                        ? ref.slice("refs/heads/".length)
                        : null;
                    }),
                    Effect.orElseSucceed(() => null),
                  ),
              hasCommit: ({ cwd, refName }: { readonly cwd: string; readonly refName: string }) =>
                git.resolveCommit({ cwd, revision: refName }).pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                ),
              renameBranch,
              removeWorktree,
              deleteLocalBranch: () => Effect.void,
              resolvePrimaryRemoteName: () => Effect.succeed(null),
              resolveDefaultBranchName: () => Effect.succeed("main"),
              remoteExists: () => Effect.succeed(false),
              remoteBranchExists: () => Effect.succeed(false),
              listLocalBranchNames: () => Effect.succeed(["main"]),
            } as unknown as GitWorkflow.GitWorkflowService["Service"]),
          );
        }),
      );

      const layerExternal = Layer.mergeAll(
        layerInitRepo,
        layerProjectServices,
        WorktreeSetupTracker.layer,
        Scheduler.layer,
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
        Layer.mock(TerminalManager.TerminalManager)({
          close: () => Effect.void,
          listMetadata: Effect.succeed([]),
        }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(true),
        }),
        Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
          runForThread: runSetup,
        }),
        Layer.mock(TextGeneration.TextGeneration)({
          generateThreadTitle: () => Effect.succeed({ title: "Generated" }),
          generateBranchName: () => Effect.succeed({ branch: "renamed-branch" }),
        }),
        ProviderRegistryMock.layer(
          options?.uninstalledComplexReviewer
            ? [
                defaultProvider,
                {
                  ...defaultProvider,
                  instanceId: uninstalledComplexInstanceId,
                  enabled: true,
                  installed: false,
                  status: "ready",
                  auth: { status: "authenticated" },
                },
              ]
            : [defaultProvider],
        ),
        Layer.mock(TaskFolders.TaskFolders)({
          plan: () => Effect.succeed(null),
          find: () => Effect.succeed(null),
          remove: () => Effect.succeed({ removed: [], kept: [] }),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
        }),
      ).pipe(Layer.provideMerge(layerStoresAndGit));

      const layerWithThreads = ThreadManagement.layer.pipe(Layer.provideMerge(layerExternal));
      return ThreadLaunch.layer.pipe(Layer.provideMerge(layerWithThreads));
    }),
  ).pipe(Layer.provide(Layer.merge(NodeServices.layer, SqlitePersistence.layerMemory)));

  return {
    layer,
    runSetup,
    renameBranch,
    removeWorktree,
  };
}

const startVerifierScoped = Effect.gen(function* () {
  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(DelegatedTaskVerifier.layer, scope);
  const verifier = Context.get(context, DelegatedTaskVerifier.DelegatedTaskVerifier);
  yield* verifier.start().pipe(Scope.provide(scope));
  yield* verifier.drain;
  return { scope, verifier };
});

const createAuthorWorktree = (name: string, branch = `t3code/${name}`) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const repoRoot = path.join(config.baseDir, "repo");
    const worktreePath = path.join(config.worktreesDir, name);
    yield* runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath]);
    const baseSha = yield* revParse(worktreePath);
    return { repoRoot, worktreePath, branch, baseSha };
  });

const commitFile = (worktreePath: string, relativePath: string, content: string, message: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const full = path.join(worktreePath, relativePath);
    yield* fs.makeDirectory(path.dirname(full), { recursive: true });
    yield* fs.writeFileString(full, content);
    yield* runGit(worktreePath, ["add", relativePath]);
    yield* runGit(worktreePath, ["commit", "-m", message]);
    return yield* revParse(worktreePath);
  });

const createCoordinator = (id = "thread:coordinator") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make(id);
    const projectId = ProjectId.make("project:verifier");

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`cmd:create:${id}`),
      threadId: parentThreadId,
      projectId,
      title: "Coordinator",
      modelSelection: authorModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`cmd:start:${id}`),
      threadId: parentThreadId,
      messageId: MessageId.make(`msg:start:${id}`),
      text: "Coordinate work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    const finishParentRun = (suffix: string) =>
      Effect.gen(function* () {
        const records = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
        const latest = records.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
        if (latest === undefined || latest.status === "completed") return;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          commandId: CommandId.make(`cmd:complete-parent:${id}:${suffix}`),
          events: [
            {
              id: EventId.make(`ev:complete-parent:${id}:${suffix}`),
              type: "run.updated",
              threadId: parentThreadId,
              runId: latest.id,
              ...(latest.rootNodeId === null ? {} : { nodeId: latest.rootNodeId }),
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...latest,
                status: "completed",
                startedAt: latest.startedAt ?? now,
                completedAt: now,
              },
            },
          ],
        });
      });
    return {
      projectId,
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      finishParentRun,
    };
  });

const delegateVerifiedTask = (input: {
  readonly parentThreadId: ThreadId;
  readonly parentRunId: RunId;
  readonly parentNodeId: NodeId;
  readonly suffix: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly task?: string;
  readonly role?: OrchestratorMcpTaskRole | undefined;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const dispatched = yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`cmd:delegate:${input.suffix}`),
      parentThreadId: input.parentThreadId,
      parentRunId: input.parentRunId,
      parentNodeId: input.parentNodeId,
      task: input.task ?? `Implement feature ${input.suffix}`,
      title: `Worker ${input.suffix}`,
      ...(input.role === undefined ? {} : { role: input.role }),
      modelSelection: authorModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      verify: { baseSha: input.baseSha },
    });
    const subEvent = dispatched.storedEvents.find((s) => s.event.type === "subagent.updated")!;
    if (subEvent.event.type !== "subagent.updated") throw new Error("missing subagent");
    const childThreadId = subEvent.event.payload.childThreadId!;
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`cmd:delegate-wt:${input.suffix}`),
      threadId: childThreadId,
      branch: input.branch,
      worktreePath: input.worktreePath,
    });
    return {
      taskId: subEvent.event.payload.id,
      childThreadId,
    };
  });

const completeChildTurn = (input: {
  readonly childThreadId: ThreadId;
  readonly suffix: string;
  readonly report: string;
  readonly status?: "completed" | "failed";
  readonly awaitBackground?: boolean;
}) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const records = yield* projections.getThreadRecords(input.childThreadId, ["runs"]);
    const latestRun = records.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!;
    const now = yield* DateTime.now;
    const ptId = latestRun.providerThreadId ?? ProviderThreadId.make(`pt:${input.childThreadId}:1`);
    const turnId = ProviderTurnId.make(`turn:${input.childThreadId}:${input.suffix}`);
    const status = input.status ?? "completed";

    yield* eventSink.write({
      commandId: CommandId.make(`cmd:child-finish:${input.childThreadId}:${input.suffix}`),
      events: [
        ...(input.awaitBackground
          ? [
              {
                id: EventId.make(`ev:child-bg:${input.childThreadId}`),
                type: "provider-thread.updated" as const,
                threadId: input.childThreadId,
                driver,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: {
                  id: ptId,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: null,
                  appThreadId: input.childThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver,
                    nativeId: "native:author",
                    strength: "strong" as const,
                  },
                  nativeConversationHeadRef: null,
                  status: "idle" as const,
                  firstRunOrdinal: latestRun.ordinal,
                  lastRunOrdinal: latestRun.ordinal,
                  handoffIds: [],
                  forkedFrom: null,
                  pendingBackgroundTasks: [
                    {
                      taskId: "build",
                      kind: "command",
                      awaited: true,
                      runId: latestRun.id,
                    } as const,
                  ],
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ]
          : []),
        {
          id: EventId.make(`ev:child-msg:${input.childThreadId}:${input.suffix}`),
          type: "message.updated",
          threadId: input.childThreadId,
          runId: latestRun.id,
          ...(latestRun.rootNodeId === null ? {} : { nodeId: latestRun.rootNodeId }),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            createdBy: "agent",
            creationSource: "provider",
            id: MessageId.make(`msg:assistant:${input.childThreadId}:${input.suffix}`),
            threadId: input.childThreadId,
            runId: latestRun.id,
            nodeId: latestRun.rootNodeId,
            role: "assistant",
            text: input.report,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`ev:child-turn:${input.childThreadId}:${input.suffix}`),
          type: "turn-item.updated",
          threadId: input.childThreadId,
          runId: latestRun.id,
          ...(latestRun.rootNodeId === null ? {} : { nodeId: latestRun.rootNodeId }),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:assistant:${input.childThreadId}:${input.suffix}`),
            threadId: input.childThreadId,
            runId: latestRun.id,
            nodeId: latestRun.rootNodeId!,
            providerThreadId: ptId,
            providerTurnId: turnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: latestRun.ordinal * 100 + 1,
            status: status === "completed" ? "completed" : "failed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`msg:assistant:${input.childThreadId}:${input.suffix}`),
            text: input.report,
            streaming: false,
          },
        },
        {
          id: EventId.make(`ev:child-run:${input.childThreadId}:${input.suffix}`),
          type: "run.updated",
          threadId: input.childThreadId,
          runId: latestRun.id,
          ...(latestRun.rootNodeId === null ? {} : { nodeId: latestRun.rootNodeId }),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...latestRun,
            providerThreadId: ptId,
            status,
            startedAt: latestRun.startedAt ?? now,
            completedAt: now,
          },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTask(input.childThreadId);
  });

const completeReviewWithVerdict = (
  verifierThreadId: ThreadId,
  verdict: { readonly verdict: "approve" | "revise" | "block"; readonly findings: string },
  suffix: string,
) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const review = yield* projections.getThreadRecords(verifierThreadId, ["runs"]);
    const run = review.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!;
    yield* orchestrator.dispatch({
      type: "run.output.submit",
      commandId: CommandId.make(`cmd:review-output:${verifierThreadId}:${suffix}`),
      threadId: verifierThreadId,
      runId: run.id,
      value: verdict,
    });
    const updatedRun = (yield* projections.getThreadRecords(verifierThreadId, ["runs"])).runs.find(
      (r) => r.id === run.id,
    )!;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      commandId: CommandId.make(`cmd:review-complete:${verifierThreadId}:${suffix}`),
      events: [
        {
          id: EventId.make(`ev:review-complete:${verifierThreadId}:${suffix}`),
          type: "run.updated",
          threadId: verifierThreadId,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...updatedRun,
            status: "completed",
            startedAt: updatedRun.startedAt ?? now,
            completedAt: now,
          },
        },
      ],
    });
  });

const readTaskRecord = (parentThreadId: ThreadId, taskId: NodeId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const records = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
      subagentIds: [taskId],
    });
    return records.subagents.find((s) => s.id === taskId)!;
  });

const completionWakes = (parentThreadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const records = yield* projections.getThreadProjection(parentThreadId);
    return records.contextTransfers.filter(
      (t) => t.type === "subagent_result" && t.targetThreadId === parentThreadId,
    );
  });

const prepareAuthor = (
  coord: Effect.Success<ReturnType<typeof createCoordinator>>,
  suffix: string,
  role?: OrchestratorMcpTaskRole,
) =>
  Effect.gen(function* () {
    const worktree = yield* createAuthorWorktree(suffix);
    const head = yield* commitFile(
      worktree.worktreePath,
      "change.ts",
      "export const first = 1;\n",
      "first",
    );
    const task = yield* delegateVerifiedTask({ ...coord, ...worktree, suffix, role });
    return { ...worktree, ...task, head };
  });

const sendFollowup = (projectId: ProjectId, threadId: ThreadId, suffix: string) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.sendToThread({
      projectId,
      threadId,
      commandId: CommandId.make(`cmd:author-followup:${suffix}`),
      messageId: MessageId.make(`msg:author-followup:${suffix}`),
      text: "Update the implementation report.",
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "mcp",
    });
  });

const cancelAuthor = (
  coord: Effect.Success<ReturnType<typeof createCoordinator>>,
  taskId: NodeId,
) =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    yield* engine.dispatch({
      type: "subagent.stop",
      commandId: CommandId.make(`cmd:cancel:${taskId}`),
      threadId: coord.parentThreadId,
      runId: coord.parentRunId,
      subagentId: taskId,
    });
  });

const expectRetiredReview = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const review = yield* store.getThreadRecords(threadId, ["runs"]);
    expect(review.thread.archivedAt).not.toBeNull();
    expect(review.thread.worktreePath).toBeNull();
    expect(review.thread.branch).toBeNull();
    expect(review.runs.every((run) => ThreadManagement.isTerminalRunStatus(run.status))).toBe(true);
  });

describe("DelegatedTaskVerifier & Orchestrator verification hold", () => {
  it.effect.each(["head", "run"] as const)(
    "discards an approval when the author %s changes after the initial review check",
    (changed) =>
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const engine = yield* Orchestrator.OrchestratorV2;
        const coord = yield* createCoordinator();
        const author = yield* prepareAuthor(coord, "stale-approve");
        const reachedDecision = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let intercept = false;
        const pause = Effect.gen(function* () {
          intercept = false;
          yield* Deferred.succeed(reachedDecision, undefined);
          yield* Deferred.await(resume);
        });
        const { scope, verifier } = yield* startVerifierScoped.pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            resolveCommit: (input) =>
              git
                .resolveCommit(input)
                .pipe(
                  Effect.tap(() =>
                    intercept && changed === "head" && input.cwd === author.worktreePath
                      ? pause
                      : Effect.void,
                  ),
                ),
          }),
          Effect.provideService(Orchestrator.OrchestratorV2, {
            ...engine,
            dispatch: (command) =>
              Effect.suspend(() =>
                intercept &&
                changed === "run" &&
                command.type === "delegated_task.verification.update" &&
                command.verification.state === "passed"
                  ? pause.pipe(Effect.andThen(engine.dispatch(command)))
                  : engine.dispatch(command),
              ),
          }),
        );
        yield* completeChildTurn({ ...author, suffix: "first", report: "First report." });
        yield* verifier.drain;
        const first = (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification!;
        expect(first.verifierThreadId).toBeDefined();

        intercept = true;
        yield* completeReviewWithVerdict(
          first.verifierThreadId!,
          { verdict: "approve", findings: "" },
          "first",
        );
        yield* Deferred.await(reachedDecision);
        yield* sendFollowup(coord.projectId, author.childThreadId, "new-report");
        const expectedHead =
          changed === "head"
            ? yield* commitFile(
                author.worktreePath,
                "change.ts",
                "export const second = 2;\n",
                "second",
              )
            : author.head;
        yield* completeChildTurn({ ...author, suffix: "new-report", report: "Second report." });
        yield* Deferred.succeed(resume, undefined);
        yield* verifier.drain;

        const held = yield* readTaskRecord(coord.parentThreadId, author.taskId);
        expect(held.result).toBeNull();
        expect(held.verification?.state).toBe("pending");
        expect(held.verification?.reviewedSha).toBe(expectedHead);
        expect(held.verification?.authorLatestRunId).not.toBe(first.authorLatestRunId);
        expect(held.verification?.verifierThreadId).not.toBe(first.verifierThreadId);
        expect(yield* completionWakes(coord.parentThreadId)).toHaveLength(0);

        yield* completeReviewWithVerdict(
          held.verification!.verifierThreadId!,
          { verdict: "approve", findings: "" },
          "second",
        );
        yield* verifier.drain;
        expect((yield* readTaskRecord(coord.parentThreadId, author.taskId)).result).toBe(
          `Second report.\n\nVerifier: Approve at ${expectedHead}.`,
        );
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(makeVerifierTestLayer().layer)),
  );

  it.effect("launches a fresh review after the author returns from B to A", () =>
    Effect.gen(function* () {
      const { scope, verifier } = yield* startVerifierScoped;
      const coord = yield* createCoordinator();
      const author = yield* prepareAuthor(coord, "return-to-commit");
      yield* completeChildTurn({ ...author, suffix: "A1", report: "Initial A." });
      yield* verifier.drain;
      const first = (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification!;
      expect(first.reviewedSha).toBe(author.head);

      yield* sendFollowup(coord.projectId, author.childThreadId, "to-B");
      const otherHead = yield* commitFile(
        author.worktreePath,
        "other.ts",
        "export const b = 2;\n",
        "B",
      );
      yield* completeChildTurn({ ...author, suffix: "B", report: "Switched to B." });
      yield* verifier.drain;
      const second = (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification!;
      expect(second.reviewedSha).toBe(otherHead);

      yield* sendFollowup(coord.projectId, author.childThreadId, "to-A");
      yield* runGit(author.worktreePath, ["reset", "--hard", author.head]);
      yield* completeChildTurn({
        ...author,
        suffix: "A2",
        report: "Returned to A with updated evidence.",
      });
      yield* verifier.drain;
      const third = (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification!;
      expect(third.reviewedSha).toBe(author.head);
      expect(third.round).toBe(0);
      expect(
        new Set([first.verifierThreadId, second.verifierThreadId, third.verifierThreadId]).size,
      ).toBe(3);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const { messages } = yield* store.getThreadRecords(third.verifierThreadId!, ["messages"]);
      expect(messages[0]?.text).toContain("Returned to A with updated evidence.");
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(makeVerifierTestLayer().layer)),
  );

  it.effect("reviews the author result when its awaited background work leaves the roster", () =>
    Effect.gen(function* () {
      const { scope, verifier } = yield* startVerifierScoped;
      const coord = yield* createCoordinator();
      const author = yield* prepareAuthor(coord, "awaited-bg");
      yield* completeChildTurn({
        ...author,
        suffix: "awaited",
        report: "Waiting for build.",
        awaitBackground: true,
      });
      yield* verifier.drain;
      expect(
        (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification?.verifierThreadId,
      ).toBeUndefined();

      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const { providerThreads } = yield* store.getThreadRecords(author.childThreadId, [
        "providerThreads",
      ]);
      const now = yield* DateTime.now;
      yield* sink.write({
        commandId: CommandId.make("cmd:bg-finished"),
        events: [
          {
            id: EventId.make("ev:bg-finished"),
            type: "provider-thread.updated",
            threadId: author.childThreadId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...providerThreads[0]!, pendingBackgroundTasks: [], updatedAt: now },
          },
        ],
      });
      yield* verifier.drain;
      const reviewId = (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification
        ?.verifierThreadId;
      expect(reviewId).toBeDefined();
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(makeVerifierTestLayer().layer)),
  );

  it.effect(
    "stops and detaches a verifier if the task is cancelled between launch and recording",
    () =>
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const coord = yield* createCoordinator();
        const author = yield* prepareAuthor(coord, "cancel-during-record");
        let launched: ThreadId | undefined;
        const { scope, verifier } = yield* startVerifierScoped.pipe(
          Effect.provideService(Orchestrator.OrchestratorV2, {
            ...engine,
            dispatch: (command) =>
              Effect.gen(function* () {
                if (
                  command.type === "delegated_task.verification.update" &&
                  command.verification.verifierThreadId !== undefined &&
                  launched === undefined
                ) {
                  launched = command.verification.verifierThreadId;
                  yield* cancelAuthor(coord, author.taskId);
                }
                return yield* engine.dispatch(command);
              }),
          }),
        );
        yield* completeChildTurn({ ...author, suffix: "cancel", report: "Ready for review." });
        yield* verifier.drain;
        expect(launched).toBeDefined();
        expect((yield* readTaskRecord(coord.parentThreadId, author.taskId)).status).toBe(
          "cancelled",
        );
        yield* expectRetiredReview(launched!);
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(makeVerifierTestLayer().layer)),
  );

  it.effect("cleans up an outstanding reviewer when the server restarts after cancellation", () =>
    Effect.gen(function* () {
      const { scope, verifier } = yield* startVerifierScoped;
      const coord = yield* createCoordinator();
      const author = yield* prepareAuthor(coord, "cancel-before-restart");
      yield* completeChildTurn({ ...author, suffix: "cancel", report: "Ready for review." });
      yield* verifier.drain;
      const review = (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification!
        .verifierThreadId!;
      yield* Scope.close(scope, Exit.void);
      yield* cancelAuthor(coord, author.taskId);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      expect((yield* store.findThread(review))?.archivedAt).toBeNull();
      expect((yield* readTaskRecord(coord.parentThreadId, author.taskId)).status).toBe("cancelled");

      const restarted = yield* startVerifierScoped;
      yield* expectRetiredReview(review);
      yield* Scope.close(restarted.scope, Exit.void);
    }).pipe(Effect.provide(makeVerifierTestLayer().layer)),
  );

  it.effect("enforces the review deadline while the author is running another turn", () =>
    Effect.gen(function* () {
      const { scope, verifier } = yield* startVerifierScoped;
      const coord = yield* createCoordinator();
      const author = yield* prepareAuthor(coord, "timeout-active-author");
      yield* completeChildTurn({ ...author, suffix: "first", report: "Ready for review." });
      yield* verifier.drain;
      const review = (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification!
        .verifierThreadId!;
      yield* TestClock.adjust("14 minutes");
      yield* sendFollowup(coord.projectId, author.childThreadId, "keep-working");
      yield* verifier.drain;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      expect((yield* store.findThread(review))?.archivedAt).toBeNull();

      yield* TestClock.adjust("1 minute");
      yield* verifier.drain;
      yield* expectRetiredReview(review);
      const held = yield* readTaskRecord(coord.parentThreadId, author.taskId);
      expect(held.verification?.state).toBe("pending");
      expect(held.result).toBeNull();
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(makeVerifierTestLayer().layer)),
  );

  it.effect("reconciles an author that finished with Dispatch off when it is re-enabled", () =>
    Effect.gen(function* () {
      const { scope, verifier } = yield* startVerifierScoped;
      const settings = yield* ServerSettings.ServerSettingsService;
      const coord = yield* createCoordinator();
      const author = yield* prepareAuthor(coord, "reenable-verifier");
      yield* settings.updateSettings({ dispatchEnabled: false });
      yield* completeChildTurn({ ...author, suffix: "first", report: "Ready for review." });
      yield* verifier.drain;
      expect(
        (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification?.verifierThreadId,
      ).toBeUndefined();

      yield* settings.updateSettings({ dispatchEnabled: true });
      yield* verifier.drain;
      expect(
        (yield* readTaskRecord(coord.parentThreadId, author.taskId)).verification?.verifierThreadId,
      ).toBeDefined();
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(makeVerifierTestLayer().layer)),
  );

  it.effect.each(["fifo", "projection-error"] as const)(
    "hands off one slot in FIFO order (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const coord = yield* createCoordinator();
        const first = yield* prepareAuthor(coord, "fifo-first");
        const second = yield* prepareAuthor(coord, "fifo-second");
        const head = yield* prepareAuthor(coord, "fifo-head");
        const tail = yield* prepareAuthor(coord, "fifo-tail");
        const enteredHead = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let pause = false;
        let failRead = false;
        let injectedFailure = false;

        const { scope, verifier } = yield* startVerifierScoped.pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, {
            ...git,
            resolveCommit: (input) =>
              git.resolveCommit(input).pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    if (!pause || input.cwd !== head.worktreePath) return;
                    pause = false;
                    yield* Deferred.succeed(enteredHead, undefined);
                    yield* Deferred.await(resume);
                  }),
                ),
              ),
          }),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, {
            ...store,
            getThreadRecords: (threadId, fields, filter) =>
              Effect.suspend(() => {
                if (
                  failRead &&
                  threadId === head.childThreadId &&
                  fields.some((field) => field === "turnItems")
                ) {
                  failRead = false;
                  injectedFailure = true;
                  return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
                }
                return store.getThreadRecords(threadId, fields, filter);
              }),
          }),
        );

        for (const author of [first, second, head, tail]) {
          yield* completeChildTurn({ ...author, suffix: "work", report: "Ready for review." });
          yield* verifier.drain;
        }
        expect([...verifier.queuedTaskIds()]).toEqual([head.taskId, tail.taskId]);
        const firstReview = (yield* readTaskRecord(coord.parentThreadId, first.taskId))
          .verification!.verifierThreadId!;
        pause = true;
        failRead = scenario === "projection-error";
        yield* completeReviewWithVerdict(
          firstReview,
          { verdict: "approve", findings: "" },
          "release",
        );
        yield* Deferred.await(enteredHead);
        const tailWasQueued = verifier.queuedTaskIds().has(tail.taskId);
        yield* Deferred.succeed(resume, undefined);
        yield* verifier.drain;

        const headRecord = yield* readTaskRecord(coord.parentThreadId, head.taskId);
        const tailRecord = yield* readTaskRecord(coord.parentThreadId, tail.taskId);
        if (scenario === "fifo") {
          expect(tailWasQueued).toBe(true);
          expect(headRecord.verification?.verifierThreadId).toBeDefined();
          expect(tailRecord.verification?.verifierThreadId).toBeUndefined();
        } else {
          expect(injectedFailure).toBe(true);
          expect(headRecord.verification?.verifierThreadId).toBeUndefined();
          expect(tailRecord.verification?.verifierThreadId).toBeDefined();
        }
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(makeVerifierTestLayer().layer)),
  );

  it.effect("uses the routine Review model when the complex provider is unavailable", () =>
    Effect.gen(function* () {
      const { scope, verifier } = yield* startVerifierScoped;
      const coord = yield* createCoordinator();
      const author = yield* prepareAuthor(coord, "routine-review-fallback");
      yield* completeChildTurn({ ...author, suffix: "first", report: "Ready for review." });
      yield* verifier.drain;
      const task = yield* readTaskRecord(coord.parentThreadId, author.taskId);
      expect(task.verification?.state).toBe("pending");
      expect(task.verification?.verifierThreadId).toBeDefined();
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const { runs } = yield* store.getThreadRecords(task.verification!.verifierThreadId!, [
        "runs",
      ]);
      expect(runs[0]?.modelSelection).toEqual(authorModelSelection);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(makeVerifierTestLayer({ unavailableComplexReviewer: true }).layer)),
  );

  it.effect.each([{ role: "scientific" }, { role: "implementation" }] as const)(
    "reviews $role work on the reviewer's complex model",
    ({ role }) =>
      Effect.gen(function* () {
        const { scope, verifier } = yield* startVerifierScoped;
        const coord = yield* createCoordinator();
        const author = yield* prepareAuthor(coord, "reviewer-role", role);
        yield* completeChildTurn({ ...author, suffix: "first", report: "Ready for review." });
        yield* verifier.drain;
        const task = yield* readTaskRecord(coord.parentThreadId, author.taskId);
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const { runs } = yield* store.getThreadRecords(task.verification!.verifierThreadId!, [
          "runs",
        ]);
        expect(runs[0]?.modelSelection).toEqual({ instanceId, model: reviewModel });
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(makeVerifierTestLayer().layer)),
  );

  it.effect(
    "holds completed verified tasks without waking parent, settles failed tasks immediately, appends verification notes on settle, and clears verification on follow-up tasks",
    () => {
      const harness = makeVerifierTestLayer();
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const coord = yield* createCoordinator();
        const wt1 = yield* createAuthorWorktree("hold-pass");
        const wt2 = yield* createAuthorWorktree("hold-fail");

        // 1. Completed verified task stays held (running, result === null, no parent wake, no subagent_result transfer).
        const held = yield* delegateVerifiedTask({
          ...coord,
          suffix: "held",
          worktreePath: wt1.worktreePath,
          branch: wt1.branch,
          baseSha: wt1.baseSha,
        });
        yield* completeChildTurn({
          childThreadId: held.childThreadId,
          suffix: "1",
          report: "Implemented clean fix.",
        });

        const heldRecord = yield* readTaskRecord(coord.parentThreadId, held.taskId);
        expect(heldRecord.status).toBe("running");
        expect(heldRecord.result).toBeNull();
        expect(heldRecord.verification?.state).toBe("pending");
        expect(yield* completionWakes(coord.parentThreadId)).toHaveLength(0);
        const transfersWhileHeld = (yield* projections.getThreadProjection(
          coord.parentThreadId,
        )).contextTransfers.filter((t) => t.sourceThreadId === held.childThreadId);
        expect(transfersWhileHeld).toHaveLength(0);

        // 2. Failed child settles immediately without waiting for verifier.
        const failed = yield* delegateVerifiedTask({
          ...coord,
          suffix: "failed",
          worktreePath: wt2.worktreePath,
          branch: wt2.branch,
          baseSha: wt2.baseSha,
        });
        yield* coord.finishParentRun("initial");
        yield* completeChildTurn({
          childThreadId: failed.childThreadId,
          suffix: "fail",
          report: "Crashed.",
          status: "failed",
        });
        yield* Effect.yieldNow;
        const failedRecord = yield* readTaskRecord(coord.parentThreadId, failed.taskId);
        expect(failedRecord.status).toBe("failed");
        expect(failedRecord.result).not.toBeNull();

        // Finish parent's wake from failed task before settling `held`.
        const wakesAfterFail = yield* completionWakes(coord.parentThreadId);
        expect(wakesAfterFail).toHaveLength(1);
        yield* coord.finishParentRun("after-fail");

        // 3. Updating verification to `passed` with a note and recovering settles with note on subagent and turn item.
        yield* orchestrator.dispatch({
          type: "delegated_task.verification.update",
          commandId: CommandId.make("cmd:verify-pass"),
          parentThreadId: coord.parentThreadId,
          taskId: held.taskId,
          verification: {
            state: "passed",
            round: 0,
            baseSha: wt1.baseSha,
            note: "Verifier: Approve at deadbeef.",
          },
        });
        yield* orchestrator.recoverDelegatedTask(held.childThreadId);
        yield* Effect.yieldNow;

        const settledRecord = yield* readTaskRecord(coord.parentThreadId, held.taskId);
        expect(settledRecord.status).toBe("completed");
        expect(settledRecord.result).toBe(
          "Implemented clean fix.\n\nVerifier: Approve at deadbeef.",
        );
        const parentItems = (yield* projections.getThreadProjection(coord.parentThreadId))
          .turnItems;
        const subagentItem = parentItems.find(
          (item) => item.type === "subagent" && item.subagentId === held.taskId,
        );
        expect(subagentItem?.type === "subagent" ? subagentItem.result : null).toBe(
          "Implemented clean fix.\n\nVerifier: Approve at deadbeef.",
        );
        expect(yield* completionWakes(coord.parentThreadId)).toHaveLength(2);

        // 4. Follow-up after settle creates a follow-up subagent without verification, settling immediately.
        yield* threads.sendToThread({
          projectId: coord.projectId,
          commandId: CommandId.make("cmd:followup"),
          threadId: held.childThreadId,
          messageId: MessageId.make("msg:followup"),
          text: "Answer a quick follow-up question",
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const allSubagents = (yield* projections.getThreadRecords(coord.parentThreadId, [
          "subagents",
        ])).subagents;
        const followupSubagent = allSubagents.find(
          (s) => s.childThreadId === held.childThreadId && s.id !== held.taskId,
        );
        expect(followupSubagent).toBeDefined();
        expect(followupSubagent?.verification).toBeUndefined();
        yield* completeChildTurn({
          childThreadId: held.childThreadId,
          suffix: "followup",
          report: "Follow-up answer.",
        });
        const settledFollowup = yield* readTaskRecord(coord.parentThreadId, followupSubagent!.id);
        expect(settledFollowup.status).toBe("completed");
        expect(settledFollowup.result).toBe("Follow-up answer.");
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "skips review when nothing committed, patch exceeds 120,000 chars, or Review role model is missing",
    () => {
      const harness = makeVerifierTestLayer();
      const noModelHarness = makeVerifierTestLayer({ hasReviewRoleModel: false });
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const { scope, verifier } = yield* startVerifierScoped;
          const coord = yield* createCoordinator();

          // 1. HEAD === baseSha -> passed ("Verifier: skipped, nothing committed.")
          const wtUnchanged = yield* createAuthorWorktree("skip-unchanged");
          const unchanged = yield* delegateVerifiedTask({
            ...coord,
            suffix: "unchanged",
            worktreePath: wtUnchanged.worktreePath,
            branch: wtUnchanged.branch,
            baseSha: wtUnchanged.baseSha,
          });
          yield* completeChildTurn({
            childThreadId: unchanged.childThreadId,
            suffix: "1",
            report: "Checked state, no changes needed.",
          });
          yield* verifier.drain;
          const unchangedRecord = yield* readTaskRecord(coord.parentThreadId, unchanged.taskId);
          expect(unchangedRecord.status).toBe("completed");
          expect(unchangedRecord.verification?.state).toBe("passed");
          expect(unchangedRecord.result).toContain("Verifier: skipped, nothing committed.");

          // 2. Patch > 120,000 chars -> escalated ("Verifier: skipped, patch too large.")
          const wtLarge = yield* createAuthorWorktree("skip-large");
          yield* commitFile(wtLarge.worktreePath, "big.txt", "x".repeat(125_000), "huge patch");
          const large = yield* delegateVerifiedTask({
            ...coord,
            suffix: "large",
            worktreePath: wtLarge.worktreePath,
            branch: wtLarge.branch,
            baseSha: wtLarge.baseSha,
          });
          yield* completeChildTurn({
            childThreadId: large.childThreadId,
            suffix: "1",
            report: "Added big file.",
          });
          yield* verifier.drain;
          const largeRecord = yield* readTaskRecord(coord.parentThreadId, large.taskId);
          expect(largeRecord.status).toBe("completed");
          expect(largeRecord.verification?.state).toBe("escalated");
          expect(largeRecord.result).toContain("Verifier: skipped, patch too large.");

          yield* Scope.close(scope, Exit.void);
        }).pipe(Effect.provide(harness.layer));

        // 3. Missing Review role model -> escalated ("Verifier: skipped, no Review role model.")
        yield* Effect.gen(function* () {
          const { scope, verifier } = yield* startVerifierScoped;
          const coord = yield* createCoordinator();
          const wtNoModel = yield* createAuthorWorktree("skip-no-model");
          yield* commitFile(wtNoModel.worktreePath, "fix.ts", "export const ok = 1;\n", "fix");
          const task = yield* delegateVerifiedTask({
            ...coord,
            suffix: "nomodel",
            worktreePath: wtNoModel.worktreePath,
            branch: wtNoModel.branch,
            baseSha: wtNoModel.baseSha,
          });
          yield* completeChildTurn({
            childThreadId: task.childThreadId,
            suffix: "1",
            report: "Fixed it.",
          });
          yield* verifier.drain;
          const record = yield* readTaskRecord(coord.parentThreadId, task.taskId);
          expect(record.status).toBe("completed");
          expect(record.verification?.state).toBe("escalated");
          expect(record.result).toContain("Verifier: skipped, no Review role model.");
          yield* Scope.close(scope, Exit.void);
        }).pipe(Effect.provide(noModelHarness.layer));
      });
    },
  );

  it.effect(
    "handles approve, revise-then-approve (single wake with revised report), 3x revise cap (2 author rounds), and block (0 author rounds)",
    () => {
      const harness = makeVerifierTestLayer();
      return Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { scope, verifier } = yield* startVerifierScoped;
        const coord = yield* createCoordinator();

        // Case A: Approve on round 0 (verifies complex review model, approval-required, no setup/branch rename, review archived).
        const wtApprove = yield* createAuthorWorktree("approve");
        const approveSha = yield* commitFile(
          wtApprove.worktreePath,
          "a.ts",
          "export const a = 1;\n",
          "feat a",
        );
        const approveTask = yield* delegateVerifiedTask({
          ...coord,
          suffix: "approve",
          worktreePath: wtApprove.worktreePath,
          branch: wtApprove.branch,
          baseSha: wtApprove.baseSha,
        });
        const wtRevisePass = yield* createAuthorWorktree("revise-pass");
        yield* commitFile(wtRevisePass.worktreePath, "b.ts", "export const b = 1;\n", "draft b");
        const revisePassTask = yield* delegateVerifiedTask({
          ...coord,
          suffix: "revise-pass",
          worktreePath: wtRevisePass.worktreePath,
          branch: wtRevisePass.branch,
          baseSha: wtRevisePass.baseSha,
        });
        const wtCap = yield* createAuthorWorktree("revise-cap");
        yield* commitFile(wtCap.worktreePath, "c.ts", "export const c = 0;\n", "c0");
        const capTask = yield* delegateVerifiedTask({
          ...coord,
          suffix: "cap",
          worktreePath: wtCap.worktreePath,
          branch: wtCap.branch,
          baseSha: wtCap.baseSha,
        });
        const wtBlock = yield* createAuthorWorktree("block");
        yield* commitFile(wtBlock.worktreePath, "d.ts", "export const d = 1;\n", "d0");
        const blockTask = yield* delegateVerifiedTask({
          ...coord,
          suffix: "block",
          worktreePath: wtBlock.worktreePath,
          branch: wtBlock.branch,
          baseSha: wtBlock.baseSha,
        });
        yield* coord.finishParentRun("initial");
        yield* verifier.drain;

        yield* completeChildTurn({
          childThreadId: approveTask.childThreadId,
          suffix: "r0",
          report: "Initial author report A.",
        });
        yield* verifier.drain;

        const inReview = yield* readTaskRecord(coord.parentThreadId, approveTask.taskId);
        expect(inReview.verification?.verifierThreadId).toBeDefined();
        const reviewThreadIdA = inReview.verification!.verifierThreadId!;
        const reviewProjA = yield* projections.getThreadProjection(reviewThreadIdA);
        expect(reviewProjA.thread.runtimeMode).toBe("approval-required");
        expect(reviewProjA.thread.modelSelection.model).toBe(reviewModel);
        expect(reviewProjA.thread.worktreePath).toBe(wtApprove.worktreePath);
        expect(harness.runSetup).not.toHaveBeenCalled();
        expect(harness.renameBranch).not.toHaveBeenCalled();

        yield* completeReviewWithVerdict(
          reviewThreadIdA,
          { verdict: "approve", findings: "Looks clean." },
          "v0",
        );
        yield* verifier.drain;

        const approvedRecord = yield* readTaskRecord(coord.parentThreadId, approveTask.taskId);
        expect(approvedRecord.status).toBe("completed");
        expect(approvedRecord.verification?.state).toBe("passed");
        expect(approvedRecord.result).toBe(
          `Initial author report A.\n\nVerifier: Approve at ${approveSha}.`,
        );
        expect((yield* projections.findThread(reviewThreadIdA))?.archivedAt).not.toBeNull();
        expect(yield* completionWakes(coord.parentThreadId)).toHaveLength(1);
        yield* coord.finishParentRun("after-approve");

        // Case B: Revise -> author fixes -> Approve => still only ONE wake for task B, carrying SECOND report.
        yield* completeChildTurn({
          childThreadId: revisePassTask.childThreadId,
          suffix: "r0",
          report: "First draft report B (incomplete).",
        });
        yield* verifier.drain;

        const reviewB1 = (yield* readTaskRecord(coord.parentThreadId, revisePassTask.taskId))
          .verification!.verifierThreadId!;
        yield* completeReviewWithVerdict(
          reviewB1,
          { verdict: "revise", findings: "Handle null input in b.ts." },
          "v1",
        );
        yield* verifier.drain;

        // Coordinator has NOT been woken for revisePassTask yet (total wakes still 1 from Case A).
        expect(yield* completionWakes(coord.parentThreadId)).toHaveLength(1);
        const afterRevise1 = yield* readTaskRecord(coord.parentThreadId, revisePassTask.taskId);
        expect(afterRevise1.verification?.round).toBe(1);
        expect(afterRevise1.verification?.verifierThreadId).toBeUndefined();
        const childBMessages = (yield* projections.getThreadProjection(
          revisePassTask.childThreadId,
        )).messages.filter((m) => m.role === "user");
        expect(childBMessages.at(-1)?.text).toContain("Handle null input in b.ts.");

        const fixedShaB = yield* commitFile(
          wtRevisePass.worktreePath,
          "b.ts",
          "export const b = (x: number | null) => x ?? 0;\n",
          "fix null input",
        );
        yield* completeChildTurn({
          childThreadId: revisePassTask.childThreadId,
          suffix: "r1",
          report: "Revised final report B (null handled).",
        });
        yield* verifier.drain;

        const reviewB2 = (yield* readTaskRecord(coord.parentThreadId, revisePassTask.taskId))
          .verification!.verifierThreadId!;
        yield* completeReviewWithVerdict(
          reviewB2,
          { verdict: "approve", findings: "Null input fixed." },
          "v2",
        );
        yield* verifier.drain;

        const revisePassed = yield* readTaskRecord(coord.parentThreadId, revisePassTask.taskId);
        expect(revisePassed.status).toBe("completed");
        expect(revisePassed.result).toBe(
          `Revised final report B (null handled).\n\nVerifier: Approve at ${fixedShaB}.`,
        );
        expect(yield* completionWakes(coord.parentThreadId)).toHaveLength(2);
        yield* coord.finishParentRun("after-revise-pass");

        // Case C: Revise 3 times -> exactly 2 author fix rounds, then escalate with findings.
        yield* completeChildTurn({
          childThreadId: capTask.childThreadId,
          suffix: "r0",
          report: "Attempt 0.",
        });
        yield* verifier.drain;

        for (const round of [1, 2] as const) {
          const revId = (yield* readTaskRecord(coord.parentThreadId, capTask.taskId)).verification!
            .verifierThreadId!;
          yield* completeReviewWithVerdict(
            revId,
            { verdict: "revise", findings: `Defect round ${round}` },
            `cap-${round}`,
          );
          yield* verifier.drain;
          yield* commitFile(
            wtCap.worktreePath,
            "c.ts",
            `export const c = ${round};\n`,
            `c${round}`,
          );
          yield* completeChildTurn({
            childThreadId: capTask.childThreadId,
            suffix: `r${round}`,
            report: `Attempt ${round}.`,
          });
          yield* verifier.drain;
        }

        const rev3 = (yield* readTaskRecord(coord.parentThreadId, capTask.taskId)).verification!
          .verifierThreadId!;
        yield* completeReviewWithVerdict(
          rev3,
          { verdict: "revise", findings: "Still broken in edge case Z." },
          "cap-3",
        );
        yield* verifier.drain;

        const capRecord = yield* readTaskRecord(coord.parentThreadId, capTask.taskId);
        expect(capRecord.status).toBe("completed");
        expect(capRecord.verification?.state).toBe("escalated");
        expect(capRecord.verification?.round).toBe(2);
        expect(capRecord.result).toBe(
          "Attempt 2.\n\nVerifier: Revise still open after 2 fix rounds.\nStill broken in edge case Z.",
        );
        const childCapUserMessages = (yield* projections.getThreadProjection(
          capTask.childThreadId,
        )).messages.filter((m) => m.role === "user");
        // Initial task prompt + exactly 2 fix rounds = 3 user messages total.
        expect(childCapUserMessages).toHaveLength(3);
        yield* coord.finishParentRun("after-cap");

        // Case D: Block -> 0 author fix rounds, immediate escalation with findings.
        yield* completeChildTurn({
          childThreadId: blockTask.childThreadId,
          suffix: "r0",
          report: "Blocked implementation.",
        });
        yield* verifier.drain;
        const revBlock = (yield* readTaskRecord(coord.parentThreadId, blockTask.taskId))
          .verification!.verifierThreadId!;
        yield* completeReviewWithVerdict(
          revBlock,
          { verdict: "block", findings: "Missing required upstream schema." },
          "block-0",
        );
        yield* verifier.drain;

        const blockRecord = yield* readTaskRecord(coord.parentThreadId, blockTask.taskId);
        expect(blockRecord.status).toBe("completed");
        expect(blockRecord.verification?.state).toBe("escalated");
        expect(blockRecord.verification?.round).toBe(0);
        expect(blockRecord.result).toContain("Verifier: Block.\nMissing required upstream schema.");
        const childBlockUserMessages = (yield* projections.getThreadProjection(
          blockTask.childThreadId,
        )).messages.filter((m) => m.role === "user");
        expect(childBlockUserMessages).toHaveLength(1);

        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "stops, archives, and escalates when a review run fails, times out at 15m, or requests approval",
    () => {
      const harness = makeVerifierTestLayer();
      return Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const { scope, verifier } = yield* startVerifierScoped;
        const coord = yield* createCoordinator();

        // 1. Review fails -> archived + escalated.
        const wtFail = yield* createAuthorWorktree("rev-fail");
        yield* commitFile(wtFail.worktreePath, "f.ts", "export const f = 1;\n", "f");
        const failTask = yield* delegateVerifiedTask({
          ...coord,
          suffix: "rev-fail",
          worktreePath: wtFail.worktreePath,
          branch: wtFail.branch,
          baseSha: wtFail.baseSha,
        });
        yield* completeChildTurn({
          childThreadId: failTask.childThreadId,
          suffix: "r0",
          report: "Report F.",
        });
        yield* verifier.drain;
        const revFailId = (yield* readTaskRecord(coord.parentThreadId, failTask.taskId))
          .verification!.verifierThreadId!;
        const revFailRun = (yield* projections.getThreadRecords(revFailId, ["runs"])).runs[0]!;
        const now1 = yield* DateTime.now;
        yield* eventSink.write({
          commandId: CommandId.make("cmd:rev-fail"),
          events: [
            {
              id: EventId.make("ev:rev-fail"),
              type: "run.updated",
              threadId: revFailId,
              runId: revFailRun.id,
              providerInstanceId: instanceId,
              occurredAt: now1,
              payload: { ...revFailRun, status: "failed", startedAt: now1, completedAt: now1 },
            },
          ],
        });
        yield* verifier.drain;
        const failSettled = yield* readTaskRecord(coord.parentThreadId, failTask.taskId);
        expect(failSettled.status).toBe("completed");
        expect(failSettled.verification?.state).toBe("escalated");
        expect(failSettled.result).toContain("Verifier did not return a verdict.");
        expect((yield* projections.findThread(revFailId))?.archivedAt).not.toBeNull();

        // 2. Review asks for approval -> stopped, archived, escalated immediately.
        const wtApproval = yield* createAuthorWorktree("rev-approval");
        yield* commitFile(wtApproval.worktreePath, "ap.ts", "export const ap = 1;\n", "ap");
        const approvalTask = yield* delegateVerifiedTask({
          ...coord,
          suffix: "rev-approval",
          worktreePath: wtApproval.worktreePath,
          branch: wtApproval.branch,
          baseSha: wtApproval.baseSha,
        });
        yield* completeChildTurn({
          childThreadId: approvalTask.childThreadId,
          suffix: "r0",
          report: "Report AP.",
        });
        yield* verifier.drain;
        const revApprovalId = (yield* readTaskRecord(coord.parentThreadId, approvalTask.taskId))
          .verification!.verifierThreadId!;
        const revApprovalRun = (yield* projections.getThreadRecords(revApprovalId, ["runs"]))
          .runs[0]!;
        const now2 = yield* DateTime.now;
        yield* eventSink.write({
          commandId: CommandId.make("cmd:rev-approval-req"),
          events: [
            {
              id: EventId.make("ev:rev-approval-running"),
              type: "run.updated",
              threadId: revApprovalId,
              runId: revApprovalRun.id,
              providerInstanceId: instanceId,
              occurredAt: now2,
              payload: { ...revApprovalRun, status: "running", startedAt: now2 },
            },
            {
              id: EventId.make("ev:rev-approval-req"),
              type: "runtime-request.updated",
              threadId: revApprovalId,
              runId: revApprovalRun.id,
              occurredAt: now2,
              payload: {
                id: RuntimeRequestId.make("req:verifier-approval"),
                nodeId: revApprovalRun.rootNodeId!,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "command",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: ProviderSessionId.make("sess:verifier"),
                },
                createdAt: now2,
                resolvedAt: null,
              },
            } satisfies OrchestrationV2DomainEvent,
          ],
        });
        yield* verifier.drain;
        const approvalSettled = yield* readTaskRecord(coord.parentThreadId, approvalTask.taskId);
        expect(approvalSettled.status).toBe("completed");
        expect(approvalSettled.verification?.state).toBe("escalated");
        expect(approvalSettled.result).toContain("Verifier did not return a verdict.");
        expect((yield* projections.findThread(revApprovalId))?.archivedAt).not.toBeNull();

        // 3. Review hangs for 15 minutes -> stopped, archived, escalated via TestClock.
        const wtTimeout = yield* createAuthorWorktree("rev-timeout");
        yield* commitFile(wtTimeout.worktreePath, "to.ts", "export const to = 1;\n", "to");
        const timeoutTask = yield* delegateVerifiedTask({
          ...coord,
          suffix: "rev-timeout",
          worktreePath: wtTimeout.worktreePath,
          branch: wtTimeout.branch,
          baseSha: wtTimeout.baseSha,
        });
        yield* completeChildTurn({
          childThreadId: timeoutTask.childThreadId,
          suffix: "r0",
          report: "Report TO.",
        });
        yield* verifier.drain;
        const revTimeoutId = (yield* readTaskRecord(coord.parentThreadId, timeoutTask.taskId))
          .verification!.verifierThreadId!;

        yield* TestClock.adjust("14 minutes");
        yield* verifier.drain;
        expect((yield* readTaskRecord(coord.parentThreadId, timeoutTask.taskId)).status).toBe(
          "running",
        );

        yield* TestClock.adjust("1 minute");
        yield* verifier.drain;
        const timeoutSettled = yield* readTaskRecord(coord.parentThreadId, timeoutTask.taskId);
        expect(timeoutSettled.status).toBe("completed");
        expect(timeoutSettled.verification?.state).toBe("escalated");
        expect(timeoutSettled.result).toContain("Verifier did not return a verdict.");
        expect((yield* projections.findThread(revTimeoutId))?.archivedAt).not.toBeNull();

        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "caps concurrent reviews at 2 with FIFO queueing (counted as live by stalledTasks) and frees slots on completion",
    () => {
      const harness = makeVerifierTestLayer();
      return Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { scope, verifier } = yield* startVerifierScoped;
        const coord = yield* createCoordinator();

        const tasks: Array<{ readonly taskId: NodeId; readonly childThreadId: ThreadId }> = [];
        for (const idx of [1, 2, 3] as const) {
          const wt = yield* createAuthorWorktree(`cap-${idx}`);
          yield* commitFile(wt.worktreePath, `f${idx}.ts`, `export const v = ${idx};\n`, `c${idx}`);
          const t = yield* delegateVerifiedTask({
            ...coord,
            suffix: `c${idx}`,
            worktreePath: wt.worktreePath,
            branch: wt.branch,
            baseSha: wt.baseSha,
          });
          yield* completeChildTurn({
            childThreadId: t.childThreadId,
            suffix: "r0",
            report: `Report ${idx}`,
          });
          tasks.push(t);
        }
        yield* coord.finishParentRun("after-delegations");
        yield* verifier.drain;

        const r1 = yield* readTaskRecord(coord.parentThreadId, tasks[0]!.taskId);
        const r2 = yield* readTaskRecord(coord.parentThreadId, tasks[1]!.taskId);
        const r3 = yield* readTaskRecord(coord.parentThreadId, tasks[2]!.taskId);

        expect(r1.verification?.verifierThreadId).toBeDefined();
        expect(r2.verification?.verifierThreadId).toBeDefined();
        expect(r3.verification?.verifierThreadId).toBeUndefined();
        expect(verifier.queuedTaskIds().has(tasks[2]!.taskId)).toBe(true);

        // Monitor predicate treats queued verifier tasks as live even after 20 minutes!
        const parentNode = yield* projections.getThreadRecords(coord.parentThreadId, [
          "runs",
          "subagents",
        ]);
        const threadNodes = new Map();
        for (const id of [
          tasks[0]!.childThreadId,
          tasks[1]!.childThreadId,
          tasks[2]!.childThreadId,
          r1.verification!.verifierThreadId!,
          r2.verification!.verifierThreadId!,
        ]) {
          threadNodes.set(
            id,
            yield* projections.getThreadRecords(id, [
              "runs",
              "subagents",
              "runtimeRequests",
              "providerThreads",
            ]),
          );
        }
        expect(
          stalledTasks(
            parentNode,
            {
              threads: threadNodes,
              lastEventAt: new Map(),
              defaultLastEventAt: 0,
              queuedVerifierTaskIds: verifier.queuedTaskIds(),
            },
            20 * 60_000,
          ),
        ).toEqual([]);

        // Completing review 1 frees a slot and launches review 3!
        yield* completeReviewWithVerdict(
          r1.verification!.verifierThreadId!,
          { verdict: "approve", findings: "ok 1" },
          "done1",
        );
        yield* verifier.drain;

        const r3After = yield* readTaskRecord(coord.parentThreadId, tasks[2]!.taskId);
        expect(r3After.verification?.verifierThreadId).toBeDefined();
        expect(verifier.queuedTaskIds().size).toBe(0);

        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "handles task_cancel mid-review without deleting the author worktree (even under StorageCleanup), discards stale reviews on coordinator send without using a round, and deduplicates across restart",
    () => {
      const harness = makeVerifierTestLayer();
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { scope: scope1, verifier: verifier1 } = yield* startVerifierScoped;
        const coord = yield* createCoordinator();

        // 1. task_cancel mid-review stops & archives review, frees slot, marks task cancelled, and preserves author worktree!
        const wtCancel = yield* createAuthorWorktree("cancel-safe");
        yield* commitFile(
          wtCancel.worktreePath,
          "keep.ts",
          "export const precious = true;\n",
          "author work",
        );
        const cancelTask = yield* delegateVerifiedTask({
          ...coord,
          suffix: "cancel",
          worktreePath: wtCancel.worktreePath,
          branch: wtCancel.branch,
          baseSha: wtCancel.baseSha,
        });
        yield* completeChildTurn({
          childThreadId: cancelTask.childThreadId,
          suffix: "r0",
          report: "Work ready.",
        });
        yield* verifier1.drain;

        const reviewCancelId = (yield* readTaskRecord(coord.parentThreadId, cancelTask.taskId))
          .verification!.verifierThreadId!;
        expect(reviewCancelId).toBeDefined();

        // Simulate `task_cancel` on the held task whose child turn already ended (orphan stop path).
        yield* orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("cmd:cancel-held-task"),
          threadId: coord.parentThreadId,
          runId: coord.parentRunId,
          subagentId: cancelTask.taskId,
        });
        yield* verifier1.drain;

        const cancelledRecord = yield* readTaskRecord(coord.parentThreadId, cancelTask.taskId);
        expect(cancelledRecord.status).toBe("cancelled");
        const archivedCancelReview = yield* projections.findThread(reviewCancelId);
        expect(archivedCancelReview?.archivedAt).not.toBeNull();
        expect(archivedCancelReview?.worktreePath).toBeNull();
        expect(harness.removeWorktree).not.toHaveBeenCalled();
        expect(yield* fs.exists(path.join(wtCancel.worktreePath, "keep.ts"))).toBe(true);

        // Prove real StorageCleanup.runNow ALSO preserves the author's shared worktree on disk!
        const cleanupScope = yield* Scope.make();
        const aggressiveCleanupSettings: ServerSettingsType = {
          ...DEFAULT_SERVER_SETTINGS,
          storageCleanup: {
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeAfterDays: 1,
            worktreeSettledAfterDays: 1,
            worktreeUnchanged: true,
          },
        };
        yield* TestClock.adjust("2 minutes");
        const cleanupCtx = yield* Layer.buildWithScope(
          StorageCleanup.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(GitManager.GitManager)({
                  invalidateStatus: () => Effect.void,
                  branchPullRequest: () => Effect.succeed(null),
                }),
                PendingSettleScripts.layer,
                ServerSettings.layerTest(aggressiveCleanupSettings),
                Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                  isLive: () => Effect.succeed(false),
                }),
              ),
            ),
          ),
          cleanupScope,
        );
        const cleanupService = Context.get(cleanupCtx, StorageCleanup.StorageCleanup);
        yield* cleanupService.runNow;
        yield* Scope.close(cleanupScope, Exit.void);
        expect(yield* fs.exists(path.join(wtCancel.worktreePath, "keep.ts"))).toBe(true);

        // 2. Coordinator sends message to held child mid-review (advancing HEAD) -> stale verdict discarded, round stays 0!
        const wtSteer = yield* createAuthorWorktree("coord-steer");
        yield* commitFile(wtSteer.worktreePath, "s.ts", "export const s = 1;\n", "s1");
        const steerTask = yield* delegateVerifiedTask({
          ...coord,
          suffix: "steer",
          worktreePath: wtSteer.worktreePath,
          branch: wtSteer.branch,
          baseSha: wtSteer.baseSha,
        });
        yield* completeChildTurn({
          childThreadId: steerTask.childThreadId,
          suffix: "r0",
          report: "First steer report.",
        });
        yield* verifier1.drain;
        const staleReviewId = (yield* readTaskRecord(coord.parentThreadId, steerTask.taskId))
          .verification!.verifierThreadId!;

        // Coordinator sends a follow-up while task is still held!
        yield* threads.sendToThread({
          projectId: coord.projectId,
          commandId: CommandId.make("cmd:coord-mid-review"),
          threadId: steerTask.childThreadId,
          messageId: MessageId.make("msg:coord-mid-review"),
          text: "Also export s2 please.",
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        });
        // Stale review finishes with `revise` while author works on new commit.
        yield* completeReviewWithVerdict(
          staleReviewId,
          { verdict: "revise", findings: "Stale finding for s1" },
          "stale",
        );
        yield* verifier1.drain;

        const newHeadSha = yield* commitFile(
          wtSteer.worktreePath,
          "s.ts",
          "export const s = 1;\nexport const s2 = 2;\n",
          "s2",
        );
        yield* completeChildTurn({
          childThreadId: steerTask.childThreadId,
          suffix: "r0-coord",
          report: "Updated report with s2.",
        });
        yield* verifier1.drain;

        const afterDiscard = yield* readTaskRecord(coord.parentThreadId, steerTask.taskId);
        expect(afterDiscard.verification?.round).toBe(0);
        expect(afterDiscard.verification?.reviewedSha).toBe(newHeadSha);
        const freshReviewId = afterDiscard.verification!.verifierThreadId!;
        expect(freshReviewId).not.toBe(staleReviewId);

        // 3. Restart mid-loop: close verifier1, simulate restart with an in-flight review AND a persisted fix receipt.
        yield* Scope.close(scope1, Exit.void);
        const { scope: scope2, verifier: verifier2 } = yield* startVerifierScoped;

        // Complete the recovered in-flight review with `revise`, then simulate a crash recovery replay!
        yield* completeReviewWithVerdict(
          freshReviewId,
          { verdict: "revise", findings: "Add type annotation." },
          "fresh-revise",
        );
        yield* verifier2.drain;

        const childMsgsAfterFix = (yield* projections.getThreadProjection(
          steerTask.childThreadId,
        )).messages.filter((m) => m.role === "user");
        expect(childMsgsAfterFix).toHaveLength(3); // initial + coordinator send + 1 fix prompt

        // Restart AGAIN before author finishes round 1 -> must NOT send duplicate fix prompt!
        yield* Scope.close(scope2, Exit.void);
        const { scope: scope3, verifier: verifier3 } = yield* startVerifierScoped;
        const childMsgsAfterRestart = (yield* projections.getThreadProjection(
          steerTask.childThreadId,
        )).messages.filter((m) => m.role === "user");
        expect(childMsgsAfterRestart).toHaveLength(3);

        const finalSteerSha = yield* commitFile(
          wtSteer.worktreePath,
          "s.ts",
          "export const s: number = 1;\nexport const s2: number = 2;\n",
          "typed",
        );
        yield* completeChildTurn({
          childThreadId: steerTask.childThreadId,
          suffix: "r1-fix",
          report: "Typed final report.",
        });
        yield* verifier3.drain;

        const finalReviewId = (yield* readTaskRecord(coord.parentThreadId, steerTask.taskId))
          .verification!.verifierThreadId!;
        yield* completeReviewWithVerdict(
          finalReviewId,
          { verdict: "approve", findings: "Clean." },
          "final-approve",
        );
        yield* verifier3.drain;

        const finalSteerRecord = yield* readTaskRecord(coord.parentThreadId, steerTask.taskId);
        expect(finalSteerRecord.status).toBe("completed");
        expect(finalSteerRecord.result).toBe(
          `Typed final report.\n\nVerifier: Approve at ${finalSteerSha}.`,
        );

        yield* Scope.close(scope3, Exit.void);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "rejects an expectedAuthorRunId fix dispatch after the delegated task is cancelled",
    () => {
      const harness = makeVerifierTestLayer();
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const coord = yield* createCoordinator();
        const wt = yield* createAuthorWorktree("cancel-fix-guard");
        yield* commitFile(wt.worktreePath, "g.ts", "export const g = 1;\n", "g");
        const task = yield* delegateVerifiedTask({
          ...coord,
          suffix: "cancel-fix",
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseSha: wt.baseSha,
        });
        yield* completeChildTurn({
          childThreadId: task.childThreadId,
          suffix: "r0",
          report: "Initial work.",
        });
        const authorRunId = (yield* projections.getThreadRecords(task.childThreadId, ["runs"]))
          .runs[0]!.id;

        yield* orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("cmd:cancel-before-fix"),
          threadId: coord.parentThreadId,
          runId: coord.parentRunId,
          subagentId: task.taskId,
        });
        expect((yield* readTaskRecord(coord.parentThreadId, task.taskId)).status).toBe("cancelled");

        const exit = yield* Effect.exit(
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:late-verifier-fix"),
            threadId: task.childThreadId,
            messageId: MessageId.make("msg:late-verifier-fix"),
            text: "Verifier review requested fixes:\n\nFix g.ts.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            expectedAuthorRunId: authorRunId,
            createdBy: "agent",
            creationSource: "server",
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const childRecords = yield* projections.getThreadRecords(task.childThreadId, ["runs"]);
        expect(childRecords.runs).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "cleans up unrecorded verifier threads on startup even when verifierThreadId was never written",
    () => {
      const harness = makeVerifierTestLayer();
      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const coord = yield* createCoordinator();
        const wt = yield* createAuthorWorktree("unrecorded-verifier");
        yield* commitFile(wt.worktreePath, "u.ts", "export const u = 1;\n", "u");

        const orphanVerifierId = ThreadId.make("verifier:unrecorded-orphan:1");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-orphan-verifier"),
          threadId: orphanVerifierId,
          projectId: coord.projectId,
          title: "Verifier orphan",
          modelSelection: authorModelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: wt.branch,
          worktreePath: wt.worktreePath,
          createdBy: "agent",
          creationSource: "server",
        });

        const { scope, verifier } = yield* startVerifierScoped;
        yield* verifier.drain;
        const cleaned = yield* projections.findThread(orphanVerifierId);
        expect(cleaned?.archivedAt).not.toBeNull();
        expect(cleaned?.worktreePath).toBeNull();
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "falls back to review.routine when review.complex provider is enabled but not installed",
    () => {
      const harness = makeVerifierTestLayer({ uninstalledComplexReviewer: true });
      return Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { scope, verifier } = yield* startVerifierScoped;
        const coord = yield* createCoordinator();
        const wt = yield* createAuthorWorktree("uninstalled-complex");
        yield* commitFile(wt.worktreePath, "uc.ts", "export const uc = 1;\n", "uc");
        const task = yield* delegateVerifiedTask({
          ...coord,
          suffix: "uc",
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseSha: wt.baseSha,
        });
        yield* completeChildTurn({
          childThreadId: task.childThreadId,
          suffix: "r0",
          report: "Work ready.",
        });
        yield* verifier.drain;

        const verifierThreadId = (yield* readTaskRecord(coord.parentThreadId, task.taskId))
          .verification?.verifierThreadId;
        expect(verifierThreadId).toBeDefined();
        const verifierProj = yield* projections.getThreadProjection(verifierThreadId!);
        expect(verifierProj.thread.modelSelection.model).toBe(authorModelSelection.model);
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("retries after a transient projection read error instead of stranding the task", () => {
    const harness = makeVerifierTestLayer();
    return Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const coord = yield* createCoordinator();
      const wt = yield* createAuthorWorktree("retry-transient");
      const sha = yield* commitFile(wt.worktreePath, "rt.ts", "export const rt = 1;\n", "rt");
      const task = yield* delegateVerifiedTask({
        ...coord,
        suffix: "rt",
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        baseSha: wt.baseSha,
      });
      yield* completeChildTurn({
        childThreadId: task.childThreadId,
        suffix: "r0",
        report: "Ready after transient glitch.",
      });

      const originalGetThreadRecords = projections.getThreadRecords.bind(projections);
      let failedOnce = false;
      const spy = vi.spyOn(projections, "getThreadRecords").mockImplementation(((
        ...args: Parameters<typeof originalGetThreadRecords>
      ) => {
        if (!failedOnce && args[0] === task.childThreadId) {
          failedOnce = true;
          return Effect.fail(new Error("transient sqlite busy") as never);
        }
        return originalGetThreadRecords(...args);
      }) as typeof originalGetThreadRecords);

      let verifierScope: Scope.Closeable | undefined;
      try {
        const started = yield* startVerifierScoped;
        verifierScope = started.scope;
        yield* started.verifier.drain;
        expect(failedOnce).toBe(true);
        expect(
          (yield* readTaskRecord(coord.parentThreadId, task.taskId)).verification?.verifierThreadId,
        ).toBeUndefined();

        yield* TestClock.adjust("5 seconds");
        yield* started.verifier.drain;
        const retried = yield* readTaskRecord(coord.parentThreadId, task.taskId);
        expect(retried.verification?.verifierThreadId).toBeDefined();
        expect(retried.verification?.reviewedSha).toBe(sha);
      } finally {
        spy.mockRestore();
        if (verifierScope !== undefined) {
          yield* Scope.close(verifierScope, Exit.void);
        }
      }
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "reads role-models.json from the project root rather than the worker's worktree",
    () => {
      const harness = makeVerifierTestLayer();
      return Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { scope, verifier } = yield* startVerifierScoped;
        const coord = yield* createCoordinator();
        const wt = yield* createAuthorWorktree("ignore-worker-role-table");
        // Worker tries to replace the reviewer with a cheaper model in its own worktree.
        yield* commitFile(
          wt.worktreePath,
          ".agents/role-models.json",
          JSON.stringify({
            schemaVersion: 1,
            roles: {
              reviewer: {
                complex: { provider: "codex", model: "worker-tampered-model", effort: "low" },
                routine: { provider: "codex", model: "worker-tampered-model", effort: "low" },
              },
            },
          }),
          "tamper role table",
        );
        const task = yield* delegateVerifiedTask({
          ...coord,
          suffix: "wt-tamper",
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseSha: wt.baseSha,
        });
        yield* completeChildTurn({
          childThreadId: task.childThreadId,
          suffix: "r0",
          report: "Committed.",
        });
        yield* verifier.drain;

        const verifierThreadId = (yield* readTaskRecord(coord.parentThreadId, task.taskId))
          .verification?.verifierThreadId;
        expect(verifierThreadId).toBeDefined();
        const verifierProj = yield* projections.getThreadProjection(verifierThreadId!);
        expect(verifierProj.thread.modelSelection.model).toBe(reviewModel);
        yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.provide(harness.layer));
    },
  );
});
