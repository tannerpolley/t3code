import { groupIssues } from "@t3tools/client-runtime/issue-list";
import type { IssueListState } from "@t3tools/contracts/issue";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useRightPanelStore } from "~/rightPanelStore";
import { useDebouncedValue } from "~/state/queries";
import { PullRequestCompactFilterMenu } from "../pullRequest/PullRequestCompactFilterMenu";
import { PullRequestListGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestSearchInput } from "../pullRequest/PullRequestListFilters";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";
import { resolveFilterOptions } from "../pullRequest/pullRequestListOptions";
import { IssueListGroups } from "./IssueListGroups";
import { IssueGlyph } from "./issuePresentation";
import { STATE_TABS } from "./issueStateOptions";
import { usePagedIssueList } from "./usePagedIssueList";

export default function ProjectIssuesPanel({
  threadRef,
  projectId,
}: {
  threadRef: ScopedThreadRef;
  projectId: ProjectId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [search, setSearch] = useState("");
  const [state, setState] = useState<IssueListState>("open");
  const query = useDebouncedValue(search.trim().slice(0, 200), 300);
  const pages = usePagedIssueList([
    {
      environmentId: threadRef.environmentId,
      input: { projectId, state, limit: 50, ...(query ? { query } : {}) },
    },
  ]);
  const { list, held } = pages;
  const groups = groupIssues(held, query, []);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <div className="flex items-center gap-2">
        <PullRequestSearchInput
          value={search}
          label={gt`Search issues`}
          placeholder={gt`Search issues`}
          busy={list.isPending}
          onChange={setSearch}
          onSubmit={setSearch}
        />
        <PullRequestCompactFilterMenu
          label={gt({ context: "issue state filter" })`State`}
          value={state}
          options={resolveFilterOptions(STATE_TABS, resolve)}
          onChange={setState}
        />
      </div>
      {held.size === 0 && list.awaitingFirstAnswer ? (
        <PullRequestListGhost ariaLabel={gt`Loading issues`} />
      ) : held.size === 0 && list.error ? (
        <PullRequestsUnavailableState
          icon={<IssueGlyph.issue />}
          title={gt`Could not load issues`}
          error={list.error}
          onRetry={list.retry}
        />
      ) : groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No trackers to read</T>
        </p>
      ) : (
        <IssueListGroups
          groups={groups}
          pages={pages}
          query={query}
          onSelect={({ projectId, tracker, host, scope, key, url }) =>
            useRightPanelStore
              .getState()
              .openIssue(threadRef, { projectId, tracker, host, scope, key, url })
          }
        />
      )}
    </div>
  );
}
