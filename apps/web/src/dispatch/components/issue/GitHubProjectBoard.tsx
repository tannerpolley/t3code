import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  isDispatchEnabled,
  type EnvironmentId,
  type ProjectBoard,
  type ProjectBoardItem,
  type ProjectBoardGrant,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { T, useGT } from "gt-react";
import {
  ArrowDownUpIcon,
  ChevronDownIcon,
  Columns3Icon,
  ExternalLinkIcon,
  LoaderCircleIcon,
  MilestoneIcon,
  TagIcon,
  UserIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { Schema } from "effect";
import { useState, useSyncExternalStore } from "react";

import { PullRequestCompactFilterMenu } from "~/components/pullRequest/PullRequestCompactFilterMenu";
import { PullRequestListGhost } from "~/components/pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "~/components/pullRequest/PullRequestsUnavailableState";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Input } from "~/components/ui/input";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useProject, useServerConfigs, useVisibleThreadShells } from "~/state/entities";
import { repoIssueBoardBinding } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { projectBoard } from "../../state/projectBoard";
import {
  appendBoardFilter,
  baseFields,
  fieldValues,
  filterBoardItems,
  groupBoardItems,
  groupFields,
  sortBoardItems,
  statusField,
} from "./projectBoardFilter";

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
  const binding = repoIssueBoardBinding(project?.repositoryIdentity);
  if (
    projectId === null ||
    !isDispatchEnabled(config) ||
    !config?.environment.capabilities.issues ||
    !binding
  ) {
    return (
      <PullRequestsUnavailableState
        title={gt("Projects unavailable")}
        error={gt("This workspace has no GitHub.com repository.")}
      />
    );
  }
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto p-3">
      <GitHubProjectBoard
        key={`${threadRef.environmentId}/${projectId}`}
        environmentId={threadRef.environmentId}
        projectId={projectId}
        scope={binding.scope}
      />
    </div>
  );
}

export function GitHubProjectBoard({
  environmentId,
  projectId,
  scope,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  scope: string;
}) {
  const gt = useGT();
  const visible = useSyncExternalStore(watchVisibility, isVisible, () => true);
  const watch = projectBoard.watch({ environmentId, input: { projectId } });
  const query = useEnvironmentQuery(visible ? watch : null);
  const canCreate = useAtomValue(projectBoard.create.permissionAtom(environmentId));
  const create = useAtomCommand(projectBoard.create);
  const [creating, setCreating] = useState(false);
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
          {data.credential === "gh" ? (
            <T>Run gh auth refresh -h github.com -s project on the T3 host.</T>
          ) : data.credential === "env" ? (
            <T>Update the GitHub token in the T3 host's environment with the project scope.</T>
          ) : (
            <T>
              In Source control settings, provide a GitHub token with Projects access. Classic
              tokens need the project scope.
            </T>
          )}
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
          <Button
            size="sm"
            disabled={creating}
            onClick={async () => {
              setCreating(true);
              // useAtomCommand settles to a Result; it never throws.
              const response = await create({ environmentId, input: { projectId } });
              setCreating(false);
              if (response._tag === "Success" && response.value.status === "grant-access")
                setWriteGrant(response.value);
            }}
          >
            <T>Create board</T>
          </Button>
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
    <Board key={data.board.id} board={data.board} environmentId={environmentId} scope={scope} />
  );
}

const projectColors: Record<string, string> = {
  GRAY: "var(--color-slate-500)",
  BLUE: "var(--color-blue-500)",
  GREEN: "var(--color-green-500)",
  YELLOW: "var(--color-yellow-500)",
  ORANGE: "var(--color-orange-500)",
  RED: "var(--color-red-500)",
  PINK: "var(--color-pink-500)",
  PURPLE: "var(--color-purple-500)",
};
const colorOf = (color: string | null) =>
  color === null ? undefined : /^[a-f\d]{6}$/i.test(color) ? `#${color}` : projectColors[color];

