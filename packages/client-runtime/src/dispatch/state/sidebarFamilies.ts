import {
  isDelegationModelRole,
  type EnvironmentId,
  type ProjectIconColor,
  type ScopedProjectRef,
  type SidebarProjectSection,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { sidebarRoleLabels, type SidebarThreadStatus } from "../sidebarRowModel.ts";
import { scopeThreadRef, scopedThreadKey } from "../../environment/index.ts";
import { threadRuntimeIsActive } from "../../state/models.ts";
import type { ProjectThreadLayouts } from "../../state/threadSort.ts";
import type { EnvironmentThreadShell } from "../../state/shell.ts";
import type { sidebarVisibility } from "./sidebarVisibility.ts";

export function indexSidebarChildren(
  threads: readonly EnvironmentThreadShell[],
  delegatedUnderParent?: ReadonlySet<string>,
) {
  const children = new Map<string, EnvironmentThreadShell[]>();
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.lineage.sideChat || thread.lineage.workflowStep)
      continue;
    const localParent = thread.lineage.parentThreadId;
    const parent =
      thread.lineage.relationshipToParent === "subagent" && localParent !== null
        ? scopeThreadRef(thread.environmentId, localParent)
        : thread.delegatedFrom != null &&
            (delegatedUnderParent?.has(
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
            ) ??
              true)
          ? scopeThreadRef(thread.delegatedFrom.environmentId, thread.delegatedFrom.threadId)
          : null;
    if (parent === null) continue;
    const parentKey = scopedThreadKey(parent);
    const siblings = children.get(parentKey);
    if (siblings === undefined) children.set(parentKey, [thread]);
    else siblings.push(thread);
  }
  return children;
}

function sidebarThreadKey(thread: EnvironmentThreadShell) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

export function sidebarOrphanAgents(
  threads: readonly EnvironmentThreadShell[],
  childrenByParent: ReadonlyMap<string, readonly EnvironmentThreadShell[]>,
) {
  const activeKeys = new Set(
    threads.filter((thread) => thread.archivedAt === null).map(sidebarThreadKey),
  );
  const attached = new Set<string>();
  for (const [parent, children] of childrenByParent) {
    if (activeKeys.has(parent)) {
      for (const child of children) attached.add(sidebarThreadKey(child));
    }
  }
  return threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !thread.lineage.sideChat &&
      !thread.lineage.workflowStep &&
      (thread.lineage.relationshipToParent === "subagent" ||
        thread.delegatedFrom != null ||
        thread.delegatedRole !== undefined) &&
      !attached.has(sidebarThreadKey(thread)),
  );
}

export interface SidebarFamilyRow {
  kind: "thread";
  thread: EnvironmentThreadShell;
  key: string;
  parentKey: string | undefined;
  depth: number;
  descendantCount: number;
  expanded: boolean;
}

