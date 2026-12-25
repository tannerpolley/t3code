import type { WorktreeKeepWhen } from "@t3tools/contracts/settings";
import { isTemporaryWorktreeBranch, WORKTREE_BRANCH_PREFIX } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

type ExecuteGit = GitVcsDriver.GitVcsDriver["Service"]["execute"];

// Merging a commit says nothing about untracked files that are still in its worktree.
export const mergedWorktreeKeepWhen = (keepWhen: WorktreeKeepWhen): WorktreeKeepWhen =>
  keepWhen === "tracked-changes" ? "uncommitted-changes" : keepWhen;

export const readRemoteDefaultBranch = Effect.fn("WorktreeCleanup.readRemoteDefaultBranch")(
  function* (execute: ExecuteGit, cwd: string, remote: string) {
    const result = yield* execute({
      operation: "WorktreeCleanup.readRemoteDefaultBranch",
      cwd,
      args: ["ls-remote", "--symref", "--", remote, "HEAD"],
      timeoutMs: 20_000,
    });
    return /^ref: refs\/heads\/(.+)\tHEAD\r?$/m.exec(result.stdout)?.[1] ?? null;
  },
  Effect.orElseSucceed(() => null),
);

const AUTHORED_REFLOG_ACTION = /^(?:commit(?:\s*\([^)]+\))?|cherry-pick|revert|am):/;

export const branchAdvancedSinceCreation = Effect.fn("WorktreeCleanup.branchAdvancedSinceCreation")(
  function* (execute: ExecuteGit, cwd: string, branch: string, headSha: string) {
    // Require both the creation entry (still present in reflog) and at least one authored
    // commit/cherry-pick/revert/am since creation so pulling/fast-forwarding a fresh branch
    // to main never counts as merged work.
    const result = yield* execute({
      operation: "WorktreeCleanup.branchAdvancedSinceCreation",
      cwd,
      args: ["reflog", "show", "--format=%H%x09%gs", `refs/heads/${branch}`],
    });
    const entries = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) => {
        const tab = line.indexOf("\t");
        return {
          sha: tab === -1 ? "" : line.slice(0, tab),
          subject: tab === -1 ? "" : line.slice(tab + 1),
        };
      });
    const createdIndex = entries.findIndex((entry) =>
      entry.subject.startsWith("branch: Created from "),
    );
    if (createdIndex === -1) return false;
    const creationSha = entries[createdIndex]!.sha;
    if (!/^[0-9a-f]{40,64}$/.test(creationSha) || creationSha === headSha) return false;
    return entries
      .slice(0, createdIndex)
      .some((entry) => AUTHORED_REFLOG_ACTION.test(entry.subject));
  },
  Effect.orElseSucceed(() => false),
);

export const deleteIntegratedWorktreeBranch = Effect.fn(
  "WorktreeCleanup.deleteIntegratedWorktreeBranch",
)(
  function* (
    git: GitVcsDriver.GitVcsDriver["Service"],
    input: {
      cwd: string;
      branch: string;
      headSha: string;
      remote: string;
      defaultBranch: string;
      deleteRemote: boolean;
    },
  ) {
    const { cwd, branch, headSha, remote, defaultBranch } = input;
    if (branch === defaultBranch) return;
    const execute = (args: string[], pushes = false) =>
      git.execute({
        operation: "WorktreeCleanup.deleteIntegratedWorktreeBranch",
        cwd,
        args,
        allowNonZeroExit: true,
        timeoutMs: 20_000,
        pushes,
      });
    const ref = `refs/heads/${branch}`;
    const mergedInto = `refs/remotes/${remote}/${defaultBranch}`;
    const local = yield* execute(["rev-parse", "--verify", "--quiet", ref]);
    if (local.exitCode !== 0 || local.stdout.trim() !== headSha) return;
    if ((yield* execute(["merge-base", "--is-ancestor", headSha, mergedInto])).exitCode !== 0)
      return;
    // Git also refuses if the branch became checked out in another worktree.
    const deleted = yield* git.deleteLocalBranch({ cwd, refName: branch, force: true }).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logDebug("Kept local branch after worktree cleanup", error).pipe(Effect.as(false)),
      ),
    );
    if (!deleted || !input.deleteRemote || remote !== "origin") return;
    if (!branch.startsWith(`${WORKTREE_BRANCH_PREFIX}/`) && !isTemporaryWorktreeBranch(branch))
      return;
    const fetch = yield* execute(["remote", "get-url", "--all", remote]);
    const push = yield* execute(["remote", "get-url", "--push", "--all", remote]);
    if (
      fetch.exitCode !== 0 ||
      push.exitCode !== 0 ||
      fetch.stdoutTruncated ||
      push.stdoutTruncated ||
      fetch.stdout !== push.stdout ||
      fetch.stdout.trimEnd().includes("\n")
    )
      return;
    // An explicit lease compares the server's ref with the integrated commit, even after a race.
    const pushed = yield* execute(
      ["push", "--no-follow-tags", `--force-with-lease=${ref}:${headSha}`, "--", remote, `:${ref}`],
      true,
    );
    if (pushed.exitCode === 0) yield* git.invalidateRefs(cwd);
    else
      yield* Effect.logDebug("Remote branch deletion was declined after worktree cleanup", {
        exitCode: pushed.exitCode,
      });
  },
  Effect.catch((error) => Effect.logWarning("Branch cleanup after worktree removal failed", error)),
);
