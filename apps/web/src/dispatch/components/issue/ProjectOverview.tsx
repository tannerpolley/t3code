import { Link } from "@tanstack/react-router";
import {
  groupProjectOverviewChildren,
  PROJECT_OVERVIEW_GROUPS,
  type ProjectOverviewGroup,
} from "@t3tools/client-runtime/state/project-overview";
import type { ScopedProjectRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages } from "gt-react";

import { useSnoozeWakeClock } from "~/components/Sidebar.logic";
import { Button } from "~/components/ui/button";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useProjectOverviewThreads } from "../../state/projectOverview";

const GROUP_LABELS = {
  waiting: msg("Waiting on you"),
  working: msg("Working"),
  review: msg("Ready for review"),
  landing: msg("Landing", { $context: "threads with an open pull request being watched" }),
  idle: msg("Idle"),
  resolved: msg("Resolved", { $context: "threads that have been settled or archived" }),
} satisfies Record<ProjectOverviewGroup, string>;

export function ProjectOverview({
  project,
  showOlder,
  onToggleOlder,
}: {
  project: ScopedProjectRef;
  showOlder: boolean;
  onToggleOlder: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const { threads, pending, error, refresh } = useProjectOverviewThreads(project);
  // Minute-quantized clocks would delay second-precise snooze wakes by up to a minute.
  const snoozeWakeMs = useSnoozeWakeClock(threads);
  const minuteMs = Date.parse(`${nowMinute}Z`);
  const now = DateTime.formatIso(
    DateTime.makeUnsafe(
      snoozeWakeMs >= minuteMs && snoozeWakeMs < minuteMs + 60_000 ? snoozeWakeMs : minuteMs,
    ),
  );
  const { groups, olderResolved } = groupProjectOverviewChildren(project, threads, now);
  return (
    <div className="flex flex-col gap-3">
      {error ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm"
        >
          <span>{gt("Some delegated threads could not be loaded.")}</span>
          <Button size="xs" variant="outline" onClick={refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : pending ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>Loading delegated threads…</T>
        </p>
      ) : threads.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No delegated threads in this project.</T>
        </p>
      ) : null}
      {PROJECT_OVERVIEW_GROUPS.map((group) => {
        const olderCount = group === "resolved" ? olderResolved.length : 0;
        const rows =
          showOlder && olderCount > 0 ? [...groups[group], ...olderResolved] : groups[group];
        if (rows.length === 0 && olderCount === 0) return null;
        const label = m(GROUP_LABELS[group]);
        return (
          <section key={group} aria-label={label} className="min-w-0 rounded-lg border py-1">
            <div className="flex items-center gap-2 px-3 py-2">
              <h2 className="text-sm font-medium">{label}</h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {groups[group].length + olderCount}
              </span>
            </div>
            {rows.length > 0 && (
              <ul className="divide-y border-t">
                {rows.map((thread) => (
                  <li key={thread.id}>
                    <Link
                      to="/$environmentId/$threadId"
                      params={{ environmentId: thread.environmentId, threadId: thread.id }}
                      className="block truncate px-3 py-2 text-sm outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      {thread.title}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            {olderCount > 0 && (
              <div className="border-t px-2 py-1">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-expanded={showOlder}
                  onClick={onToggleOlder}
                >
                  {showOlder
                    ? gt("Hide older resolved threads")
                    : gt("Show older resolved threads ({count})", { count: olderCount })}
                </Button>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