export function sidebarFamilyRows(
  roots: readonly EnvironmentThreadShell[],
  childrenByParent: ReadonlyMap<string, readonly EnvironmentThreadShell[]>,
  expansion: ReadonlyMap<string, boolean>,
  routeKey: string | null,
  sectionExpanded: (key: string) => boolean,
  projectAgents?: ReadonlyMap<string, readonly EnvironmentThreadShell[]>,
) {
  type FamilyNode = {
    row: SidebarFamilyRow;
    children: FamilyNode[];
    live: boolean;
    hasRoute: boolean;
  };

  function build(thread: EnvironmentThreadShell): FamilyNode {
    const key = sidebarThreadKey(thread);
    const children = (childrenByParent.get(key) ?? []).map((child) => build(child));
    const hasLiveChildren = children.some((child) => child.live);
    const hasChildRoute = children.some((child) => child.hasRoute);
    const row: SidebarFamilyRow = {
      kind: "thread",
      thread,
      key,
      parentKey: undefined,
      depth: 0,
      descendantCount: children.reduce((count, child) => count + 1 + child.row.descendantCount, 0),
      expanded: expansion.get(key) ?? (hasLiveChildren || hasChildRoute),
    };
    return {
      row,
      children,
      live:
        hasLiveChildren ||
        threadRuntimeIsActive(thread.runtime) ||
        thread.hasPendingApprovals ||
        thread.hasPendingUserInput ||
        thread.pendingSubagentRequest != null ||
        (thread.pendingGuestMessageCount ?? 0) > 0,
      hasRoute: hasChildRoute || key === routeKey,
    };
  }

  function flatten(
    node: FamilyNode,
    depth = 0,
    parentKey?: string,
    agent = false,
  ): SidebarFamilyItem[] {
    const { row, children } = node;
    const result: SidebarFamilyItem[] = [{ ...row, depth, parentKey }];
    if (!row.expanded) return result;
    if (agent) {
      return result.concat(children.flatMap((child) => flatten(child, depth + 1, row.key, true)));
    }
    return result.concat(flattenAgents(row.key, children, depth + 1));
  }

  function flattenAgents(parentKey: string, children: FamilyNode[], depth: number) {
    if (children.length === 0) return [];
    const key = `agents:${parentKey}`;
    const expanded = sectionExpanded(key);
    const result: SidebarFamilyItem[] = [
      {
        kind: "agents",
        key,
        parentKey,
        depth,
        threads: children.map((child) => child.row.thread),
        expanded,
      },
    ];
    for (const section of sidebarRoleSections(parentKey, children)) {
      if (!expanded && !section.children.some((child) => child.hasRoute)) continue;
      const roleExpanded = sectionExpanded(section.key);
      result.push({
        kind: "role",
        key: section.key,
        parentKey: key,
        depth: depth + 1,
        role: section.role,
        threads: section.children.map((child) => child.row.thread),
        expanded: roleExpanded,
      });
      for (const child of section.children) {
        if ((expanded && roleExpanded) || child.hasRoute) {
          result.push(...flatten(child, depth + 2, section.key, true));
        }
      }
    }
    return result;
  }

  const rows = new Map(
    roots.map((thread) => {
      const node = build(thread);
      const isAgent = thread.lineage.parentThreadId !== null || thread.delegatedFrom != null;
      return [node.row.key, flatten(node, 0, undefined, isAgent)] as const;
    }),
  );
  if (projectAgents) {
    for (const [key, threads] of projectAgents) {
      rows.set(key, flattenAgents(key, threads.map(build), 0));
    }
  }
  return rows;
}

const SIDEBAR_AGENT_ROLES = [
  "implementation",
  "scientific",
  "review",
  "scientific_review",
  "design",
  "writer",
  "research",
  "scientific_research",
  "test",
  "other",
] as const;
export type SidebarAgentRole = (typeof SIDEBAR_AGENT_ROLES)[number];

function sidebarAgentRole(thread: Pick<EnvironmentThreadShell, "delegatedRole">) {
  const role = thread.delegatedRole;
  return isDelegationModelRole(role) ? role : "other";
}

export type SidebarFamilyItem =
  | SidebarFamilyRow
  | ({
      key: string;
      parentKey: string;
      depth: number;
      threads: readonly EnvironmentThreadShell[];
      expanded: boolean;
    } & ({ kind: "agents" } | { kind: "role"; role: SidebarAgentRole }));

function sidebarRoleSections<T extends { row: SidebarFamilyRow }>(
  parentKey: string,
  children: readonly T[],
) {
  const byRole = new Map<SidebarAgentRole, T[]>();
  for (const child of children) {
    const role = sidebarAgentRole(child.row.thread);
    const siblings = byRole.get(role);
    if (siblings === undefined) byRole.set(role, [child]);
    else siblings.push(child);
  }
  return SIDEBAR_AGENT_ROLES.flatMap((role) => {
    const children = byRole.get(role);
    return children === undefined
      ? []
      : [
          {
            key: `role:${parentKey}:${role}`,
            role,
            children: children.sort((a, b) =>
              b.row.thread.createdAt.localeCompare(a.row.thread.createdAt),
            ),
          },
        ];
  });
}

export type SidebarAgentState = "working" | "attention" | "failed";

/** How many threads are in each state; the caller decides each thread's state. */
export function countSidebarAgentStates<T>(
  threads: readonly T[],
  stateOf: (thread: T) => SidebarAgentState | null,
) {
  const counts: Record<SidebarAgentState, number> = { working: 0, attention: 0, failed: 0 };
  for (const thread of threads) {
    const state = stateOf(thread);
    if (state !== null) counts[state] += 1;
  }
  return counts;
}