function Board({
  board,
  environmentId,
  scope,
}: {
  board: ProjectBoard;
  environmentId: EnvironmentId;
  scope: string;
}) {
  const gt = useGT();
  const [filter, setFilter] = useState("");
  const [activeView, setActiveView] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState<string>();
  const [sortBy, setSortBy] = useState("");
  const [descending, setDescending] = useState(false);
  const [viewName, setViewName] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useLocalStorage(
    `dispatch.board.groups.${board.id}`,
    [],
    collapsedGroups,
  );
  const [local, setLocal] = useLocalStorage(`dispatch.board.views.${board.id}`, [], savedFilters);
  const status = statusField(board);
  const groupKey = groupBy ?? status?.id ?? "";
  const nativeLabels: Record<(typeof baseFields)[number], string> = {
    title: gt("Title"),
    author: gt("Author"),
    assignee: gt("Assignee"),
    label: gt("Label"),
    milestone: gt("Milestone"),
    type: gt("Issue type"),
    repo: gt("Repository"),
    created: gt("Created"),
    updated: gt("Updated"),
  };
  const groups = groupBoardItems(
    board,
    sortBoardItems(board, filterBoardItems(board, filter), sortBy, descending),
    groupKey,
  );
  const threads = useVisibleThreadShells();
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
  const chip = (key: string, value: string) => {
    setActiveView(null);
    setFilter((current) => appendBoardFilter(current, key, value));
  };
  const changeFilter = (value: string) => {
    setActiveView(null);
    setFilter(value);
  };
  const views = [
    ...board.views.map((view) => ({ ...view, local: false })),
    ...local.map((view) => ({ ...view, id: `local:${view.name}`, local: true })),
  ];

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
      {views.length > 0 && (
        <div className="flex flex-wrap gap-1" role="group" aria-label={gt("Project views")}>
          <Button
            size="sm"
            variant="ghost-muted"
            aria-pressed={activeView === null}
            onClick={() => changeFilter("")}
          >
            <T>All items</T>
          </Button>
          {views.map((view) => (
            <Button
              key={view.id}
              size="sm"
              variant={activeView === view.id ? "outline" : "ghost-muted"}
              aria-pressed={activeView === view.id}
              onClick={() => {
                setActiveView(view.id);
                setFilter(view.filter ?? "");
              }}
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
                setActiveView(null);
              }}
            >
              <XIcon aria-hidden />
            </Button>
          )}
        </div>
      )}
      <Input
        aria-label={gt("Filter Project items")}
        placeholder={gt("Filter Project items")}
        value={filter}
        onChange={(event) => changeFilter(event.target.value)}
      />
      <div className="flex flex-wrap items-center gap-1">
        <PullRequestCompactFilterMenu
          label={gt("Group by")}
          triggerLabel={gt("Group by")}
          closeOnSelect
          triggerIcon={<Columns3Icon aria-hidden />}
          value={groupKey}
          options={[
            { value: "", label: gt("None"), Icon: Columns3Icon },
            ...board.fields
              .filter(({ type }) => type === "SINGLE_SELECT" || type === "ITERATION")
              .map(({ id, name }) => ({ value: id, label: name, Icon: Columns3Icon })),
            ...groupFields.map((id) => ({
              value: id,
              label: nativeLabels[id],
              Icon: Columns3Icon,
            })),
          ]}
          onChange={setGroupBy}
        />
        <PullRequestCompactFilterMenu
          label={gt("Sort by")}
          triggerLabel={gt("Sort by")}
          closeOnSelect
          triggerIcon={<ArrowDownUpIcon aria-hidden />}
          value={sortBy}
          options={[
            { value: "", label: gt("Project order"), Icon: ArrowDownUpIcon },
            ...baseFields.map((id) => ({
              value: id,
              label: nativeLabels[id],
              Icon: ArrowDownUpIcon,
            })),
            ...board.fields
              .filter(({ name }) => !baseFields.some((id) => id === name.toLowerCase()))
              .map(({ id, name }) => ({ value: id, label: name, Icon: ArrowDownUpIcon })),
          ]}
          onChange={setSortBy}
        />
        {sortBy && (
          <Button size="sm" variant="ghost-muted" onClick={() => setDescending(!descending)}>
            {descending ? <T>Descending</T> : <T>Ascending</T>}
          </Button>
        )}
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
            setLocal([...local.filter((view) => view.name !== name), { name, filter }]);
            setActiveView(`local:${name}`);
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
      {groups.length === 0 && (
        <p className="text-sm text-muted-foreground">
          <T>No items match this view.</T>
        </p>
      )}
      {groups.map(({ name, items, color }) => {
        const rows = (
          <ul className="divide-y divide-border/60">
            {items.map((item) => (
              <ProjectItem
                key={item.id}
                item={item}
                board={board}
                threads={
                  item.kind === "issue" && item.number !== null
                    ? (overlays.get(String(item.number)) ?? [])
                    : []
                }
                onFilter={chip}
              />
            ))}
          </ul>
        );
        const key = JSON.stringify([groupKey, name]);
        return groupKey ? (
          <div key={key} className="rounded-lg border">
            <Collapsible
              open={!collapsed.includes(key)}
              onOpenChange={(open) =>
                setCollapsed((current) =>
                  open ? current.filter((value) => value !== key) : [...current, key],
                )
              }
            >
              <CollapsibleTrigger className="group flex w-full items-center gap-2 rounded-lg bg-muted/35 px-3 py-2 text-start text-sm font-semibold">
                <ChevronDownIcon
                  className="size-4 -rotate-90 group-data-panel-open:rotate-0"
                  aria-hidden
                />
                {color && (
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: colorOf(color) }}
                  />
                )}
                <span className="min-w-0 break-words">{name ?? gt("No value")}</span>
                <span className="ms-auto text-xs font-normal tabular-nums text-muted-foreground">
                  {items.length}
                </span>
              </CollapsibleTrigger>
              <CollapsiblePanel>{rows}</CollapsiblePanel>
            </Collapsible>
          </div>
        ) : (
          <div key="all" className="rounded-lg border">
            {rows}
          </div>
        );
      })}
    </section>
  );
}

