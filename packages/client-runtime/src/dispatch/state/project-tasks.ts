import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import type { EnvironmentThreadShell } from "../../state/models.js";

export type ProjectTaskKind = "commands" | "monitors" | "terminals" | "workflows";

export interface ProjectTask {
  readonly kind: ProjectTaskKind;
  readonly id: string;
  readonly thread: EnvironmentThreadShell;
  readonly description: string;
  readonly startedAt: string | null;
  /** The linked pull request a pull-request watch monitor follows. */
  readonly pullRequest?: ThreadPullRequestLink;
}

/** Collect work once for a project, preserving its owning thread for navigation. */
export function projectTasks(
  threads: readonly EnvironmentThreadShell[],
  runningTerminals: ReadonlyMap<
    string,
    readonly { terminalId: string; label: string; updatedAt: string }[]
  >,
  workflowRuns: ReadonlyMap<string, readonly { runId: string; title: string; startedAt: string }[]>,
): readonly ProjectTask[] {
  const tasks: ProjectTask[] = [];
  for (const thread of threads) {
    const key = `${thread.environmentId}:${thread.id}`;
    for (const task of thread.pendingBackgroundTasks) {
      const kind =
        task.kind === "monitor"
          ? "monitors"
          : task.kind === "command" || task.kind === "background_task"
            ? "commands"
            : null;
      if (kind === null) continue;
      const pullRequest = isPullRequestWatchTask(task)
        ? thread.pullRequests.find(
            (link) =>
              task.taskId.slice(task.taskId.indexOf(":") + 1) ===
              `${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`,
          )
        : undefined;
      tasks.push({
        kind,
        id: task.taskId,
        thread,
        description: task.description ?? task.taskId,
        startedAt: thread.latestRun?.startedAt ?? null,
        ...(pullRequest ? { pullRequest } : {}),
      });
    }
    for (const terminal of runningTerminals.get(key) ?? []) {
      tasks.push({
        kind: "terminals",
        id: terminal.terminalId,
        thread,
        description: terminal.label,
        startedAt: terminal.updatedAt,
      });
    }
    for (const run of workflowRuns.get(key) ?? []) {
      tasks.push({
        kind: "workflows",
        id: run.runId,
        thread,
        description: run.title,
        startedAt: run.startedAt,
      });
    }
  }
  return tasks;
}
