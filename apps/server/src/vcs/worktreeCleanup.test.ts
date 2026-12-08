import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  branchAdvancedSinceCreation,
  mergedWorktreeKeepWhen,
  readRemoteDefaultBranch,
} from "./worktreeCleanup.ts";

it("upgrades tracked-changes to uncommitted-changes for merged worktrees", () => {
  assert.equal(mergedWorktreeKeepWhen("tracked-changes"), "uncommitted-changes");
  assert.equal(mergedWorktreeKeepWhen("uncommitted-changes"), "uncommitted-changes");
  assert.equal(mergedWorktreeKeepWhen("any-local-files"), "any-local-files");
});

it.effect("reads the remote default branch from ls-remote --symref output", () =>
  Effect.gen(function* () {
    const execute = (() =>
      Effect.succeed({
        code: 0,
        exitCode: 0,
        stdout: "ref: refs/heads/main\tHEAD\n0123456789abcdef0123456789abcdef01234567\tHEAD\n",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      })) as unknown as Parameters<typeof readRemoteDefaultBranch>[0];

    const branch = yield* readRemoteDefaultBranch(execute, "/repo", "origin");
    assert.equal(branch, "main");
  }),
);

it.effect(
  "recognizes branches that authored a commit since creation and rejects fast-forwarded ones",
  () =>
    Effect.gen(function* () {
      const baseSha = "1".repeat(40);
      const headSha = "2".repeat(40);

      const authored = (() =>
        Effect.succeed({
          code: 0,
          exitCode: 0,
          stdout: `${headSha}\tcommit: ship change\n${baseSha}\tbranch: Created from HEAD\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        })) as unknown as Parameters<typeof branchAdvancedSinceCreation>[0];
      assert.equal(yield* branchAdvancedSinceCreation(authored, "/repo", "feat/a", headSha), true);

      const fastForwarded = (() =>
        Effect.succeed({
          code: 0,
          exitCode: 0,
          stdout: `${headSha}\tpull --ff-only: Fast-forward\n${baseSha}\tbranch: Created from HEAD\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        })) as unknown as Parameters<typeof branchAdvancedSinceCreation>[0];
      assert.equal(
        yield* branchAdvancedSinceCreation(fastForwarded, "/repo", "feat/b", headSha),
        false,
      );
    }),
);
