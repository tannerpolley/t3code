import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  addSection,
  deleteSection,
  folderProjectIds,
  moveProjectsToSection,
  renameSection,
  setSectionColor,
  toggleSectionCollapsed,
  type ProjectSectionRow,
  type SidebarProjectLayout,
} from "@t3tools/client-runtime/state/sidebar-project-sections";
import {
  AuthSettingsWriteScope,
  type ContextMenuItem,
  type ContextMenuSource,
  type EnvironmentId,
} from "@t3tools/contracts";
import { ChevronDownIcon, FolderIcon, FolderOpenIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { cn, randomUUID } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { readLocalApi } from "../../localApi";
import { PROJECT_ICON_COLORS, projectIconColorClassName } from "../../projectIconColors";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";
import { SidebarFolderStatusDot, useSidebarHeaderDrag } from "~/fork/sidebar/projectSectionHeader";

type SectionRow = Extract<ProjectSectionRow<unknown>, { kind: "section" }>;

type NameDialog =
  | { kind: "rename"; environmentId: EnvironmentId; sectionId: string; name: string }
  | { kind: "new"; group: SidebarProjectSnapshot; environmentId: EnvironmentId };

/** Project sections of every environment, and the edits this connection may make to them. */
export function useSidebarProjectSections(input: {
  enabled: boolean;
  serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  connectedEnvironmentIds: readonly EnvironmentId[];
}) {
  const { enabled, serverConfigs, connectedEnvironmentIds } = input;
  const gt = useGT();
  const m = useMessages();
  const canWriteSettings = useEnvironmentsWithScope(
    connectedEnvironmentIds.map((environmentId) => ({ environmentId })),
    AuthSettingsWriteScope,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  // Edits show at once and stay until the server's settings change, so rows never snap back
  // while a write is in flight and a second edit builds on the first.
  const [pending, setPending] = useState<
    ReadonlyMap<EnvironmentId, { base: object; layout: SidebarProjectLayout }>
  >(() => new Map());
  // Closed state for connections that may not save it.
  const [collapseOverrides, setCollapseOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const [nameDialog, setNameDialog] = useState<NameDialog | null>(null);

  const layouts = new Map<EnvironmentId, SidebarProjectLayout>(
    enabled
      ? [...serverConfigs].map(([environmentId, config]) => {
          const edit = pending.get(environmentId);
          return [
            environmentId,
            edit?.base === config.settings
              ? edit.layout
              : {
                  sidebarProjectSections: config.settings.sidebarProjectSections,
                  sidebarProjectOrder: config.settings.sidebarProjectOrder,
                },
          ];
        })
      : [],
  );
  const writable = new Set(
    connectedEnvironmentIds.filter(
      (environmentId) =>
        layouts.has(environmentId) &&
        canWriteSettings.has(environmentId) &&
        serverConfigs.get(environmentId)?.environment.capabilities.sidebarProjectSections === true,
    ),
  );

  const change = async (
    environmentId: EnvironmentId,
    edit: (layout: SidebarProjectLayout) => SidebarProjectLayout,
  ) => {
    const current = layouts.get(environmentId);
    const base = serverConfigs.get(environmentId)?.settings;
    if (!current || !base || !writable.has(environmentId)) return false;
    const next = edit(current);
    setPending((edits) => new Map(edits).set(environmentId, { base, layout: next }));
    const result = await updateSettings({ environmentId, input: { patch: next } });
    if (result._tag === "Success") return true;
    setPending((edits) => {
      if (edits.get(environmentId)?.layout !== next) return edits;
      const remaining = new Map(edits);
      remaining.delete(environmentId);
      return remaining;
    });
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to save project sections`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
        }),
      );
    }
    return false;
  };

  const toggleSection = (row: SectionRow) => {
    if (writable.has(row.environmentId)) {
      void change(row.environmentId, (layout) => toggleSectionCollapsed(layout, row.section.id));
    } else {
      setCollapseOverrides((overrides) => new Map(overrides).set(row.id, !row.collapsed));
    }
  };

  const openSectionMenu = async (
    row: SectionRow,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    const { environmentId } = row;
    const { id, name, color } = row.section;
    if (!api || !writable.has(environmentId)) return;
    const result = await settlePromise(() =>
      api.contextMenu.show<string>(
        [
          { id: "rename", label: gt`Rename section` },
          {
            id: "color",
            label: gt`Section color`,
            children: [
              { id: "color:none", label: gt`No color`, checked: color === undefined },
              ...PROJECT_ICON_COLORS.map((option) => ({
                id: `color:${option.value}`,
                label: m(option.label),
                checked: color === option.value,
              })),
            ],
          },
          { id: "delete", label: gt`Delete section`, destructive: true },
        ],
        position,
        source,
      ),
    );
    if (result._tag === "Failure") return;
    const clicked = result.value;
    if (clicked === "rename") {
      setNameDialog({ kind: "rename", environmentId, sectionId: id, name });
    } else if (clicked === "delete") {
      void change(environmentId, (layout) => deleteSection(layout, id));
    } else if (clicked?.startsWith("color:")) {
      const next = PROJECT_ICON_COLORS.find((option) => `color:${option.value}` === clicked);
      void change(environmentId, (layout) => setSectionColor(layout, id, next?.value ?? null));
    }
  };

  /** Moves every writable member of a project group to one section, or to none. */
  const moveGroup = async (
    group: SidebarProjectSnapshot,
    target: { environmentId: EnvironmentId; sectionId: string } | null,
  ) => {
    for (const environmentId of writable) {
      const projectIds = folderProjectIds(group, environmentId);
      if (projectIds.length === 0) continue;
      const sectionId = target?.environmentId === environmentId ? target.sectionId : null;
      const listed = layouts
        .get(environmentId)
        ?.sidebarProjectSections.some((section) =>
          section.projectIds.some((id) => projectIds.includes(id)),
        );
      if (sectionId === null && !listed) continue;
      await change(environmentId, (layout) => moveProjectsToSection(layout, projectIds, sectionId));
    }
  };

  /** The project folder menu's "Move to section" entry, and what its choices do. */
  const projectMenu = (group: SidebarProjectSnapshot) => {
    const environmentIds = [...writable].filter(
      (environmentId) => folderProjectIds(group, environmentId).length > 0,
    );
    const actions = new Map<string, () => void>();
    if (environmentIds.length === 0) return { items: [], actions };
    const sections = environmentIds.flatMap((environmentId) => {
      const projectIds = folderProjectIds(group, environmentId);
      const environmentLabel = group.memberProjects.find(
        (project) => project.environmentId === environmentId,
      )?.environmentLabel;
      return (layouts.get(environmentId)?.sidebarProjectSections ?? []).map((section) => {
        const id = `section:${environmentId}:${section.id}`;
        actions.set(id, () => void moveGroup(group, { environmentId, sectionId: section.id }));
        return {
          id,
          label:
            environmentIds.length > 1 && environmentLabel
              ? `${section.name} (${environmentLabel})`
              : section.name,
          checked: section.projectIds.some((projectId) => projectIds.includes(projectId)),
        };
      });
    });
    actions.set("section:none", () => void moveGroup(group, null));
    actions.set("section:new", () =>
      setNameDialog({
        kind: "new",
        group,
        environmentId: environmentIds.includes(group.environmentId)
          ? group.environmentId
          : environmentIds[0]!,
      }),
    );
    const items: ContextMenuItem<string>[] = [
      {
        id: "move-to-section",
        label: gt`Move to section`,
        children: [
          {
            id: "section:none",
            label: gt`No section`,
            checked: sections.every((section) => !section.checked),
          },
          ...sections,
          { id: "section:new", label: gt`New section…`, separatorBefore: true },
        ],
      },
    ];
    return { items, actions };
  };

  const saveName = async (dialog: NameDialog, name: string) => {
    if (dialog.kind === "rename") {
      return change(dialog.environmentId, (layout) =>
        renameSection(layout, dialog.sectionId, name),
      );
    }
    const { group, environmentId } = dialog;
    const id = randomUUID();
    const saved = await change(environmentId, (layout) =>
      addSection(layout, { id, name, projectIds: folderProjectIds(group, environmentId) }),
    );
    // A group spanning environments leaves its sections elsewhere.
    for (const other of writable) {
      const projectIds = folderProjectIds(group, other);
      if (!saved || other === environmentId || projectIds.length === 0) continue;
      await change(other, (layout) => moveProjectsToSection(layout, projectIds, null));
    }
    return saved;
  };

  return {
    layouts,
    writable,
    collapseOverrides,
    change,
    toggleSection,
    openSectionMenu,
    projectMenu,
    dialog: nameDialog ? (
      <SidebarProjectSectionNameDialog
        name={nameDialog.kind === "rename" ? nameDialog.name : undefined}
        onClose={() => setNameDialog(null)}
        onSave={(name) => saveName(nameDialog, name)}
      />
    ) : null,
  };
}

export function SidebarProjectSectionHeader(props: {
  row: SectionRow;
  /** Threads inside while the section is closed; empty while it is open. */
  hiddenThreads: readonly EnvironmentThreadShell[];
  draggable: boolean;
  droppable: boolean;
  /** Where the dragged section lands, or "into" for a project joining this one. */
  dropEdge: "before" | "after" | "into" | undefined;
  onToggle: (row: SectionRow) => void;
  onContextMenu: (
    row: SectionRow,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const { row } = props;
  const { section, collapsed } = row;
  const { setNode, ...drag } = useSidebarHeaderDrag({
    id: row.id,
    draggable: props.draggable,
    droppable: props.droppable,
    dropEdge: props.dropEdge,
  });
  const SectionIcon = collapsed ? FolderIcon : FolderOpenIcon;
  return (
    <li ref={setNode} style={drag.style} className={drag.className}>
      <button
        type="button"
        {...drag.listeners}
        data-testid="sidebar-project-section"
        data-sidebar-row={row.id}
        data-drop-into={props.dropEdge === "into" || undefined}
        aria-expanded={!collapsed}
        onClick={() => props.onToggle(row)}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(
            row,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-drop-into:bg-sidebar-row-hover data-drop-into:ring-2 data-drop-into:ring-primary data-drop-into:ring-inset"
      >
        <SectionIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            section.color
              ? projectIconColorClassName(section.color)
              : "text-sidebar-muted-foreground",
          )}
        />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-sidebar-foreground">
          {section.name}
        </span>
        <SidebarFolderStatusDot threads={props.hiddenThreads} />
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
    </li>
  );
}

function SidebarProjectSectionNameDialog(props: {
  name: string | undefined;
  onClose: () => void;
  onSave: (name: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [name, setName] = useState(props.name ?? "");
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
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
              aria-label={gt`Section name`}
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
