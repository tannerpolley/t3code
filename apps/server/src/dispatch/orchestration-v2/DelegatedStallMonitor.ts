import {
  CommandId,
  isDispatchEnabled,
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
import * as ServerDrain from "../../orchestration-v2/ServerDrain.ts";
import { ServerActivation, withoutParentSpan } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as DelegatedTaskVerifier from "./DelegatedTaskVerifier.ts";
import {
  DELEGATED_STALL_GRACE,
  DELEGATED_STALL_MESSAGE_PREFIX,
  type DelegatedStallThreadNode,
  evaluateDelegatedStall,
  formatStalledTasksWake,
  isExecutingRun,
  isOpenDelegatedTask,
  stallRunKey,
} from "./delegatedStall.ts";

type MonitorWorkItem =
  | { readonly type: "startup"; readonly scope: Scope.Scope }
  | { readonly type: "reconcile" }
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
  const settings = yield* ServerSettings.ServerSettingsService;
  const serverDrain = yield* ServerDrain.ServerDrain;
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
      const queue: ThreadId[] = [];
      const queued = new Set<ThreadId>([parentThreadId]);
      const addTask = (task: DelegatedStallThreadNode["subagents"][number], owner: ThreadId) => {
        const reviewId = task.verification?.verifierThreadId;
        if (reviewId !== undefined) {
          reviewToParent.set(reviewId, owner);
          if (!queued.has(reviewId)) {
            queued.add(reviewId);
            queue.push(reviewId);
          }
        }
        if (task.childThreadId !== null && !queued.has(task.childThreadId)) {
          threadToParent.set(task.childThreadId, owner);
          queued.add(task.childThreadId);
          queue.push(task.childThreadId);
        }
      };
      for (const task of openTasks) addTask(task, parentThreadId);
      for (const threadId of queue) {
        const records = yield* projections
          .getThreadRecords(threadId, ["runs", "subagents", "runtimeRequests", "providerThreads"])
          .pipe(
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
          );
        if (records === null) continue;
        nodes.set(threadId, records);
        for (const task of records.subagents.filter(isOpenDelegatedTask)) addTask(task, threadId);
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

      const prefix = `${DELEGATED_STALL_MESSAGE_PREFIX}${parentThreadId}:`;
      const { messages, runs } = yield* projections.getThreadRecords(
        parentThreadId,
        ["messages", "runs"],
        { messageIdPrefix: prefix },
      );
      const cancelledMessageIds = new Set(
        runs.flatMap((run) =>
          run.status === "cancelled" && run.userMessageId !== null ? [run.userMessageId] : [],
        ),
      );
      const reported = new Set(
        messages.flatMap((message) =>
          cancelledMessageIds.has(message.id)
            ? []
            : message.id.slice(prefix.length).split("#")[0]!.split("|"),
        ),
      );
      const tasks = outcome.tasks.filter(
        (task) =>
          !reported.has(stallRunKey(task)) &&
          !reported.has(`${task.task.id}:${task.latestRunId ?? "none"}`),
      );
      if (tasks.length === 0) return null;

      const key = tasks.map(stallRunKey).toSorted().join("|");
      const baseMessageId = `${prefix}${key}`;
      const messageId = MessageId.make(
        messages.some((message) => message.id === baseMessageId)
          ? `${baseMessageId}#${now}`
          : baseMessageId,
      );
      yield* engine.dispatch({
        type: "message.dispatch",
        // A stale delivery can be accepted without writing its message. A later check can retry.
        commandId: CommandId.make(`server:delegated-stall:${parentThreadId}:${key}:${now}`),
        threadId: parentThreadId,
        messageId,
        text: formatStalledTasksWake(tasks),
        notification: {
          source: {
            kind: "delegated_task",
            taskIds: tasks.map((entry) => entry.task.id),
            ...(tasks.length === 1 ? { childThreadId: tasks[0]!.childThreadId } : {}),
          },
          outcome: "updated",
          summary: `${tasks.length} delegated ${tasks.length === 1 ? "task" : "tasks"} stalled`,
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
    let current = reviewParent ?? (yield* resolveParent(threadId));
    const visited = new Set<ThreadId>([threadId]);
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      yield* arm(current);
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

          yield* ServerSettings.onDispatchReenabled(
            settings,
            Effect.suspend(() => enqueue({ type: "reconcile" })),
            item.scope,
          );
          yield* Stream.runForEach(serverDrain.released, () => enqueue({ type: "reconcile" })).pipe(
            Effect.forkIn(item.scope, { startImmediately: true }),
          );
        }

        if (item.type === "startup" || item.type === "reconcile") {
          const open = yield* projections.getOpenLocalDelegatedTasks;
          for (const row of open) {
            threadToParent.set(row.childThreadId, row.parentThreadId);
          }
          for (const parentThreadId of new Set(open.map((row) => row.parentThreadId))) {
            if (item.type === "startup") yield* arm(parentThreadId);
            else yield* enqueue({ type: "check", parentThreadId });
          }
          yield* engine
            .getThreadEventSequence(ThreadId.make("monitor:startup"))
            .pipe(Effect.ignore);
          return;
        }

        if (item.type === "check") {
          // A task the drain holds has not stalled; its release checks every open task again.
          if (yield* serverDrain.isDraining) return;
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
          yield* armAncestors(event.payload.threadId);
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
