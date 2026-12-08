import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  IssueTrackerKind,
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
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowRightLeftIcon,
  BotIcon,
  ChevronDownIcon,
  CircleXIcon,
  ClockIcon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  XIcon,
} from "lucide-react";
import { Schema } from "effect";
import { type ComponentProps, type DragEvent, useState, useSyncExternalStore } from "react";

import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { PullRequestListGhost } from "~/components/pullRequest/PullRequestGhosts";
import {
  PULL_REQUEST_ROW_CLASS,
  PULL_REQUEST_ROW_NUMBER_CLASS,
  PullRequestRowLines,
} from "~/components/pullRequest/PullRequestListRow";
import { PullRequestLabelChip } from "~/components/pullRequest/pullRequestPresentation";
import { PullRequestsUnavailableState } from "~/components/pullRequest/PullRequestsUnavailableState";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useRightPanelStore } from "~/rightPanelStore";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useProject, useServerConfigs, useVisibleThreadShells } from "~/state/entities";
import { repoIssueBoardBinding } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { projectBoard } from "../../state/projectBoard";
import {
  ProjectBoardWorkflowSettings,
  WorkflowTemplatePicker,
} from "./ProjectBoardWorkflowSettings";
import {
  projectBoardColor,
  projectBoardItemPresentation,
  projectBoardPullRequestPresentation,
} from "./projectBoardPresentation";
import { ProjectOverview } from "./ProjectOverview";

type OpenIssue = (target: NonNullable<ReturnType<typeof boardIssueTarget>>) => void;

const collapsedGroups = Schema.Array(Schema.String);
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
type StatusOption = ProjectBoard["fields"][number]["options"][number];

export function boardIssueTarget(
  item: Pick<ProjectBoardItem, "kind" | "number" | "url" | "repository">,
  environmentId: EnvironmentId,
  projectId: ProjectId,
) {
  if (item.kind !== "issue" || item.number === null) return null;
  return {
    environmentId,
    projectId,
    host: "github.com",
    tracker: IssueTrackerKind.make("github"),
    scope: item.repository,
    key: String(item.number),
    url: item.url,
  };
}

