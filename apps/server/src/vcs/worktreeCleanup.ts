import type { WorktreeKeepWhen } from "@t3tools/contracts";
import { isTemporaryWorktreeBranch, WORKTREE_BRANCH_PREFIX } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

type ExecuteGit = GitVcsDriver.GitVcsDriver["Service"]["execute"];

const errorCode = (error: PlatformError) =>
  error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;

// Merging a commit says nothing about untracked files that are still in its worktree.
export const mergedWorktreeKeepWhen = (keepWhen: WorktreeKeepWhen): WorktreeKeepWhen =>
  keepWhen === "tracked-changes" ? "uncommitted-changes" : keepWhen;

// Git status and non-forced worktree removal both skip assume-unchanged and skip-worktree files.
const hiddenTrackedChange = Effect.fn("WorktreeCleanup.hiddenTrackedChange")(function* (
  execute: ExecuteGit,
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inspect = (args: string[], stdin?: string) =>
    execute({
      operation: "WorktreeCleanup.hiddenTrackedChanges",
      cwd,
      args,
      ...(stdin === undefined ? {} : { stdin }),
      maxOutputBytes: 1024 * 1024,
    });
  const sparse = yield* inspect([
    "config",
    "--type=bool",
    "--default=false",
    "core.sparseCheckout",
  ]);
  // Sparse checkouts flag every file outside the cone; Git 2.37+ unflags those it finds on disk.
  const hiddenTag = sparse.stdout.trim() === "true" ? /^[a-z]$/ : /^(?:S|[a-z])$/;
  const flagged: Array<{ readonly mode: string; readonly id: string; readonly file: string }> = [];
  let overflow = false;
  yield* execute({
    operation: "WorktreeCleanup.hiddenTrackedChanges",
    cwd,
    args: ["-c", "core.quotePath=false", "ls-files", "-s", "-v"],
    maxOutputBytes: 64 * 1024,
    appendTruncationMarker: true,
    keepLineCallbacksAfterTruncation: true,
    progress: {
      onStdoutLine: (line) =>
        Effect.sync(() => {
          const match = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(line);
          if (match === null || !hiddenTag.test(match[1]!) || match[2] === "160000") return;
          if (flagged.length < 10_000)
            flagged.push({ mode: match[2]!, id: match[3]!, file: match[4]! });
          else overflow = true;
        }),
    },
  });
  if (overflow) return "hidden tracked files exceed the inspection limit";
  const reason = (file: string) => `has uncommitted changes hidden from git status (${file})`;
  // Quoted names (control characters, quotes, backslashes) and names that are not valid UTF-8
  // decode to text that is not the path on disk.
  const unreadable = flagged.find(({ file }) => file.startsWith('"') || file.includes("\uFFFD"));
  if (unreadable !== undefined) return reason(unreadable.file);
  const onDisk = yield* Effect.forEach(
    flagged,
    (entry) => {
      const file = path.join(cwd, entry.file);
      return fs.readLink(file).pipe(
        Effect.map((target) => ({ ...entry, type: "SymbolicLink", target })),
        Effect.catchIf(
          (error) => errorCode(error) === "EINVAL",
          () => fs.stat(file).pipe(Effect.map((info) => ({ ...entry, type: info.type }))),
        ),
        Effect.catchIf(
          (error) => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR",
          () => Effect.succeed(null),
        ),
      );
    },
    { concurrency: 16 },
  );
  const files: Array<{ readonly id: string; readonly file: string }> = [];
  // Without core.symlinks a tracked link is a regular file holding its target, compared unfiltered.
  const linkFiles: typeof files = [];
  for (const entry of onDisk) {
    if (entry === null) continue;
    if (entry.type === "File") (entry.mode === "120000" ? linkFiles : files).push(entry);
    else if (!("target" in entry) || entry.mode !== "120000") return reason(entry.file);
    // Hashing a link's path would hash the file it points to.
    else if ((yield* inspect(["hash-object", "--stdin"], entry.target)).stdout.trim() !== entry.id)
      return reason(entry.file);
  }
  const hashPaths = (entries: ReadonlyArray<{ readonly file: string }>, flags: string[]) =>
    entries.length === 0
      ? Effect.succeed([])
      : inspect(
          ["hash-object", ...flags, "--stdin-paths"],
          entries.map(({ file }) => `${file}\n`).join(""),
        ).pipe(Effect.map((result) => result.stdout.split("\n")));
  const worktreeIds = yield* hashPaths(files, []);
  const linkIds = yield* hashPaths(linkFiles, ["--no-filters"]);
  const changed =
    files.find(({ id }, i) => worktreeIds[i] !== id) ??
    linkFiles.find(({ id }, i) => linkIds[i] !== id);
  return changed === undefined ? null : reason(changed.file);
});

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
    const deleted = yield* git.deleteLocalBranch({ cwd, refName: branch, mergedInto }).pipe(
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

export const localChangesReason = Effect.fn("WorktreeCleanup.localChangesReason")(function* (
  execute: ExecuteGit,
  cwd: string,
  keepWhen: WorktreeKeepWhen,
) {
  const status = yield* execute({
    operation: "WorktreeCleanup.localChanges",
    cwd,
    args: [
      "status",
      "--porcelain=v1",
      "-z",
      "--ignore-submodules=none",
      keepWhen === "tracked-changes" ? "--untracked-files=no" : "--untracked-files=all",
    ],
    maxOutputBytes: 64 * 1024,
    appendTruncationMarker: true,
  });
  if (status.stdoutTruncated) return "local changes exceed the inspection limit";
  const records = status.stdout.split("\0").filter(Boolean);
  let count = 0;
  for (let i = 0; i < records.length; i++) {
    count++;
    if (/^[RC]|^.[RC]/.test(records[i]!)) i++;
  }
  if (count > 0) return `has uncommitted changes (${count} ${count === 1 ? "file" : "files"})`;
  const hidden = yield* hiddenTrackedChange(execute, cwd);
  if (hidden !== null) return hidden;
  if (keepWhen !== "any-local-files") return null;
  const ignored = yield* execute({
    operation: "WorktreeCleanup.ignoredFiles",
    cwd,
    args: ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    maxOutputBytes: 64 * 1024,
    appendTruncationMarker: true,
  });
  if (ignored.stdoutTruncated) return "ignored files exceed the inspection limit";
  const file = ignored.stdout
    .split("\0")
    .find((entry) => entry !== "" && !/(^|\/)node_modules\/$/.test(entry));
  return file === undefined ? null : `has ignored files (${file})`;
});
