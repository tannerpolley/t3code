import { useDraggable, useDroppable } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { msg, useMessages } from "gt-react";

import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { cn } from "~/lib/utils";
import { useUiStateStore } from "~/uiStateStore";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

/** The most urgent status among threads a folder or section keeps out of view. */
export function SidebarFolderStatusDot(props: { threads: readonly EnvironmentThreadShell[] }) {
  const m = useMessages();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const dot = resolveSidebarFolderDot(
    props.threads.map((thread) => ({
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
    })),
  );
  return dot ? (
    <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
      <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
    </span>
  ) : null;
}

/** Lifting and landing marks shared by the folder and section header rows. */
export function useSidebarHeaderDrag(input: {
  id: string;
  draggable: boolean;
  droppable: boolean;
  dropEdge: "before" | "after" | "into" | undefined;
  /** Folder headers sit tighter and indent when nested under a section. */
  sectionRowId?: string | null;
}) {
  const { listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: input.id,
    disabled: !input.draggable,
  });
  const { setNodeRef: setDropNodeRef } = useDroppable({
    id: input.id,
    disabled: !input.droppable,
  });
  return {
    listeners,
    // Not named `ref`: the compiler would treat the whole result as a ref.
    setNode: (node: HTMLLIElement | null) => {
      setNodeRef(node);
      setDropNodeRef(node);
    },
    style: { transform: CSS.Translate.toString(transform) },
    className: cn(
      "relative list-none first:mt-0",
      input.sectionRowId !== undefined ? "group/project-folder mt-1" : "mt-2",
      input.sectionRowId != null && "ps-2",
      isDragging && "z-20",
      input.dropEdge === "before" &&
        "before:absolute before:inset-x-2 before:-top-1 before:h-0.5 before:bg-primary",
      input.dropEdge === "after" &&
        "after:absolute after:inset-x-2 after:-bottom-1 after:h-0.5 after:bg-primary",
    ),
  };
}
