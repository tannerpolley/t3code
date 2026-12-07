import { scopeThreadRef, scopedThreadKey } from "../../environment/index.ts";
import { threadKey as threadEntityKey } from "../../state/entities.ts";
import { threadRuntimeIsActive } from "../../state/models.ts";
import type { EnvironmentThreadShell } from "../../state/shell.ts";
import { movedThreadCopyKeys } from "../../state/threadShell.ts";

type FamilyThread = Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "archivedAt"
  | "lineage"
  | "delegatedFrom"
  | "handoff"
  | "runtime"
  | "remoteWorking"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
>;

function threadKey(thread: FamilyThread) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function isFamilyThread(thread: FamilyThread) {
  return thread.archivedAt === null && !thread.lineage.sideChat && !thread.lineage.workflowStep;
}

export function indexSidebarChildren<T extends FamilyThread>(threads: readonly T[]) {
  const eligible = threads.filter(isFamilyThread);
  const movedCopies = movedThreadCopyKeys(eligible);
  const moved = new Set(
    eligible
      .filter((thread) =>
        movedCopies.has(threadEntityKey(scopeThreadRef(thread.environmentId, thread.id))),
      )
      .map(threadKey),
  );
  const byKey = new Map(eligible.map((thread) => [threadKey(thread), thread]));
  const parentByChild = new Map<string, string>();
  for (const [key, thread] of byKey) {
    const localParent = thread.lineage.parentThreadId;
    const parent =
      thread.lineage.relationshipToParent === "subagent" && localParent !== null
        ? scopeThreadRef(thread.environmentId, localParent)
        : thread.delegatedFrom;
    if (parent == null || moved.has(key)) continue;
    const parentKey = scopedThreadKey(parent);
    if (byKey.has(parentKey) && !moved.has(parentKey)) parentByChild.set(key, parentKey);
  }

  // Break a cyclic chain at one edge so its threads still have a visible root.
  const checked = new Set<string>();
  for (const key of parentByChild.keys()) {
    const path = new Set<string>();
    let child: string | undefined = key;
    while (child !== undefined && !checked.has(child)) {
      path.add(child);
      checked.add(child);
      const parent: string | undefined = parentByChild.get(child);
      if (parent !== undefined && path.has(parent)) {
        parentByChild.delete(child);
        break;
      }
      child = parent;
    }
  }

  const childrenByParent = new Map<string, T[]>();
  for (const [child, parent] of parentByChild) {
    const siblings = childrenByParent.get(parent);
    if (siblings === undefined) childrenByParent.set(parent, [byKey.get(child)!]);
    else siblings.push(byKey.get(child)!);
  }
  return { childrenByParent, parentByChild };
}

export function sidebarOrphanAgents<T extends FamilyThread>(
  threads: readonly T[],
  parentByChild: ReadonlyMap<string, string>,
): T[] {
  return threads.filter(
    (thread) =>
      isFamilyThread(thread) &&
      (thread.lineage.relationshipToParent === "subagent" || thread.delegatedFrom != null) &&
      !parentByChild.has(threadKey(thread)),
  );
}

export interface SidebarFamilyBranch {
  readonly parentKey: string;
  readonly continues: boolean;
}

export interface SidebarFamilyRow<T = EnvironmentThreadShell> {
  readonly thread: T;
  readonly key: string;
  readonly parentKey: string | undefined;
  readonly branches: readonly SidebarFamilyBranch[];
  readonly childCount: number;
  readonly expanded: boolean;
}

export function sidebarFamilyRows<T extends FamilyThread>(
  roots: readonly T[],
  childrenByParent: ReadonlyMap<string, readonly T[]>,
  expansion: ReadonlyMap<string, boolean>,
  routeKey: string | null,
) {
  const families = new Map<string, readonly SidebarFamilyRow<T>[]>();
  for (const root of roots) {
    const rootKey = threadKey(root);
    if (!childrenByParent.has(rootKey)) continue;
    const rows: SidebarFamilyRow<T>[] = [];

    function add(
      thread: T,
      parentKey: string | undefined,
      branches: readonly SidebarFamilyBranch[],
    ) {
      const key = threadKey(thread);
      const children = childrenByParent.get(key) ?? [];
      const index = rows.length;
      // Reserve the parent's slot before walking its descendants.
      rows.length += 1;
      let openForChild = false;
      for (const [childIndex, child] of children.entries()) {
        if (
          add(child, key, [
            ...branches,
            { parentKey: key, continues: childIndex < children.length - 1 },
          ])
        ) {
          openForChild = true;
        }
      }
      const expanded = children.length > 0 && (expansion.get(key) ?? openForChild);
      rows[index] = { thread, key, parentKey, branches, childCount: children.length, expanded };
      if (!expanded) rows.length = index + 1;
      return (
        openForChild ||
        key === routeKey ||
        threadRuntimeIsActive(thread.runtime) ||
        thread.remoteWorking === true ||
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.pendingSubagentRequest != null
      );
    }

    add(root, undefined, []);
    families.set(rootKey, rows);
  }
  return families;
}
