import {
  isOrchestrationV2WorkActive,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

export const DELEGATED_STALL_GRACE = Duration.minutes(10);
export const DELEGATED_STALL_GRACE_MS = Duration.toMillis(DELEGATED_STALL_GRACE);
export const DELEGATED_STALL_MAX_DEPTH = 5;

export interface DelegatedStallParent {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "queueHeld">>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
}

export interface DelegatedStallThreadNode {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "archivedAt" | "deletedAt" | "updatedAt">;
  readonly runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      "id" | "ordinal" | "status" | "queueHeld" | "requestedAt" | "startedAt" | "completedAt"
    >
  >;
  readonly subagents: ReadonlyArray<
    Pick<
      OrchestrationV2Subagent,
      "id" | "origin" | "status" | "childThreadId" | "completionDelivery" | "verification"
    >
  >;
  readonly runtimeRequests: ReadonlyArray<Pick<OrchestrationV2RuntimeRequest, "id" | "status">>;
  readonly providerThreads?: ReadonlyArray<
    Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks">
  >;
}

export interface DelegatedStallTree {
  readonly threads: ReadonlyMap<ThreadId, DelegatedStallThreadNode>;
  readonly lastEventAt?: ReadonlyMap<ThreadId, number>;
  readonly defaultLastEventAt?: number;
  readonly queuedVerifierTaskIds?: ReadonlySet<NodeId>;
}

export interface StalledDelegatedTask {
  readonly task: OrchestrationV2Subagent;
  readonly childThreadId: ThreadId;
  readonly latestRunId: RunId | null;
  readonly lastTurnEndedAt: DateTime.Utc | null;
  readonly backgroundTaskCount: number;
  readonly subTaskCount: number;
}

export type DelegatedStallEvaluation =
  | { readonly kind: "inactive" }
  | { readonly kind: "live" }
  | { readonly kind: "grace"; readonly remainingMs: number }
  | {
      readonly kind: "stalled";
      readonly tasks: ReadonlyArray<StalledDelegatedTask>;
      readonly dedupKey: string;
    };

export function isExecutingRun(run: Pick<OrchestrationV2Run, "status" | "queueHeld">): boolean {
  return (
    run.status === "preparing" ||
    run.status === "starting" ||
    run.status === "running" ||
    (run.status === "queued" && run.queueHeld !== true)
  );
}

export function isOpenTaskStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return status === "idle" || status === "pending" || status === "running" || status === "waiting";
}

export function isOpenDelegatedTask(task: OrchestrationV2Subagent): boolean {
  return (
    task.origin === "app_owned" &&
    task.result === null &&
    isOpenTaskStatus(task.status) &&
    task.cancelledRunId === undefined &&
    task.completionDelivery?.state !== "disposed"
  );
}

function collectTaskSubtreeThreadIds(
  task: Pick<OrchestrationV2Subagent, "childThreadId" | "verification">,
  threads: ReadonlyMap<ThreadId, DelegatedStallThreadNode>,
): ReadonlySet<ThreadId> {
  const visited = new Set<ThreadId>();
  if (task.verification?.verifierThreadId !== undefined) {
    visited.add(task.verification.verifierThreadId);
  }
  if (task.childThreadId === null) {
    return visited;
  }
  const queue: Array<{ readonly threadId: ThreadId; readonly depth: number }> = [
    { threadId: task.childThreadId, depth: 1 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.threadId)) continue;
    visited.add(current.threadId);
    if (current.depth >= DELEGATED_STALL_MAX_DEPTH) continue;
    const node = threads.get(current.threadId);
    if (node === undefined) continue;
    for (const sub of node.subagents) {
      if (!isOrchestrationV2WorkActive(sub.status) && sub.status !== "idle") continue;
      if (sub.verification?.verifierThreadId !== undefined) {
        visited.add(sub.verification.verifierThreadId);
      }
      if (sub.childThreadId !== null && !visited.has(sub.childThreadId)) {
        queue.push({ threadId: sub.childThreadId, depth: current.depth + 1 });
      }
    }
  }
  return visited;
}

function summarizeStalledTask(
  task: OrchestrationV2Subagent & { readonly childThreadId: ThreadId },
  child: DelegatedStallThreadNode,
): StalledDelegatedTask {
  const latestRun = child.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
  const lastTurnEndedAt =
    latestRun === undefined
      ? null
      : (latestRun.completedAt ??
        child.thread.updatedAt ??
        latestRun.startedAt ??
        latestRun.requestedAt);
  const holdingBackgroundIds = new Set<string>();
  for (const pt of child.providerThreads ?? []) {
    for (const bg of pt.pendingBackgroundTasks ?? []) {
      if (backgroundWorkHoldsCompletion([bg])) {
        holdingBackgroundIds.add(bg.taskId);
      }
    }
  }
  for (const sub of child.subagents) {
    if (sub.origin === "provider_native" && isOrchestrationV2WorkActive(sub.status)) {
      holdingBackgroundIds.add(`native:${sub.id}`);
    }
  }
  const subTaskCount = child.subagents.filter(
    (sub) => sub.origin === "app_owned" && subagentHoldsCompletion(sub),
  ).length;
  return {
    task,
    childThreadId: task.childThreadId,
    latestRunId: latestRun?.id ?? null,
    lastTurnEndedAt,
    backgroundTaskCount: holdingBackgroundIds.size,
    subTaskCount,
  };
}

