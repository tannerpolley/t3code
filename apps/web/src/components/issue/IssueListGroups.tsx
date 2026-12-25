import {
  type groupIssues,
  issueMoreFailureForHost,
  issueTrackerKey,
  type EnvironmentIssueEntry,
} from "@t3tools/client-runtime/issue-list";
import { issueTrackerDetailText } from "@t3tools/client-runtime/state/issue-trackers";
import { issueEntryKey } from "@t3tools/client-runtime/state/issues";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import { Fragment } from "react";
import { Button } from "~/components/ui/button";
import { Separator } from "~/components/ui/separator";
import { IssueRow, type IssueRowTarget } from "./IssueRow";
import { issueTrackerPresentation } from "./issuePresentation";
import { useIssueIntentPrefetch } from "./useIssueIntentPrefetch";
import type { usePagedIssueList } from "./usePagedIssueList";

export function IssueListGroups({
  groups,
  pages,
  query,
  selected,
  environmentLabels,
  onSelect,
}: {
  groups: ReturnType<typeof groupIssues>;
  pages: ReturnType<typeof usePagedIssueList>;
  query: string;
  selected?: EnvironmentIssueEntry | null;
  environmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  onSelect: (entry: IssueRowTarget) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { list, held, loadMore, loadingMore } = pages;
  const prefetchEntry = useIssueIntentPrefetch((target) =>
    groups.some((group) =>
      group.rows.some(
        (row) =>
          row.environmentId === target.environmentId &&
          issueEntryKey(row) === issueEntryKey(target) &&
          // The issue of a saved row can be closed since, so the row loads nothing ahead.
          !("saved" in (held.get(row.environmentId)?.answer ?? {})),
      ),
    ),
  );
  return (
    <div className="flex flex-col gap-6">
      {list.error ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs">
          <span>
            <T>
              <Var>{list.error}</Var> Showing the issues that loaded.
            </T>
          </span>
          <Button size="xs" variant="outline" onClick={list.retry}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      {groups.map((group) => {
        const presentation = issueTrackerPresentation(group.tracker.tracker);
        const showScope = new Set(group.rows.map((row) => row.scope.toLowerCase())).size > 1;
        return (
          <section key={issueTrackerKey(group.tracker)} className="flex flex-col gap-1">
            <h2 className="flex min-w-0 items-center gap-1.5 whitespace-nowrap px-3 text-xs font-medium text-muted-foreground">
              <presentation.Icon aria-hidden className="size-3.5 shrink-0" />
              <span className="shrink-0">{presentation.providerName}</span>
              <span className="min-w-0 truncate font-normal">
                {presentation.providerName.toLowerCase() !== group.tracker.host
                  ? `· ${group.tracker.host} `
                  : null}
                ·{" "}
                {gt`${plural(
                  { count: group.tracker.projectCount },
                  {
                    one: part`${{ count: group.tracker.projectCount }} project`,
                    other: part`${{ count: group.tracker.projectCount }} projects`,
                  },
                )}`}
              </span>
            </h2>
            {!group.tracker.configured ? (
              <p className="px-3 text-sm text-muted-foreground">
                {group.tracker.detail === null
                  ? gt`This tracker cannot be read right now.`
                  : issueTrackerDetailText(group.tracker.detail, resolve)}
              </p>
            ) : null}
            {group.errors.map((error) => (
              <p
                key={`${error.environmentId}:${error.projectTitle}`}
                className="px-3 text-xs text-destructive"
              >
                {error.projectTitle}: {error.message}
              </p>
            ))}
            {group.tracker.configured && group.rows.length === 0 && group.errors.length === 0 ? (
              <p className="px-3 text-sm text-muted-foreground">
                {query ? <T>Nothing matches that.</T> : <T>No issues under these filters.</T>}
              </p>
            ) : null}
            {group.rows.map((row, index) => {
              return (
                <Fragment key={`${row.environmentId}:${issueEntryKey(row)}`}>
                  {index > 0 ? <Separator /> : null}
                  <IssueRow
                    entry={row}
                    selected={row === selected}
                    showScope={showScope}
                    showTracker={groups.length > 1}
                    {...(environmentLabels?.has(row.environmentId)
                      ? { environmentLabel: environmentLabels.get(row.environmentId) }
                      : {})}
                    onSelect={onSelect}
                    onIntent={prefetchEntry}
                  />
                </Fragment>
              );
            })}
            {group.more.map((environmentId) => {
              const page = held.get(environmentId);
              const moreFailure = page ? issueMoreFailureForHost(page, group.tracker.host) : null;
              return (
                <Fragment key={environmentId}>
                  {moreFailure === null ? null : (
                    <p className="px-3 text-xs text-destructive">{moreFailure}</p>
                  )}
                  <Button
                    size="sm"
                    variant="ghost-muted"
                    className="self-start"
                    disabled={loadingMore !== null}
                    onClick={() => void loadMore(environmentId, group.tracker.host)}
                  >
                    {loadingMore === `${environmentId} ${group.tracker.host}` ? (
                      <T>Loading…</T>
                    ) : moreFailure === null ? (
                      <T>Load more</T>
                    ) : (
                      <T>Retry</T>
                    )}
                  </Button>
                </Fragment>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
