// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture runs Git in a temporary repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { v2PullRequestThread } from "../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as WorkflowThreads from "./WorkflowThreads.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const git = (cwd: string, ...args: string[]) =>
  Effect.promise(() => exec("git", args, { cwd, encoding: "utf8" }));

const commit = (cwd: string, message: string) =>
  git(
    cwd,
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "user.name=Fixture",
    "commit",
    "--allow-empty",
    "-m",
    message,
  );

const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const checkoutStates = [
  "running",
  "untracked",
  "tracked",
  "staged",
  "ignored",
  "strict",
  "advanced",
  "disabled",
] as const;

it.live.each(checkoutStates)(
  "cleans up only the merged creator under the %s policy and checkout state",
  (status) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "workflow-cleanup-" });
      const worktreePath = path.join(workspaceRoot, "child");
      const child = ThreadId.make("child");
      const reviewer = ThreadId.make("reviewer");
      const projectId = ProjectId.make("project");
      const branch = "fixture-branch";
      const ref = `refs/heads/${branch}`;
      yield* git(workspaceRoot, "init", "-b", "main");
      yield* fs.writeFileString(path.join(workspaceRoot, ".gitignore"), ".venv/\n");
      yield* git(workspaceRoot, "add", ".gitignore");
      yield* commit(workspaceRoot, "initial");
      yield* git(workspaceRoot, "worktree", "add", "-b", branch, worktreePath);
      yield* commit(worktreePath, "creator work");
      const headSha = (yield* git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "workflow-cleanup-remote-" });
      yield* git(remote, "init", "--bare", "-b", "main");
      yield* git(workspaceRoot, "remote", "add", "origin", remote);
      yield* git(workspaceRoot, "push", "origin", `${branch}:main`);
      if (status === "advanced") yield* commit(worktreePath, "post-merge change");
      if (status === "untracked")
        yield* fs.writeFileString(path.join(worktreePath, "keep.txt"), "uncommitted");
      if (status === "tracked" || status === "staged") {
        yield* fs.writeFileString(path.join(worktreePath, ".gitignore"), "changed\n");
        if (status === "staged") yield* git(worktreePath, "add", ".gitignore");
      }
      if (status === "ignored" || status === "strict") {
        yield* fs.makeDirectory(path.join(worktreePath, ".venv"));
        yield* fs.writeFileString(path.join(worktreePath, ".venv", "activate"), "ignored");
      }
      const tip = (yield* git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
      const head = {
        projectId,
        host: "github.com",
        repository: "acme/app",
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        workspaceRoot,
        headSha,
        headBranch: branch,
        baseBranch: "main",
      };
      const waiting = yield* Deferred.make<void>();
      const finishTurn = yield* Deferred.make<void>();
      const runId = RunId.make("final-turn");
      let activeRunId = status === "running" ? runId : null;
      let archivedAt: DateTime.Utc | null = null;
      const archived: ThreadId[] = [];
      const parent = ThreadId.make("parent");
      const createdAt = "2026-11-01T00:00:00.000Z";
      const link = (id: ThreadId) =>
        ({
          host: head.host,
          repository: head.repository,
          number: head.number,
          url: head.url,
          source: id === child ? "created" : "agent",
          linkedAt: createdAt,
          snapshot: null,
          stack: null,
        }) satisfies ThreadPullRequestLink;
      const dependencies = Layer.mergeAll(
        Sqlite.layerMemory,
        ServerSettings.layerTest({
          storageCleanup: {
            worktreeOnMerge: status !== "disabled",
            ...(status === "strict" ? { worktreeKeepWhen: "any-local-files" } : {}),
          },
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.sync(() => ({
              ...v2PullRequestThread({
                id,
                projectId,
                title: id,
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch,
                worktreePath,
                lineage: {
                  rootThreadId: parent,
                  parentThreadId: parent,
                  relationshipToParent: "subagent",
                },
                pullRequests: [link(id)],
                latestUserMessageAt: null,
                createdAt,
                updatedAt: createdAt,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
              }),
              archivedAt: id === child ? archivedAt : null,
              activeRunId: id === child ? activeRunId : null,
            })),
          waitForThread: (input) =>
            Effect.gen(function* () {
              assert.equal(input.runId, runId);
              assert.equal(input.threadId, child);
              yield* Deferred.succeed(waiting, undefined);
              yield* Deferred.await(finishTurn);
              return { threadId: child, run: null, timedOut: false };
            }),
          dispatch: (command) =>
            Effect.gen(function* () {
              assert(command.type === "thread.archive");
              archived.push(command.threadId);
              archivedAt = yield* DateTime.now;
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadWorktreePaths: () => Effect.succeed([]),
        }),
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(workspaceRoot, { prefix: "workflow-cleanup-git-" })),
          Layer.provide(NodeCrypto.layer),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* WorkflowThreads.WorkflowThreads;
        const sql = yield* SqlClient.SqlClient;
        for (const id of [child, reviewer]) {
          const payload = yield* encodePayload({
            pullRequests: [link(id)],
          });
          yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                created_at, updated_at, payload_json
              ) VALUES (${id}, ${projectId}, ${id}, 'codex', 'full-access', 'default',
                ${createdAt}, ${createdAt}, ${payload})
            `;
        }
        const cleanup = yield* service.cleanUpCreator(head).pipe(Effect.forkChild);
        if (status === "running") {
          yield* Deferred.await(waiting);
          assert.deepEqual(archived, []);
          activeRunId = null;
          yield* Deferred.succeed(finishTurn, undefined);
        }
        const result = yield* Fiber.join(cleanup);
        const removed = status === "running" || status === "ignored";
        assert.deepEqual(archived, status === "disabled" ? [] : [child]);
        const branchTip = yield* git(workspaceRoot, "for-each-ref", "--format=%(objectname)", ref);
        assert.equal(branchTip.stdout.trim(), removed ? "" : tip);
        assert.equal(yield* fs.exists(worktreePath), !removed);
        if (["untracked", "tracked", "staged", "strict"].includes(status))
          assert.include(result, "local files or changes");
        if (status === "advanced") assert.include(result, "branch or commit changed");
      }).pipe(Effect.provide(WorkflowThreads.layer.pipe(Layer.provideMerge(dependencies))));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps the pipeline eligible for an active top-level coordinator until pickup is enabled",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("coordinator-project");
      const id = ThreadId.make("active-coordinator");
      const active = v2PullRequestThread({
        id,
        projectId,
        title: "Main thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        pullRequests: [],
        latestUserMessageAt: null,
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:00:00.000Z",
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
      });
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Sqlite.layerMemory,
        ServerSettings.layerTest(),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: [active],
              archivedThreads: [],
            }),
        }),
      );
      yield* Effect.gen(function* () {
        const { hasCoordinator } = yield* WorkflowThreads.WorkflowThreads;
        const settings = yield* ServerSettings.ServerSettingsService;
        assert.isFalse(yield* hasCoordinator(projectId));
        yield* settings.updateSettings({
          projectSettingsOverrides: { [projectId]: { coordinatorReadyPickup: true } },
        });
        assert.isTrue(yield* hasCoordinator(projectId));
      }).pipe(Effect.provide(WorkflowThreads.layer.pipe(Layer.provideMerge(dependencies))));
    }),
);
