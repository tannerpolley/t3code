import { closestCenter, type CollisionDetection } from "@dnd-kit/core";
import { arrayMove } from "@dnd-kit/sortable";
import {
  folderProjectIds,
  moveProjectsToSection,
  reorderProjectsInSection,
  reorderSections,
  type ProjectSectionRow,
  type SidebarProjectLayout,
} from "@t3tools/client-runtime/state/sidebar-project-sections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

/**
 * Collisions for dragging a project folder or section header. Everything but its targets is
 * left out before measuring, so a thread row or shelf marker can never swallow the drop.
 */
export function createSidebarLayoutCollisionDetection(
  isTarget: (id: string) => boolean,
): CollisionDetection {
  return (args) =>
    closestCenter({
      ...args,
      droppableContainers: args.droppableContainers.filter(
        ({ id }) => id === args.active.id || isTarget(String(id)),
      ),
    }).slice(0, 1);
}

export interface SidebarProjectSectionDrop {
  readonly environmentId: EnvironmentId;
  /** Where the line shows against the target, or "into" a section header. */
  readonly edge: "before" | "after" | "into";
  readonly edit: (layout: SidebarProjectLayout) => SidebarProjectLayout;
}

/**
 * Drops between the boring sidebar's folder and section headers, by tree row id. Projects drop
 * on a folder or section header, sections on another header, all within one environment.
 */
export function createSidebarProjectSectionDrag<
  F extends { readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef> },
>(input: {
  rows: ReadonlyArray<ProjectSectionRow<F>>;
  writable: ReadonlySet<EnvironmentId>;
  /** Only some projects are listed, so ordering the unsectioned ones would lift them. */
  scoped: boolean;
  folderRowId: (folder: F) => string;
}) {
  type List = { environmentId: EnvironmentId; sectionId: string | null; folders: F[] };
  const lists = new Map<string, List>();
  const folders = new Map<string, { list: List; folder: F }>();
  const sections = new Map<string, Extract<ProjectSectionRow<F>, { kind: "section" }>>();
  for (const row of input.rows) {
    if (row.environmentId === null || !input.writable.has(row.environmentId)) continue;
    if (row.kind === "section") {
      sections.set(row.id, row);
      continue;
    }
    const key = `${row.environmentId}:${row.sectionId ?? ""}`;
    const list = lists.get(key) ?? {
      environmentId: row.environmentId,
      sectionId: row.sectionId,
      folders: [],
    };
    lists.set(key, list);
    list.folders.push(row.folder);
    folders.set(input.folderRowId(row.folder), { list, folder: row.folder });
  }
  const sectionsIn = (environmentId: EnvironmentId) =>
    [...sections.values()].filter((row) => row.environmentId === environmentId);
  const idsOf = (list: ReadonlyArray<F>, environmentId: EnvironmentId) =>
    list.flatMap((folder) => folderProjectIds(folder, environmentId));

  const drop = (activeId: string, overId: string): SidebarProjectSectionDrop | null => {
    if (activeId === overId) return null;
    const overSection = sections.get(overId);
    const activeSection = sections.get(activeId);
    if (activeSection) {
      const { environmentId } = activeSection;
      if (overSection?.environmentId !== environmentId) return null;
      const ids = sectionsIn(environmentId).map((row) => row.section.id);
      const from = ids.indexOf(activeSection.section.id);
      const to = ids.indexOf(overSection.section.id);
      return {
        environmentId,
        edge: from < to ? "after" : "before",
        edit: (layout) => reorderSections(layout, arrayMove(ids, from, to)),
      };
    }
    const source = folders.get(activeId);
    if (!source) return null;
    const { environmentId } = source.list;
    const projectIds = idsOf([source.folder], environmentId);
    if (overSection) {
      const sectionId = overSection.section.id;
      return overSection.environmentId === environmentId && sectionId !== source.list.sectionId
        ? {
            environmentId,
            edge: "into",
            edit: (layout) => moveProjectsToSection(layout, projectIds, sectionId),
          }
        : null;
    }
    const target = folders.get(overId);
    if (target?.list.environmentId !== environmentId) return null;
    const { sectionId, folders: siblings } = target.list;
    const ordersTarget = sectionId !== null || !input.scoped;
    const to = siblings.indexOf(target.folder);
    if (target.list === source.list) {
      if (!ordersTarget) return null;
      const from = siblings.indexOf(source.folder);
      const ordered = idsOf(arrayMove(siblings, from, to), environmentId);
      return {
        environmentId,
        edge: from < to ? "after" : "before",
        edit: (layout) => reorderProjectsInSection(layout, sectionId, ordered),
      };
    }
    // shortcut: a project from another list lands before the target, so the end of the
    // unsectioned list takes a second drag; split the row in halves if that grates.
    const ordered = ordersTarget
      ? idsOf(siblings.toSpliced(to, 0, source.folder), environmentId)
      : undefined;
    return {
      environmentId,
      edge: "before",
      edit: (layout) => moveProjectsToSection(layout, projectIds, sectionId, ordered),
    };
  };

  return {
    drop,
    has: (id: string) => folders.has(id) || sections.has(id),
    canDragFolder: (id: string) => {
      const list = folders.get(id)?.list;
      return (
        list !== undefined && (list.folders.length > 1 || sectionsIn(list.environmentId).length > 0)
      );
    },
    canDragSection: (id: string) => {
      const row = sections.get(id);
      return row !== undefined && sectionsIn(row.environmentId).length > 1;
    },
  };
}