export const sidebarRoleSectionLabels: Record<SidebarAgentRole, string> = {
  implementation: sidebarRoleLabels.implementation,
  scientific: sidebarRoleLabels.scientific,
  review: msg("Software Reviewers"),
  scientific_review: msg("Scientific Reviewers"),
  design: msg("Architects"),
  writer: msg("Writers"),
  research: sidebarRoleLabels.research,
  scientific_research: sidebarRoleLabels.scientific_research,
  test: msg("Testers"),
  other: msg("Subagents"),
};

export function sidebarAgentState(
  status: SidebarThreadStatus,
  running: boolean,
): SidebarAgentState | null {
  switch (status) {
    case "approval":
    case "input":
    case "request":
    case "limited":
      return "attention";
    case "failed":
      return "failed";
    case "preparing":
    case "working":
      return "working";
    case "waiting":
      // Blocked on a child is still a running turn; an idle session is not.
      return running ? "working" : null;
    default:
      return null;
  }
}

export function formatSidebarAgentStates(
  counts: Readonly<Record<SidebarAgentState, number>>,
  resolve: MFunctionType = mFallback,
  short = false,
) {
  const working =
    counts.working > 0
      ? { count: counts.working, label: resolve(msg("{count} working", { count: counts.working })) }
      : null;
  const details = [
    counts.attention > 0
      ? short
        ? resolve(msg("{count} waiting", { count: counts.attention }))
        : resolve(msg("{count} waiting on you", { count: counts.attention }))
      : null,
    counts.failed > 0 ? resolve(msg("{count} failed", { count: counts.failed })) : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return { working, details, text: [working?.label, details].filter(Boolean).join(" · ") };
}

export const sidebarAgentsSectionLabel = msg("Agents", {
  $context: "sidebar section for agent threads",
});

/**
 * Boring sidebar folders. Folders follow `groups` order and threads keep their
 * input order. A project with no threads gets a folder only when `keepEmpty` says so.
 * A thread whose project is in no group has no folder and is left out.
 */
export function groupSidebarThreadsByProject<
  TGroup extends {
    readonly projectKey: string;
    readonly memberProjectRefs: ReadonlyArray<{
      readonly environmentId: string;
      readonly projectId: string;
    }>;
  },
  TThread extends { readonly environmentId: string; readonly projectId: string },
>(groups: readonly TGroup[], threads: readonly TThread[], keepEmpty: (group: TGroup) => boolean) {
  const folders = groups.map((group) => ({ group, threads: [] as TThread[] }));
  const folderByProject = new Map<string, (typeof folders)[number]>();
  for (const folder of folders) {
    for (const ref of folder.group.memberProjectRefs) {
      folderByProject.set(`${ref.environmentId}:${ref.projectId}`, folder);
    }
  }
  for (const thread of threads) {
    folderByProject.get(`${thread.environmentId}:${thread.projectId}`)?.threads.push(thread);
  }
  return folders.filter((folder) => folder.threads.length > 0 || keepEmpty(folder.group));
}

export type ProjectSectionRow<F> =
  | {
      readonly kind: "section";
      readonly environmentId: EnvironmentId;
      readonly section: SidebarProjectSection;
      readonly id: string;
      readonly parent?: string;
      readonly depth: number;
      readonly collapsed: boolean;
      /** Folders anywhere under this section, so a closed section can show their work. */
      readonly folders: readonly F[];
    }
  | {
      readonly kind: "folder";
      readonly folder: F;
      readonly parent?: string;
      readonly depth: number;
      readonly sectionColor?: ProjectIconColor;
    };

export function projectSectionRows<
  F extends { readonly group: { readonly memberProjectRefs: readonly ScopedProjectRef[] } },
>(
  folders: readonly F[],
  layouts: ProjectThreadLayouts,
  collapsedById: ReadonlyMap<string, boolean>,
  scoped = false,
  visibility?: ReturnType<typeof sidebarVisibility>,
): ProjectSectionRow<F>[] {
  const rows: ProjectSectionRow<F>[] = [];
  const claimed = new Set<F>();
  const foldersByProject = new Map<string, F>();
  for (const folder of folders) {
    for (const member of folder.group.memberProjectRefs) {
      if (visibility?.isProjectHidden(member)) continue;
      foldersByProject.set(`${member.environmentId}:${member.projectId}`, folder);
    }
  }
  for (const [environmentId, layout] of layouts) {
    const sections = new Map(layout.sidebarProjectSections.map((section) => [section.id, section]));
    const childrenByParent = new Map<string, SidebarProjectSection[]>();
    const matchingSections = new Set<string>();
    for (const section of sections.values()) {
      if (section.parentId !== undefined) {
        const children = childrenByParent.get(section.parentId) ?? [];
        children.push(section);
        childrenByParent.set(section.parentId, children);
      }
      if (
        scoped &&
        section.projectKeys.some((key) => foldersByProject.has(`${environmentId}:${key}`))
      ) {
        for (
          let ancestor: SidebarProjectSection | undefined = section;
          ancestor && !matchingSections.has(ancestor.id);
        ) {
          matchingSections.add(ancestor.id);
          ancestor = ancestor.parentId ? sections.get(ancestor.parentId) : undefined;
        }
      }
    }
    const visited = new Set<string>();
    const walk = (
      section: SidebarProjectSection,
      parent: string | undefined,
      depth: number,
      hidden: boolean,
      ancestorFolders: readonly F[][],
    ) => {
      if (
        visited.has(section.id) ||
        visibility?.isSectionHidden(environmentId, section.id) ||
        (scoped && !matchingSections.has(section.id))
      )
        return;
      visited.add(section.id);
      const id = `project-section:${environmentId}:${section.id}`;
      const collapsed = collapsedById.get(id) ?? section.collapsed;
      const sectionFolders: F[] = [];
      const sinks = [...ancestorFolders, sectionFolders];
      if (!hidden)
        rows.push({
          kind: "section",
          environmentId,
          section,
          id,
          ...(parent === undefined ? {} : { parent }),
          depth,
          collapsed,
          folders: sectionFolders,
        });
      const children = childrenByParent.get(section.id) ?? [];
      const projects = new Set(section.projectKeys);
      const childByKey = new Map(children.map((child) => [`section:${child.id}`, child]));
      const childOrder = new Set([
        ...(section.childOrder ?? []),
        ...childByKey.keys(),
        ...projects,
      ]);
      for (const key of childOrder) {
        const child = childByKey.get(key);
        if (child) walk(child, id, depth + 1, hidden || collapsed, sinks);
        else if (projects.has(key)) {
          const folder = foldersByProject.get(`${environmentId}:${key}`);
          if (!folder || claimed.has(folder)) continue;
          claimed.add(folder);
          for (const sink of sinks) sink.push(folder);
          if (!hidden && !collapsed)
            rows.push({
              kind: "folder",
              folder,
              parent: id,
              depth: depth + 1,
              ...(section.color === undefined ? {} : { sectionColor: section.color }),
            });
        }
      }
    };
    for (const section of sections.values()) {
      if (!section.parentId || !sections.has(section.parentId))
        walk(section, undefined, 0, false, []);
    }
    for (const section of sections.values()) walk(section, undefined, 0, false, []);
  }

  const projectOrder = new Map<string, number>();
  for (const [environmentId, layout] of layouts) {
    for (const key of layout.projectOrder)
      projectOrder.set(`${environmentId}:${key}`, projectOrder.size);
  }
  const order = (folder: F) =>
    Math.min(
      ...folder.group.memberProjectRefs.map(
        ({ environmentId, projectId }) =>
          projectOrder.get(`${environmentId}:${projectId}`) ?? Infinity,
      ),
    );
  for (const folder of folders
    .filter(
      (folder) =>
        !claimed.has(folder) &&
        !folder.group.memberProjectRefs.every((ref) => visibility?.isProjectHidden(ref)),
    )
    .sort((a, b) => order(a) - order(b))) {
    rows.push({ kind: "folder", folder, depth: 0 });
  }
  return rows;
}
