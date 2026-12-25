import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  backgroundWorkHoldsCompletion,
  EXECUTION_TURN_ITEM_TYPES,
  isPullRequestWatchTask,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import * as ServerDrain from "./ServerDrain.ts";

const HUMAN_WAIT_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "approval_request",
  "user_input_request",
  "secret_request",
  "link_request",
  "feedback_request",
  "handoff_request",
]);

const OPEN_STATUSES = ["pending", "running", "waiting"] as const;

type DrainShell = Pick<
  OrchestrationV2ThreadShell,
  | "activityRunStatus"
  | "blockedOnThreadWait"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "latestRunBackgroundWake"
>;

/** Whether the turn does nothing until a person answers it. */
function waitsOnHuman(
  shell: DrainShell,
  openItems: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  const prompts = openItems.filter(
    (item) =>
      HUMAN_WAIT_ITEM_TYPES.has(item.type) &&
      !(item.type === "user_input_request" && item.responseMode === "message"),
  ).length;
  const blocked =
    shell.pendingRuntimeRequest !== null && shell.pendingRuntimeRequest.blocking !== false;
  const executing = openItems.filter((item) => EXECUTION_TURN_ITEM_TYPES.has(item.type));
  return (
    // A card with no open tool call left its turn running.
    (blocked || (prompts > 0 && executing.length > 0)) &&
    // Each prompt leaves open the tool call that asked, or the command it asks about.
    executing.length <= Math.max(prompts, blocked ? 1 : 0) &&
    executing.every((item) => item.type !== "subagent")
  );
}

/** Whether a restart now would cut work this thread's provider is doing. */
export function threadHoldsDrain(
  shell: DrainShell,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  // Delegated threads run on their own and are counted themselves.
  const delegated = items.filter((item) => item.type === "subagent" && item.origin === "app_owned");
  const own = items.filter((item) => !delegated.includes(item));
  switch (shell.activityRunStatus) {
    case "preparing":
    case "starting":
    case "waiting":
      return true;
    case "running":
      return shell.blockedOnThreadWait !== true && !waitsOnHuman(shell, own);
  }
  const delegatedTaskIds = new Set<string | null>(delegated.map((item) => item.nodeId));
  const background = (shell.pendingBackgroundTasks ?? []).filter(
    (task) => !isPullRequestWatchTask(task) && !delegatedTaskIds.has(task.taskId),
  );
  return (
    backgroundWorkHoldsCompletion(background) ||
    monitorHoldsWakeCompletion({ ...shell, pendingBackgroundTasks: background })
  );
}

function canChangeActivity(event: OrchestrationV2DomainEvent): boolean {
  switch (event.type) {
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "provider-thread.updated":
    case "subagent.updated":
    case "thread.archived":
    case "thread.deleted":
      return true;
    case "turn-item.updated":
      return (
        EXECUTION_TURN_ITEM_TYPES.has(event.payload.type) ||
        HUMAN_WAIT_ITEM_TYPES.has(event.payload.type)
      );
    default:
      return false;
  }
}

const make = Effect.gen(function* () {
  const drain = yield* ServerDrain.ServerDrain;
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const events = yield* EventSinkV2;

  const holdsDrain = Effect.fnUntraced(function* (threadId: ThreadId) {
    const shell = yield* projections.getThreadShell(threadId);
    if (shell === null) return false;
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemStatuses: OPEN_STATUSES,
    });
    if (!threadHoldsDrain(shell, turnItems)) return false;
    if (shell.pendingBackgroundTasks?.some((task) => task.kind === "subagent") !== true) {
      return true;
    }
    // A finished delegated task stays pending until its wake is sent, which the drain holds.
    const { subagents } = yield* projections.getThreadRecords(threadId, ["subagents"], {
      omitSettledSubagents: true,
    });
    const delegated = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemNodeIds: subagents.flatMap((task) => (task.origin === "app_owned" ? [task.id] : [])),
    });
    return threadHoldsDrain(shell, [...turnItems, ...delegated.turnItems]);
  });

  // Reads nothing until a drain starts, then rereads only the threads whose activity changed.
  const activeCounts = Stream.suspend(() => {
    const active = new Set<ThreadId>();
    const recheck = Effect.fnUntraced(function* (threadIds: Iterable<ThreadId>) {
      for (const threadId of new Set(threadIds)) {
        const holds = yield* holdsDrain(threadId).pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed(false),
          }),
        );
        if (holds) active.add(threadId);
        else active.delete(threadId);
      }
      return active.size;
    });
    return Stream.unwrap(
      Effect.gen(function* () {
        // Read before the seed, so no change falls between them.
        const afterSequence = yield* events.latestSequence();
        const seed = projections.getRecoveryThreadIds("runtime").pipe(Effect.flatMap(recheck));
        return Stream.concat(
          Stream.fromEffect(seed),
          events.stream({ afterSequence }).pipe(
            Stream.filter((stored) => canChangeActivity(stored.event)),
            Stream.map((stored) => stored.event.threadId),
            Stream.groupedWithin(1_000, "100 millis"),
            Stream.mapEffect(recheck),
          ),
        );
      }),
    );
  }).pipe(
    Stream.changes,
    // A run that passed the gate just before it closed, or a wake of work that just ended, is
    // recorded moments later.
    Stream.switchMap((count) =>
      count === 0
        ? Stream.fromEffect(Effect.sleep("2 seconds").pipe(Effect.as(0)))
        : Stream.succeed(count),
    ),
    Stream.tapCause((cause) => Effect.logWarning("Counting active threads failed", { cause })),
    Stream.retry(Schedule.spaced("1 second")),
  );

  yield* forkParked(
    drain.changes.pipe(
      Stream.map((state) => state.draining),
      Stream.changes,
      Stream.switchMap((draining) => (draining ? activeCounts : Stream.empty)),
      Stream.runForEach(drain.report),
    ),
  );

  const resume = orchestrator.resumeQueuedRuns.pipe(
    Effect.andThen(orchestrator.recoverDelegatedTasks),
    Effect.catchCause((cause) =>
      Effect.logWarning("Resuming work held by a cancelled drain failed", { cause }),
    ),
  );
  yield* forkParked(
    drain.released.pipe(
      Stream.runForEach(() =>
        // The second pass starts a run whose dispatch read the drain just before it ended.
        resume.pipe(Effect.andThen(Effect.sleep("2 seconds")), Effect.andThen(resume)),
      ),
    ),
  );
});

export const layer = Layer.effectDiscard(make);
