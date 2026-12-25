import type { CollisionDetection, DragOverEvent } from "@dnd-kit/core";
import {
  PROJECT_SECTION_ROW_PREFIX,
  type ProjectSectionRow,
  type SidebarProjectLayout,
} from "@t3tools/client-runtime/state/sidebar-project-sections";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useState } from "react";

import { sidebarFolderRowId } from "~/components/sidebar/SidebarProjectFolderHeader";
import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { useUiStateStore } from "~/uiStateStore";
import {
  createSidebarLayoutCollisionDetection,
  createSidebarProjectSectionDrag,
} from "./projectSectionDrag";

const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];

export interface SidebarFolderDragItem {
  readonly group: SidebarProjectSnapshot;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
}

/** The thread rows listed directly under a folder or section header. */
export function sectionRowThreads(
  row: ProjectSectionRow<{ readonly threads: readonly EnvironmentThreadShell[] }>,
): readonly EnvironmentThreadShell[] {
  // Closed sections hide their projects and threads instead of floating an orphan thread.
  return row.kind === "folder" ? row.folder.threads : EMPTY_THREADS;
}

/** By id, not `sectionDrag.has`: keeps callers' React Compiler ref caching intact. */
export function isSidebarHeaderDragId(activeKey: string): boolean {
  return activeKey.startsWith("folder:") || activeKey.startsWith(PROJECT_SECTION_ROW_PREFIX);
}

export function useSidebarFolderDrag<F extends SidebarFolderDragItem>(input: {
  projectFolders: ReadonlyArray<F> | null;
  projectRows: ReadonlyArray<ProjectSectionRow<F>> | null;
  sectionsEnabled: boolean;
  scoped: boolean;
  writable: ReadonlySet<EnvironmentId>;
  onSectionChange: (
    environmentId: EnvironmentId,
    edit: (layout: SidebarProjectLayout) => SidebarProjectLayout,
  ) => Promise<boolean> | void;
}) {
  const sidebarProjectSortOrder = useClientSettings((settings) => settings.sidebarProjectSortOrder);
  const [folderDrag, setFolderDrag] = useState<{
    readonly activeId: string;
    readonly overId: string | null;
  } | null>(null);

  const sectionDrag =
    input.projectRows === null
      ? null
      : createSidebarProjectSectionDrag({
          rows: input.projectRows,
          writable: input.writable,
          scoped: input.scoped,
          folderRowId: (folder) => sidebarFolderRowId(folder.group.projectKey),
        });
  const manualFolders =
    input.projectFolders !== null && !input.sectionsEnabled && !input.scoped
      ? input.projectFolders.filter((folder) => !folder.group.archived)
      : null;
  const manualFolderIds =
    manualFolders !== null && manualFolders.length > 1
      ? manualFolders.map((folder) => sidebarFolderRowId(folder.group.projectKey))
      : null;
  const manualFolderDrop = (activeId: string, overId: string) => {
    if (manualFolderIds === null || activeId === overId) return null;
    const from = manualFolderIds.indexOf(activeId);
    const to = manualFolderIds.indexOf(overId);
    if (from < 0 || to < 0) return null;
    return { from, to, edge: from < to ? ("after" as const) : ("before" as const) };
  };
  const folderDrop =
    folderDrag?.overId == null
      ? null
      : (sectionDrag?.drop(folderDrag.activeId, folderDrag.overId) ??
        manualFolderDrop(folderDrag.activeId, folderDrag.overId));

  const draggedHeaderGone =
    folderDrag !== null &&
    sectionDrag?.has(folderDrag.activeId) !== true &&
    manualFolderIds?.includes(folderDrag.activeId) !== true;

  const collisionDetection: CollisionDetection | null =
    folderDrag !== null
      ? createSidebarLayoutCollisionDetection(
          (id) =>
            sectionDrag?.drop(folderDrag.activeId, id) != null ||
            manualFolderDrop(folderDrag.activeId, id) !== null,
        )
      : null;

  const clear = useStableCallback(() => setFolderDrag(null));
  const start = useStableCallback((activeId: string) => setFolderDrag({ activeId, overId: null }));
  const over = useStableCallback((event: DragOverEvent) => {
    const overId = event.over === null ? null : String(event.over.id);
    setFolderDrag((current) => current && { ...current, overId });
  });
  const handleEnd = (activeId: string, overId: string | number | undefined) => {
    const headerDrop = overId === undefined ? null : sectionDrag?.drop(activeId, String(overId));
    if (headerDrop) {
      void input.onSectionChange(headerDrop.environmentId, headerDrop.edit);
      return;
    }
    const manualDrop = overId === undefined ? null : manualFolderDrop(activeId, String(overId));
    if (manualDrop && manualFolders !== null) {
      useUiStateStore.getState().reorderProjects(
        manualFolders.map((folder) => folder.group),
        manualDrop.from,
        manualDrop.to,
      );
      if (sidebarProjectSortOrder !== "manual") {
        void updateClientSettings({ sidebarProjectSortOrder: "manual" });
      }
    }
  };

  const sectionHeaderProps = (rowId: string) => ({
    draggable: sectionDrag?.canDragSection(rowId) === true,
    droppable: sectionDrag?.has(rowId) === true,
    dropEdge: folderDrag?.overId === rowId ? folderDrop?.edge : undefined,
  });

  const folderHeaderProps = (folderRow: string) => ({
    draggable:
      sectionDrag?.canDragFolder(folderRow) === true ||
      manualFolderIds?.includes(folderRow) === true,
    droppable:
      sectionDrag?.has(folderRow) === true || manualFolderIds?.includes(folderRow) === true,
    dropEdge:
      folderDrag?.overId === folderRow && folderDrop?.edge !== "into"
        ? folderDrop?.edge
        : undefined,
  });

  return {
    active: folderDrag !== null,
    draggedHeaderGone,
    collisionDetection,
    clear,
    start,
    over,
    handleEnd,
    sectionHeaderProps,
    folderHeaderProps,
  };
}
