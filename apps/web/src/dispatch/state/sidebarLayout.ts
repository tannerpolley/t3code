import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  sidebarSectionChildKeys,
  type EnvironmentId,
  type ProjectIconColor,
  type ProjectId,
  type ScopedProjectRef,
  type SidebarLayout,
  type SidebarLayoutMutation,
  type SidebarProjectSection,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";

import { toastManager } from "../../components/ui/toast";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const sidebarLayoutState = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => ({
    environmentId,
    record: AsyncResult.getOrElse(
      get(serverEnvironment.sidebarLayout({ environmentId, input: {} })),
      () => null,
    ),
    writable: get(serverEnvironment.updateSidebarLayout.permissionAtom(environmentId)),
  })),
);

const sidebarLayoutStates = Atom.family((key: string) =>
  Atom.make((get) =>
    key === "" ? [] : (key.split("\n") as EnvironmentId[]).map((id) => get(sidebarLayoutState(id))),
  ),
);

export function useSidebarLayout(environments: readonly EnvironmentId[], enabled = true) {
  const readable = useEnvironmentsWithScope(
    enabled ? environments.map((environmentId) => ({ environmentId })) : [],
    AuthOrchestrationReadScope,
  );
  const states = useAtomValue(
    sidebarLayoutStates(
      enabled ? environmentIdsKey(environments.filter((id) => readable.has(id))) : "",
    ),
  );
  const byEnvironment = new Map(states.map((state) => [state.environmentId, state]));
  const update = useAtomCommand(serverEnvironment.updateSidebarLayout, { reportFailure: false });
  const gt = useGT();
  const change = async (environmentId: EnvironmentId, mutation: SidebarLayoutMutation) => {
    const state = byEnvironment.get(environmentId);
    if (!state?.record || !state.writable) return false;
    const result = await update({
      environmentId,
      input: { revision: state.record.revision, mutation },
    });
    if (result._tag === "Success") return true;
    toastManager.add({ type: "error", title: gt`Could not save sidebar layout. Try again.` });
    return false;
  };
  return { byEnvironment, change };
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
  layouts: ReadonlyMap<EnvironmentId, SidebarLayout>,
  collapsedById: ReadonlyMap<string, boolean>,
  scoped = false,
): ProjectSectionRow<F>[] {
  const rows: ProjectSectionRow<F>[] = [];
  const claimed = new Set<F>();
  const foldersByProject = new Map<string, F>();
  for (const folder of folders) {
    for (const member of folder.group.memberProjectRefs) {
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
      if (visited.has(section.id) || (scoped && !matchingSections.has(section.id))) return;
      visited.add(section.id);
      const id = `project-section:${environmentId}:${section.id}`;
      const collapsed = collapsedById.get(id) ?? section.collapsed;
      const sectionFolders: F[] = [];
      const sinks = [...ancestorFolders, sectionFolders];
      if (!hidden) {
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
      }
      const children = childrenByParent.get(section.id) ?? [];
      const projects = new Set(section.projectKeys);
      const childByKey = new Map(children.map((child) => [`section:${child.id}`, child]));
      for (const key of sidebarSectionChildKeys(section, children)) {
        const child = childByKey.get(key);
        if (child) walk(child, id, depth + 1, hidden || collapsed, sinks);
        else if (projects.has(key)) {
          const folder = foldersByProject.get(`${environmentId}:${key}`);
          if (!folder || claimed.has(folder)) continue;
          claimed.add(folder);
          for (const sink of sinks) sink.push(folder);
          if (!hidden && !collapsed) {
            rows.push({
              kind: "folder",
              folder,
              parent: id,
              depth: depth + 1,
              ...(section.color === undefined ? {} : { sectionColor: section.color }),
            });
          }
        }
      }
    };
    for (const section of sections.values()) {
      if (!section.parentId || !sections.has(section.parentId)) {
        walk(section, undefined, 0, false, []);
      }
    }
    for (const section of sections.values()) walk(section, undefined, 0, false, []);
  }

  const projectOrder = new Map<string, number>();
  for (const [environmentId, layout] of layouts) {
    for (const key of layout.projectOrder) {
      projectOrder.set(`${environmentId}:${key}`, projectOrder.size);
    }
  }
  const order = (folder: F) =>
    Math.min(
      ...folder.group.memberProjectRefs.map(
        ({ environmentId, projectId }) =>
          projectOrder.get(`${environmentId}:${projectId}`) ?? Infinity,
      ),
    );
  for (const folder of folders
    .filter((folder) => !claimed.has(folder))
    .toSorted((a, b) => order(a) - order(b))) {
    rows.push({ kind: "folder", folder, depth: 0 });
  }
  return rows;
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
  layouts: ReadonlyMap<EnvironmentId, SidebarLayout>,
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
