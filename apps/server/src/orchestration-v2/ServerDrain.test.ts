import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderTurnStartServiceTestkit from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ServerDrain from "./ServerDrain.ts";
import { threadHoldsDrain } from "./ServerDrainMonitor.ts";

const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerPlatformTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  FetchHttpClient.layer,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-drain-" });
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  // Turns start in the projection only: no effect worker runs, so no session opens.
  orchestrationAdapter: {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("unused openSession"),
  } as ProviderAdapter.ProviderAdapter["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

// The production wiring, so a service that misses the drain layer fails here.
const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProviderContinuationRequests.layer,
).pipe(
  Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({})),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(
    CheckpointStore.layer.pipe(
      Layer.provide(
        VcsDriverRegistry.layer.pipe(
          Layer.provide(VcsProcess.layer),
          Layer.provide(layerServerConfig),
          Layer.provide(layerPlatformTest),
        ),
      ),
    ),
  ),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(
    Layer.merge(
      ModelManifest.layerTest,
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) =>
          Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
        listInstances: Effect.succeed([providerInstance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
  ),
  Layer.provide(layerPlatformTest),
);

const harness = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const drain = yield* ServerDrain.ServerDrain;
  const create = Effect.fnUntraced(function* (name: string) {
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${name}:create`),
      threadId,
      projectId: ProjectId.make("project:server-drain"),
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
    return threadId;
  });
  const send = Effect.fnUntraced(function* (
    threadId: ThreadId,
    text: string,
    mode: "start_immediately" | "queue_after_active" | "defer_start" = "start_immediately",
  ) {
    const messageId = MessageId.make(`${threadId}:${text}`);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}:${text}`),
      threadId,
      messageId,
      text,
      attachments: [],
      dispatchMode: { type: mode },
    });
    return yield* runFor(threadId, text);
  });
  const runFor = Effect.fnUntraced(function* (threadId: ThreadId, text: string) {
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    return runs.find((run) => run.userMessageId === MessageId.make(`${threadId}:${text}`))!;
  });
  const setStatus = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    status: "running" | "completed",
  ) {
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${run.id}:${status}`),
          type: "run.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...run,
            status,
            startedAt: now,
            completedAt: status === "completed" ? now : null,
          },
        },
      ],
    });
  });
  const started = (runId: RunId) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === "starting",
      ),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
  // The counter batches events and settles on zero, so the clock runs until it reports.
  const counts = (activeCount: number) =>
    drain.changes.pipe(
      Stream.filter((state) => state.draining && state.activeCount === activeCount),
      Stream.runHead,
      Effect.raceFirst(
        TestClock.adjust("500 millis").pipe(
          Effect.repeat({ times: 100 }),
          Effect.andThen(drain.state),
          Effect.flatMap((state) =>
            Effect.die(`Expected ${activeCount} active, got ${String(state.activeCount)}`),
          ),
        ),
      ),
    );
  return { orchestrator, sink, drain, create, send, runFor, setStatus, started, counts };
});

// Each test counts every thread in its database, so each gets its own.
describe("ServerDrain", () => {
  it.effect("holds new runs until it is cancelled, then starts them", () =>
    Effect.gen(function* () {
      const { orchestrator, drain, create, send, runFor, setStatus, started, counts } =
        yield* harness;
      const busy = yield* create("hold-busy");
      const idle = yield* create("hold-idle");
      const first = yield* send(busy, "first");
      yield* setStatus(first, "running");
      const followUp = yield* send(busy, "follow up", "queue_after_active");

      yield* drain.setDraining(true);
      yield* counts(1);
      const toIdle = yield* send(idle, "new work");
      assert.equal(toIdle.status, "queued");
      assert.notEqual(toIdle.queueHeld, true);
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("hold:delegate"),
        parentThreadId: busy,
        parentRunId: first.id,
        parentNodeId: first.rootNodeId!,
        task: "Research the sources.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "settled_only",
      });
      const childThreadId = (yield* orchestrator.getThreadProjection(busy)).subagents[0]!
        .childThreadId!;
      const child = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(child.status, "queued");

      yield* setStatus(first, "completed");
      // The queued child is an open task of the finished parent and must not hold the restart.
      yield* counts(0);
      assert.equal((yield* runFor(busy, "follow up")).status, "queued");
      assert.notEqual((yield* runFor(busy, "follow up")).queueHeld, true);

      const starts = yield* Effect.forEach([followUp.id, toIdle.id, child.id], started);
      yield* drain.setDraining(false);
      yield* Effect.forEach(starts, Fiber.join);
      assert.deepEqual(yield* drain.state, { draining: false, activeCount: 0 });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops counting a turn while it waits for a person", () =>
    Effect.gen(function* () {
      const { sink, drain, create, send, setStatus, counts } = yield* harness;
      const threadId = yield* create("human-wait");
      const run = yield* send(threadId, "ask me");
      yield* setStatus(run, "running");
      yield* drain.setDraining(true);
      yield* counts(1);
      const answer = Effect.fnUntraced(function* (status: "pending" | "resolved") {
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`human-wait:${status}`),
              type: "runtime-request.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make("human-wait:question"),
                nodeId: run.rootNodeId!,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status,
                responseCapability: { type: "not_resumable", reason: "test" },
                createdAt: now,
                resolvedAt: status === "resolved" ? now : null,
              },
            },
          ],
        });
      });
      yield* answer("pending");
      yield* counts(0);
      yield* answer("resolved");
      yield* counts(1);
      yield* setStatus(run, "completed");
      yield* counts(0);
      yield* drain.setDraining(false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("queues a run whose worktree is ready, first in line", () =>
    Effect.gen(function* () {
      const { orchestrator, drain, create, send, runFor, started, counts } = yield* harness;
      const threadId = yield* create("prepared");
      const prepared = yield* send(threadId, "first", "defer_start");
      yield* send(threadId, "second", "queue_after_active");
      assert.equal(prepared.status, "preparing");
      yield* drain.setDraining(true);
      yield* counts(1);
      yield* orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make("prepared:release"),
        threadId,
        runId: prepared.id,
      });
      assert.equal((yield* runFor(threadId, "first")).status, "queued");
      yield* counts(0);
      const start = yield* started(prepared.id);
      yield* drain.setDraining(false);
      yield* Fiber.join(start);
      assert.equal((yield* runFor(threadId, "second")).status, "queued");
      const prompts = (yield* orchestrator.getThreadProjection(threadId)).turnItems.filter(
        (item) => item.type === "user_message",
      );
      assert.deepEqual(
        prompts.map((item) => [item.text, item.status]),
        [["first", "completed"]],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delivers a delegated result to an idle parent only after the drain", () =>
    Effect.gen(function* () {
      const { orchestrator, drain, create, send, setStatus, counts } = yield* harness;
      const parentThreadId = yield* create("delegated-result");
      const parent = yield* send(parentThreadId, "delegate");
      yield* setStatus(parent, "running");
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("delegated-result:delegate"),
        parentThreadId,
        parentRunId: parent.id,
        parentNodeId: parent.rootNodeId!,
        task: "Research the sources.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const subagent = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const child = (yield* orchestrator.getThreadProjection(subagent.childThreadId!)).runs[0]!;
      yield* setStatus(child, "running");
      const current = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* setStatus(current, "completed");

      yield* drain.setDraining(true);
      yield* counts(1);
      const wake = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.created" &&
            event.threadId === parentThreadId &&
            event.payload.id !== parent.id,
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* setStatus(child, "completed");
      yield* counts(0);
      assert.isUndefined(wake.pollUnsafe());
      assert.lengthOf((yield* orchestrator.getThreadProjection(parentThreadId)).runs, 1);

      yield* drain.setDraining(false);
      yield* Fiber.join(wake);
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).messages.at(-1)
          ?.delegatedCompletion?.parentRunId,
        parent.id,
      );
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("threadHoldsDrain", () => {
  const now = DateTime.makeUnsafe("2026-12-02T00:00:00.000Z");
  const item = (fields: Record<string, unknown>) =>
    ({
      id: TurnItemId.make(`item:${String(fields.type)}`),
      nodeId: NodeId.make("node"),
      nativeItemRef: null,
      status: "running",
      startedAt: now,
      ...fields,
    }) as unknown as OrchestrationV2TurnItem;
  const idle = {
    activityRunStatus: null,
    blockedOnThreadWait: false,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunBackgroundWake: false,
  } satisfies Parameters<typeof threadHoldsDrain>[0];
  const running = { ...idle, activityRunStatus: "running" as const };
  const asks = {
    id: RuntimeRequestId.make("request"),
    kind: "command" as const,
    createdAt: now,
    blocking: true,
  };
  const command = item({ type: "command_execution", input: "rm -rf dist" });
  const approval = item({ type: "approval_request", status: "waiting" });
  const card = item({ type: "handoff_request", status: "waiting" });
  const tool = item({ type: "dynamic_tool", toolName: "t3_thread_handoff", input: {} });
  const nativeSubagent = item({ type: "subagent", origin: "provider_native" });
  const delegated = item({ type: "subagent", origin: "app_owned" });

  it.each([
    ["an idle thread", false, idle, []],
    ["a worktree being set up", true, { ...idle, activityRunStatus: "preparing" as const }, []],
    [
      "a turn capturing its checkpoint",
      true,
      { ...idle, activityRunStatus: "waiting" as const },
      [],
    ],
    ["a running turn", true, running, [command]],
    ["a turn waiting on another thread", false, { ...running, blockedOnThreadWait: true }, []],
    [
      "a turn waiting on one approval",
      false,
      { ...running, pendingRuntimeRequest: asks },
      [approval, command],
    ],
    [
      "a command running beside the one awaiting approval",
      true,
      { ...running, pendingRuntimeRequest: asks },
      [approval, command, { ...command, id: TurnItemId.make("item:other") }],
    ],
    [
      "a native subagent running beside an approval",
      true,
      { ...running, pendingRuntimeRequest: asks },
      [approval, nativeSubagent],
    ],
    [
      "a question the turn does not wait for",
      true,
      {
        ...running,
        pendingRuntimeRequest: { ...asks, blocking: false },
      },
      [],
    ],
    ["a tool call waiting on its card", false, running, [card, tool]],
    ["a turn that went on after posting a card", true, running, [card]],
    [
      "a pull request watch",
      false,
      {
        ...idle,
        pendingBackgroundTasks: [
          {
            taskId: "pull-request-watch:github.com/a/b#1",
            kind: "monitor" as const,
            awaited: true,
          },
        ],
      },
      [],
    ],
    [
      "an awaited command",
      true,
      {
        ...idle,
        pendingBackgroundTasks: [{ taskId: "task", kind: "command" as const, awaited: true }],
      },
      [],
    ],
    [
      "a dev server nobody waits for",
      false,
      { ...idle, pendingBackgroundTasks: [{ taskId: "task", kind: "command" as const }] },
      [],
    ],
    [
      "a native background subagent",
      true,
      {
        ...idle,
        pendingBackgroundTasks: [{ taskId: nativeSubagent.id, kind: "subagent" as const }],
      },
      [nativeSubagent],
    ],
    [
      "a delegated thread, which is counted itself",
      false,
      {
        ...idle,
        pendingBackgroundTasks: [{ taskId: NodeId.make("node"), kind: "subagent" as const }],
      },
      [delegated],
    ],
  ] satisfies ReadonlyArray<readonly [string, boolean, ...Parameters<typeof threadHoldsDrain>]>)(
    "%s: %s",
    (_name, holds, shell, items) => {
      assert.equal(threadHoldsDrain(shell, items), holds);
    },
  );
});
