import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { scopeThreadRef, scopedThreadKey } from "../../environment/index.ts";
import { filterVisibleThreadListThreads } from "../../state/threadList.ts";
import { indexSidebarChildren, sidebarFamilyRows, sidebarOrphanAgents } from "./sidebarFamilies.ts";

type TestThread = Parameters<typeof indexSidebarChildren>[0][number] & { projectId: ProjectId };

function thread(id: string, overrides: Partial<TestThread> = {}): TestThread {
  return {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("project"),
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    delegatedFrom: null,
    handoff: null,
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    ...overrides,
  };
}

function childOf(parent: TestThread, id: string, overrides: Partial<TestThread> = {}) {
  return thread(id, {
    lineage: {
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
      rootThreadId: parent.lineage.rootThreadId,
    },
    ...overrides,
  });
}

function key(thread: TestThread) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

const root = thread("root");
const child = childOf(root, "child");
const runningRuntime = {
  status: "running",
  activeRunId: RunId.make("run"),
  providerInstanceId: ProviderInstanceId.make("provider"),
  providerName: null,
  lastError: null,
  updatedAt: "2026-12-07T00:00:00Z",
} as const;

const completedRuntime = {
  ...runningRuntime,
  status: "completed",
  activeRunId: null,
} as const;

describe("sidebar families", () => {
  it("uses scoped parents and excludes finished agents, forks, side chats, workflow steps, and archived children", () => {
    const liveChild = childOf(root, "live-child", { runtime: runningRuntime });
    const doneChild = childOf(root, "done-child", { runtime: completedRuntime });
    const failedChild = childOf(root, "failed-child", {
      runtime: { ...completedRuntime, status: "failed" },
    });
    const fork = thread("fork", {
      lineage: { ...child.lineage, relationshipToParent: "fork" },
      runtime: runningRuntime,
    });
    const sideChat = childOf(root, "side-chat", {
      lineage: { ...child.lineage, sideChat: true },
      runtime: runningRuntime,
    });
    const step = childOf(root, "step", {
      lineage: { ...child.lineage, workflowStep: true },
      runtime: runningRuntime,
    });
    const archived = childOf(root, "archived", {
      archivedAt: runningRuntime.updatedAt,
      runtime: runningRuntime,
    });
    const otherRoot = thread("root", { environmentId: EnvironmentId.make("remote") });
    const delegated = thread("delegated", {
      delegatedFrom: {
        environmentId: otherRoot.environmentId,
        threadId: otherRoot.id,
        title: "Root",
      },
      runtime: runningRuntime,
    });
    const doneDelegated = thread("done-delegated", {
      delegatedFrom: {
        environmentId: otherRoot.environmentId,
        threadId: otherRoot.id,
        title: "Root",
      },
      runtime: completedRuntime,
    });
    const all = [
      root,
      child,
      liveChild,
      doneChild,
      failedChild,
      fork,
      sideChat,
      step,
      archived,
      otherRoot,
      delegated,
      doneDelegated,
    ];
    const { parentByChild, childrenByParent } = indexSidebarChildren(all);

    expect([...childrenByParent]).toEqual([
      [key(root), [liveChild]],
      [key(otherRoot), [delegated]],
    ]);
    // Finished children must not leak into orphan agents.
    expect(sidebarOrphanAgents(all, parentByChild, childrenByParent)).toEqual([]);
  });

  it.each([
    { runtime: runningRuntime },
    { hasPendingUserInput: true },
    { hasPendingApprovals: true },
    { remoteWorking: true },
    { runningSubagentCount: 1 },
  ] satisfies Partial<TestThread>[])("opens ancestors for a live grandchild with %j", (state) => {
    const grandchild = childOf(child, "grandchild", state);
    const doneSibling = childOf(root, "done-sibling", { runtime: completedRuntime });
    const { childrenByParent } = indexSidebarChildren([root, child, grandchild, doneSibling]);
    const rows = sidebarFamilyRows([root], childrenByParent, new Map(), null, true).get(key(root));
    expect(
      rows?.map(({ thread, parentKey, expanded, branches }) => [
        thread.id,
        parentKey,
        expanded,
        branches.map((branch) => branch.continues),
      ]),
    ).toEqual([
      [root.id, undefined, true, []],
      [child.id, key(root), true, [false]],
      [grandchild.id, key(child), false, [false, false]],
    ]);
  });

  it("auto-expands live children when enabled and respects an explicit collapse", () => {
    const grandchild = childOf(child, "grandchild", { runtime: runningRuntime });
    const { childrenByParent } = indexSidebarChildren([root, child, grandchild]);
    const rows = (selection: string | null, override = new Map<string, boolean>()) =>
      sidebarFamilyRows([root], childrenByParent, override, selection, true)
        .get(key(root))
        ?.map(({ key }) => key);

    expect(rows(null)).toEqual([key(root), key(child), key(grandchild)]);
    expect(rows(key(grandchild), new Map([[key(child), false]]))).toEqual([key(root), key(child)]);
    expect(rows(null, new Map([[key(root), false]]))).toEqual([key(root)]);
    expect(rows(null, new Map([[key(root), true]]))).toEqual([
      key(root),
      key(child),
      key(grandchild),
    ]);
  });

  it("keeps live children collapsed by default until expanded or opened", () => {
    const grandchild = childOf(child, "grandchild", { runtime: runningRuntime });
    const { childrenByParent } = indexSidebarChildren([root, child, grandchild]);
    const rows = (selection: string | null, override = new Map<string, boolean>()) =>
      sidebarFamilyRows([root], childrenByParent, override, selection)
        .get(key(root))
        ?.map(({ key, childCount, expanded }) => [key, childCount, expanded]);

    // The parent keeps its child count, so the caret still renders.
    expect(rows(null)).toEqual([[key(root), 1, false]]);
    expect(rows(null, new Map([[key(root), true]]))).toEqual([
      [key(root), 1, true],
      [key(child), 1, false],
    ]);
    expect(rows(key(grandchild))).toEqual([
      [key(root), 1, true],
      [key(child), 1, true],
      [key(grandchild), 0, false],
    ]);
    expect(rows(key(grandchild), new Map([[key(root), false]]))).toEqual([[key(root), 1, false]]);
  });

  it("keeps live orphans listed while omitting finished orphans", () => {
    const archived = thread("archived", { archivedAt: runningRuntime.updatedAt });
    const orphan = childOf(archived, "orphan");
    const liveOrphan = childOf(thread("missing"), "live-missing-parent", {
      runtime: runningRuntime,
    });
    const doneOrphan = childOf(thread("missing"), "done-missing-parent", {
      runtime: completedRuntime,
    });
    const grandchild = childOf(orphan, "grandchild", { hasPendingUserInput: true });
    const threads = [root, child, archived, orphan, grandchild, liveOrphan, doneOrphan];
    const { parentByChild, childrenByParent } = indexSidebarChildren(threads);
    const orphans = sidebarOrphanAgents(threads, parentByChild, childrenByParent);

    expect(filterVisibleThreadListThreads(threads)).toEqual([root]);
    expect(orphans).toEqual([orphan, liveOrphan]);
    const visible = filterVisibleThreadListThreads(threads, {
      includeUnderParent: new Set(orphans.map(key)),
    });
    expect(visible).toEqual([root, orphan, liveOrphan]);
    expect(
      sidebarFamilyRows(visible, childrenByParent, new Map(), null, true)
        .get(key(orphan))
        ?.map((row) => row.thread),
    ).toEqual([orphan, grandchild]);
  });

  it("gives a live cyclic lineage one root so every agent can still be reached", () => {
    const loop = childOf(child, "root", { hasPendingUserInput: true });
    const threads = [loop, child];
    const { parentByChild, childrenByParent } = indexSidebarChildren(threads);
    const orphans = sidebarOrphanAgents(threads, parentByChild, childrenByParent);
    expect(orphans).toEqual([child]);
    expect(
      sidebarFamilyRows(orphans, childrenByParent, new Map(), null, true)
        .get(key(child))
        ?.map((row) => row.thread),
    ).toEqual([child, loop]);
  });
});