function matchesFilter(item: ProjectBoardItem, filter: string) {
  const query = filter.trim().toLowerCase();
  return (
    query === "" ||
    [
      item.title,
      item.number === null ? "" : `#${item.number}`,
      ...item.labels.map((l) => l.name),
    ].some((value) => value.toLowerCase().includes(query))
  );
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
  const threads = useVisibleThreadShells();
  const canMove = useAtomValue(projectBoard.move.permissionAtom(environmentId));
  const move = useAtomCommand(projectBoard.move, { reportFailure: false });
  const [moves, setMoves] = useState(new Map<string, CardMove>());
  const [lastSnapshot, setLastSnapshot] = useState(snapshot);
  const [moveError, setMoveError] = useState<MoveError | null>(null);
  const [filter, setFilter] = useState("");
  const [collapsed, setCollapsed] = useLocalStorage(
    `dispatch.board.groups.${snapshot.id}`,
    [],
    collapsedGroups,
  );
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
      if (snapshot !== lastSnapshot || projectStatusValue(item, status.id) === move.optionId)
        next.delete(itemId);
    }
    if (next.size !== moves.size) setMoves(next);
    if (snapshot !== lastSnapshot) setLastSnapshot(snapshot);
  }
  const statusOf = (item: ProjectBoardItem) =>
    (status && moves.get(item.id)?.optionId) ?? projectStatusValue(item, status?.id ?? null);
  const statusOptions = canMove && status ? status.options : [];

  async function moveItem(itemId: string, optionId: string) {
    const item = snapshot.items.find(({ id }) => id === itemId);
    if (
      !item ||
      !status ||
      !statusOptions.some(({ id }) => id === optionId) ||
      moves.has(itemId) ||
      statusOf(item) === optionId
    )
      return;
    setMoveError(null);
    setMoves((current) =>
      new Map(current).set(itemId, { fieldId: status.id, optionId, pending: true }),
    );
    const result = await move({
      environmentId,
      input: { projectId, boardId: snapshot.id, fieldId: status.id, itemId, optionId },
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

  const dropHandlers = (option: StatusOption | null): StatusDropHandlers =>
    option === null || !statusOptions.includes(option)
      ? {}
      : {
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

  const linkedThreads = new Map<string, EnvironmentThreadShell[]>();
  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
    for (const issue of thread.issues ?? []) {
      if (issue.host !== "github.com" || issue.scope.toLowerCase() !== scope.toLowerCase())
        continue;
      linkedThreads.set(issue.key, [...(linkedThreads.get(issue.key) ?? []), thread]);
    }
  }
  const showRepository = snapshot.items.some(
    ({ repository }) => repository.toLowerCase() !== scope.toLowerCase(),
  );
  const visible = snapshot.items.filter((item) => matchesFilter(item, filter));
  const groups: { option: StatusOption | null; items: ProjectBoardItem[] }[] = (
    status?.options ?? []
  ).map((option) => ({ option, items: [] }));
  const ungrouped: ProjectBoardItem[] = [];
  for (const item of visible) {
    const value = statusOf(item);
    (groups.find(({ option }) => option?.id === value)?.items ?? ungrouped).push(item);
  }
  if (ungrouped.length > 0 || !status) groups.push({ option: null, items: ungrouped });

  const workflow = projectWorkflow(snapshot);
  function groupCount(option: StatusOption | null, count: number): GroupCount {
    const limit = option && workflow.fieldId === status?.id && workflow.settings?.limits[option.id];
    if (!option || !limit) return { count: String(count) };
    const total = workflow.counts[option.id] ?? 0;
    return {
      count: `${total} / ${limit}`,
      title:
        total > limit
          ? gt("Over the Dispatch WIP limit for the whole column")
          : gt("Dispatch WIP limit for the whole column"),
      overLimit: total > limit,
    };
  }

  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="min-w-0 text-base font-semibold">{snapshot.title}</h2>
        <Button
          size="sm"
          variant="ghost-muted"
          render={<a href={snapshot.url} target="_blank" rel="noreferrer" />}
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
      <Input
        aria-label={gt("Filter Project items")}
        placeholder={gt("Filter Project items")}
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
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
      {visible.length === 0 && (
        <p className="text-sm text-muted-foreground">
          <T>No items match this view.</T>
        </p>
      )}
      {groups.map(({ option, items }) => {
        const key = option?.id ?? "";
        const name = option?.name ?? gt("No value");
        return (
          <section
            key={key}
            aria-label={name}
            className="rounded-lg border"
            {...dropHandlers(option)}
          >
            <Collapsible
              open={!collapsed.includes(key)}
              onOpenChange={(open) =>
                setCollapsed((current) =>
                  open ? current.filter((value) => value !== key) : [...current, key],
                )
              }
            >
              <CollapsibleTrigger className="group flex w-full items-start gap-2 rounded-lg bg-muted/35 px-3 py-2 text-start outline-none transition-colors hover:bg-muted/65 active:bg-muted/85 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <ChevronDownIcon
                  className="mt-0.5 size-4 shrink-0 -rotate-90 text-muted-foreground transition-[color,transform] group-hover:text-foreground group-data-panel-open:rotate-0"
                  aria-hidden
                />
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    {option?.color && <StatusRing color={option.color} />}
                    <span className="min-w-0 break-words text-sm font-semibold">{name}</span>
                    <BoardGroupCount count={groupCount(option, items.length)} />
                  </span>
                  {option?.description && (
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {option.description}
                    </span>
                  )}
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <ul className="divide-y divide-border/60">
                  {items.map((item) => {
                    const target = boardIssueTarget(item, environmentId, projectId);
                    const current = statusOf(item);
                    const destinations = moves.has(item.id)
                      ? []
                      : statusOptions.filter(({ id }) => id !== current);
                    return (
                      <ProjectItem
                        key={item.id}
                        item={item}
                        showRepository={showRepository}
                        destinations={destinations}
                        onMove={(optionId) => void moveItem(item.id, optionId)}
                        threads={target ? (linkedThreads.get(target.key) ?? []) : []}
                        onOpenIssue={target ? () => onOpenIssue(target) : undefined}
                      />
                    );
                  })}
                </ul>
              </CollapsiblePanel>
            </Collapsible>
          </section>
        );
      })}
    </section>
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

function BoardGroupCount({ count }: { count: GroupCount }) {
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

function ProjectItem({
  item,
  showRepository,
  destinations,
  onMove,
  threads,
  onOpenIssue,
}: {
  item: ProjectBoardItem;
  showRepository: boolean;
  destinations: readonly StatusOption[];
  onMove: (optionId: string) => void;
  threads: readonly EnvironmentThreadShell[];
  onOpenIssue?: (() => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const state = projectBoardItemPresentation(item);
  const draggable = destinations.length > 0;
  const rowProps = {
    className: `${PULL_REQUEST_ROW_CLASS} min-w-0 px-2 py-1.5 [&[draggable=true]]:cursor-grab`,
    draggable,
    onDragStart: draggable
      ? (event: DragEvent) => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData(boardCardDragType, item.id);
        }
      : undefined,
  };
  const content = (
    <>
      <state.Icon
        className={`size-4 shrink-0 ${state.toneClassName}`}
        role="img"
        aria-label={resolve(state.label)}
      />
      <PullRequestRowLines
        number={
          item.number !== null && (
            <span className={PULL_REQUEST_ROW_NUMBER_CLASS}>#{item.number}</span>
          )
        }
        title={item.title}
        wrapTitle
        meta={
          <>
            {showRepository && <span className="truncate">{item.repository}</span>}
            {item.kind === "issue" &&
              item.pullRequests.map((pr) => {
                const presentation = projectBoardPullRequestPresentation(pr.state, pr.isDraft);
                return (
                  <span key={pr.url} className="inline-flex shrink-0 items-center gap-0.5">
                    <presentation.Icon
                      className={`size-3 ${presentation.toneClassName}`}
                      aria-hidden
                    />
                    {gt("PR #{number}", { number: pr.number })}
                  </span>
                );
              })}
            {item.labels.slice(0, 3).map((label) => (
              <PullRequestLabelChip key={label.name} label={label} />
            ))}
          </>
        }
        updatedAt={item.updatedAt}
      />
    </>
  );
  return (
    <li className="flex min-w-0 items-center gap-1 pe-1">
      {onOpenIssue ? (
        <button type="button" onClick={onOpenIssue} {...rowProps}>
          {content}
        </button>
      ) : (
        <a href={item.url} target="_blank" rel="noreferrer" {...rowProps}>
          {content}
        </a>
      )}
      {threads.map((thread) => (
        <AgentChip key={thread.id} thread={thread} />
      ))}
      {destinations.length > 0 && (
        <Menu>
          <MenuTrigger
            render={<Button size="icon-xs" variant="ghost-muted" />}
            aria-label={gt("Move {title}", { title: item.title })}
          >
            <ArrowRightLeftIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            {destinations.map(({ id, name, color }) => (
              <MenuItem key={id} onClick={() => onMove(id)}>
                {color && <StatusRing color={color} />}
                {name}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      )}
    </li>
  );
}

function AgentChip({ thread }: { thread: EnvironmentThreadShell }) {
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
  const Icon = waiting ? ClockIcon : failed ? CircleXIcon : working ? LoaderCircleIcon : BotIcon;
  return (
    <SharedTooltipTrigger
      label={title}
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={title}
          render={
            <Link
              to="/$environmentId/$threadId"
              params={{ environmentId: thread.environmentId, threadId: thread.id }}
            />
          }
        />
      }
    >
      <Icon aria-hidden />
    </SharedTooltipTrigger>
  );
}
