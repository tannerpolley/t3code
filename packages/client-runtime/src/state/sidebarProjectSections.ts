/**
 * Boring-sidebar project sections: how they group folders, and the immutable edits to them.
 * Each environment stores its own sections and project order in its server settings.
 */
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { SidebarProjectSection } from "@t3tools/contracts/settings";

export interface SidebarProjectLayout {
  readonly sidebarProjectSections: ReadonlyArray<SidebarProjectSection>;
  readonly sidebarProjectOrder: ReadonlyArray<ProjectId>;
}

interface SectionFolder {
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
}

export type ProjectSectionRow<F> =
  | {
      readonly kind: "section";
      readonly id: string;
      readonly environmentId: EnvironmentId;
      readonly section: SidebarProjectSection;
      readonly collapsed: boolean;
      /** Listed even while the section is closed. */
      readonly folders: ReadonlyArray<F>;
    }
  | {
      readonly kind: "folder";
      readonly folder: F;
      /** The environment whose layout places the folder; null when none can. */
      readonly environmentId: EnvironmentId | null;
      readonly sectionId: string | null;
      readonly sectionRowId: string | null;
    };

export const PROJECT_SECTION_ROW_PREFIX = "project-section:";

export function folderProjectIds(folder: SectionFolder, environmentId: EnvironmentId): ProjectId[] {
  return folder.memberProjectRefs
    .filter((ref) => ref.environmentId === environmentId)
    .map((ref) => ref.projectId);
}

/**
 * Sections with their folders, then the unsectioned folders. A folder grouped across
 * environments joins the first section that lists any of its projects.
 */
export function buildProjectSectionRows<F extends SectionFolder>(
  folders: ReadonlyArray<F>,
  sectionsByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<SidebarProjectSection>>,
  projectOrderByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<ProjectId>>,
  collapseOverrides: ReadonlyMap<string, boolean>,
  /** The list shows only some projects, so a section without one is left out. */
  scoped: boolean,
): ProjectSectionRow<F>[] {
  // Sorted so every device lists environments' sections in the same order.
  const environmentIds = [...sectionsByEnv.keys()].sort();
  const folderByProject = new Map<string, F>();
  for (const folder of folders) {
    for (const ref of folder.memberProjectRefs) {
      folderByProject.set(`${ref.environmentId}:${ref.projectId}`, folder);
    }
  }
  const rows: ProjectSectionRow<F>[] = [];
  const claimed = new Set<F>();
  for (const environmentId of environmentIds) {
    for (const section of sectionsByEnv.get(environmentId) ?? []) {
      const sectionFolders: F[] = [];
      for (const projectId of section.projectIds) {
        const folder = folderByProject.get(`${environmentId}:${projectId}`);
        if (folder === undefined || claimed.has(folder)) continue;
        claimed.add(folder);
        sectionFolders.push(folder);
      }
      if (scoped && sectionFolders.length === 0) continue;
      const id = `${PROJECT_SECTION_ROW_PREFIX}${environmentId}:${section.id}`;
      const collapsed = collapseOverrides.get(id) ?? section.collapsed;
      rows.push({
        kind: "section",
        id,
        environmentId,
        section,
        collapsed,
        folders: sectionFolders,
      });
      if (collapsed) continue;
      for (const folder of sectionFolders) {
        rows.push({
          kind: "folder",
          folder,
          environmentId,
          sectionId: section.id,
          sectionRowId: id,
        });
      }
    }
  }
  const rank = new Map<string, number>();
  for (const environmentId of environmentIds) {
    for (const projectId of projectOrderByEnv.get(environmentId) ?? []) {
      rank.set(`${environmentId}:${projectId}`, rank.size);
    }
  }
  // Unranked folders keep their incoming order, after the ranked ones.
  const rankOf = (folder: F) =>
    Math.min(
      rank.size,
      ...folder.memberProjectRefs.map(
        (ref) => rank.get(`${ref.environmentId}:${ref.projectId}`) ?? rank.size,
      ),
    );
  // `filter` returned a new array; Hermes has no `toSorted`.
  const unsectioned = folders.filter((folder) => !claimed.has(folder));
  for (const folder of unsectioned.sort((left, right) => rankOf(left) - rankOf(right))) {
    rows.push({
      kind: "folder",
      folder,
      environmentId: environmentIds.find((id) => folderProjectIds(folder, id).length > 0) ?? null,
      sectionId: null,
      sectionRowId: null,
    });
  }
  return rows;
}