function ProjectItem({
  item,
  board,
  threads,
  onFilter,
}: {
  item: ProjectBoardItem;
  board: ProjectBoard;
  threads: readonly EnvironmentThreadShell[];
  onFilter: (key: string, value: string) => void;
}) {
  const gt = useGT();
  const chip = (key: string, value: string, color?: string) => (
    <Button
      key={`${key}:${value}`}
      size="xs"
      variant="outline"
      title={`${key}: ${value}`}
      onClick={() => onFilter(key, value)}
    >
      {color && (
        <span
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: colorOf(color) }}
        />
      )}
      {key === "author" && <UserIcon aria-hidden />}
      {key === "assignee" && <UsersIcon aria-hidden />}
      {key === "label" && !color && <TagIcon aria-hidden />}
      {key === "milestone" && <MilestoneIcon aria-hidden />}
      <span className="max-w-40 truncate">{value}</span>
    </Button>
  );
  const status = statusField(board);
  const linkedPr = item.pullRequest;
  const checks =
    threads
      .flatMap((thread) => thread.pullRequests)
      .find((pr) => pr.url === linkedPr?.url && pr.snapshot?.checksState)?.snapshot?.checksState ??
    linkedPr?.checks;
  const details = board.fields.filter(({ type }) =>
    ["SINGLE_SELECT", "MULTI_SELECT", "ITERATION", "DATE", "NUMBER", "TEXT"].includes(type),
  );
  return (
    <li className="grid min-w-0 gap-2 px-3 py-2.5">
      <a
        href={item.url}
        target="_blank"
        rel="noreferrer"
        className="min-w-0 text-sm font-medium break-words hover:underline"
      >
        {item.number !== null && (
          <span className="me-1 text-xs font-normal tabular-nums text-muted-foreground">
            #{item.number}{" "}
          </span>
        )}
        {item.title}
      </a>
      <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        {item.author && chip("author", item.author)}
        {item.assignees.map((user) => chip("assignee", user))}
        {item.labels.map(({ name, color }) => chip("label", name, color))}
        {item.milestone && chip("milestone", item.milestone)}
        {item.issueType && chip("type", item.issueType)}
        {details.flatMap((field) =>
          fieldValues(item, field.id, board).map((value) =>
            field.id === status?.id ? (
              chip(
                field.name,
                String(value),
                field.options.find(({ name }) => name === value)?.color ?? undefined,
              )
            ) : (
              <span key={`${field.id}:${value}`} className="break-all">
                {field.name} · {value}
              </span>
            ),
          ),
        )}
        {item.subIssues && item.subIssues.total > 0 && (
          <span>{gt("{completed} of {total} sub-issues", item.subIssues)}</span>
        )}
        {linkedPr && item.kind !== "pr" && (
          <a className="hover:underline" href={linkedPr.url} target="_blank" rel="noreferrer">
            {gt("PR #{number}", { number: linkedPr.number })}
            {checks && <> · {checksLabel(checks, gt)}</>}
          </a>
        )}
        {item.kind === "pr" && checks && <span>{checksLabel(checks, gt)}</span>}
      </div>
      {threads.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {threads.map((thread) => (
            <AgentChip key={thread.id} thread={thread} boardPrUrl={item.pullRequest?.url} />
          ))}
        </div>
      )}
    </li>
  );
}

function checksLabel(checks: string, gt: ReturnType<typeof useGT>) {
  switch (checks.toLowerCase()) {
    case "success":
    case "passing":
      return gt("Checks passed");
    case "failure":
    case "error":
    case "failing":
      return gt("Checks failed");
    case "pending":
    case "expected":
      return gt("Checks pending");
    default:
      return checks;
  }
}

function AgentChip({
  thread,
  boardPrUrl,
}: {
  thread: EnvironmentThreadShell;
  boardPrUrl?: string | undefined;
}) {
  const gt = useGT();
  const waiting =
    thread.hasPendingUserInput ||
    thread.hasPendingApprovals ||
    thread.blockedOnThreadWait ||
    thread.pendingSubagentRequest != null;
  const failed = thread.runtime?.status === "failed" || thread.latestRun?.status === "failed";
  const working = !waiting && !failed && threadRuntimeIsActive(thread.runtime);
  const caption = waiting ? gt("Waiting") : failed ? gt("Failed") : working ? gt("Working") : null;
  const pr =
    thread.pullRequests.find((pr) => pr.url === thread.linkedPullRequest?.url) ??
    thread.pullRequests.find((pr) => pr.url === boardPrUrl) ??
    thread.pullRequests.find((pr) => pr.source !== "stack-dismissed");
  const link = pr ?? thread.linkedPullRequest ?? thread.branchPullRequest;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      <Button
        size="xs"
        variant="secondary"
        title={thread.title}
        render={
          <Link
            to="/$environmentId/$threadId"
            params={{ environmentId: thread.environmentId, threadId: thread.id }}
          />
        }
      >
        {working && <LoaderCircleIcon className="size-3 animate-spin" aria-hidden />}
        {[thread.delegatedRole, thread.modelSelection.model, caption].filter(Boolean).join(" · ")}
      </Button>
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
