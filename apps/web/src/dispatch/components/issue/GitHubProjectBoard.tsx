import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  isDispatchEnabled,
  projectBoardStatusField,
  projectWorkflow,
  projectStatusValue,
  type DispatchTemplate,
  type EnvironmentId,
  type ProjectBoard,
  type ProjectBoardItem,
  type ProjectBoardGrant,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  BotIcon,
  CalendarCheckIcon,
  CalendarClockIcon,
  CalendarDaysIcon,
  CalendarPlusIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  CircleMinusIcon,
  CircleXIcon,
  ClockIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  MilestoneIcon,
  TagIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { Schema } from "effect";
import { type ComponentProps, useState, useSyncExternalStore } from "react";

import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { PullRequestListGhost } from "~/components/pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "~/components/pullRequest/PullRequestsUnavailableState";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "~/components/ui/preview-card";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useRightPanelStore } from "~/rightPanelStore";
import { useLocalStorage, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { useProject, useServerConfigs, useVisibleThreadShells } from "~/state/entities";
import { repoIssueBoardBinding } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatFullTimestamp } from "~/timestampFormat";
import { projectBoard } from "../../state/projectBoard";
import {
  appendBoardFilter,
  boardFieldIndex,
  fieldValues,
  filterBoardItems,
  groupBoardItems,
  sortBoardItems,
  linkedPullRequests,
} from "./projectBoardFilter";
import {
  ProjectBoardWorkflowSettings,
  WorkflowTemplatePicker,
} from "./ProjectBoardWorkflowSettings";
import {
  cardFieldAbsoluteDate,
  cardFieldRelativeDate,
  projectBoardColor,
  projectBoardItemPresentation,
  projectBoardPullRequestPresentation,
} from "./projectBoardPresentation";
import {
  boardIssueTarget,
  cardFieldValues,
  projectFields,
  resolveBoardView,
  viewOverrides,
} from "./projectBoardView";
import { ProjectBoardViewMenu } from "./ProjectBoardViewMenu";
import { ProjectOverview } from "./ProjectOverview";

type OpenIssue = (target: NonNullable<ReturnType<typeof boardIssueTarget>>) => void;

const collapsedGroups = Schema.Array(Schema.String);
const savedFilters = Schema.Array(Schema.Struct({ name: Schema.String, filter: Schema.String }));
const watchVisibility = (notify: () => void) => {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
};
const isVisible = () => document.visibilityState !== "hidden";

export function RepoIssuesPanel({
  threadRef,
  projectId,
}: {
  threadRef: ScopedThreadRef;
  projectId: ProjectId | null;
}) {
  const gt = useGT();
  const config = useServerConfigs().get(threadRef.environmentId);
  const project = useProject(
    projectId === null ? null : scopeProjectRef(threadRef.environmentId, projectId),
  );
  if (projectId === null || !isDispatchEnabled(config)) {
    return (
      <PullRequestsUnavailableState
        title={gt("Projects unavailable")}
        error={gt("This workspace has no GitHub.com repository.")}
      />
    );
  }
  return (
    <RepoIssuesViews
      key={`${threadRef.environmentId}/${projectId}`}
      threadRef={threadRef}
      projectId={projectId}
      boardScope={
        config?.environment.capabilities.issues
          ? repoIssueBoardBinding(project?.repositoryIdentity)?.scope
          : undefined
      }
    />
  );
}

function RepoIssuesViews({
  threadRef,
  projectId,
  boardScope,
}: {
  threadRef: ScopedThreadRef;
  projectId: ProjectId;
  boardScope: string | undefined;
}) {
  const gt = useGT();
  const [selection, setSelection] = useState<"board" | "overview">(
    boardScope === undefined ? "overview" : "board",
  );
  const [showOlder, setShowOlder] = useState(false);
  const view = boardScope === undefined ? "overview" : selection;
  const [boardOpened, setBoardOpened] = useState(view === "board");
  if (view === "board" && !boardOpened) setBoardOpened(true);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="border-b px-3 py-2">
        {boardScope === undefined ? (
          <h2 className="text-sm font-medium">
            <T>Overview</T>
          </h2>
        ) : (
          <ToggleGroup
            aria-label={gt("Project view")}
            value={[view]}
            onValueChange={(next) => {
              if (next[0] === "board" || next[0] === "overview") setSelection(next[0]);
            }}
          >
            <Toggle value="board">
              <T>Board</T>
            </Toggle>
            <Toggle value="overview">
              <T>Overview</T>
            </Toggle>
          </ToggleGroup>
        )}
      </div>
      {boardScope !== undefined && boardOpened && (
        <div hidden={view !== "board"} className="min-h-0 min-w-0 flex-1 overflow-auto p-3">
          <GitHubProjectBoard
            environmentId={threadRef.environmentId}
            projectId={projectId}
            scope={boardScope}
            active={view === "board"}
            onOpenIssue={(target) => useRightPanelStore.getState().openIssue(threadRef, target)}
          />
        </div>
      )}
      {view === "overview" && (
        <div className="min-h-0 min-w-0 flex-1 overflow-auto p-3">
          <ProjectOverview
            project={scopeProjectRef(threadRef.environmentId, projectId)}
            showOlder={showOlder}
            onToggleOlder={() => setShowOlder((previous) => !previous)}
          />
        </div>
      )}
    </div>
  );
}

