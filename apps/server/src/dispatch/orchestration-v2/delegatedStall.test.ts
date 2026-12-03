import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  DELEGATED_STALL_GRACE_MS,
  type DelegatedStallParent,
  type DelegatedStallThreadNode,
  evaluateDelegatedStall,
  formatStalledTasksWake,
  stalledTasks,
} from "./delegatedStall.ts";

const T0_MS = Date.parse("2026-12-02T00:00:00.000Z");
const T0 = DateTime.makeUnsafe(T0_MS);
const AFTER_GRACE_MS = T0_MS + DELEGATED_STALL_GRACE_MS;

const parentId = ThreadId.make("thread:parent");
const childId = ThreadId.make("thread:child");
const grandchildId = ThreadId.make("thread:grandchild");
const verifierId = ThreadId.make("thread:verifier");

function makeRun(
  id: string,
  status: OrchestrationV2Run["status"],
  overrides: Partial<DelegatedStallThreadNode["runs"][number]> = {},
): DelegatedStallThreadNode["runs"][number] {
  return {
    id: RunId.make(id),
    ordinal: 1,
    status,
    requestedAt: T0,
    startedAt: T0,
    completedAt: status === "completed" ? T0 : null,
    ...overrides,
  };
}

function makeTask(overrides: Partial<OrchestrationV2Subagent> = {}): OrchestrationV2Subagent {
  return {
    id: NodeId.make("task:1"),
    threadId: parentId,
    runId: RunId.make("run:parent:1"),
    parentNodeId: NodeId.make("node:parent:root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: childId,
    nativeTaskRef: null,
    prompt: "Implement the widget",
    title: "Widget implementation",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: T0,
    completedAt: null,
    updatedAt: T0,
    ...overrides,
  };
}

function makeNode(
  id: ThreadId,
  overrides: Partial<DelegatedStallThreadNode> = {},
): DelegatedStallThreadNode {
  return {
    thread: { id, archivedAt: null, deletedAt: null, updatedAt: T0 },
    runs: [makeRun(`run:${id}:1`, "completed")],
    subagents: [],
    runtimeRequests: [],
    providerThreads: [],
    ...overrides,
  };
}

function makeParent(overrides: Partial<DelegatedStallParent> = {}): DelegatedStallParent {
  return {
    thread: { id: parentId, archivedAt: null, deletedAt: null },
    runs: [makeRun("run:parent:1", "completed")],
    subagents: [makeTask()],
    ...overrides,
  };
}

function makeRequest(
  kind: OrchestrationV2RuntimeRequest["kind"],
  status: OrchestrationV2RuntimeRequest["status"] = "pending",
): Pick<OrchestrationV2RuntimeRequest, "id" | "status"> {
  return {
    id: RuntimeRequestId.make(`req:${kind}`),
    status,
  };
}

describe("delegatedStall", () => {
  it("reports an open task whose child turn ended and remained quiet past the grace period", () => {
    const child = makeNode(childId, {
      providerThreads: [
        {
          pendingBackgroundTasks: [{ taskId: "bg-1", kind: "command", awaited: true }],
        },
      ],
    });
    const outcome = evaluateDelegatedStall(
      makeParent(),
      {
        threads: new Map([[childId, child]]),
        defaultLastEventAt: T0_MS,
      },
      AFTER_GRACE_MS,
    );
    expect(outcome.kind).toBe("stalled");
    if (outcome.kind !== "stalled") return;
    expect(outcome.tasks).toHaveLength(1);
    expect(outcome.tasks[0]?.backgroundTaskCount).toBe(1);
    expect(outcome.tasks[0]?.subTaskCount).toBe(0);

    const text = formatStalledTasksWake(outcome.tasks);
    expect(text).toContain("Dispatch monitor: no delegated task under this thread is running");
    expect(text).toContain('task:1 "Widget implementation": thread thread:child');
    expect(text).toContain("holding 1 background task");
  });

  it("returns remaining grace when the tree has been quiet for less than 10 minutes", () => {
    const threads = new Map([[childId, makeNode(childId)]]);
    const lastEventAt = new Map<ThreadId, number>([[childId, T0_MS + 60_000]]);
    const outcome = evaluateDelegatedStall(
      makeParent(),
      { threads, lastEventAt, defaultLastEventAt: T0_MS },
      T0_MS + 9 * 60_000,
    );
    expect(outcome).toEqual({ kind: "grace", remainingMs: 2 * 60_000 });
    expect(
      stalledTasks(
        makeParent(),
        { threads, lastEventAt, defaultLastEventAt: T0_MS },
        T0_MS + 9 * 60_000,
      ),
    ).toEqual([]);
  });

  it("treats running child, pending question, pending approval, running grandchild, review thread, verifier queue, remote, settled, cancelled, and executing parent as not stalled", () => {
    const quietChild = makeNode(childId);

    // Running child
    expect(
      stalledTasks(
        makeParent(),
        {
          threads: new Map([[childId, makeNode(childId, { runs: [makeRun("r1", "running")] })]]),
          defaultLastEventAt: T0_MS,
        },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // T3 wakes the child when its background job ends
    expect(
      stalledTasks(
        makeParent(),
        {
          threads: new Map([[childId, { ...quietChild, openBackgroundJob: true }]]),
          defaultLastEventAt: T0_MS,
        },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // Waiting child run (turn ended) IS eligible to stall, whereas queued unheld child run is executing
    expect(
      stalledTasks(
        makeParent(),
        {
          threads: new Map([[childId, makeNode(childId, { runs: [makeRun("r1", "waiting")] })]]),
          defaultLastEventAt: T0_MS,
        },
        AFTER_GRACE_MS,
      ),
    ).toHaveLength(1);
    expect(
      stalledTasks(
        makeParent(),
        {
          threads: new Map([
            [childId, makeNode(childId, { runs: [makeRun("r1", "queued", { queueHeld: false })] })],
          ]),
          defaultLastEventAt: T0_MS,
        },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // Pending question
    expect(
      stalledTasks(
        makeParent(),
        {
          threads: new Map([
            [childId, makeNode(childId, { runtimeRequests: [makeRequest("user_input")] })],
          ]),
          defaultLastEventAt: T0_MS,
        },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // Pending approval
    expect(
      stalledTasks(
        makeParent(),
        {
          threads: new Map([
            [childId, makeNode(childId, { runtimeRequests: [makeRequest("command")] })],
          ]),
          defaultLastEventAt: T0_MS,
        },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // Running grandchild
    expect(
      stalledTasks(
        makeParent(),
        {
          threads: new Map([
            [
              childId,
              makeNode(childId, {
                subagents: [
                  makeTask({
                    id: NodeId.make("sub:grandchild"),
                    threadId: childId,
                    childThreadId: grandchildId,
                    status: "running",
                  }),
                ],
              }),
            ],
            [grandchildId, makeNode(grandchildId, { runs: [makeRun("rg1", "running")] })],
          ]),
          defaultLastEventAt: T0_MS,
        },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    const nestedTask = makeTask({
      id: NodeId.make("sub:nested"),
      threadId: childId,
      childThreadId: grandchildId,
    });
    for (const nested of [
      { task: { ...nestedTask, childThreadId: null }, queued: new Set<NodeId>() },
      { task: nestedTask, queued: new Set([nestedTask.id]) },
      {
        task: {
          ...nestedTask,
          verification: {
            state: "pending" as const,
            round: 0 as const,
            baseSha: "base",
            verifierThreadId: verifierId,
          },
        },
        queued: new Set<NodeId>(),
      },
    ]) {
      expect(
        stalledTasks(
          makeParent(),
          {
            threads: new Map([
              [childId, makeNode(childId, { subagents: [nested.task] })],
              [grandchildId, makeNode(grandchildId)],
              [verifierId, makeNode(verifierId, { runs: [makeRun("nested-review", "running")] })],
            ]),
            defaultLastEventAt: T0_MS,
            queuedVerifierTaskIds: nested.queued,
          },
          AFTER_GRACE_MS,
        ),
      ).toEqual([]);
    }

    // Running review thread (verification.verifierThreadId)
    expect(
      stalledTasks(
        makeParent({
          subagents: [
            makeTask({
              verification: {
                state: "pending",
                round: 0,
                baseSha: "aaa",
                verifierThreadId: verifierId,
                reviewedSha: "bbb",
              },
            }),
          ],
        }),
        {
          threads: new Map([
            [childId, quietChild],
            [verifierId, makeNode(verifierId, { runs: [makeRun("rv1", "running")] })],
          ]),
          defaultLastEventAt: T0_MS,
        },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // Task queued for verifier slot
    expect(
      stalledTasks(
        makeParent(),
        {
          threads: new Map([[childId, quietChild]]),
          defaultLastEventAt: T0_MS,
          queuedVerifierTaskIds: new Set([NodeId.make("task:1")]),
        },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // Remote task
    expect(
      stalledTasks(
        makeParent({
          subagents: [
            makeTask({
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("env:remote"),
                threadId: ThreadId.make("thread:remote"),
                label: "Remote",
              },
            }),
          ],
        }),
        { threads: new Map(), defaultLastEventAt: T0_MS },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // Delivered result
    expect(
      stalledTasks(
        makeParent({
          subagents: [
            makeTask({
              status: "completed",
              result: "Done",
              completedAt: T0,
              completionDelivery: { state: "delivered", observedByRunId: RunId.make("run:p:2") },
            }),
          ],
        }),
        { threads: new Map([[childId, quietChild]]), defaultLastEventAt: T0_MS },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // Cancelled task (cancelledRunId, cancelled status, or disposed delivery)
    for (const cancelled of [
      makeTask({ cancelledRunId: RunId.make("run:child:1") }),
      makeTask({ status: "cancelled" }),
      makeTask({ completionDelivery: { state: "disposed", observedByRunId: null } }),
    ]) {
      expect(
        stalledTasks(
          makeParent({ subagents: [cancelled] }),
          { threads: new Map([[childId, quietChild]]), defaultLastEventAt: T0_MS },
          AFTER_GRACE_MS,
        ),
      ).toEqual([]);
    }

    // Executing parent
    expect(
      stalledTasks(
        makeParent({ runs: [makeRun("run:parent:1", "running")] }),
        { threads: new Map([[childId, quietChild]]), defaultLastEventAt: T0_MS },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);

    // Archived parent
    expect(
      stalledTasks(
        makeParent({ thread: { id: parentId, archivedAt: T0, deletedAt: null } }),
        { threads: new Map([[childId, quietChild]]), defaultLastEventAt: T0_MS },
        AFTER_GRACE_MS,
      ),
    ).toEqual([]);
  });
});
