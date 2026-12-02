import {
  CommandId,
  isDispatchEnabled,
  isOrchestrationV2WorkActive,
  MessageId,
  type OrchestrationV2DomainEvent,
  ThreadId,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { ServerActivation, withoutParentSpan } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as DelegatedTaskVerifier from "./DelegatedTaskVerifier.ts";
import {
  DELEGATED_STALL_GRACE,
  DELEGATED_STALL_MAX_DEPTH,
  type DelegatedStallThreadNode,
  evaluateDelegatedStall,
  formatStalledTasksWake,
  isExecutingRun,
  isOpenDelegatedTask,
} from "./delegatedStall.ts";

type MonitorWorkItem =
  | { readonly type: "startup"; readonly scope: Scope.Scope }
  | { readonly type: "event"; readonly event: OrchestrationV2DomainEvent }
  | { readonly type: "check"; readonly parentThreadId: ThreadId };

export class DelegatedStallMonitor extends Context.Service<
  DelegatedStallMonitor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/dispatch/orchestration-v2/DelegatedStallMonitor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const verifier = Option.getOrUndefined(
    yield* Effect.serviceOption(DelegatedTaskVerifier.DelegatedTaskVerifier),
  );
  const timers = yield* FiberMap.make<ThreadId>();
  const parentLocks = yield* KeyedLock.make<ThreadId>();
  const startedAt = yield* Clock.currentTimeMillis;

  const lastEventAt = new Map<ThreadId, number>();
  const threadToParent = new Map<ThreadId, ThreadId | null>();
  const reviewToParent = new Map<ThreadId, ThreadId>();

  const resolveParent = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (threadToParent.has(threadId)) return threadToParent.get(threadId) ?? null;
    const thread = yield* projections.findThread(threadId);
    const parentId =
      thread !== null && thread.lineage.relationshipToParent === "subagent"
        ? thread.lineage.parentThreadId
        : null;
    threadToParent.set(threadId, parentId);
    return parentId;
  });

  const checkOnce = Effect.fnUntraced(
    function* (parentThreadId: ThreadId) {
      const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (currentSettings === null || !isDispatchEnabled({ settings: currentSettings })) {
        return null;
      }
      const now = yield* Clock.currentTimeMillis;
      const parent = yield* projections
        .getThreadRecords(parentThreadId, ["runs", "subagents"])
        .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
      if (
        parent === null ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null ||
        parent.runs.some(isExecutingRun)
      ) {
        return null;
      }

      const openTasks = parent.subagents.filter(isOpenDelegatedTask);
      if (openTasks.length === 0) return null;

      const nodes = new Map<ThreadId, DelegatedStallThreadNode>();
      const queue: Array<{ readonly threadId: ThreadId; readonly depth: number }> = [];
      for (const task of openTasks) {
        if (task.verification?.verifierThreadId !== undefined) {
          reviewToParent.set(task.verification.verifierThreadId, parentThreadId);
          queue.push({
            threadId: task.verification.verifierThreadId,
            depth: DELEGATED_STALL_MAX_DEPTH,
          });
        }
        if (task.childThreadId !== null) {
          threadToParent.set(task.childThreadId, parentThreadId);
          queue.push({ threadId: task.childThreadId, depth: 1 });
        }
      }

      while (queue.length > 0) {
        const current = queue.shift()!;
        if (nodes.has(current.threadId)) continue;
        const records = yield* projections
          .getThreadRecords(current.threadId, [
            "runs",
            "subagents",
            "runtimeRequests",
            "providerThreads",
          ])
          .pipe(
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
          );
        if (records === null) continue;
        nodes.set(current.threadId, records);
        if (current.depth >= DELEGATED_STALL_MAX_DEPTH) continue;
        for (const sub of records.subagents) {
          if (!isOrchestrationV2WorkActive(sub.status) && sub.status !== "idle") continue;
          if (sub.verification?.verifierThreadId !== undefined) {
            reviewToParent.set(sub.verification.verifierThreadId, parentThreadId);
            queue.push({
              threadId: sub.verification.verifierThreadId,
              depth: DELEGATED_STALL_MAX_DEPTH,
            });
          }
          if (sub.childThreadId !== null && !nodes.has(sub.childThreadId)) {
            threadToParent.set(sub.childThreadId, current.threadId);
            queue.push({ threadId: sub.childThreadId, depth: current.depth + 1 });
          }
        }
      }

      const outcome = evaluateDelegatedStall(
        parent,
        {
          threads: nodes,
          lastEventAt,
          defaultLastEventAt: startedAt,
          ...(verifier === undefined ? {} : { queuedVerifierTaskIds: verifier.queuedTaskIds() }),
        },
        now,
      );

      if (outcome.kind === "grace") {
        return Duration.millis(outcome.remainingMs);
      }
      if (outcome.kind !== "stalled") {
        return null;
      }

      const commandId = CommandId.make(
        `server:delegated-stall:${parentThreadId}:${outcome.dedupKey}`,
      );
      if (yield* threads.hasReceipt(commandId)) {
        return null;
      }

      yield* engine.dispatch({
        type: "message.dispatch",
        commandId,
        threadId: parentThreadId,
        messageId: MessageId.make(`message:delegated-stall:${parentThreadId}:${outcome.dedupKey}`),
        text: formatStalledTasksWake(outcome.tasks),
        notification: {
          source: {
            kind: "delegated_task",
            taskIds: outcome.tasks.map((entry) => entry.task.id),
            ...(outcome.tasks.length === 1
              ? { childThreadId: outcome.tasks[0]!.childThreadId }
              : {}),
          },
          outcome: "updated",
          summary: `${outcome.tasks.length} delegated ${outcome.tasks.length === 1 ? "task" : "tasks"} stalled`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      return null;
    },
    (effect, parentThreadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("checking delegated stall failed", { parentThreadId, cause }).pipe(
            Effect.as(null),
          ),
        ),
      ),
  );

  const activation = yield* ServerActivation;
  let enqueue: (item: MonitorWorkItem) => Effect.Effect<void> = () => Effect.void;

  const arm = (parentThreadId: ThreadId, delay: Duration.Duration = DELEGATED_STALL_GRACE) =>
    FiberMap.run(
      timers,
      parentThreadId,
      Effect.sleep(delay).pipe(
        Effect.andThen(Effect.suspend(() => enqueue({ type: "check", parentThreadId }))),
        Effect.ignoreCause({ log: false }),
      ),
      { startImmediately: true },
    );

  const armAncestors = Effect.fnUntraced(function* (threadId: ThreadId) {
    const reviewParent = reviewToParent.get(threadId);
    if (reviewParent !== undefined) {
      yield* arm(reviewParent);
    }
    let current: ThreadId | null = yield* resolveParent(threadId);
    let depth = 0;
    while (current !== null && depth < DELEGATED_STALL_MAX_DEPTH) {
      yield* arm(current);
      depth += 1;
      current = yield* resolveParent(current);
    }
  });

  const worker = yield* makeDrainableWorker<MonitorWorkItem, never, never>(
    Effect.fnUntraced(
      function* (item) {
        if (item.type === "startup") {
          if (activation !== undefined) {
            yield* activation;
          }
          yield* withoutParentSpan(
            Stream.runForEach(engine.streamDomainEvents, (event) =>
              enqueue({ type: "event", event }),
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("delegated stall monitor stream failed", { cause }),
              ),
            ),
          ).pipe(Effect.forkIn(item.scope, { startImmediately: true }));

          const open = yield* projections.getOpenLocalDelegatedTasks;
          for (const row of open) {
            threadToParent.set(row.childThreadId, row.parentThreadId);
          }
          for (const parentThreadId of new Set(open.map((row) => row.parentThreadId))) {
            yield* arm(parentThreadId);
          }
          yield* engine
            .getThreadEventSequence(ThreadId.make("monitor:startup"))
            .pipe(Effect.ignore);
          return;
        }

        if (item.type === "check") {
          const remaining = yield* parentLocks.withLock(
            item.parentThreadId,
            checkOnce(item.parentThreadId),
          );
          if (remaining !== null) {
            yield* arm(item.parentThreadId, remaining);
          }
          return;
        }

        const { event } = item;
        lastEventAt.set(event.threadId, yield* Clock.currentTimeMillis);

        if (event.type === "subagent.updated") {
          if (event.payload.origin !== "app_owned") return;
          if (event.payload.childThreadId !== null) {
            threadToParent.set(event.payload.childThreadId, event.payload.threadId);
          }
          if (event.payload.verification?.verifierThreadId !== undefined) {
            reviewToParent.set(event.payload.verification.verifierThreadId, event.payload.threadId);
          }
          yield* arm(event.payload.threadId);
          return;
        }

        if (event.type === "run.updated") {
          if (isExecutingRun(event.payload)) return;
          yield* arm(event.threadId);
          yield* armAncestors(event.threadId);
          return;
        }

        if (event.type === "runtime-request.updated") {
          yield* armAncestors(event.threadId);
        }
      },
      (effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("delegated stall monitor worker failed", { cause }),
          ),
        ),
    ),
  );
  enqueue = worker.enqueue;

  const start: DelegatedStallMonitor["Service"]["start"] = Effect.fn("DelegatedStallMonitor.start")(
    function* () {
      const scope = yield* Effect.scope;
      yield* worker.enqueue({ type: "startup", scope });
    },
  );

  const drain = Effect.yieldNow.pipe(
    Effect.andThen(worker.drain),
    Effect.andThen(Effect.yieldNow),
    Effect.andThen(worker.drain),
  );

  return DelegatedStallMonitor.of({ start, drain });
});

export const layer = Layer.effect(DelegatedStallMonitor, make);
