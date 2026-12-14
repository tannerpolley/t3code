import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { SidebarFamilyRow } from "@t3tools/client-runtime/dispatch/sidebar-families";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { T, useGT } from "gt-react";
import type {
  CSSProperties,
  DragEventHandler,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";
import { ThreadHoverCardTrigger } from "~/components/ThreadHoverCard";
import type { SidebarSection } from "~/components/Sidebar.logic";
import type {
  SidebarProviderEntry,
  SidebarSweepAction,
} from "~/components/sidebar/SidebarThreadRow";
import type { SidebarRowItemId, SidebarRowLayout } from "~/components/sidebar/sidebarRowLayout";
import {
  SidebarLineageAgentIcon,
  SidebarLineageBranches,
  SidebarLineageCaret,
  SidebarLineageTime,
  sidebarLineageCaretInset,
  sidebarLineageInset,
} from "~/dispatch/components/SidebarLineage";
import { cn } from "~/lib/utils";
import { deriveCanInterruptRunningThread } from "~/session-logic";
import type { SidebarThreadSummary } from "~/types";

export const SIDEBAR_LINEAGE_DRAG_DISABLED = { draggable: true, droppable: true } as const;

export type SidebarThreadRowForkProps = {
  familyRow?: SidebarFamilyRow | undefined;
  onLineageExpansion?: ((key: string, expanded: boolean) => void) | undefined;
  /** Reserve the leading outer caret gutter on every row so threads align with or without children. */
  reserveLineageCaret?: boolean | undefined;
  /** A folder row under a project section, indented with its folder. */
  inSection?: boolean | undefined;
  /** A lineage child whose root parent sits inside a thread group outline. */
  inGroup?: boolean | undefined;
  /** A full card row rendered inside a boring sidebar project folder. */
  inFolderCard?: boolean | undefined;
};

type SidebarRowVariant = "card" | "slim" | "folder" | "folder-multiline" | "outline";

export function handleLineageKeyDown(
  event: ReactKeyboardEvent,
  familyRow: SidebarFamilyRow | undefined,
  onLineageExpansion: ((key: string, expanded: boolean) => void) | undefined,
): boolean {
  if (
    familyRow &&
    familyRow.childCount > 0 &&
    onLineageExpansion &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.nativeEvent.isComposing &&
    event.key === (familyRow.expanded ? "ArrowLeft" : "ArrowRight")
  ) {
    event.preventDefault();
    onLineageExpansion(familyRow.key, !familyRow.expanded);
    return true;
  }
  return false;
}

export function useSidebarRowLineage(
  props: SidebarThreadRowForkProps & {
    dragInGroup?: boolean | null | undefined;
    variant: SidebarRowVariant;
    preview?: boolean | undefined;
    sortable?: { isDragging: boolean } | undefined;
  },
  threadKey: string,
  subagentsLabel: string,
) {
  const gt = useGT();
  const { familyRow, onLineageExpansion } = props;
  const isChild = familyRow?.parentKey !== undefined;
  const hasGroupIndent = props.dragInGroup ?? props.variant === "outline";
  const reserveCaret = props.reserveLineageCaret === true && !props.preview;
  // Every parent's caret sits in the outer left gutter immediately before its row pill, level
  // with its first line, so nested child connectors drop straight down from it.
  const caret =
    familyRow && familyRow.childCount > 0 && onLineageExpansion && !props.sortable?.isDragging ? (
      <SidebarLineageCaret
        expanded={familyRow.expanded}
        onToggle={() => onLineageExpansion(familyRow.key, !familyRow.expanded)}
        actionFor={threadKey}
        style={
          isChild ? { insetInlineStart: sidebarLineageCaretInset(familyRow.branches) } : undefined
        }
        className={cn(
          "absolute z-20 w-4",
          isChild
            ? "inset-y-0.5"
            : cn(
                hasGroupIndent ? "start-5" : props.inSection ? "start-0" : "-start-2",
                props.variant === "card"
                  ? props.inFolderCard
                    ? "top-(--sidebar-content-inset) h-5"
                    : "top-[calc(var(--sidebar-content-inset)+--spacing(0.5))] h-5"
                  : props.variant === "folder-multiline" || props.variant === "outline"
                    ? "top-1.5 h-6"
                    : "inset-y-1",
              ),
        )}
      />
    ) : null;

  const indent = hasGroupIndent
    ? reserveCaret
      ? "group-caret"
      : undefined
    : props.inSection
      ? reserveCaret
        ? "section-caret"
        : "section"
      : reserveCaret
        ? "caret"
        : undefined;

  const itemProps = {
    "data-fork-caret": caret !== null ? ("true" as const) : undefined,
    "data-fork-folder-card":
      props.variant === "card" && props.inFolderCard ? ("true" as const) : undefined,
    "data-fork-indent": indent,
  };

  const canToggleSubagents =
    familyRow !== undefined && familyRow.childCount > 0 && onLineageExpansion !== undefined;
  const subagentsActionLabel = canToggleSubagents
    ? familyRow.expanded
      ? gt`Collapse child threads`
      : gt`Expand child threads`
    : null;
  const subagentsTooltip = subagentsActionLabel
    ? `${subagentsLabel} · ${subagentsActionLabel}`
    : subagentsLabel;
  const subagentsTriggerProps = canToggleSubagents
    ? {
        onPointerDown: (event: ReactPointerEvent) => event.stopPropagation(),
        onDoubleClick: (event: ReactMouseEvent) => event.stopPropagation(),
        onClick: (event: ReactMouseEvent) => {
          event.stopPropagation();
          onLineageExpansion(familyRow.key, !familyRow.expanded);
        },
      }
    : undefined;
  const subagentsTriggerClassName = canToggleSubagents
    ? "cursor-pointer rounded px-1 -mx-1 transition-colors hover:bg-accent/70 hover:text-foreground"
    : undefined;

  return {
    caret,
    itemProps,
    subagentsTooltip,
    subagentsTriggerProps,
    subagentsTriggerClassName,
  };
}

type SortableRootProps = {
  ref?: ((node: HTMLElement | null) => void) | undefined;
  style: CSSProperties | undefined;
  [key: string]: unknown;
};

type FileDropHandlers = {
  onDragEnter?: DragEventHandler<HTMLElement> | undefined;
  onDragOver?: DragEventHandler<HTMLElement> | undefined;
  onDragLeave?: DragEventHandler<HTMLElement> | undefined;
  onDrop?: DragEventHandler<HTMLElement> | undefined;
};

type IntentPrefetchHandlers = {
  readonly onPointerEnter: ((event: ReactPointerEvent<HTMLElement>) => void) | undefined;
  readonly onPointerLeave: ((event: ReactPointerEvent<HTMLElement>) => void) | undefined;
  readonly onPointerDown: ((event: ReactPointerEvent<HTMLElement>) => void) | undefined;
};

export function SidebarLineageChildRow(props: {
  rowProps: {
    thread: SidebarThreadSummary;
    variant: SidebarRowVariant;
    section?: SidebarSection | undefined;
    inSection?: boolean | undefined;
    inGroup?: boolean | undefined;
    lastInGroup?: boolean | undefined;
    activeGroup?: boolean | undefined;
    followsGroupDrag?: boolean | undefined;
    navigationParent?: string | undefined;
    layout: SidebarRowLayout;
    preview?: boolean | undefined;
    isRenaming: boolean;
    sweepAction: SidebarSweepAction | null;
    sortable?: { isDragging: boolean } | undefined;
  };
  familyRow: SidebarFamilyRow;
  caret: ReactNode;
  state: {
    canOperateThread: boolean;
    status: ThreadListStatus;
    topStatus: { readonly label: string; readonly className: string } | null;
    providerEntry: SidebarProviderEntry | null;
    showInstanceBadge: boolean;
    accessibility: { readonly label: string; readonly current?: "page" | undefined };
    rowSurfaceClassName: string;
  };
  sortableRootProps: SortableRootProps;
  rowRef: (row: HTMLElement | null) => (() => void) | undefined;
  dom: {
    fileDropHandlers: FileDropHandlers | null;
    intentPrefetch: IntentPrefetchHandlers;
    handleClick: (event: ReactMouseEvent) => void;
    handleDoubleClick: (event: ReactMouseEvent) => void;
    handleKeyDown: (event: ReactKeyboardEvent) => void;
    handleContextMenu: (event: ReactMouseEvent) => void;
  };
  slots: {
    detailsTooltip: ReactNode;
    compactBranch: ReactNode;
    draftIndicator: ReactNode;
    title: ReactNode;
    pinIndicator: ReactNode;
    hostPressureIcon: ReactNode;
    subagentsBadge: ReactNode;
    jumpHint: ReactNode;
    activityTime: ReactNode;
    dragDestination: ReactNode;
  };
}) {
  const gt = useGT();
  const { rowProps, familyRow, caret, state, sortableRootProps, rowRef, dom, slots } = props;
  const { thread, layout, variant } = rowProps;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const shows = (id: SidebarRowItemId) => !layout.hidden.some((token) => token.id === id);
  // A child keeps the layout's branch and provider order.
  const placedIds = [...layout.top, ...layout.middle, ...layout.bottom].map((token) => token.id);
  const branchAfterAgents =
    placedIds.includes("agents") && placedIds.indexOf("branch") > placedIds.indexOf("agents");
  const childBranch = shows("branch") ? slots.compactBranch : null;
  const isDragging = rowProps.sortable?.isDragging === true;

  return (
    <li
      data-thread-item={threadKey}
      data-lineage-root={familyRow.branches[0]?.parentKey}
      data-sidebar-section={rowProps.section}
      {...sortableRootProps}
      {...(dom.fileDropHandlers ?? {})}
      className={cn(
        "list-none relative",
        // A lineage child pads inline for its branches, so section/group indents are margins.
        rowProps.inGroup ? "ms-7" : rowProps.inSection && "ms-2",
        isDragging && "z-20",
        rowProps.followsGroupDrag && "z-20 bg-sidebar",
      )}
      style={{
        ...sortableRootProps.style,
        paddingInlineStart: sidebarLineageInset(familyRow.branches),
      }}
    >
      {rowProps.inGroup && !rowProps.lastInGroup ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute -start-4 -top-px bottom-0 w-px bg-current text-sidebar-foreground",
            rowProps.activeGroup ? "opacity-40" : "opacity-20",
          )}
        />
      ) : null}
      <SidebarLineageBranches branches={familyRow.branches} hasCaret={caret !== null} />
      {caret}
      <ThreadHoverCardTrigger
        card={slots.detailsTooltip}
        disabled={rowProps.isRenaming || isDragging || rowProps.preview}
        render={
          <div
            ref={rowRef}
            role="button"
            tabIndex={0}
            data-sidebar-row={threadKey}
            data-sidebar-parent={rowProps.navigationParent}
            aria-label={state.accessibility.label}
            aria-current={state.accessibility.current}
            data-testid={
              variant === "outline"
                ? "sidebar-row-outline"
                : variant === "slim"
                  ? "sidebar-row-slim"
                  : "sidebar-row-folder"
            }
            aria-busy={isRegeneratingTitle || undefined}
            className={cn(state.rowSurfaceClassName, "flex h-7 items-center gap-1.5 px-2.5")}
            onClick={dom.handleClick}
            onPointerEnter={dom.intentPrefetch.onPointerEnter}
            onPointerLeave={dom.intentPrefetch.onPointerLeave}
            onPointerDown={dom.intentPrefetch.onPointerDown}
            onDoubleClick={dom.handleDoubleClick}
            onKeyDown={dom.handleKeyDown}
            onContextMenu={dom.handleContextMenu}
          />
        }
      >
        {/* `contents` keeps one-line rows a single flex row. */}
        <div className="contents">
          {!branchAfterAgents ? childBranch : null}
          <SidebarLineageAgentIcon
            provider={state.providerEntry}
            hasInstanceBadge={state.showInstanceBadge}
            status={
              state.status !== "ready" &&
              !(state.status === "waiting" && thread.runtime?.status === "idle")
                ? state.topStatus
                : thread.latestRun?.status === "failed"
                  ? {
                      label: gt({ context: "thread status" })`Failed`,
                      className: "text-error-foreground",
                    }
                  : thread.latestRun?.status === "completed"
                    ? { label: gt`Done`, className: "text-success-foreground" }
                    : state.topStatus
            }
          />
          {branchAfterAgents ? childBranch : null}
          {slots.draftIndicator}
          {slots.title}
          {slots.pinIndicator}
          {slots.hostPressureIcon}
          {!shows("subagents") ? null : slots.subagentsBadge}
          {isRegeneratingTitle ? (
            <span role="status" className="sr-only">
              <T>Regenerating title</T>
            </span>
          ) : null}
          {slots.jumpHint ?? (
            <SidebarLineageTime
              time={slots.activityTime}
              interruptibleThread={
                state.canOperateThread && deriveCanInterruptRunningThread(true, thread.runtime)
                  ? threadRef
                  : null
              }
            />
          )}
          {rowProps.sweepAction !== null ? slots.dragDestination : null}
        </div>
      </ThreadHoverCardTrigger>
    </li>
  );
}
