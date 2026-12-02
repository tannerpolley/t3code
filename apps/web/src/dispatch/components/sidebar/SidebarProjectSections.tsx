import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  countSidebarAgentStates,
  formatSidebarAgentStates,
  sidebarRoleSectionLabels,
  sidebarAgentsSectionLabel,
  type SidebarAgentRole,
} from "@t3tools/client-runtime/state/sidebar-families";
import type { ContextMenuSource, ProjectIconColor } from "@t3tools/contracts";
import { ChevronDownIcon, FolderIcon, FolderOpenIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { memo, useRef, useState } from "react";

import { cn } from "../../../lib/utils";
import { contextMenuSourceOf } from "../../../contextMenuSource";
import { projectIconColorClassName } from "../../../projectIconColors";
import { useUiStateStore } from "../../../uiStateStore";
import {
  resolveSidebarAgentState,
  resolveThreadLastVisitedAt,
} from "../../../components/Sidebar.logic";
import { Button } from "../../../components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../../components/ui/dialog";
import { Input } from "../../../components/ui/input";
import { SidebarGroup } from "../../../components/ui/sidebar";
import { ProjectWaitingDot } from "./ProjectWaitingDot";
import { SidebarCollapsibleSection } from "./SidebarCollapsibleSection";
import { SidebarRunningCount } from "../../../components/sidebar/SidebarRunningCount";

export function SidebarProjectSectionHeader(props: {
  id: string;
  name: string;
  color?: ProjectIconColor | undefined;
  parent?: string | undefined;
  depth: number;
  collapsed: boolean;
  waiting?: boolean;
  // Threads in a closed section's projects; empty while it is open.
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: () => void;
  onContextMenu: (position: { x: number; y: number }, source: ContextMenuSource) => void;
}) {
  const SectionIcon = props.collapsed ? FolderIcon : FolderOpenIcon;
  const { working, details } = useSidebarAgentStateSummary(props.hiddenThreads, true);
  return (
    <li className="mt-2 list-none first:mt-0">
      <button
        type="button"
        data-sidebar-row={props.id}
        data-sidebar-parent={props.parent}
        data-testid="sidebar-project-section"
        aria-expanded={!props.collapsed}
        onClick={props.onToggle}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
        }}
        style={{
          paddingInlineStart: `calc(var(--sidebar-row-content-inset) + ${Math.min(props.depth, 3) * 10}px)`,
        }}
        className="group/section-toggle flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left text-sidebar-foreground outline-none transition-colors hover:bg-sidebar-row-hover active:bg-sidebar-row-active focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <SectionIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            props.color ? projectIconColorClassName(props.color) : "text-sidebar-muted-foreground",
          )}
        />
        <span className="min-w-0 flex-1 truncate text-(length:--sidebar-section-text-size,var(--text-sm)) leading-tight font-semibold">
          {props.name}
        </span>
        {props.waiting && <ProjectWaitingDot />}
        <SidebarStateSummary
          working={working}
          details={details}
          className="shrink text-xs text-sidebar-muted-foreground"
        />
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-[color,transform] group-hover/section-toggle:text-sidebar-foreground group-active/section-toggle:text-sidebar-foreground",
            props.collapsed && "-rotate-90",
          )}
        />
      </button>
    </li>
  );
}

/** A spinner with the working count, then any waiting or failed counts. */
export function SidebarStateSummary(props: {
  working: { count: number; label: string } | null;
  details: string;
  className?: string;
}) {
  const { working, details } = props;
  if (!working && !details) return null;
  return (
    <span className={cn("flex min-w-0 items-center gap-1 tabular-nums", props.className)}>
      {working && <SidebarRunningCount kind="agent" count={working.count} label={working.label} />}
      {working && details && <span aria-hidden>·</span>}
      {details && <span className="truncate">{details}</span>}
    </span>
  );
}

/** Counts the given threads by state, reading the same visit times as their rows. */
export function useSidebarAgentStateSummary(
  threads: readonly EnvironmentThreadShell[],
  short = false,
) {
  const messages = useMessages();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const counts = countSidebarAgentStates(threads, (thread) =>
    resolveSidebarAgentState({
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
    }),
  );
  return formatSidebarAgentStates(counts, messages, short);
}

export function SidebarRunningTotal({ threads }: { threads: readonly EnvironmentThreadShell[] }) {
  const gt = useGT();
  const { working } = useSidebarAgentStateSummary(
    threads.filter(
      (thread) => !thread.archivedAt && !thread.lineage.sideChat && !thread.lineage.workflowStep,
    ),
  );
  const count = working?.count ?? 0;
  const label = gt("{count, plural, one {{count} running agent} other {{count} running agents}}", {
    count,
  });
  return (
    <SidebarGroup className="shrink-0">
      <div role="status" className="flex justify-end pe-(--sidebar-row-content-inset)">
        <SidebarStateSummary
          working={{ count, label }}
          details=""
          className="me-5.5 text-xs text-sidebar-muted-foreground"
        />
      </div>
    </SidebarGroup>
  );
}

export function SidebarHiddenRunningCount({
  threads,
}: {
  threads: readonly EnvironmentThreadShell[];
}) {
  const { working } = useSidebarAgentStateSummary(threads);
  return working ? (
    <SidebarRunningCount
      kind="agent"
      count={working.count}
      label={working.label}
      className="text-xs"
    />
  ) : null;
}

export const SidebarAgentSectionHeader = memo(function SidebarAgentSectionHeader(props: {
  id: string;
  role?: SidebarAgentRole;
  parent: string;
  depth: number;
  familyDepth: number;
  collapsed: boolean;
  threads: readonly EnvironmentThreadShell[];
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: (id: string, all: boolean) => void;
}) {
  const messages = useMessages();
  const { working, details } = useSidebarAgentStateSummary(
    props.collapsed ? props.hiddenThreads : props.threads,
  );
  return (
    <li className="list-none">
      <SidebarCollapsibleSection
        id={props.id}
        parent={props.parent}
        depth={props.depth}
        familyDepth={props.familyDepth}
        collapsed={props.collapsed}
        onToggle={props.onToggle}
        testId={props.role === undefined ? "sidebar-agents-section" : "sidebar-role-section"}
        label={messages(
          props.role === undefined
            ? sidebarAgentsSectionLabel
            : sidebarRoleSectionLabels[props.role],
        )}
      >
        <span className="tabular-nums">{props.threads.length}</span>
        <SidebarStateSummary
          working={props.collapsed ? working : null}
          details={details}
          className="ms-auto"
        />
      </SidebarCollapsibleSection>
    </li>
  );
});

export function SidebarProjectSectionNameDialog(props: {
  name?: string | undefined;
  onClose: () => void;
  onSave: (name: string) => Promise<boolean>;
}) {
  const [name, setName] = useState(props.name ?? "");
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const gt = useGT();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup initialFocus={input} showCloseButton={!saving}>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (!name.trim() || saving) return;
            setSaving(true);
            if (await props.onSave(name.trim())) props.onClose();
            else setSaving(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {props.name === undefined ? <T>New section</T> : <T>Rename section</T>}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              ref={input}
              aria-label={gt("Section name")}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={80}
              required
            />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={saving || !name.trim()}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
