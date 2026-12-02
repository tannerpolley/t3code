import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { scopeThreadShell, type EnvironmentThreadShell } from "../../state/models.ts";
import { v2ThreadShell } from "../../state/orchestrationV2TestFixtures.ts";
import { groupProjectOverviewChildren, projectOverviewChildNeedsYou } from "./projectOverview.ts";

const environmentId = EnvironmentId.make("local");
const project = { environmentId, projectId: v2ThreadShell.projectId };
const now = "2026-12-02T00:00:00.000Z";
const parent = ThreadId.make("coordinator");
const base = scopeThreadShell(environmentId, {
  ...v2ThreadShell,
  lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
});

function child(id: string, overrides: Partial<EnvironmentThreadShell> = {}) {
  return { ...base, id: ThreadId.make(id), ...overrides };
}

const completed = {
  runId: RunId.make("run"),
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  assistantMessageId: null,
} satisfies NonNullable<EnvironmentThreadShell["latestRun"]>;
const running = {
  status: "running",
  activeRunId: RunId.make("run"),
  providerInstanceId: base.providerInstanceId,
  providerName: null,
  lastError: null,
  updatedAt: now,
} satisfies NonNullable<EnvironmentThreadShell["runtime"]>;
const openPr = {
  host: "github.com",
  repository: "team/repo",
  number: 5,
  url: "https://github.com/team/repo/pull/5",
  source: "agent",
  linkedAt: now,
  snapshot: {
    state: "open",
    title: "Change",
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    updatedAt: now,
    syncedAt: now,
  },
  stack: null,
  watch: {
    startedAt: now,
    headSha: null,
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: now,
    remarkIds: [],
    conflicting: false,
    wakes: 0,
  },
} satisfies ThreadPullRequestLink;

it("places each delegated child in one group and uses the same waiting rule for the project dot", () => {
  const threads = [
    child("question", { hasPendingUserInput: true, runtime: running, pullRequests: [openPr] }),
    child("approval", { hasPendingApprovals: true, runtime: running }),
    child("blocked", { goal: { objective: "Ship", status: "blocked" } }),
    child("workflow approval", {
      pullRequests: [{ ...openPr, watch: { ...openPr.watch, awaitingApproval: ["CI"] } }],
    }),
    child("running", { runtime: running, pullRequests: [openPr] }),
    child("starting", { latestUserMessageAt: now }),
    child("waiting for sub-work", { blockedOnThreadWait: true }),
    child("finished", {
      latestRun: completed,
      pullRequests: [{ ...openPr, snapshot: { ...openPr.snapshot, state: "closed" } }],
    }),
    child("watching", {
      latestRun: completed,
      pullRequests: [openPr],
      pendingBackgroundTasks: [
        {
          kind: "monitor",
          taskId: "pull-request-watch:github.com/team/repo#5",
          description: "Watch PR",
          awaited: true,
        },
      ],
    }),
    child("watching while idle", { pullRequests: [openPr] }),
    child("interrupted", { latestRun: { ...completed, status: "interrupted" } }),
    child("paused", { latestRun: completed, goal: { objective: "Ship", status: "paused" } }),
    child("delegated remotely", {
      lineage: v2ThreadShell.lineage,
      delegatedFrom: {
        environmentId: EnvironmentId.make("remote"),
        threadId: parent,
        title: "Coordinator",
      },
    }),
    child("settled", { settledOverride: "settled", settledAt: now, latestRun: completed }),
    child("archived", { archivedAt: now, hasPendingUserInput: true }),
    child("top-level", { lineage: v2ThreadShell.lineage, hasPendingUserInput: true }),
    child("side chat", { lineage: { ...base.lineage, sideChat: true }, hasPendingUserInput: true }),
    child("different project", { projectId: ProjectId.make("other"), hasPendingUserInput: true }),
    child("different environment", {
      environmentId: EnvironmentId.make("other"),
      hasPendingUserInput: true,
    }),
  ];
  const { groups, olderResolved } = groupProjectOverviewChildren(project, threads, now);
  expect(
    Object.fromEntries(
      Object.entries(groups).map(([group, rows]) => [group, rows.map((row) => row.id)]),
    ),
  ).toEqual({
    waiting: ["question", "approval", "blocked", "workflow approval"],
    working: ["running", "starting", "waiting for sub-work"],
    review: ["finished"],
    landing: ["watching", "watching while idle"],
    idle: ["interrupted", "paused", "delegated remotely"],
    resolved: ["settled", "archived"],
  });
  expect(olderResolved).toEqual([]);
  expect(
    threads.filter(
      (thread) =>
        thread.environmentId === environmentId &&
        thread.projectId === project.projectId &&
        projectOverviewChildNeedsYou(thread, now),
    ),
  ).toEqual(groups.waiting);
});

