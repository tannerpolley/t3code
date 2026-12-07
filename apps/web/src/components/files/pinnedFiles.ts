import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";

export type PinnedFiles = Readonly<Record<string, readonly string[]>>;

export const PINNED_FILES_STORAGE_KEY = "t3code.pinnedFiles";
export const PinnedFilesSchema = Schema.Record(Schema.String, Schema.Array(Schema.String));
const NO_PINS: PinnedFiles = {};

/** Keyed by project so pins follow its worktrees; `cwd` covers a folder with no project. */
export const pinnedProjectKey = (
  environmentId: string,
  projectId: string | undefined,
  cwd: string,
) => `${environmentId}:${projectId ?? cwd}`;

export function setFilePinned(
  all: PinnedFiles,
  projectKey: string,
  path: string,
  pinned: boolean,
): PinnedFiles {
  const others = (all[projectKey] ?? []).filter((entry) => entry !== path);
  const next = pinned ? [...others, path] : others;
  const { [projectKey]: _, ...rest } = all;
  return next.length ? { ...rest, [projectKey]: next } : rest;
}

export function usePinnedFiles(projectKey: string) {
  const [all, setAll] = useLocalStorage(PINNED_FILES_STORAGE_KEY, NO_PINS, PinnedFilesSchema);
  const paths = all[projectKey] ?? [];
  return {
    paths,
    isPinned: (path: string) => paths.includes(path),
    setPinned: (path: string, pinned: boolean) =>
      setAll((current) => setFilePinned(current, projectKey, path, pinned)),
  };
}

/** A listing can only prove a file is gone when it is complete. */
export function pinnedFileStatus(
  path: string,
  listing: {
    readonly entries: readonly { path: string; kind: string }[];
    readonly truncated: boolean;
  } | null,
  failed: boolean,
): "ok" | "missing" | "unavailable" {
  if (listing === null) return failed ? "unavailable" : "ok";
  if (listing.entries.some((entry) => entry.path === path && entry.kind === "file")) return "ok";
  return listing.truncated ? "ok" : "missing";
}