export function GitHubProjectBoard({
  environmentId,
  projectId,
  scope,
  onOpenIssue,
  active = true,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  scope: string;
  onOpenIssue: OpenIssue;
  active?: boolean;
}) {
  const gt = useGT();
  const visible = useSyncExternalStore(watchVisibility, isVisible, () => true);
  const watch = projectBoard.watch({ environmentId, input: { projectId } });
  const query = useEnvironmentQuery(active && visible ? watch : null);
  const canCreate = useAtomValue(projectBoard.create.permissionAtom(environmentId));
  const create = useAtomCommand(projectBoard.create, { reportFailure: false });
  const [creating, setCreating] = useState(false);
  const [template, setTemplate] = useState<DispatchTemplate>("dispatch");
  const [writeGrant, setWriteGrant] = useState<ProjectBoardGrant | null>(null);
  const result = query.data;
  const [lastResult, setLastResult] = useState(result);
  if (result !== null && result !== lastResult) setLastResult(result);
  const lastRead = result ?? lastResult;
  const data = lastRead?.status === "ready" ? lastRead : (writeGrant ?? lastRead);
  const retry = () => {
    setWriteGrant(null);
    query.refresh();
  };
  if (query.error)
    return (
      <PullRequestsUnavailableState
        title={gt("Projects unavailable")}
        error={query.error}
        onRetry={retry}
      />
    );
  if (!data) return <PullRequestListGhost rows={3} />;
  if (data.status === "grant-access") {
    return (
      <div className="space-y-3 rounded-lg border p-4">
        <h2 className="text-sm font-semibold">
          <T>Grant Projects access</T>
        </h2>
        <p className="text-sm text-muted-foreground">
          <ProjectAccessInstructions grant={data} />
        </p>
        <div className="flex flex-wrap gap-2">
          {(data.credential === "settings" ||
            data.credential === "app" ||
            data.credential === null) && (
            <Button size="sm" variant="outline" render={<Link to="/settings/source-control" />}>
              <T>Source control settings</T>
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={retry}>
            <T>Retry</T>
          </Button>
        </div>
      </div>
    );
  }
  if (data.status === "missing") {
    return (
      <div className="space-y-3 rounded-lg border p-4">
        <p className="text-sm text-muted-foreground">
          <T>No GitHub Project is linked to this repository.</T>
        </p>
        {canCreate && data.canCreate && (
          <div className="flex flex-col items-start gap-3">
            <WorkflowTemplatePicker
              template={template}
              onChange={setTemplate}
              disabled={creating}
            />
            <Button
              size="sm"
              disabled={creating}
              onClick={async () => {
                setCreating(true);
                // useAtomCommand settles to a Result; it never throws.
                const response = await create({ environmentId, input: { projectId, template } });
                setCreating(false);
                if (response._tag === "Failure") {
                  const title = gt("Projects unavailable");
                  toastManager.add({
                    type: "error",
                    title,
                    description: readableFailure(squashAtomCommandFailure(response), title),
                  });
                } else if (response.value.status === "grant-access") {
                  setWriteGrant(response.value);
                }
              }}
            >
              <T>Create board</T>
            </Button>
          </div>
        )}
      </div>
    );
  }
  if (data.status !== "ready") {
    return (
      <PullRequestsUnavailableState
        title={
          data.status === "rate-limited"
            ? gt("GitHub API rate limit exceeded")
            : gt("Projects unavailable")
        }
        error={data.detail}
        onRetry={retry}
      />
    );
  }
  return (
    <Board
      key={data.board.id}
      board={data.board}
      environmentId={environmentId}
      projectId={projectId}
      scope={scope}
      onOpenIssue={onOpenIssue}
    />
  );
}

function ProjectAccessInstructions({ grant }: { grant: ProjectBoardGrant }) {
  if (grant.credential === "gh")
    return <T>Run gh auth refresh -h github.com -s project on the T3 host.</T>;
  if (grant.credential === "env")
    return <T>Update the GitHub token in the T3 host's environment with the project scope.</T>;
  return (
    <T>
      In Source control settings, provide a GitHub token with Projects access. Classic tokens need
      the project scope.
    </T>
  );
}

const boardCardDragType = "application/x-t3-project-board-card";

type CardMove = { fieldId: string; optionId: string; pending: boolean };
type MoveError = { detail: string } | ProjectBoardGrant;
type StatusDropHandlers = Pick<ComponentProps<"section">, "onDragOver" | "onDrop">;

const viewStorageKey = (viewer: string, boardId: string, viewId: string | null) =>
  `dispatch.board.view.${JSON.stringify([viewer.toLowerCase(), boardId, viewId])}`;

function useBoardView(board: ProjectBoard, viewId: string | null, storageKey: string) {
  const [overrides, setOverrides] = useLocalStorage(storageKey, null, viewOverrides);
  const view = resolveBoardView(board, viewId, overrides);
  return { view, overrides, setOverrides };
}

function Board({
  board: snapshot,
  environmentId,
  projectId,
  scope,
  onOpenIssue,
}: {
  board: ProjectBoard;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  scope: string;
  onOpenIssue: OpenIssue;
}) {
  const gt = useGT();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const threads = useVisibleThreadShells();
  const canMove = useAtomValue(projectBoard.move.permissionAtom(environmentId));
  const move = useAtomCommand(projectBoard.move, { reportFailure: false });
  const [moves, setMoves] = useState(new Map<string, CardMove>());
  const [lastSnapshot, setLastSnapshot] = useState(snapshot);
  const [moveError, setMoveError] = useState<MoveError | null>(null);
  const status = projectBoardStatusField(snapshot);
  if (snapshot !== lastSnapshot || [...moves.values()].some(({ pending }) => !pending)) {
    const next = new Map(moves);
    for (const [itemId, move] of moves) {
      if (move.fieldId !== status?.id) {
        next.delete(itemId);
        continue;
      }
      if (move.pending) continue;
      const item = snapshot.items.find(({ id }) => id === itemId);
      const value = item?.fields.find(({ fieldId }) => fieldId === status?.id);
      if (snapshot !== lastSnapshot || value?.values.includes(move.optionId)) next.delete(itemId);
    }
    if (next.size !== moves.size) setMoves(next);
    if (snapshot !== lastSnapshot) setLastSnapshot(snapshot);
  }
  const board =
    status && moves.size > 0
      ? {
          ...snapshot,
          items: snapshot.items.map((item) => {
            const optimistic = moves.get(item.id);
            if (optimistic?.fieldId !== status.id) return item;
            return {
              ...item,
              fields: [
                ...item.fields.filter(({ fieldId }) => fieldId !== status.id),
                { fieldId: status.id, values: [optimistic.optionId] },
              ],
            };
          }),
        }
      : snapshot;
  const [filter, setFilter] = useState("");
  const [activeView, setActiveView] = useState<string | null>(null);
  const [sliceValue, setSliceValue] = useState<{ key: string | null } | null>(null);
  const [viewName, setViewName] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useLocalStorage(
    `dispatch.board.groups.${board.id}`,
    [],
    collapsedGroups,
  );
  const [local, setLocal] = useLocalStorage(`dispatch.board.views.${board.id}`, [], savedFilters);
  const { view, overrides, setOverrides } = useBoardView(
    board,
    activeView,
    viewStorageKey(board.viewer, board.id, activeView),
  );
  const horizontal = view.layout === "horizontal";
  const statusOptions =
    canMove && status && (view.columnBy === status.id || view.swimlanes === status.id)
      ? status.options
      : [];
  const detailFields = horizontal
    ? [...new Set([...view.fields, "created", "updated", "closed"])]
    : view.fields;

  async function moveItem(itemId: string, optionId: string) {
    const item = board.items.find(({ id }) => id === itemId);
    const option = statusOptions.find(({ id }) => id === optionId);
    if (
      !item ||
      !status ||
      !option ||
      moves.has(itemId) ||
      projectStatusValue(item, status.id) === option.id
    )
      return;
    setMoveError(null);
    setMoves((current) =>
      new Map(current).set(itemId, { fieldId: status.id, optionId, pending: true }),
    );
    const result = await move({
      environmentId,
      input: { projectId, boardId: board.id, fieldId: status.id, itemId, optionId },
    });
    if (result._tag === "Success") {
      const { value } = result;
      if (value.status === "moved") {
        setMoves((current) =>
          new Map(current).set(itemId, { fieldId: status.id, optionId, pending: false }),
        );
        return;
      }
      setMoveError(value);
    } else {
      setMoveError({
        detail: readableFailure(
          squashAtomCommandFailure(result),
          gt("GitHub refused the Status change."),
        ),
      });
    }
    setMoves((current) => {
      const next = new Map(current);
      next.delete(itemId);
      return next;
    });
  }

  function statusDropHandlers(field: string | null, optionId: string | null): StatusDropHandlers {
    if (field !== status?.id) return {};
    const option = statusOptions.find(({ id }) => id === optionId);
    if (!option) return {};
    return {
      onDragOver: (event) => {
        if (!event.dataTransfer.types.includes(boardCardDragType)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      },
      onDrop: (event) => {
        const itemId = event.dataTransfer.getData(boardCardDragType);
        if (!itemId) return;
        event.preventDefault();
        void moveItem(itemId, option.id);
      },
    };
  }

  const builtInFields = [
    { id: "title", name: gt("Title") },
    { id: "assignee", name: gt("Assignees"), groupable: true },
    { id: "label", name: gt("Labels"), groupable: true },
    { id: "linked-pull-requests", name: gt("Linked pull requests") },
    { id: "milestone", name: gt("Milestone"), groupable: true },
    { id: "repo", name: gt("Repository"), groupable: true },
    { id: "type", name: gt("Issue type"), groupable: true },
    { id: "reviewers", name: gt("Reviewers"), groupable: true },
    { id: "parent-issue", name: gt("Parent issue"), groupable: true },
    { id: "sub-issues-progress", name: gt("Sub-issues progress") },
    { id: "created", name: gt("Created") },
    { id: "updated", name: gt("Updated") },
    { id: "closed", name: gt("Closed", { $context: "Project issue closure date" }) },
  ];
  const customFields = projectFields(board).map((field) => ({
    ...field,
    groupable: ["SINGLE_SELECT", "MULTI_SELECT", "ITERATION"].includes(field.type),
  }));
  const fieldsById = boardFieldIndex(board.fields).byId;
  const firstRepository = board.items[0]?.repository.toLowerCase();
  const showRepository = board.items.some(
    ({ repository }) => repository.toLowerCase() !== firstRepository,
  );
  const names = new Map([...builtInFields, ...customFields].map(({ id, name }) => [id, name]));
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const numberFormat = new Intl.NumberFormat(locale, { maximumSignificantDigits: 15 });
  const sorted = sortBoardItems(board, filterBoardItems(board, filter), view.sortBy);
  const slices = view.sliceBy === null ? [] : groupBoardItems(board, sorted, view.sliceBy);
  const activeSlice =
    sliceValue === null
      ? undefined
      : slices.find(({ optionId, name }) => (optionId ?? name) === sliceValue.key);
  const visibleItems = activeSlice?.items ?? sorted;
  const groups = groupBoardItems(board, visibleItems, view.columnBy, true);
  const overlays = new Map<string, EnvironmentThreadShell[]>();
  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
    for (const issue of thread.issues ?? []) {
      if (issue.host !== "github.com" || issue.scope.toLowerCase() !== scope.toLowerCase())
        continue;
      const linked = overlays.get(issue.key);
      if (linked) linked.push(thread);
      else overlays.set(issue.key, [thread]);
    }
  }
  const chip = (key: string, value: string) =>
    setFilter((current) => appendBoardFilter(current, key, value));
  const selectView = (id: string | null, filter: string) => {
    setActiveView(id);
    setFilter(filter);
    setSliceValue(null);
  };
  const views = [
    ...board.views.map((view) => ({ ...view, local: false })),
    ...local.map((view) => ({ ...view, id: `local:${view.name}`, local: true })),
  ];

  const workflow = projectWorkflow(snapshot);
  function groupCount(fieldId: string | null, group: (typeof groups)[number]) {
    const optionId = fieldId === workflow.fieldId ? group.optionId : null;
    const limit = optionId ? workflow.settings?.limits[optionId] : undefined;
    if (limit === undefined || optionId === null)
      return view.showCount ? { count: numberFormat.format(group.items.length) } : null;
    const count = workflow.counts[optionId] ?? 0;
    return {
      count: `${numberFormat.format(count)} / ${numberFormat.format(limit)}`,
      title:
        count > limit
          ? gt("Over the Dispatch WIP limit for the whole column")
          : gt("Dispatch WIP limit for the whole column"),
      overLimit: count > limit,
    };
  }

  function summaries(items: readonly ProjectBoardItem[]) {
    return view.fieldSum.map((field) => {
      const total = items.reduce(
        (sum, item) =>
          sum +
          fieldValues(item, field, board).reduce<number>(
            (subtotal, value) => (typeof value === "number" ? subtotal + value : subtotal),
            0,
          ),
        0,
      );
      return {
        field,
        label: gt("{field}: {value}", {
          field: names.get(field) ?? field,
          value: numberFormat.format(total),
        }),
      };
    });
  }

  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="min-w-0 text-base font-semibold">{board.title}</h2>
        <Button
          size="sm"
          variant="ghost-muted"
          render={<a href={board.url} target="_blank" rel="noreferrer" />}
        >
          <T>Open on GitHub</T>
          <ExternalLinkIcon aria-hidden />
        </Button>
      </div>
      <ProjectBoardWorkflowSettings
        board={snapshot}
        environmentId={environmentId}
        projectId={projectId}
      />
      {views.length > 0 && (
        <div className="flex flex-wrap gap-1" role="group" aria-label={gt("Project views")}>
          <Button
            size="sm"
            variant="ghost-muted"
            aria-pressed={activeView === null}
            onClick={() => selectView(null, "")}
          >
            <T>All items</T>
          </Button>
          {views.map((view) => (
            <Button
              key={view.id}
              size="sm"
              variant={activeView === view.id ? "outline" : "ghost-muted"}
              aria-pressed={activeView === view.id}
              onClick={() => selectView(view.id, view.filter ?? "")}
            >
              {view.name}
            </Button>
          ))}
          {activeView !== null && views.some((view) => view.id === activeView && view.local) && (
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("Delete saved view")}
              onClick={() => {
                setLocal(local.filter((view) => `local:${view.name}` !== activeView));
                setOverrides(null);
                selectView(null, "");
              }}
            >
              <XIcon aria-hidden />
            </Button>
          )}
        </div>
      )}
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input
            aria-label={gt("Filter Project items")}
            placeholder={gt("Filter Project items")}
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value);
              setSliceValue(null);
            }}
          />
        </div>
        <ProjectBoardViewMenu
          builtInFields={builtInFields}
          projectFields={customFields}
          view={view}
          hasOverrides={overrides !== null}
          onChange={(patch) => {
            if ("sliceBy" in patch) setSliceValue(null);
            setOverrides((current) => ({ ...current, ...patch }));
          }}
          onReset={() => {
            setOverrides(null);
            setSliceValue(null);
          }}
        />
        {viewName === null && filter.trim() && (
          <Button size="sm" variant="ghost-muted" onClick={() => setViewName("")}>
            <T>Save view</T>
          </Button>
        )}
      </div>
      {viewName !== null && (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const name = viewName.trim();
            if (!name) return;
            const id = `local:${name}`;
            const settings = board.views.some(({ id }) => id === activeView)
              ? { ...view, ...overrides }
              : overrides;
            writeLocalStorageValue(
              viewStorageKey(board.viewer, board.id, id),
              settings,
              null,
              viewOverrides,
            );
            setLocal((current) => [
              ...current.filter((view) => view.name !== name),
              { name, filter },
            ]);
            selectView(id, filter);
            setViewName(null);
          }}
        >
          <Input
            autoFocus
            aria-label={gt("View name")}
            value={viewName}
            onChange={(event) => setViewName(event.target.value)}
          />
          <Button size="sm" type="submit" disabled={!viewName.trim()}>
            <T>Save</T>
          </Button>
          <Button size="sm" variant="ghost-muted" onClick={() => setViewName(null)}>
            <T>Cancel</T>
          </Button>
        </form>
      )}
      {moveError && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border p-2 text-sm">
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              <T>Could not change the Project Status.</T>
            </p>
            <p className="text-muted-foreground">
              {"detail" in moveError ? (
                moveError.detail
              ) : (
                <ProjectAccessInstructions grant={moveError} />
              )}
            </p>
          </div>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt("Dismiss")}
            onClick={() => setMoveError(null)}
          >
            <XIcon aria-hidden />
          </Button>
        </div>
      )}
      <div className="flex min-w-0 items-start gap-3">
        {view.sliceBy !== null && (
          <aside
            aria-label={gt("Slice by")}
            className="flex w-27 shrink-0 flex-col items-start gap-1 overflow-hidden sm:w-40"
          >
            <h3 className="px-2 text-xs font-semibold text-muted-foreground">
              {names.get(view.sliceBy)}
            </h3>
            <Button
              size="sm"
              variant="ghost-muted"
              aria-pressed={!activeSlice}
              onClick={() => setSliceValue(null)}
            >
              <T>All items</T>
            </Button>
            {slices.map(({ optionId, name, color }) => (
              <Button
                key={JSON.stringify(optionId ?? name)}
                size="sm"
                variant={
                  (optionId ?? name) === (activeSlice?.optionId ?? activeSlice?.name)
                    ? "outline"
                    : "ghost-muted"
                }
                aria-pressed={(optionId ?? name) === (activeSlice?.optionId ?? activeSlice?.name)}
                onClick={() => setSliceValue({ key: optionId ?? name })}
              >
                {color && <FieldColor color={color} />}
                <span className="truncate">{name ?? gt("No value")}</span>
              </Button>
            ))}
          </aside>
        )}
        <div
          className={
            horizontal
              ? "flex min-w-0 flex-1 gap-2 overflow-x-auto pb-1"
              : "flex min-w-0 flex-1 flex-col gap-2"
          }
        >
          {visibleItems.length === 0 && (!horizontal || groups.length === 0) && (
            <p className="text-sm text-muted-foreground">
              <T>No items match this view.</T>
            </p>
          )}
          {groups.map((group) => {
            const key = JSON.stringify([view.columnBy ?? "", group.optionId ?? group.name]);
            const lanes = groupBoardItems(
              board,
              group.items,
              view.swimlanes,
              view.swimlanes === status?.id,
            );
            const rows = lanes.map((lane) => {
              const laneKey = JSON.stringify([
                view.columnBy,
                group.optionId ?? group.name,
                view.swimlanes,
                lane.optionId ?? lane.name,
              ]);
              const items = (
                <ul key={laneKey} className="divide-y divide-border/60">
                  {lane.items.map((item) => {
                    const target = boardIssueTarget(item, environmentId, projectId);
                    const current = status && projectStatusValue(item, status.id);
                    const destinations = statusOptions.filter(({ id }) => current !== id);
                    return (
                      <ProjectItem
                        key={item.id}
                        item={item}
                        fields={cardFieldValues(
                          board,
                          item,
                          detailFields,
                          horizontal
                            ? []
                            : [
                                { field: view.columnBy, value: group.name },
                                { field: view.swimlanes, value: lane.name },
                              ],
                        )}
                        compact={horizontal}
                        showThreadIndicators={view.showThreadIndicators}
                        moveCard={
                          destinations.length > 0 && !moves.has(item.id)
                            ? {
                                destinations,
                                onMove: (optionId) => moveItem(item.id, optionId),
                              }
                            : undefined
                        }
                        names={names}
                        dateFormat={dateFormat}
                        timestampFormat={timestampFormat}
                        numberFormat={numberFormat}
                        fieldsById={fieldsById}
                        showRepository={showRepository}
                        threads={target ? (overlays.get(target.key) ?? []) : []}
                        onOpenIssue={target ? () => onOpenIssue(target) : undefined}
                        onFilter={chip}
                      />
                    );
                  })}
                </ul>
              );
              return view.swimlanes === null ? (
                items
              ) : (
                <BoardGroup
                  key={laneKey}
                  name={lane.name}
                  color={lane.color}
                  description={lane.description}
                  dropHandlers={statusDropHandlers(view.swimlanes, lane.optionId)}
                  count={groupCount(view.swimlanes, lane)}
                  open={!collapsed.includes(laneKey)}
                  onOpenChange={(open) =>
                    setCollapsed((current) =>
                      open ? current.filter((value) => value !== laneKey) : [...current, laneKey],
                    )
                  }
                  summaries={horizontal ? [] : summaries(lane.items)}
                >
                  {items}
                </BoardGroup>
              );
            });
            const name = group.name ?? gt("No value");
            const dropHandlers = statusDropHandlers(view.columnBy, group.optionId);
            if (horizontal) {
              const tooltip = [
                name,
                group.description,
                ...summaries(group.items).map(({ label }) => label),
              ]
                .filter(Boolean)
                .join("\n");
              return (
                <section
                  key={key}
                  aria-label={name}
                  className="w-31 shrink-0 overflow-hidden rounded-lg border"
                  {...dropHandlers}
                >
                  {view.columnBy !== null && (
                    <SharedTooltipTrigger
                      label={tooltip}
                      className="whitespace-pre-line"
                      render={
                        <h3
                          tabIndex={0}
                          className="flex items-center gap-1.5 bg-muted/35 px-1.5 py-1 text-xs font-semibold"
                        />
                      }
                    >
                      {group.color && <StatusRing color={group.color} />}
                      <span className="min-w-0 flex-1 truncate">{name}</span>
                      <BoardGroupCount count={groupCount(view.columnBy, group)} />
                    </SharedTooltipTrigger>
                  )}
                  {rows}
                </section>
              );
            }
            return view.columnBy === null ? (
              <div key={key} className="divide-y rounded-lg border">
                {rows}
              </div>
            ) : (
              <section key={key} aria-label={name} className="rounded-lg border" {...dropHandlers}>
                <BoardGroup
                  name={group.name}
                  color={group.color}
                  description={group.description}
                  count={groupCount(view.columnBy, group)}
                  open={!collapsed.includes(key)}
                  onOpenChange={(open) =>
                    setCollapsed((current) =>
                      open ? current.filter((value) => value !== key) : [...current, key],
                    )
                  }
                  summaries={summaries(group.items)}
                >
                  {rows}
                </BoardGroup>
              </section>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function FieldColor({ color }: { color: string }) {
  return (
    <span
      aria-hidden
      className="size-2 shrink-0 rounded-full"
      style={{ backgroundColor: projectBoardColor(color) }}
    />
  );
}

function StatusRing({ color }: { color: string }) {
  return (
    <span
      aria-hidden
      className="size-3.5 shrink-0 rounded-full border-2"
      style={{ borderColor: projectBoardColor(color) }}
    />
  );
}

type GroupCount = { count: string; title?: string; overLimit?: boolean };

function BoardGroupCount({ count }: { count: GroupCount | null }) {
  if (!count) return null;
  const badge = (
    <span
      aria-label={count.title ? `${count.count} · ${count.title}` : undefined}
      className={
        count.overLimit
          ? "rounded-full bg-destructive/10 px-1.5 text-xs tabular-nums text-destructive"
          : "rounded-full bg-muted px-1.5 text-xs tabular-nums text-muted-foreground"
      }
    >
      {count.count}
    </span>
  );
  return count.title ? (
    <SharedTooltipTrigger label={count.title} render={badge}>
      {count.count}
    </SharedTooltipTrigger>
  ) : (
    badge
  );
}

function BoardGroup({
  name,
  color,
  description,
  dropHandlers,
  count,
  open,
  onOpenChange,
  summaries,
  children,
}: {
  name: string | null;
  color: string | null;
  description: string | null;
  dropHandlers?: StatusDropHandlers;
  count: GroupCount | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  summaries: readonly { field: string; label: string }[];
  children: React.ReactNode;
}) {
  const gt = useGT();
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} {...dropHandlers}>
      <CollapsibleTrigger className="group flex w-full items-start gap-2 rounded-lg bg-muted/35 px-3 py-2 text-start outline-none transition-colors hover:bg-muted/65 active:bg-muted/85 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <ChevronDownIcon
          className="mt-0.5 size-4 shrink-0 -rotate-90 text-muted-foreground transition-[color,transform] group-hover:text-foreground group-active:text-foreground group-data-panel-open:rotate-0"
          aria-hidden
        />
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {color && <StatusRing color={color} />}
            <span className="min-w-0 break-words text-sm font-semibold">
              {name ?? gt("No value")}
            </span>
            <BoardGroupCount count={count} />
            {summaries.map(({ field, label }) => (
              <span
                key={field}
                className="rounded-full border px-1.5 text-xs text-muted-foreground"
              >
                {label}
              </span>
            ))}
          </span>
          {description && (
            <span className="mt-0.5 block text-xs text-muted-foreground">{description}</span>
          )}
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>{children}</CollapsiblePanel>
    </Collapsible>
  );
}

function ProjectItemStateIcon({ item }: { item: ProjectBoardItem }) {
  const gt = useGT();
  const resolve = useMessages();
  const { Icon, label, toneClassName } = projectBoardItemPresentation(item);
  return (
    <span className="relative inline-flex shrink-0">
      <Icon className={`size-4 ${toneClassName}`} role="img" aria-label={resolve(label)} />
      {item.blocked && (
        <CircleMinusIcon
          role="img"
          aria-label={gt("Blocked")}
          className="absolute -end-1 -bottom-0.5 size-2.5 rounded-full bg-background"
          style={{ color: projectBoardColor("RED") }}
        />
      )}
    </span>
  );
}

const dateIcons: Readonly<Record<string, typeof CalendarDaysIcon>> = {
  created: CalendarPlusIcon,
  updated: CalendarClockIcon,
  closed: CalendarCheckIcon,
};

const cardPillClass =
  "inline-flex shrink-0 items-center gap-1 rounded-full border bg-muted/35 px-1 text-xs leading-4 text-muted-foreground";

function ProjectCardDatePill({
  field,
  name,
  value,
  absolute,
}: {
  field: string;
  name: string;
  value: string;
  absolute: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const nowMinute = useNowMinute();
  const relative = cardFieldRelativeDate(
    value,
    absolute,
    Date.parse(`${nowMinute}:00.000Z`),
    resolve,
  );
  const label = gt("{field}: {value}", { field: name, value: absolute });
  const Icon = dateIcons[field] ?? CalendarDaysIcon;
  return (
    <SharedTooltipTrigger
      label={label}
      render={<span className={cardPillClass} role="img" aria-label={label} />}
    >
      <Icon className="size-3" aria-hidden />
      {relative}
    </SharedTooltipTrigger>
  );
}

function ProjectCardUpdatedTime({
  value,
  timestampFormat,
}: {
  value: string;
  timestampFormat: TimestampFormat;
}) {
  const resolve = useMessages();
  const nowMinute = useNowMinute();
  const absolute = formatFullTimestamp(value, timestampFormat);
  const relative = cardFieldRelativeDate(
    value,
    absolute,
    Date.parse(`${nowMinute}:00.000Z`),
    resolve,
  );
  return (
    <SharedTooltipTrigger
      label={absolute}
      render={<time dateTime={value} className="text-xs text-muted-foreground tabular-nums" />}
    >
      {relative}
    </SharedTooltipTrigger>
  );
}

function ProjectItem({
  item,
  fields,
  names,
  dateFormat,
  timestampFormat,
  numberFormat,
  fieldsById,
  showRepository,
  compact,
  showThreadIndicators,
  moveCard,
  threads,
  onOpenIssue,
  onFilter,
}: {
  item: ProjectBoardItem;
  fields: ReturnType<typeof cardFieldValues>;
  names: ReadonlyMap<string, string>;
  dateFormat: Intl.DateTimeFormat;
  timestampFormat: TimestampFormat;
  numberFormat: Intl.NumberFormat;
  fieldsById: ReadonlyMap<string, ProjectBoard["fields"][number]>;
  showRepository: boolean;
  compact: boolean;
  showThreadIndicators: boolean;
  moveCard?:
    | {
        destinations: ProjectBoard["fields"][number]["options"];
        onMove: (optionId: string) => Promise<void>;
      }
    | undefined;
  threads: readonly EnvironmentThreadShell[];
  onOpenIssue?: (() => void) | undefined;
  onFilter: (key: string, value: string) => void;
}) {
  const gt = useGT();
  const chipText = (field: string, value: string | number, isDate: boolean) => {
    if (field === "linked-pull-requests") return gt("PR #{number}", { number: value });
    if (field === "parent-issue") return `#${value}`;
    if (field === "sub-issues-progress" && item.subIssues)
      return gt("{completed} of {total} sub-issues", item.subIssues);
    if (isDate) return cardFieldAbsoluteDate(String(value), dateFormat, timestampFormat);
    return typeof value === "number" ? numberFormat.format(value) : value;
  };
  const colorFor = (field: string, value: string | number) =>
    field === "label"
      ? item.labels.find(({ name }) => name === value)?.color
      : fieldsById.get(field)?.options.find(({ name }) => name === value)?.color;
  const linked = linkedPullRequests(item);
  const pr = item.pullRequest ?? linked[0];
  const checks = pr && pullRequestChecks(pr, threads);
  const pills = fields.flatMap(({ field, values, isDate }) => {
    const type = fieldsById.get(field)?.type;
    const isTag = field === "label" || type === "SINGLE_SELECT" || type === "MULTI_SELECT";
    return values.map((value) => ({ field, value, isDate, isTag }));
  });
  const hiddenTags = pills.filter(({ isTag }) => isTag).slice(2);
  const hiddenTagSet = new Set(hiddenTags);
  const hiddenTagNames = hiddenTags
    .map(({ field, value }) =>
      gt("{field}: {value}", { field: names.get(field) ?? field, value: String(value) }),
    )
    .join("\n");
  const details = (
    <ProjectItemDetails
      item={item}
      relativeDates={compact}
      fields={fields}
      names={names}
      fieldsById={fieldsById}
      threads={threads}
      checks={checks ?? null}
      chipText={chipText}
      colorFor={colorFor}
      onFilter={onFilter}
    />
  );
  const detailsTrigger = (
    <PopoverTrigger
      render={<Button size="icon-xs" variant="ghost-muted" />}
      aria-label={gt("Show details for {title}", { title: item.title })}
    >
      <EllipsisIcon aria-hidden />
    </PopoverTrigger>
  );
  return (
    <li
      className={
        compact
          ? "group flex min-w-0 items-center gap-0.5 px-1.5 py-0.5"
          : "flex min-w-0 items-start gap-1 px-2 py-1.5"
      }
    >
      <PreviewCard>
        <PreviewCardTrigger
          render={
            onOpenIssue ? (
              <button type="button" onClick={onOpenIssue} />
            ) : (
              <a href={item.url} target="_blank" rel="noreferrer" />
            )
          }
          className="flex min-w-0 flex-1 cursor-pointer text-start [&[draggable=true]]:cursor-grab"
          aria-label={compact ? item.title : undefined}
          draggable={moveCard !== undefined}
          onDragStart={
            moveCard
              ? (event) => {
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData(boardCardDragType, item.id);
                }
              : undefined
          }
          delay={350}
          closeDelay={120}
        >
          {compact ? (
            <span className="flex min-w-0 items-center gap-1.5 text-xs tabular-nums">
              <ProjectItemStateIcon item={item} />
              {item.number !== null && <span>#{item.number}</span>}
            </span>
          ) : (
            <span className="grid min-w-0 flex-1 gap-0.5">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <ProjectItemStateIcon item={item} />
                {(showRepository || item.number !== null) && (
                  <SharedTooltipTrigger
                    label={item.repository}
                    render={
                      <span className="flex shrink-0 items-baseline gap-1 text-xs tabular-nums text-muted-foreground" />
                    }
                  >
                    {showRepository && <span className="max-w-28 truncate">{item.repository}</span>}
                    {item.number !== null && <span className="shrink-0">#{item.number}</span>}
                  </SharedTooltipTrigger>
                )}
                <span className="line-clamp-2 min-w-0 text-sm font-medium wrap-anywhere">
                  {item.title}
                </span>
              </span>
              {pills.length > 0 && (
                <span className="flex min-w-0 items-center gap-1 overflow-hidden">
                  {pills.map((pill) => {
                    const { field, value, isDate, isTag } = pill;
                    if (hiddenTagSet.has(pill)) {
                      return pill === hiddenTags[0] ? (
                        <SharedTooltipTrigger
                          key={`${field}:${value}`}
                          label={hiddenTagNames}
                          className="whitespace-pre-line"
                          render={
                            <span
                              className={cardPillClass}
                              role="img"
                              aria-label={hiddenTagNames}
                            />
                          }
                        >
                          +{numberFormat.format(hiddenTags.length)}
                        </SharedTooltipTrigger>
                      ) : null;
                    }
                    const name = names.get(field) ?? field;
                    if (isDate) {
                      return (
                        <ProjectCardDatePill
                          key={`${field}:${value}`}
                          field={field}
                          name={name}
                          value={String(value)}
                          absolute={chipText(field, value, true)}
                        />
                      );
                    }
                    const color = colorFor(field, value);
                    const linkedPr =
                      field === "linked-pull-requests"
                        ? linked.find(({ number }) => number === value)
                        : undefined;
                    const presentation =
                      linkedPr &&
                      projectBoardPullRequestPresentation(linkedPr.state, linkedPr.isDraft);
                    const text = linkedPr ? `#${linkedPr.number}` : chipText(field, value, false);
                    return (
                      <SharedTooltipTrigger
                        key={`${field}:${value}`}
                        label={gt("{field}: {value}", { field: name, value: text })}
                        render={<span className={cardPillClass} />}
                      >
                        {presentation && (
                          <presentation.Icon
                            className={`size-3 shrink-0 ${presentation.toneClassName}`}
                            aria-hidden
                          />
                        )}
                        {color && <FieldColor color={color} />}
                        <span className={isTag ? "max-w-16 truncate" : "max-w-28 truncate"}>
                          {text}
                        </span>
                      </SharedTooltipTrigger>
                    );
                  })}
                </span>
              )}
            </span>
          )}
        </PreviewCardTrigger>
        <PreviewCardPopup className="w-96 max-w-[calc(100vw-2rem)] max-h-(--available-height) overflow-auto">
          {details}
        </PreviewCardPopup>
      </PreviewCard>
      <div className="flex max-w-1/3 shrink-0 flex-wrap items-center justify-end gap-1">
        {!compact && checks && <ProjectChecksIcon checks={checks} />}
        {showThreadIndicators && threads.length > 0 ? (
          threads.map((thread) => (
            <AgentChip key={thread.id} thread={thread} boardPrUrl={pr?.url} compact />
          ))
        ) : (
          <ProjectCardUpdatedTime value={item.updatedAt} timestampFormat={timestampFormat} />
        )}
      </div>
      <Popover>
        {compact ? (
          <span className="[@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-within:opacity-100">
            {detailsTrigger}
          </span>
        ) : (
          detailsTrigger
        )}
        <PopoverPopup width="lg" padding="none" align="end">
          {details}
          {moveCard && (
            <div className="border-t px-3 py-2">
              <Menu>
                <MenuTrigger render={<Button size="sm" variant="outline" />}>
                  <T>Move to…</T>
                </MenuTrigger>
                <MenuPopup align="start">
                  {moveCard.destinations.map(({ id, name, color }) => (
                    <MenuItem key={id} onClick={() => void moveCard.onMove(id)}>
                      {color && <StatusRing color={color} />}
                      {name}
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            </div>
          )}
        </PopoverPopup>
      </Popover>
    </li>
  );
}

function ProjectItemDetails({
  item,
  relativeDates,
  fields,
  names,
  fieldsById,
  threads,
  checks,
  chipText,
  colorFor,
  onFilter,
}: {
  item: ProjectBoardItem;
  fields: ReturnType<typeof cardFieldValues>;
  names: ReadonlyMap<string, string>;
  fieldsById: ReadonlyMap<string, ProjectBoard["fields"][number]>;
  threads: readonly EnvironmentThreadShell[];
  checks: string | null;
  relativeDates: boolean;
  chipText: (field: string, value: string | number, isDate: boolean) => string;
  colorFor: (field: string, value: string | number) => string | null | undefined;
  onFilter: (key: string, value: string) => void;
}) {
  const gt = useGT();
  const linked = linkedPullRequests(item);
  return (
    <div className="grid min-w-0 gap-2 p-3 text-sm">
      <div>
        <p className="flex items-center gap-1.5 break-all text-xs text-muted-foreground">
          <ProjectItemStateIcon item={item} />
          {item.repository}
          {item.number !== null && ` #${item.number}`}
        </p>
        <p className="break-words font-medium">{item.title}</p>
      </div>
      {fields.map(({ field, values, isDate }) => (
        <div key={field} className="flex min-w-0 flex-wrap items-center gap-1 text-xs">
          <span className="text-muted-foreground">{names.get(field) ?? field}</span>
          {values.map((value) => {
            const pr =
              field === "linked-pull-requests"
                ? linked.find(({ number }) => number === value)
                : undefined;
            const url = pr?.url ?? (field === "parent-issue" ? item.parentIssue?.url : undefined);
            const checks = pr && pullRequestChecks(pr, threads);
            const color = colorFor(field, value);
            if (relativeDates && isDate) {
              return (
                <ProjectCardDatePill
                  key={value}
                  field={field}
                  name={names.get(field) ?? field}
                  value={String(value)}
                  absolute={chipText(field, value, true)}
                />
              );
            }
            return url ? (
              <a
                key={value}
                className="hover:underline"
                href={url}
                target="_blank"
                rel="noreferrer"
              >
                {chipText(field, value, isDate)}
                {checks && <> · {checksLabel(checks, gt)}</>}
              </a>
            ) : (
              <Button
                key={value}
                size="xs"
                variant="outline"
                onClick={() => onFilter(fieldsById.get(field)?.name ?? field, String(value))}
              >
                {color && <FieldColor color={color} />}
                {field === "assignee" && <UsersIcon aria-hidden />}
                {field === "label" && !color && <TagIcon aria-hidden />}
                {field === "milestone" && <MilestoneIcon aria-hidden />}
                <span className="min-w-0 whitespace-normal break-all">
                  {chipText(field, value, isDate)}
                </span>
              </Button>
            );
          })}
        </div>
      ))}
      {checks &&
        (item.kind === "pr" || !fields.some(({ field }) => field === "linked-pull-requests")) && (
          <p>{checksLabel(checks, gt)}</p>
        )}
      {threads.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {threads.map((thread) => (
            <AgentChip key={thread.id} thread={thread} boardPrUrl={item.pullRequest?.url} />
          ))}
        </div>
      )}
      <div className="justify-self-start">
        <Button
          size="xs"
          variant="ghost-muted"
          render={<a href={item.url} target="_blank" rel="noreferrer" />}
        >
          <T>Open on GitHub</T>
          <ExternalLinkIcon aria-hidden />
        </Button>
      </div>
    </div>
  );
}

function pullRequestChecks(
  pr: NonNullable<ProjectBoardItem["pullRequest"]>,
  threads: readonly EnvironmentThreadShell[],
) {
  for (const thread of threads) {
    const checks = thread.pullRequests.find(
      (candidate) => candidate.url === pr.url && candidate.snapshot?.checksState,
    )?.snapshot?.checksState;
    if (checks) return checks;
  }
  return pr.checks;
}

function checksPresentation(checks: string, gt: ReturnType<typeof useGT>) {
  switch (checks.toLowerCase()) {
    case "success":
    case "passing":
      return { label: gt("Checks passed"), Icon: CircleCheckIcon, color: "GREEN" };
    case "failure":
    case "error":
    case "failing":
      return { label: gt("Checks failed"), Icon: CircleXIcon, color: "RED" };
    case "pending":
    case "expected":
      return { label: gt("Checks pending"), Icon: ClockIcon, color: "YELLOW" };
    default:
      return { label: checks, Icon: CircleHelpIcon, color: "GRAY" };
  }
}

const checksLabel = (checks: string, gt: ReturnType<typeof useGT>) =>
  checksPresentation(checks, gt).label;

function ProjectChecksIcon({ checks }: { checks: string }) {
  const gt = useGT();
  const { label, Icon, color } = checksPresentation(checks, gt);
  return (
    <SharedTooltipTrigger
      label={label}
      render={<span className="inline-flex shrink-0" role="img" aria-label={label} />}
    >
      <Icon className="size-3.5" aria-hidden style={{ color: projectBoardColor(color) }} />
    </SharedTooltipTrigger>
  );
}

function AgentChip({
  thread,
  boardPrUrl,
  compact = false,
}: {
  thread: EnvironmentThreadShell;
  boardPrUrl?: string | undefined;
  compact?: boolean;
}) {
  const gt = useGT();
  const waiting =
    thread.hasPendingUserInput ||
    thread.hasPendingApprovals ||
    thread.blockedOnThreadWait ||
    thread.pendingSubagentRequest != null;
  const failed = thread.runtime?.status === "failed" || thread.latestRun?.status === "failed";
  const working = !waiting && !failed && threadRuntimeIsActive(thread.runtime);
  const caption = waiting
    ? gt("Waiting")
    : failed
      ? gt("Failed")
      : working
        ? gt("Working")
        : gt("Idle");
  const title = gt("{field}: {value}", { field: thread.title, value: caption });
  const linkToThread = (
    <Link
      to="/$environmentId/$threadId"
      params={{ environmentId: thread.environmentId, threadId: thread.id }}
    />
  );
  if (compact) {
    const Icon = waiting ? ClockIcon : failed ? CircleXIcon : working ? LoaderCircleIcon : BotIcon;
    return (
      <SharedTooltipTrigger
        label={title}
        render={
          <Button size="icon-xs" variant="ghost-muted" aria-label={title} render={linkToThread} />
        }
      >
        <Icon aria-hidden />
      </SharedTooltipTrigger>
    );
  }
  const pr =
    thread.pullRequests.find((pr) => pr.url === thread.linkedPullRequest?.url) ??
    thread.pullRequests.find((pr) => pr.url === boardPrUrl) ??
    thread.pullRequests.find((pr) => pr.source !== "stack-dismissed");
  const link = pr ?? thread.linkedPullRequest ?? thread.branchPullRequest;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      <SharedTooltipTrigger
        label={title}
        render={<Button size="xs" variant="secondary" render={linkToThread} />}
      >
        {working && <LoaderCircleIcon className="size-3 animate-spin" aria-hidden />}
        {[thread.delegatedRole, thread.modelSelection.model, caption].filter(Boolean).join(" · ")}
      </SharedTooltipTrigger>
      {link && link.url !== boardPrUrl && (
        <a
          href={link.url}
          target="_blank"
          rel="noreferrer"
          className="text-xs text-muted-foreground hover:underline"
        >
          {gt("PR #{number}", { number: link.number })}
          {pr?.snapshot?.checksState && <> · {checksLabel(pr.snapshot.checksState, gt)}</>}
        </a>
      )}
    </span>
  );
}
