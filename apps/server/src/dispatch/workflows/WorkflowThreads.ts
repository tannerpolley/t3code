import {
  CommandId,
  type ProjectId,
  isDelegatedAppThread,
  type PullRequestDetail,
  type PullRequestRef,
  type ThreadPullRequestKey,
} from "@t3tools/contracts";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { listLinkedPullRequestThreads } from "../../pullRequest/linkedThreads.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { threadPullRequestKeysEqual } from "../../sourceControl/threadPullRequests.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import {
  deleteIntegratedWorktreeBranch,
  localChangesReason,
  mergedWorktreeKeepWhen,
  readRemoteDefaultBranch,
} from "../../vcs/worktreeCleanup.ts";
import { withWorkspaceLease } from "../../workspace/workspaceLease.ts";
import { findCoordinator, isCoordinatorReadyPickupEnabled } from "../project/CoordinatorThreads.ts";
import { WorkflowForgeError } from "../../workflows/WorkflowForge.ts";

type MergedHead = ThreadPullRequestKey &
  Pick<PullRequestRef, "projectId"> &
  Pick<PullRequestDetail, "workspaceRoot" | "headBranch" | "baseBranch" | "headSha" | "url">;

export class WorkflowThreads extends Context.Service<
  WorkflowThreads,
  {
    readonly hasCoordinator: (projectId: ProjectId) => Effect.Effect<boolean, WorkflowForgeError>;
    readonly cleanUpCreator: (head: MergedHead) => Effect.Effect<string | null, WorkflowForgeError>;
  }
>()("t3/dispatch/workflows/WorkflowThreads") {}

export const layer = Layer.effect(
  WorkflowThreads,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const cleanupRules = (projectId: ProjectId) =>
      Effect.map(settings.getSettings, (current) => resolveWorktreeCleanup(current, projectId));

    const cleanUpCreator = Effect.fn("WorkflowThreads.cleanUpCreator")(
      function* (head: MergedHead) {
        if (!(yield* cleanupRules(head.projectId)).worktreeOnMerge) return null;
        const linked = yield* listLinkedPullRequestThreads(head).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const candidates = yield* Effect.forEach(linked.threads, ({ id }) =>
          threads.getThreadShell(id),
        );
        const creators = candidates.flatMap((thread) =>
          thread?.deletedAt === null &&
          thread.projectId === head.projectId &&
          isDelegatedAppThread(thread) &&
          thread.lineage.sideChat !== true &&
          thread.pullRequests?.some(
            (pr) => pr.source === "created" && threadPullRequestKeysEqual(pr, head),
          )
            ? [thread]
            : [],
        );
        let creator = creators.length === 1 ? creators[0] : null;
        while (creator?.deletedAt === null && creator.activeRunId !== null) {
          yield* threads.waitForThread({
            threadId: creator.id,
            projectId: creator.projectId,
            runId: creator.activeRunId,
            timeoutMs: 30_000,
          });
          creator = yield* threads.getThreadShell(creator.id);
        }
        if (creator?.deletedAt !== null || !(yield* cleanupRules(head.projectId)).worktreeOnMerge)
          return null;
        const { id, worktreePath: path } = creator;
        if (creator.archivedAt === null) {
          yield* threads.dispatch({
            type: "thread.archive",
            threadId: id,
            commandId: CommandId.make(`workflow:merge-cleanup:${head.url}:${id}`),
          });
        }
        if (path === null) return "Creator archived.";
        return yield* withWorkspaceLease(
          path,
          Effect.gen(function* () {
            if (!(yield* fs.exists(path))) return "Creator archived. Worktree already absent.";
            const current = yield* threads.getThreadShell(id);
            const { headSha } = head;
            if (
              current?.archivedAt == null ||
              current.activeRunId !== null ||
              current.worktreePath !== path ||
              current.branch !== head.headBranch ||
              headSha === undefined ||
              head.headBranch === head.baseBranch ||
              path === head.workspaceRoot
            ) {
              return "Kept worktree because its owner or expected head changed.";
            }
            const occupied = yield* projection.getThreadWorktreePaths();
            if (occupied.some((thread) => thread.threadId !== id && thread.worktreePath === path)) {
              return "Kept worktree because another live thread uses it.";
            }
            const status = yield* git.execute({
              operation: "WorkflowThreads.cleanUpCreator",
              cwd: path,
              args: ["status", "--porcelain=v2", "--branch", "--untracked-files=no"],
              allowNonZeroExit: true,
            });
            if (status.exitCode !== 0 || status.stdoutTruncated)
              return "Kept worktree because Git could not inspect it.";
            const lines = status.stdout.trimEnd().split("\n");
            if (
              !lines.includes(`# branch.oid ${headSha}`) ||
              !lines.includes(`# branch.head ${head.headBranch}`)
            ) {
              return "Kept worktree because its branch or commit changed.";
            }
            const rules = yield* cleanupRules(head.projectId);
            if (!rules.worktreeOnMerge) return "Kept worktree because merge cleanup is disabled.";
            const keepWhen = mergedWorktreeKeepWhen(rules.worktreeKeepWhen);
            const changes = yield* localChangesReason(git.execute, path, keepWhen).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, paths),
            );
            if (changes !== null) return "Kept worktree with local files or changes.";
            yield* git.removeWorktree({ cwd: head.workspaceRoot, path, force: false });
            yield* Effect.gen(function* () {
              const cwd = head.workspaceRoot;
              const remote = yield* git.resolvePrimaryRemoteName(cwd);
              const defaultBranch = yield* readRemoteDefaultBranch(git.execute, cwd, remote);
              if (defaultBranch === null || defaultBranch === head.headBranch) return;
              yield* git.fetchRemoteTrackingBranch({
                cwd,
                remoteName: remote,
                remoteBranch: defaultBranch,
              });
              yield* deleteIntegratedWorktreeBranch(git, {
                cwd,
                branch: head.headBranch,
                headSha,
                remote,
                defaultBranch,
                deleteRemote: false,
              });
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Branch cleanup after creator worktree removal failed", error),
              ),
            );
            return "Creator archived and worktree removed.";
          }),
        );
      },
      Effect.mapError(
        (cause) =>
          new WorkflowForgeError({ reason: `Could not clean up PR creator: ${cause.message}` }),
      ),
    );
    return WorkflowThreads.of({
      cleanUpCreator,
      hasCoordinator: Effect.fn("WorkflowThreads.hasCoordinator")(
        function* (projectId) {
          if (!isCoordinatorReadyPickupEnabled(yield* settings.getSettings, projectId))
            return false;
          return (yield* findCoordinator(threads, projectId)) !== undefined;
        },
        Effect.mapError(
          () => new WorkflowForgeError({ reason: "Could not find the project coordinator." }),
        ),
      ),
    });
  }),
);
