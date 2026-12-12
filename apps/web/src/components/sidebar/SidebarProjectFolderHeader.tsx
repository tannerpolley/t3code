import { useDraggable, useDroppable } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { ContextMenuSource } from "@t3tools/contracts";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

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

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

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
      "relative mt-2 list-none first:mt-0",
      isDragging && "z-20",
      input.dropEdge === "before" &&
        "before:absolute before:inset-x-2 before:-top-1 before:h-0.5 before:bg-primary",
      input.dropEdge === "after" &&
        "after:absolute after:inset-x-2 after:-bottom-1 after:h-0.5 after:bg-primary",
    ),
  };
}

/**
 * A project folder in the boring sidebar. It reads like a shelf header: a trailing
 * count and chevron, with the count only while closed and a status dot whenever hidden
 * threads need you.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  dynamicFolderIcons?: boolean | undefined;
  hiddenThreads: readonly EnvironmentThreadShell[];
  /** The section header row this folder sits under. */
  sectionRowId: string | null;
  draggable: boolean;
  droppable: boolean;
  dropEdge: "before" | "after" | undefined;
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  onContextMenu: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const { group, collapsed, hiddenThreads } = props;
  const rowId = sidebarFolderRowId(group.projectKey);
  const { setNode, ...drag } = useSidebarHeaderDrag({
    id: rowId,
    draggable: props.draggable,
    droppable: props.droppable,
    dropEdge: props.dropEdge,
  });
  const hasCount = collapsed && hiddenThreads.length > 0;
  return (
    <li
      data-testid="sidebar-project-folder"
      ref={setNode}
      style={drag.style}
      className={cn(
        "group/project-folder",
        drag.className,
        "mt-1",
        props.sectionRowId !== null && "ps-2",
      )}
    >
      <button
        type="button"
        {...drag.listeners}
        data-sidebar-row={rowId}
        data-sidebar-parent={props.sectionRowId ?? undefined}
        data-project-folder={group.projectKey}
        aria-expanded={!collapsed}
        onClick={() => props.onToggle(group)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-thread-move-over:bg-sidebar-row-hover data-thread-move-over:ring-1 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70"
      >
        <ProjectFavicon
          project={group}
          open={Boolean(props.dynamicFolderIcons && !collapsed)}
          fallbackProjects={groupIconFallbacks(group.memberProjects, group)}
          className="size-4 shrink-0"
        />
        <span
          className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90"
          dir={textDirection(group.displayName)}
        >
          {group.displayName}
        </span>
        <SidebarFolderStatusDot threads={hiddenThreads} />
        {/* Widens to the new-thread button while it shows; empty, it also gives back its flex gap. */}
        <span
          className={cn(
            "flex min-w-0 shrink-0 justify-end group-hover/project-folder:min-w-4 group-has-[[data-sidebar-action-for]:focus]/project-folder:min-w-4 pointer-coarse:min-w-4",
            !hasCount &&
              "-ml-2.5 group-hover/project-folder:ml-0 group-has-[[data-sidebar-action-for]:focus]/project-folder:ml-0 pointer-coarse:ml-0",
          )}
        >
          {hasCount ? (
            <span className="text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
              {hiddenThreads.length}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {/* Sits over the count, which hides on hover or focus, and left of the chevron. */}
      <span className="absolute inset-y-0 right-6 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for={rowId}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`New thread in ${{ project: group.displayName }}`}
              onClick={() => props.onNewThread(group)}
            />
          }
          label={
            <>
              <T>
                New thread in <Var>{group.displayName}</Var>
              </T>
            </>
          }
        >
          <PlusIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
});