it("classifies snoozed open questions and blocked goals as idle until wake or a new hand raise", () => {
  const snoozedAt = "2026-12-01T23:30:00.000Z";
  const snoozedUntil = "2026-12-02T01:00:00.000Z";
  const snoozedQuestion = child("snoozed question", {
    hasPendingUserInput: true,
    pendingUserInputAt: "2026-12-01T23:00:00.000Z",
    runtime: { ...running, status: "waiting" },
    pullRequests: [openPr],
    snoozedAt,
    snoozedUntil,
  });
  const snoozedBlocked = child("snoozed blocked", {
    goal: { objective: "Ship", status: "blocked" },
    snoozedAt,
    snoozedUntil,
  });
  const newerQuestion = child("newer question", {
    hasPendingUserInput: true,
    pendingUserInputAt: "2026-12-01T23:45:00.000Z",
    snoozedAt,
    snoozedUntil,
  });
  const approvalWhileSnoozed = child("approval while snoozed", {
    hasPendingApprovals: true,
    snoozedAt,
    snoozedUntil,
  });
  const subagentWhileSnoozed = child("subagent while snoozed", {
    pendingSubagentRequest: "approval",
    snoozedAt,
    snoozedUntil,
  });
  const threads = [
    snoozedQuestion,
    snoozedBlocked,
    newerQuestion,
    approvalWhileSnoozed,
    subagentWhileSnoozed,
  ];
  const beforeWake = groupProjectOverviewChildren(project, threads, now);
  expect(beforeWake.groups.idle.map((row) => row.id)).toEqual([
    "snoozed question",
    "snoozed blocked",
  ]);
  expect(beforeWake.groups.waiting.map((row) => row.id)).toEqual([
    "newer question",
    "approval while snoozed",
    "subagent while snoozed",
  ]);
  expect(beforeWake.groups.working).toEqual([]);
  expect(projectOverviewChildNeedsYou(snoozedQuestion, now)).toBe(false);
  expect(projectOverviewChildNeedsYou(snoozedBlocked, now)).toBe(false);
  expect(projectOverviewChildNeedsYou(newerQuestion, now)).toBe(true);
  expect(projectOverviewChildNeedsYou(approvalWhileSnoozed, now)).toBe(true);
  expect(projectOverviewChildNeedsYou(subagentWhileSnoozed, now)).toBe(true);

  const afterWake = groupProjectOverviewChildren(
    project,
    [snoozedQuestion, snoozedBlocked],
    snoozedUntil,
  );
  expect(afterWake.groups.waiting.map((row) => row.id)).toEqual([
    "snoozed question",
    "snoozed blocked",
  ]);
  expect(afterWake.groups.idle).toEqual([]);
  expect(projectOverviewChildNeedsYou(snoozedQuestion, snoozedUntil)).toBe(true);
  expect(projectOverviewChildNeedsYou(snoozedBlocked, snoozedUntil)).toBe(true);
});

it("hides only resolved children more than seven days old, using the resolution timestamp", () => {
  const boundary = child("one week", {
    settledOverride: "settled",
    settledAt: "2026-11-25T00:00:00.000Z",
  });
  const old = child("older than a week", {
    archivedAt: "2026-11-24T23:59:59.999Z",
    updatedAt: now,
  });
  const idle = child("old and idle");
  const { groups, olderResolved } = groupProjectOverviewChildren(
    project,
    [boundary, old, idle],
    now,
  );
  expect(groups.resolved).toEqual([boundary]);
  expect(olderResolved).toEqual([old]);
  expect(groups.idle).toEqual([idle]);
});
