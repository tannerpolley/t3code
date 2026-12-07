import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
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

describe("sidebar families", () => {
  it("uses scoped parents and excludes forks, side chats, workflow steps, and archived children", () => {
    const fork = thread("fork", { lineage: { ...child.lineage, relationshipToParent: "fork" } });
    const sideChat = childOf(root, "side-chat", { lineage: { ...child.lineage, sideChat: true } });
    const step = childOf(root, "step", { lineage: { ...child.lineage, workflowStep: true } });
    const archived = childOf(root, "archived", { archivedAt: runningRuntime.updatedAt });
    const otherRoot = thread("root", { environmentId: EnvironmentId.make("remote") });
    const delegated = thread("delegated", {
      delegatedFrom: {
        environmentId: otherRoot.environmentId,
        threadId: otherRoot.id,
        title: "Root",
      },
    });
    const { childrenByParent } = indexSidebarChildren([
      root,
      child,
      fork,
      sideChat,
      step,
      archived,
      otherRoot,
      delegated,
    ]);

    expect([...childrenByParent]).toEqual([
      [key(root), [child]],
      [key(otherRoot), [delegated]],
    ]);
  });

  it.each([
    { runtime: runningRuntime },
    { hasPendingUserInput: true },
    { hasPendingApprovals: true },
  ] satisfies Partial<TestThread>[])("opens ancestors for a grandchild with %j", (state) => {
    const grandchild = childOf(child, "grandchild", state);
    const { childrenByParent } = indexSidebarChildren([root, child, grandchild]);
    const rows = sidebarFamilyRows([root], childrenByParent, new Map(), null).get(key(root));
    expect(
      rows?.map(({ thread, parentKey, expanded }) => [thread.id, parentKey, expanded]),
    ).toEqual([
      [root.id, undefined, true],
      [child.id, key(root), true],
      [grandchild.id, key(child), false],
    ]);
  });

  it("opens for the selected route and respects an explicit collapse", () => {
    const grandchild = childOf(child, "grandchild");
    const { childrenByParent } = indexSidebarChildren([root, child, grandchild]);
    const rows = (selection: string | null, override = new Map<string, boolean>()) =>
      sidebarFamilyRows([root], childrenByParent, override, selection)
        .get(key(root))
        ?.map(({ key }) => key);

    expect(rows(null)).toEqual([key(root)]);
    expect(rows(key(grandchild))).toEqual([key(root), key(child), key(grandchild)]);
    expect(rows(key(grandchild), new Map([[key(child), false]]))).toEqual([key(root), key(child)]);
    const live = indexSidebarChildren([root, { ...child, runtime: runningRuntime }]);
    const collapsed = sidebarFamilyRows(
      [root],
      live.childrenByParent,
      new Map([[key(root), false]]),
      null,
    );
    expect(collapsed.get(key(root))?.map((row) => row.key)).toEqual([key(root)]);
    expect(rows(null, new Map([[key(root), true]]))).toEqual([key(root), key(child)]);
  });

  it("keeps an agent with a missing or archived parent listed and preserves the rest of its tree", () => {
    const archived = thread("archived", { archivedAt: runningRuntime.updatedAt });
    const orphan = childOf(archived, "orphan");
    const distantOrphan = childOf(thread("missing"), "missing-parent");
    const grandchild = childOf(orphan, "grandchild", { hasPendingUserInput: true });
    const threads = [root, child, archived, orphan, grandchild, distantOrphan];
    const { parentByChild, childrenByParent } = indexSidebarChildren(threads);
    const orphans = sidebarOrphanAgents(threads, parentByChild);

    expect(filterVisibleThreadListThreads(threads)).toEqual([root]);
    expect(orphans).toEqual([orphan, distantOrphan]);
    const visible = filterVisibleThreadListThreads(threads, {
      includeUnderParent: new Set(orphans.map(key)),
    });
    expect(visible).toEqual([root, orphan, distantOrphan]);
    expect(
      sidebarFamilyRows(visible, childrenByParent, new Map(), null)
        .get(key(orphan))
        ?.map((row) => row.thread),
    ).toEqual([orphan, grandchild]);
  });

  it("gives a cyclic lineage one root so every agent can still be reached", () => {
    const loop = childOf(child, "root", { hasPendingUserInput: true });
    const threads = [loop, child];
    const { parentByChild, childrenByParent } = indexSidebarChildren(threads);
    const orphans = sidebarOrphanAgents(threads, parentByChild);
    expect(orphans).toEqual([child]);
    expect(
      sidebarFamilyRows(orphans, childrenByParent, new Map(), null)
        .get(key(child))
        ?.map((row) => row.thread),
    ).toEqual([child, loop]);
  });
});