/** Puts `ordered` into the slots its items held; unlisted items stay where they are. */
function mergeOrder<T>(current: ReadonlyArray<T>, ordered: ReadonlyArray<T>): T[] {
  const listed = new Set(ordered);
  let next = 0;
  const merged = current.flatMap((item) => {
    if (!listed.has(item)) return [item];
    return next < ordered.length ? [ordered[next++]!] : [];
  });
  return [...merged, ...ordered.slice(next)];
}

function updateSection(
  layout: SidebarProjectLayout,
  sectionId: string,
  update: (section: SidebarProjectSection) => SidebarProjectSection,
): SidebarProjectLayout {
  return {
    ...layout,
    sidebarProjectSections: layout.sidebarProjectSections.map((section) =>
      section.id === sectionId ? update(section) : section,
    ),
  };
}

function withoutProjects(
  layout: SidebarProjectLayout,
  projectIds: ReadonlyArray<ProjectId>,
): SidebarProjectLayout {
  const removed = new Set(projectIds);
  const keep = (id: ProjectId) => !removed.has(id);
  return {
    sidebarProjectSections: layout.sidebarProjectSections.map((section) =>
      section.projectIds.every(keep)
        ? section
        : { ...section, projectIds: section.projectIds.filter(keep) },
    ),
    sidebarProjectOrder: layout.sidebarProjectOrder.filter(keep),
  };
}

export function addSection(
  layout: SidebarProjectLayout,
  input: {
    readonly id: string;
    readonly name: string;
    readonly projectIds?: ReadonlyArray<ProjectId>;
  },
): SidebarProjectLayout {
  const projectIds = input.projectIds ?? [];
  const base = withoutProjects(layout, projectIds);
  return {
    ...base,
    sidebarProjectSections: [
      ...base.sidebarProjectSections,
      { id: input.id, name: input.name, projectIds, collapsed: false },
    ],
  };
}

export function renameSection(layout: SidebarProjectLayout, sectionId: string, name: string) {
  return updateSection(layout, sectionId, (section) => ({ ...section, name }));
}

export function setSectionColor(
  layout: SidebarProjectLayout,
  sectionId: string,
  color: ProjectIconColor | null,
) {
  return updateSection(layout, sectionId, ({ color: _previous, ...section }) =>
    color === null ? section : { ...section, color },
  );
}

export function toggleSectionCollapsed(layout: SidebarProjectLayout, sectionId: string) {
  return updateSection(layout, sectionId, (section) => ({
    ...section,
    collapsed: !section.collapsed,
  }));
}

/** The section's projects return to the unsectioned list. */
export function deleteSection(
  layout: SidebarProjectLayout,
  sectionId: string,
): SidebarProjectLayout {
  return {
    ...layout,
    sidebarProjectSections: layout.sidebarProjectSections.filter(
      (section) => section.id !== sectionId,
    ),
  };
}

/** `sectionId` null orders the unsectioned list. */
export function reorderProjectsInSection(
  layout: SidebarProjectLayout,
  sectionId: string | null,
  orderedProjectIds: ReadonlyArray<ProjectId>,
): SidebarProjectLayout {
  return sectionId === null
    ? {
        ...layout,
        sidebarProjectOrder: mergeOrder(layout.sidebarProjectOrder, orderedProjectIds),
      }
    : updateSection(layout, sectionId, (section) => ({
        ...section,
        projectIds: mergeOrder(section.projectIds, orderedProjectIds),
      }));
}

/**
 * Moves projects to a section, or out of all of them with null. `orderedProjectIds` is the
 * destination's new order including the moved ones, so a positioned drop saves in one write.
 */
export function moveProjectsToSection(
  layout: SidebarProjectLayout,
  projectIds: ReadonlyArray<ProjectId>,
  sectionId: string | null,
  orderedProjectIds?: ReadonlyArray<ProjectId>,
): SidebarProjectLayout {
  if (
    sectionId !== null &&
    !layout.sidebarProjectSections.some((section) => section.id === sectionId)
  ) {
    return layout;
  }
  const base = withoutProjects(layout, projectIds);
  const moved =
    sectionId === null
      ? base
      : updateSection(base, sectionId, (section) => ({
          ...section,
          projectIds: [...section.projectIds, ...projectIds],
        }));
  return orderedProjectIds === undefined
    ? moved
    : reorderProjectsInSection(moved, sectionId, orderedProjectIds);
}

export function reorderSections(
  layout: SidebarProjectLayout,
  orderedSectionIds: ReadonlyArray<string>,
): SidebarProjectLayout {
  const byId = new Map(layout.sidebarProjectSections.map((section) => [section.id, section]));
  return {
    ...layout,
    sidebarProjectSections: mergeOrder(
      layout.sidebarProjectSections.map((section) => section.id),
      orderedSectionIds,
    ).flatMap((id) => {
      const section = byId.get(id);
      return section ? [section] : [];
    }),
  };
}
