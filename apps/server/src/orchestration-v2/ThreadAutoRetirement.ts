import { threadRetirementProgress } from "@t3tools/contracts";
import type { OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import {
  derivePendingBackgroundWork,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  AUTO_START_FRESH_HANDOFF_MESSAGE_PREFIX,
  hasProviderBufferedBackgroundWork,
  isRelayableWakeMessage,
  isStartFreshDraftMessageId,
} from "./CommandPolicy.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ServerDrain from "./ServerDrain.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const make = Effect.gen(function* () {
  const events = yield* EventSink.EventSinkV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const serverDrain = yield* ServerDrain.ServerDrain;
  const handoffs = yield* FiberSet.make();
  const attempted = new Set<ThreadId>();

  const consider = Effect.fn("ThreadAutoRetirement.consider")(
    function* ({
      threadId,
      payload: run,
    }: Extract<OrchestrationV2DomainEvent, { type: "run.updated" }>) {
      if (
        run.status !== "completed" ||
        run.startedAt === null ||
        run.completedAt === null ||
        run.delegatedTaskId !== undefined ||
        isStartFreshDraftMessageId(run.userMessageId) ||
        run.userMessageId.startsWith(AUTO_START_FRESH_HANDOFF_MESSAGE_PREFIX) ||
        attempted.has(threadId)
      ) {
        return;
      }
      const settings = yield* settingsService.getSettings;
      if (
        !settings.dispatchEnabled ||
        !settings.autoStartFreshOnRetirement ||
        (yield* serverDrain.isDraining)
      )
        return;
      const thresholds = {
        compactions: settings.threadRetirementCompactions,
        runs: settings.threadRetirementRuns,
        contextTokens: settings.threadRetirementContextTokens,
      };
      if (
        thresholds.compactions === null &&
        thresholds.runs === null &&
        thresholds.contextTokens === null
      )
        return;

      const shell = yield* orchestrator.getThreadShell(threadId);
      if (
        shell === null ||
        shell.lineage.parentThreadId !== null ||
        shell.delegatedFrom !== undefined ||
        shell.workflowRun !== undefined ||
        shell.linkOrigin != null ||
        shell.archivedAt !== null ||
        shell.deletedAt !== null ||
        shell.retiringWorkerCount !== undefined ||
        shell.successorThreadId !== undefined ||
        (shell.handoff !== undefined && shell.handoff.state !== "failed") ||
        shell.activeRunId !== null ||
        shell.pendingRuntimeRequest !== null ||
        shell.latestRunStopRequested === true ||
        (threadRetirementProgress(shell, thresholds) ?? 0) < 1
      ) {
        return;
      }
      const watchedPullRequest =
        shell.pullRequests?.some(
          (link) =>
            link.watch !== undefined &&
            link.source !== "stack-dismissed" &&
            !Orchestrator.pullRequestSnapshotEndsWatch(link.snapshot, link.watch.startedAt),
        ) === true;
      let pending = shell.pendingBackgroundTasks ?? [];
      if (hasProviderBufferedBackgroundWork(pending)) return;
      if (!watchedPullRequest && pending.length === 0 && shell.status !== "queued") return;

      const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
        runStatuses: ["queued"],
        includeLatestExecutedRun: true,
      });
      const latest = runs.find((candidate) => candidate.status !== "queued");
      if (latest?.id !== run.id || latest.status !== "completed") return;

      const queued = runs.filter((candidate) => candidate.status === "queued");
      if (queued.length > 0) {
        const messages = yield* orchestrator.getMessagesById(
          threadId,
          queued.map((candidate) => candidate.userMessageId),
        );
        if (
          queued.some((candidate) => !isRelayableWakeMessage(messages.get(candidate.userMessageId)))
        )
          return;
      }

      // With a wake in the queue, the sidebar presents the queued run instead of the settled one.
      if (shell.status === "queued") {
        const { providerThreads, turnItems } = yield* orchestrator.getThreadRecords(
          threadId,
          ["providerThreads", "turnItems"],
          {
            turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
            turnItemStatuses: ["pending", "running", "waiting"],
          },
        );
        pending = derivePendingBackgroundWork({
          latestRun: latest,
          providerThreads,
          turnItems,
          activeProviderThreadId: shell.activeProviderThreadId,
        });
        if (hasProviderBufferedBackgroundWork(pending)) return;
      }

      const workInFlight =
        watchedPullRequest ||
        pending.some((task) => !isPullRequestWatchTask(task) && task.delivery === "message_text");
      if (!workInFlight) return;

      attempted.add(threadId);
      yield* threads.startFresh({ threadId }).pipe(
        Effect.provideService(Orchestrator.AutoRetirementSourceRun, run.id),
        Effect.tap(() => Effect.sync(() => attempted.delete(threadId))),
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (error.reason === "unavailable") attempted.delete(threadId);
          }),
        ),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("Automatic Start fresh failed", { threadId, runId: run.id, cause }),
        ),
        withoutParentSpan,
        FiberSet.run(handoffs),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not check automatic retirement", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const afterSequence = yield* events.latestSequence().pipe(Effect.orDie);
  yield* forkParked(
    events.stream({ afterSequence, eventType: "run.updated" }).pipe(
      Stream.runForEach(({ event }) =>
        event.type === "run.updated" ? consider(event) : Effect.void,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Automatic retirement event stream failed", { cause }),
      ),
    ),
  );
});

export const layer = Layer.effectDiscard(make);
