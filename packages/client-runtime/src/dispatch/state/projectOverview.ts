import type { OrchestrationV2ThreadShell, ScopedProjectRef } from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

import { threadRuntimeIsActive, type EnvironmentThreadShell } from "../../state/models.ts";
import { effectiveSnoozed, hasQueuedTurnStart } from "../../state/threadSettled.ts";
import { resolveSettledThreadTimestamp } from "../../state/threadSort.ts";

export const PROJECT_OVERVIEW_GROUPS = [
  "waiting",
  "working",
  "review",
  "landing",
  "idle",
  "resolved",
] as const;
export type ProjectOverviewGroup = (typeof PROJECT_OVERVIEW_GROUPS)[number];

const RESOLVED_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;

export function isProjectOverviewChild(
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedRole"> & {
    readonly delegatedFrom?: EnvironmentThreadShell["delegatedFrom"];
    readonly deletedAt:
      | OrchestrationV2ThreadShell["deletedAt"]
      | EnvironmentThreadShell["deletedAt"];
  },
): boolean {
  return (
    thread.deletedAt === null &&
    !thread.lineage.sideChat &&
    !thread.lineage.workflowStep &&
    (thread.lineage.relationshipToParent === "subagent" ||
      thread.delegatedFrom != null ||
      thread.delegatedRole !== undefined)
  );
}

function resolvedAt(thread: EnvironmentThreadShell): string | null {
  return (
    thread.archivedAt ??
    thread.settledAt ??
    (thread.settledOverride === "settled"
      ? (resolveSettledThreadTimestamp(thread) ?? thread.updatedAt)
      : null)
  );
}

function watchedOpenPullRequests(thread: EnvironmentThreadShell) {
  return visibleThreadPullRequests(thread.pullRequests).filter(
    ({ watch, snapshot }) =>
      watch !== undefined && (snapshot === null || snapshot.state === "open"),
  );
}

export function projectOverviewChildNeedsYou(thread: EnvironmentThreadShell, now: string): boolean {
  return (
    isProjectOverviewChild(thread) &&
    resolvedAt(thread) === null &&
    !effectiveSnoozed(thread, { now }) &&
    (thread.hasPendingUserInput ||
      thread.hasPendingApprovals ||
      thread.pendingSubagentRequest != null ||
      (thread.pendingGuestMessageCount ?? 0) > 0 ||
      thread.goal?.status === "blocked" ||
      watchedOpenPullRequests(thread).some(
        ({ watch }) => (watch?.awaitingApproval?.length ?? 0) > 0,
      ))
  );
}

function childGroup(thread: EnvironmentThreadShell, now: string): ProjectOverviewGroup {
  if (resolvedAt(thread) !== null) return "resolved";
  if (effectiveSnoozed(thread, { now })) return "idle";
  if (projectOverviewChildNeedsYou(thread, now)) return "waiting";
  if (
    threadRuntimeIsActive(thread.runtime) ||
    thread.blockedOnThreadWait === true ||
    hasQueuedTurnStart(thread, { now }) ||
    backgroundWorkHoldsCompletion(
      thread.pendingBackgroundTasks.filter((task) => !isPullRequestWatchTask(task)),
    )
  )
    return "working";
  if (watchedOpenPullRequests(thread).length > 0) return "landing";
  if (thread.goal?.status === "paused") return "idle";
  if (thread.latestRun?.status === "completed" || thread.hasActionableProposedPlan) return "review";
  return "idle";
}

export function groupProjectOverviewChildren(
  project: ScopedProjectRef,
  threads: ReadonlyArray<EnvironmentThreadShell>,
  now: string,
) {
  const groups: Record<ProjectOverviewGroup, EnvironmentThreadShell[]> = {
    waiting: [],
    working: [],
    review: [],
    landing: [],
    idle: [],
    resolved: [],
  };
  const olderResolved: EnvironmentThreadShell[] = [];
  const cutoff = Date.parse(now) - RESOLVED_WINDOW_MS;
  for (const thread of threads) {
    if (
      thread.environmentId !== project.environmentId ||
      thread.projectId !== project.projectId ||
      !isProjectOverviewChild(thread)
    )
      continue;
    const group = childGroup(thread, now);
    if (group === "resolved" && Date.parse(resolvedAt(thread) ?? "") < cutoff) {
      olderResolved.push(thread);
    } else {
      groups[group].push(thread);
    }
  }
  return { groups, olderResolved };
}
