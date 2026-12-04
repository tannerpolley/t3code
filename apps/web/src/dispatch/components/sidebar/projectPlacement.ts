import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  projectThreadRank,
  type PlacedThread,
  type ProjectThreadLayouts,
  pinOrderKeyBetween,
  planPinnedReorder,
} from "@t3tools/client-runtime/state/thread-sort";
import type { ProjectSectionRow } from "@t3tools/client-runtime/state/sidebar-families";
import type { SidebarProjectSnapshot } from "../../../sidebarProjectGrouping";

export { sortProjectThreads } from "@t3tools/client-runtime/state/thread-sort";
export type Layouts = ProjectThreadLayouts;

export function projectThreadPlacement<T extends PlacedThread>(
  threads: readonly T[],
  moved: T,
  over: T,
  layouts: Layouts,
) {
  if (moved === over) return null;
  const from = threads.indexOf(moved);
  const to = threads.indexOf(over);
  if (from < 0 || to < 0) return null;
  const ordered = [...threads];
  ordered.splice(from, 1);
  ordered.splice(to, 0, moved);
  const key = (thread: T) => `${thread.environmentId}:${thread.id}`;
  const assignments = planPinnedReorder({
    orderedIds: ordered.map(key),
    keysById: new Map(threads.map((thread) => [key(thread), projectThreadRank(thread, layouts)])),
    movedId: key(moved),
  });
  const ids = new Map(
    threads
      .filter((thread) => thread.environmentId === moved.environmentId)
      .map((thread) => [key(thread), thread.id]),
  );
  if (assignments.every(({ id }) => ids.has(id))) {
    return Object.fromEntries(assignments.map(({ id, orderKey }) => [ids.get(id)!, orderKey]));
  }

  // Equal ranks can force a rebalance. Foreign rows stay fixed and bound the local run.
  let start = to;
  let end = to + 1;
  while (ordered[start - 1]?.environmentId === moved.environmentId) start -= 1;
  while (ordered[end]?.environmentId === moved.environmentId) end += 1;
  const left = ordered[start - 1];
  const right = ordered[end];
  let before = left ? projectThreadRank(left, layouts) : null;
  const after = right ? projectThreadRank(right, layouts) : null;
  const localAssignments: Array<[ThreadId, string]> = [];
  for (const thread of ordered.slice(start, end)) {
    const next = pinOrderKeyBetween(before, after);
    if (next === null) return null;
    localAssignments.push([thread.id, next]);
    before = next;
  }
  return Object.fromEntries(localAssignments);
}

export function sectionProjectIds(
  group: SidebarProjectSnapshot,
  environmentId: EnvironmentId,
): ProjectId[] {
  return group.memberProjectRefs
    .filter((ref) => ref.environmentId === environmentId)
    .map((ref) => ref.projectId);
}

export interface ProjectFolderList {
  readonly environmentId: EnvironmentId;
  readonly sectionId: string | null;
  readonly groups: SidebarProjectSnapshot[];
}

/** Each folder's reorderable siblings, by project key. Folders that share a list share the object. */
export function projectFolderLists(
  rows: readonly ProjectSectionRow<{ readonly group: SidebarProjectSnapshot }>[],
  layouts: Layouts,
) {
  const sections = new Map<string, ProjectFolderList>();
  const unsectioned = new Map<EnvironmentId, ProjectFolderList>();
  const byProjectKey = new Map<string, ProjectFolderList>();
  for (const row of rows) {
    if (row.kind === "section") {
      sections.set(row.id, {
        environmentId: row.environmentId,
        sectionId: row.section.id,
        groups: [],
      });
      continue;
    }
    const { group } = row.folder;
    let list = row.parent === undefined ? undefined : sections.get(row.parent);
    if (row.parent === undefined) {
      // projectSectionRows ranks a folder by the first environment that lists it.
      const environmentId = [...layouts.keys()].find(
        (id) => sectionProjectIds(group, id).length > 0,
      );
      if (environmentId === undefined) continue;
      list = unsectioned.get(environmentId) ?? { environmentId, sectionId: null, groups: [] };
      unsectioned.set(environmentId, list);
    }
    if (list === undefined) continue;
    list.groups.push(group);
    byProjectKey.set(group.projectKey, list);
  }
  return byProjectKey;
}