export function evaluateDelegatedStall(
  parent: DelegatedStallParent,
  tree: DelegatedStallTree,
  now: number,
  graceMs: number = DELEGATED_STALL_GRACE_MS,
): DelegatedStallEvaluation {
  if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) {
    return { kind: "inactive" };
  }
  if (parent.runs.some(isExecutingRun)) {
    return { kind: "live" };
  }
  const openTasks = parent.subagents.filter(isOpenDelegatedTask);
  if (openTasks.length === 0) {
    return { kind: "inactive" };
  }

  const watchedThreads = new Set<ThreadId>([parent.thread.id]);
  for (const task of openTasks) {
    if (task.childThreadId === null || tree.queuedVerifierTaskIds?.has(task.id)) {
      return { kind: "live" };
    }
    if (!tree.threads.has(task.childThreadId)) {
      return { kind: "inactive" };
    }
    const subtree = collectTaskSubtreeThreadIds(task, tree.threads);
    for (const threadId of subtree) {
      watchedThreads.add(threadId);
      const node = tree.threads.get(threadId);
      if (node === undefined) continue;
      if (
        node.runs.some(isExecutingRun) ||
        node.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return { kind: "live" };
      }
    }
  }

  let latestEventAt = -Infinity;
  const fallbackAt = tree.defaultLastEventAt ?? 0;
  for (const threadId of watchedThreads) {
    const eventAt = tree.lastEventAt?.get(threadId) ?? fallbackAt;
    if (eventAt > latestEventAt) {
      latestEventAt = eventAt;
    }
  }
  const elapsed = now - latestEventAt;
  if (elapsed < graceMs) {
    return { kind: "grace", remainingMs: graceMs - elapsed };
  }

  const tasks = openTasks.map((task) =>
    summarizeStalledTask(
      task as OrchestrationV2Subagent & { readonly childThreadId: ThreadId },
      tree.threads.get(task.childThreadId!)!,
    ),
  );
  const lastEnded = tasks.toSorted((left, right) => {
    const leftMs =
      left.lastTurnEndedAt === null ? -Infinity : DateTime.toEpochMillis(left.lastTurnEndedAt);
    const rightMs =
      right.lastTurnEndedAt === null ? -Infinity : DateTime.toEpochMillis(right.lastTurnEndedAt);
    if (rightMs !== leftMs) return rightMs - leftMs;
    return right.task.id.localeCompare(left.task.id);
  })[0]!;

  return {
    kind: "stalled",
    tasks,
    dedupKey: `${lastEnded.task.id}:${lastEnded.latestRunId ?? "none"}`,
  };
}

export function stalledTasks(
  parent: DelegatedStallParent,
  tree: DelegatedStallTree,
  now: number,
  graceMs: number = DELEGATED_STALL_GRACE_MS,
): ReadonlyArray<StalledDelegatedTask> {
  const outcome = evaluateDelegatedStall(parent, tree, now, graceMs);
  return outcome.kind === "stalled" ? outcome.tasks : [];
}

function formatHolding(entry: StalledDelegatedTask): string {
  const parts: string[] = [];
  if (entry.backgroundTaskCount > 0) {
    parts.push(
      `${entry.backgroundTaskCount} background ${entry.backgroundTaskCount === 1 ? "task" : "tasks"}`,
    );
  }
  if (entry.subTaskCount > 0) {
    parts.push(`${entry.subTaskCount} ${entry.subTaskCount === 1 ? "sub-task" : "sub-tasks"}`);
  }
  return parts.length === 0 ? "nothing" : parts.join(", ");
}

export function formatStalledTasksWake(tasks: ReadonlyArray<StalledDelegatedTask>): string {
  const lines = tasks.map((entry) => {
    const title = reportLabel(entry.task.title?.trim() || entry.task.prompt) ?? entry.task.id;
    const ended =
      entry.lastTurnEndedAt === null ? "never" : DateTime.formatIso(entry.lastTurnEndedAt);
    return `- ${entry.task.id} "${title}": thread ${entry.childThreadId}, last turn ended ${ended}, holding ${formatHolding(entry)}`;
  });
  return [
    "Dispatch monitor: no delegated task under this thread is running or waiting on a person, and none has reported a result for 10 minutes. Nothing else will wake you for them.",
    ...lines,
    "Read each with t3_thread_read. Send the next step with t3_thread_send, or stop it with task_cancel. The same stall is reported once.",
  ].join("\n");
}
