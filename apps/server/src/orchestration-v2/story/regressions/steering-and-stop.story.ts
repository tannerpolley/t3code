import { EnvironmentId, ScheduledTaskId, TurnItemId } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";
import { type CommandBuilder, projectionOf } from "../ThreadCommands.ts";

/**
 * High-consequence regression guards migrated from legacy SteeringCompletion / ThreadStop suites.
 * Each test names the exact user-visible symptom it guards against.
 */
describe("Regressions: Steering & Stop Safety", () => {
  const story = Story.make({ name: "steering-stop-regressions" });

  it.effect(
    "a restart delivers pending agent steers once and leaves the sender free to continue",
    () => {
      const t = Thread.ref("restart-steers");
      const sender = {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: Thread.ref("worker"),
        deliveryIntent: "auto",
      } as const;
      const steer = (text: string) => [
        Story.when(Thread.send(t, text, sender)),
        Story.call(Provider.steerTurn, { threadId: t }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t, { status: "pending" })),
      ];
      return story(
        Story.runningTurn(t, "first"),
        ...steer("update one"),
        ...steer("update two"),
        Story.when(Thread.restart(t, "replacement")),
        Story.turnInterrupts(t),
        Story.turnStarts(
          t,
          /worker[^\n]*\n\nupdate one\n\n[^\n]*worker[^\n]*\n\nupdate two\n\nUser message:\nreplacement$/,
        ),
        Story.emit(Provider.restartPromptRecorded(t)),
        Story.emit(Provider.turnCompleted(t)),
        Story.runs(t, ["completed"]),
        Story.when(Thread.send(t, "next", sender)),
        Story.turnStarts(t, /next$/),
        Story.runs(t, ["completed", "running"]),
      );
    },
  );

  it.effect("requeues an unread steer when the replacement drops its prompt", () => {
    const t = Thread.ref("dropped-restart");
    return story(
      Story.runningTurn(t, "first"),
      Story.when(Thread.steer(t, "update")),
      Story.call(Provider.steerTurn, { threadId: t }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t, { status: "pending" })),
      Story.when(Thread.restart(t, "replacement")),
      Story.turnInterrupts(t),
      Story.turnStarts(t, "update\n\nreplacement"),
      Story.emit(Provider.turnInterrupted(t, { promptDropped: true })),
      Story.turnStarts(t, /update$/),
      Story.runs(t, ["interrupted", "running"]),
    );
  });

  it.effect("a linked agent's queued command only holds back its own auto sends", () => {
    const target = Thread.ref("target");
    const agent = { createdBy: "agent", creationSource: "mcp", deliveryIntent: "auto" } as const;
    const sender = {
      environmentId: EnvironmentId.make("one"),
      threadId: Thread.ref("sender"),
      title: "Sender",
    };
    const send = (text: string, linkedSender = sender) =>
      Story.when(Thread.send(target, text, { ...agent, linkedSender }));
    return story(
      Story.runningTurn(target, "first"),
      send("/context"),
      send("same sender", { ...sender, title: "Renamed" }),
      Story.runs(target, ["running", "queued", "queued"]),

      send("other thread", { ...sender, threadId: Thread.ref("other") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other thread$/ }),
      Story.succeed(Provider.steerTurn),
      send("other environment", { ...sender, environmentId: EnvironmentId.make("two") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other environment$/ }),
      Story.succeed(Provider.steerTurn),

      Story.when(Thread.send(target, "/help", agent)),
      Story.when(Thread.send(target, "unknown sender", agent)),
      Story.runs(target, ["running", "queued", "queued", "queued", "queued"]),
    );
  });

  it.effect("[PR #16926] refuses a steer after Stop so a stopped run is never resurrected", () => {
    const t1 = Thread.ref("no-steer-after-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Stop is already committed (interrupt in flight); steering the stopped run must be refused.
      Story.when(Thread.steer(t1, "too late")),
      Story.rejected("OrchestratorDispatchError", /is stopping and cannot be steered/),

      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect(
    "[PR #52085] refuses an agent steer into a turn waiting on a live user question",
    () => {
      const t1 = Thread.ref("no-agent-steer-on-question");
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),

        Story.when(
          Thread.steer(t1, "agent nudge", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.rejected("OrchestratorSteerBlockedByQuestionError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect(
    "[#32891] starts a restart_active as a fresh run when the target turn finishes before interrupt",
    () => {
      const t1 = Thread.ref("restart-missed-turn");
      return story(
        Story.runningTurn(t1, "first"),

        // Turn 1 finishes right as restart_active is dispatched targeting run 1.
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.restart(t1, "fresh replacement")),

        Story.turnStarts(t1, "fresh replacement"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "[PR #16926] queues a plain send behind a stopped queue and releases the hold without dropping items",
    () => {
      const t1 = Thread.ref("plain-send-releases-stopped-queue");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "held-first")),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.runs(t1, ["interrupted", "queued:held"]),

        // Plain user send runs immediately, releases the hold, and held-first runs right after.
        Story.when(Thread.send(t1, "second-after-stop")),
        Story.turnStarts(t1, "second-after-stop"),
        Story.runs(t1, ["interrupted", "queued", "running"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "held-first"),
        Story.runs(t1, ["interrupted", "completed", "running"]),
      );
    },
  );

  it.effect(
    "[#840] queues delegated and scheduled wakes while awaiting human input and runs them after the turn completes",
    () => {
      const parent = Thread.ref("queue-wake-human-input");
      const child = Thread.ref("queue-wake-child");
      return story(
        Story.runningTurn(parent, "delegate and ask"),
        Story.when(Thread.delegate(parent, "child work", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child work/),
        Story.emit(Provider.userInputRequest(parent, { id: "q-pending" })),

        // Child completion and scheduled wake queue behind the open question instead of steering.
        Story.emit(Provider.assistantMessage(child, "CHILD_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.when(
          Thread.send(parent, "scheduled check", {
            createdBy: "agent",
            scheduledTaskId: ScheduledTaskId.make("scheduled:check"),
          }),
        ),
        Story.runs(parent, ["running", "queued", "queued"]),

        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(parent, /CHILD_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.turnStarts(parent, /scheduled check/),
        Story.runs(parent, ["completed", "completed", "running"]),
      );
    },
  );

  const recordSecretRequest = (
    threadId: ReturnType<typeof Thread.ref>,
    secretStatus: "pending" | "saved",
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `secret_request.record (${secretStatus})`,
    threadId,
    build: (ctx, tid) =>
      projectionOf(ctx.orchestrator, tid).pipe(
        Effect.map((projection) => {
          const run = projection.runs[0]!;
          return {
            type: "secret_request.record" as const,
            commandId: ctx.nextCommandId("secret"),
            threadId: tid,
            runId: run.id,
            nodeId: run.rootNodeId!,
            turnItemId: TurnItemId.make(`secret:${tid}`),
            label: "API key",
            reason: "Needed to run the check",
            secretStatus,
          };
        }),
      ),
  });

  const autoSend = (
    threadId: ReturnType<typeof Thread.ref>,
    text: string,
    createdBy: "user" | "agent",
  ): CommandBuilder => ({
    _tag: "CommandBuilder",
    label: `${createdBy} auto send`,
    threadId,
    build: (ctx, tid) =>
      Effect.succeed({
        type: "message.dispatch" as const,
        commandId: ctx.nextCommandId("goal"),
        threadId: tid,
        messageId: ctx.nextMessageId("goal"),
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
        createdBy,
        creationSource: createdBy === "agent" ? "mcp" : "web",
      }),
  });

  it.effect.each(["agent", "user"] as const)(
    "[#840] a %s /goal send stops a run waiting on a secret request only when a person sent it",
    (createdBy) => {
      const t1 = Thread.ref(`goal-secret-${createdBy}`);
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(recordSecretRequest(t1, "pending")),
        Story.when(autoSend(t1, "/goal all tests pass", createdBy)),
        ...(createdBy === "user"
          ? [
              Story.turnInterrupts(t1),
              Story.turnStarts(t1, "/goal all tests pass"),
              Story.runs(t1, ["interrupted", "running"]),
            ]
          : [Story.runs(t1, ["running", "queued"])]),
      );
    },
  );
});
