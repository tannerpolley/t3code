import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as DelegatedStallMonitor from "./DelegatedStallMonitor.ts";

const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} satisfies ModelSelection;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("unused session"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

function makeTestLayer(options?: { readonly dispatchEnabled?: boolean }) {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ServerSettings.layerTest({
      dispatchEnabled: options?.dispatchEnabled ?? true,
    }),
    ProviderReplayHarness.layerWithRegistry(
      { name: "delegated-stall-monitor" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
}

const seedCoordinatorAndTasks = (options?: { readonly includeRunningSibling?: boolean }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    const projectId = ProjectId.make("project:stall");
    const parentThreadId = ThreadId.make("thread:coordinator");

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("cmd:parent:create"),
      threadId: parentThreadId,
      projectId,
      title: "Coordinator",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("cmd:parent:start"),
      threadId: parentThreadId,
      messageId: MessageId.make("msg:parent:1"),
      text: "Coordinate work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
    const parentRunId = parentRun.id;
    const parentRootNodeId = parentRun.rootNodeId!;
    const now = yield* DateTime.now;

    const first = yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("cmd:delegate:1"),
      parentThreadId,
      parentRunId,
      parentNodeId: parentRootNodeId,
      task: "Run background job",
      title: "Stalled worker",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const task1Event = first.storedEvents.find((s) => s.event.type === "subagent.updated")!;
    if (task1Event.event.type !== "subagent.updated") throw new Error("missing subagent");
    const task1 = task1Event.event.payload;
    const child1ThreadId = task1.childThreadId!;
    const child1Records = yield* projections.getThreadRecords(child1ThreadId, ["runs"]);
    const child1Run = child1Records.runs[0]!;

    let sibling:
      | { readonly taskId: NodeId; readonly childThreadId: ThreadId; readonly childRunId: RunId }
      | undefined;
    if (options?.includeRunningSibling) {
      const second = yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("cmd:delegate:2"),
        parentThreadId,
        parentRunId,
        parentNodeId: parentRootNodeId,
        task: "Quick sibling job",
        title: "Sibling worker",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const task2Event = second.storedEvents.find((s) => s.event.type === "subagent.updated")!;
      if (task2Event.event.type !== "subagent.updated") throw new Error("missing sibling");
      const child2ThreadId = task2Event.event.payload.childThreadId!;
      const child2Records = yield* projections.getThreadRecords(child2ThreadId, ["runs"]);
      sibling = {
        taskId: task2Event.event.payload.id,
        childThreadId: child2ThreadId,
        childRunId: child2Records.runs[0]!.id,
      };

      yield* eventSink.write({
        commandId: CommandId.make("cmd:sibling:running"),
        events: [
          {
            id: EventId.make("ev:sibling:running"),
            type: "run.updated",
            threadId: child2ThreadId,
            runId: sibling.childRunId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: { ...child2Records.runs[0]!, status: "running", startedAt: now },
          },
        ],
      });
    }

    const endStalledChildAndParent = Effect.gen(function* () {
      const endedAt = yield* DateTime.now;
      const childPtId = ProviderThreadId.make("pt:child:1");
      const currentParent = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      const currentParentRun = currentParent.runs.find((r) => r.id === parentRunId)!;
      yield* eventSink.write({
        commandId: CommandId.make("cmd:child1:end-holding-bg"),
        events: [
          {
            id: EventId.make("ev:child1:pt"),
            type: "provider-thread.updated",
            threadId: child1ThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: endedAt,
            payload: {
              id: childPtId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId: null,
              appThreadId: child1ThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native:child1", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [{ taskId: "bg:1", kind: "command", awaited: true }],
              createdAt: endedAt,
              updatedAt: endedAt,
            },
          },
          {
            id: EventId.make("ev:child1:completed"),
            type: "run.updated",
            threadId: child1ThreadId,
            runId: child1Run.id,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: endedAt,
            payload: {
              ...child1Run,
              providerThreadId: childPtId,
              status: "completed",
              startedAt: endedAt,
              completedAt: endedAt,
            },
          },
          {
            id: EventId.make("ev:parent:completed"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNodeId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: endedAt,
            payload: {
              ...currentParentRun,
              status: "completed",
              startedAt: endedAt,
              completedAt: endedAt,
            },
          },
        ],
      });
    });

    const stallMessages = Effect.gen(function* () {
      const records = yield* projections.getThreadRecords(parentThreadId, ["messages"]);
      return records.messages.filter((m) => String(m.id).startsWith("message:delegated-stall:"));
    });

    const finishLatestParentRun = (suffix: string) =>
      Effect.gen(function* () {
        const records = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
        const latest = records.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
        if (latest === undefined || latest.status === "completed") return;
        const t = yield* DateTime.now;
        yield* eventSink.write({
          commandId: CommandId.make(`cmd:parent:finish:${suffix}`),
          events: [
            {
              id: EventId.make(`ev:parent:finish:${suffix}`),
              type: "run.updated",
              threadId: parentThreadId,
              runId: latest.id,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: t,
              payload: {
                ...latest,
                status: "completed",
                startedAt: t,
                completedAt: t,
              },
            },
          ],
        });
      });

    return {
      parentThreadId,
      task1Id: task1.id,
      child1ThreadId,
      sibling,
      endStalledChildAndParent,
      stallMessages,
      finishLatestParentRun,
    };
  });

const startMonitorScoped = Effect.gen(function* () {
  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(DelegatedStallMonitor.layer, scope);
  const monitor = Context.get(context, DelegatedStallMonitor.DelegatedStallMonitor);
  yield* monitor.start().pipe(Scope.provide(scope));
  yield* monitor.drain;
  return { scope, monitor };
});

describe("DelegatedStallMonitor", () => {
  it.effect(
    "wakes at 10m (not 9m), deduplicates repeat checks, keeps sibling settlements single-wake, and survives restarts via persisted wakes",
    () =>
      Effect.gen(function* () {
        const { scope: monitorScope1, monitor: monitor1 } = yield* startMonitorScoped;
        const harness = yield* seedCoordinatorAndTasks({ includeRunningSibling: true });
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;

        yield* harness.endStalledChildAndParent;
        yield* monitor1.drain;

        // While sibling is still running, even 10 minutes produces no stall wake.
        yield* TestClock.adjust("10 minutes");
        yield* monitor1.drain;
        expect(yield* harness.stallMessages).toHaveLength(0);

        // Settle the sibling at t=10m and finish the parent's completion-wake run.
        const sibling = harness.sibling!;
        const child2Records = yield* projections.getThreadRecords(sibling.childThreadId, ["runs"]);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          commandId: CommandId.make("cmd:sibling:complete"),
          events: [
            {
              id: EventId.make("ev:sibling:complete"),
              type: "run.updated",
              threadId: sibling.childThreadId,
              runId: sibling.childRunId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...child2Records.runs[0]!,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTask(sibling.childThreadId);
        yield* harness.finishLatestParentRun("after-sibling");
        yield* monitor1.drain;

        // 9 minutes after going quiet: no wake yet.
        yield* TestClock.adjust("9 minutes");
        yield* monitor1.drain;
        expect(yield* harness.stallMessages).toHaveLength(0);

        // 10 minutes after going quiet: exactly one wake naming the stalled task.
        yield* TestClock.adjust("1 minute");
        yield* monitor1.drain;
        const firstWakes = yield* harness.stallMessages;
        expect(firstWakes).toHaveLength(1);
        expect(firstWakes[0]?.text).toContain(harness.task1Id);
        expect(firstWakes[0]?.text).toContain(harness.child1ThreadId);
        expect(firstWakes[0]?.text).toContain("holding 1 background task");

        // Finish the woken parent turn so the monitor re-arms; a second check sends nothing.
        yield* harness.finishLatestParentRun("after-stall-wake");
        yield* monitor1.drain;
        yield* TestClock.adjust("10 minutes");
        yield* monitor1.drain;
        expect(yield* harness.stallMessages).toHaveLength(1);

        // Restart: close first monitor and start a fresh instance over the same persisted wake.
        yield* Scope.close(monitorScope1, Exit.void);
        const { scope: monitorScope2, monitor: monitor2 } = yield* startMonitorScoped;
        yield* TestClock.adjust("10 minutes");
        yield* monitor2.drain;
        expect(yield* harness.stallMessages).toHaveLength(1);
        yield* Scope.close(monitorScope2, Exit.void);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "wakes within 10 minutes on startup when an existing stalled task has no receipt yet",
    () =>
      Effect.gen(function* () {
        const harness = yield* seedCoordinatorAndTasks();
        yield* harness.endStalledChildAndParent;

        // Start monitor AFTER the task already stalled before restart.
        const { scope: monitorScope, monitor } = yield* startMonitorScoped;
        yield* TestClock.adjust("9 minutes");
        yield* monitor.drain;
        expect(yield* harness.stallMessages).toHaveLength(0);

        yield* TestClock.adjust("1 minute");
        yield* monitor.drain;
        const wakes = yield* harness.stallMessages;
        expect(wakes).toHaveLength(1);
        expect(wakes[0]?.text).toContain(harness.task1Id);
        yield* Scope.close(monitorScope, Exit.void);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("does not repeat a grouped stall wake when just one sibling settles", () =>
    Effect.gen(function* () {
      const { scope, monitor } = yield* startMonitorScoped;
      const harness = yield* seedCoordinatorAndTasks({ includeRunningSibling: true });
      yield* harness.endStalledChildAndParent;
      const sibling = harness.sibling!;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { providerThreads } = yield* projections.getThreadRecords(harness.child1ThreadId, [
        "providerThreads",
      ]);
      const { runs } = yield* projections.getThreadRecords(sibling.childThreadId, ["runs"]);
      const run = runs.find((run) => run.id === sibling.childRunId)!;
      const now = yield* DateTime.now;
      const siblingProvider = {
        ...providerThreads[0]!,
        id: ProviderThreadId.make("pt:child:2"),
        appThreadId: sibling.childThreadId,
        pendingBackgroundTasks: [
          { taskId: "bg:2", kind: "command", awaited: true, runId: run.id } as const,
        ],
        nativeThreadRef: { driver, nativeId: "native:child2", strength: "strong" as const },
      };
      yield* sink.write({
        commandId: CommandId.make("cmd:sibling:stalled"),
        events: [
          {
            id: EventId.make("ev:sibling:bg"),
            type: "provider-thread.updated",
            threadId: sibling.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: siblingProvider,
          },
          {
            id: EventId.make("ev:sibling:stalled"),
            type: "run.updated",
            threadId: sibling.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...run,
              status: "completed",
              providerThreadId: siblingProvider.id,
              completedAt: now,
            },
          },
        ],
      });
      yield* monitor.drain;
      yield* TestClock.adjust("10 minutes");
      yield* monitor.drain;
      const original = yield* harness.stallMessages;
      expect(original).toHaveLength(1);
      expect(original[0]?.notification?.source).toMatchObject({
        kind: "delegated_task",
        taskIds: expect.arrayContaining([harness.task1Id, sibling.taskId]),
      });
      yield* Scope.close(scope, Exit.void);

      const later = yield* DateTime.now;
      yield* sink.write({
        commandId: CommandId.make("cmd:sibling:bg-finished"),
        events: [
          {
            id: EventId.make("ev:sibling:bg-finished"),
            type: "provider-thread.updated",
            threadId: sibling.childThreadId,
            occurredAt: later,
            payload: { ...siblingProvider, pendingBackgroundTasks: [], updatedAt: later },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTask(sibling.childThreadId);
      const { subagents } = yield* projections.getThreadRecords(harness.parentThreadId, [
        "subagents",
      ]);
      expect(subagents.find((task) => task.id === sibling.taskId)?.status).toBe("completed");
      yield* harness.finishLatestParentRun("grouped-wake");
      yield* harness.finishLatestParentRun("sibling-completion");
      const restarted = yield* startMonitorScoped;
      yield* TestClock.adjust("10 minutes");
      yield* restarted.monitor.drain;
      expect(yield* harness.stallMessages).toEqual(original);
      yield* Scope.close(restarted.scope, Exit.void);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("drops a stall notification when a named child has resumed by dispatch", () =>
    Effect.gen(function* () {
      const harness = yield* seedCoordinatorAndTasks();
      yield* harness.endStalledChildAndParent;
      const engine = yield* Orchestrator.OrchestratorV2;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:resume-child"),
        threadId: harness.child1ThreadId,
        messageId: MessageId.make("msg:resume-child"),
        text: "Continue the background job.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const receipt = yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("cmd:stale-stall-wake"),
        threadId: harness.parentThreadId,
        messageId: MessageId.make("message:delegated-stall:resumed"),
        text: "The delegated task appears stalled.",
        notification: {
          source: { kind: "delegated_task", taskIds: [harness.task1Id] },
          outcome: "updated",
          summary: "Delegated task stalled",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      expect(receipt.storedEvents.every((entry) => entry.event.type !== "message.updated")).toBe(
        true,
      );
      expect(yield* harness.stallMessages).toHaveLength(0);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("wakes an already stalled task when Dispatch is re-enabled", () =>
    Effect.gen(function* () {
      const { scope: monitorScope, monitor } = yield* startMonitorScoped;
      const harness = yield* seedCoordinatorAndTasks();
      yield* harness.endStalledChildAndParent;
      yield* monitor.drain;

      yield* TestClock.adjust("15 minutes");
      yield* monitor.drain;
      expect(yield* harness.stallMessages).toHaveLength(0);
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ dispatchEnabled: true });
      yield* monitor.drain;
      expect(yield* harness.stallMessages).toHaveLength(1);
      yield* Scope.close(monitorScope, Exit.void);
    }).pipe(Effect.provide(makeTestLayer({ dispatchEnabled: false }))),
  );

  it.effect(
    "does not suppress a valid stall wake after a cancelled grouped wake on the same stall timestamp",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const harness = yield* seedCoordinatorAndTasks();
        yield* harness.endStalledChildAndParent;

        const now = yield* DateTime.now;
        const parentProj = yield* projections.getThreadProjection(harness.parentThreadId);
        const baseRun = parentProj.runs[0]!;
        const baseMsg = parentProj.messages[0]!;
        const cancelledRunId = RunId.make("run:parent:cancelled-stall-wake");
        const stalledSinceMs = DateTime.toEpochMillis(now);
        const cancelledMsgId = MessageId.make(
          `message:delegated-stall:${harness.task1Id}|${stalledSinceMs}`,
        );
        yield* eventSink.write({
          commandId: CommandId.make("cmd:seed-cancelled-stall-wake"),
          events: [
            {
              id: EventId.make("ev:seed-cancelled-stall-run"),
              type: "run.updated",
              threadId: harness.parentThreadId,
              runId: cancelledRunId,
              occurredAt: now,
              payload: {
                ...baseRun,
                id: cancelledRunId,
                ordinal: parentProj.runs.length + 1,
                providerThreadId: null,
                rootNodeId: null,
                status: "cancelled",
                startedAt: now,
                completedAt: now,
              },
            },
            {
              id: EventId.make("ev:seed-cancelled-stall-msg"),
              type: "message.updated",
              threadId: harness.parentThreadId,
              runId: cancelledRunId,
              occurredAt: now,
              payload: {
                ...baseMsg,
                id: cancelledMsgId,
                runId: cancelledRunId,
                role: "user",
                text: "Previous grouped stall wake was cancelled.",
                attachments: [],
                notification: {
                  source: { kind: "delegated_task", taskIds: [harness.task1Id] },
                  outcome: "updated",
                  summary: "Delegated task stalled",
                },
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        expect(parentProj.runs.length).toBeGreaterThan(0);

        const { scope: monitorScope, monitor } = yield* startMonitorScoped;
        yield* TestClock.adjust("10 minutes");
        yield* monitor.drain;

        const stallMessages = yield* harness.stallMessages;
        expect(stallMessages).toHaveLength(2);
        expect(stallMessages.some((msg) => msg.id !== cancelledMsgId)).toBe(true);
        yield* Scope.close(monitorScope, Exit.void);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
