import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  countProjectStatus,
  resolveDispatchWorkflow,
  type DispatchWorkflowSettings,
  IssueOperationError,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ProjectBoard,
  type ProjectBoardItem,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as IssueService from "../../issue/IssueService.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerDrain from "../../orchestration-v2/ServerDrain.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { v2PullRequestThread } from "../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { layerKeyValues } from "../../workflows/stepServices.ts";
import * as CoordinatorReady from "./CoordinatorReady.ts";

const projectId = ProjectId.make("project");
const older = ThreadId.make("old-coordinator");
const newer = ThreadId.make("new-coordinator");

function thread(
  id: ThreadId,
  day: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    ...v2PullRequestThread({
      id,
      projectId,
      title: id,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      pullRequests: [],
      latestUserMessageAt: null,
      createdAt: `2026-11-${day}T00:00:00.000Z`,
      updatedAt: `2026-11-${day}T00:00:00.000Z`,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
    }),
    ...overrides,
  };
}

function appThread(shell: OrchestrationV2ThreadShell): OrchestrationV2AppThread {
  return {
    ...shell,
    title: TrimmedNonEmptyString.make(shell.title),
    lastVisitedAt: null,
  };
}

function issue(number: number, status = "ready", labels: string[] = []): ProjectBoardItem {
  return {
    id: String(number),
    kind: "issue",
    title: `Issue ${number}`,
    url: `https://github.com/acme/app/issues/${number}`,
    number,
    state: "open",
    repository: "acme/app",
    author: null,
    labels: labels.map((name) => ({ name, color: "" })),
    assignees: [],
    milestone: null,
    issueType: null,
    subIssues: null,
    pullRequest: null,
    createdAt: "2026-11-01",
    updatedAt: "2026-11-01",
    fields: [{ fieldId: "status", values: [status] }],
  };
}

const board = (...items: ProjectBoardItem[]): ProjectBoard => ({
  id: "board",
  title: "Board",
  url: "https://github.com/users/acme/projects/1",
  viewer: "acme",
  cost: 1,
  fields: [
    {
      id: "status",
      name: "Status",
      type: "SINGLE_SELECT",
      options: [
        { id: "ready", name: "Ready", color: null },
        { id: "active", name: "In progress", color: null },
        { id: "backlog", name: "Backlog", color: null },
      ],
    },
  ],
  items,
  views: [],
  labels: [],
  assignees: [],
  milestones: [],
  types: [],
});

const setup = Effect.fn("CoordinatorReady.testSetup")(function* (
  options: {
    readonly busyBoard?: ProjectBoard;
    readonly projectEnabled?: boolean | null;
    readonly globalEnabled?: boolean;
    readonly queueBusy?: boolean;
    readonly failAfterAcceptedSend?: boolean;
    readonly watchBoard?: ProjectBoard;
    readonly failFirstBoardSubscription?: boolean;
    readonly dispatchEnabled?: boolean;
    readonly workflow?: DispatchWorkflowSettings;
    readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  } = {},
) {
  const runId = RunId.make("active");
  let activeRunId = options.busyBoard ? runId : null;
  let customThreads = options.threads ? [...options.threads] : undefined;
  let queueBusy = options.queueBusy ?? false;
  let boardAttempts = 0;
  const firstBoardAttempt = yield* Deferred.make<void>();
  const storage = yield* Layer.build(
    Layer.merge(layerKeyValues, CommandReceiptStore.layer).pipe(Layer.provide(Sqlite.layerMemory)),
  );
  const receipts = Context.get(storage, CommandReceiptStore.CommandReceiptStoreV2);
  const checkedSnapshot = yield* Deferred.make<void>();
  const checkedBusy = yield* Deferred.make<void>();
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const sent = yield* Deferred.make<void>();
  const messages: ThreadManagement.ThreadManagementSendInput[] = [];
  const dependencies = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getShellSnapshot: () =>
        Effect.gen(function* () {
          const snapshot = {
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: customThreads ?? [thread(newer, "02"), thread(older, "01", { activeRunId })],
            archivedThreads: [],
          };
          yield* Deferred.succeed(checkedSnapshot, undefined);
          if (snapshot.threads.some((candidate) => candidate.activeRunId !== null)) {
            yield* Deferred.succeed(checkedBusy, undefined);
          }
          return snapshot;
        }),
      streamDomainEvents: Stream.fromQueue(domainEvents),
      sendToThread: (input) =>
        Effect.gen(function* () {
          if ((yield* Orchestrator.RequireIdleThread) && queueBusy) {
            return yield* new Orchestrator.OrchestratorIdleSendDeferred({
              threadId: input.threadId,
            });
          }
          messages.push(input);
          if (options.failAfterAcceptedSend && messages.length === 1) {
            yield* receipts
              .insertIfAbsent({
                commandId: input.commandId,
                threadId: input.threadId,
                commandType: "message.dispatch",
                acceptedAt: yield* DateTime.now,
                resultSequence: 1,
                status: "accepted",
                error: null,
              })
              .pipe(Effect.orDie);
            return yield* new Orchestrator.OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: "message.dispatch",
              cause: new Error("Send result lost after commit"),
            });
          }
          yield* Deferred.succeed(sent, undefined);
          return {} as ThreadManagement.ThreadManagementSendResult;
        }),
    }),
    Layer.mock(IssueService.IssueService)({
      watchProjectBoard: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            boardAttempts++;
            yield* Deferred.succeed(firstBoardAttempt, undefined);
            if (options.failFirstBoardSubscription && boardAttempts === 1) {
              return yield* new IssueOperationError({
                operation: "listProjects",
                detail: "Project binding temporarily unavailable.",
              });
            }
            const current = options.watchBoard ?? options.busyBoard;
            return current
              ? Stream.make({ status: "ready" as const, board: current })
              : Stream.empty;
          }),
        ),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () =>
        Effect.succeed([
          {
            id: projectId,
            title: "Project",
            workspaceRoot: "/workspace/project",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-11-01T00:00:00.000Z",
            updatedAt: "2026-11-01T00:00:00.000Z",
          },
        ]),
    }),
    Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
      latestApplicationSequence: Effect.succeed(0),
      streamProjectedApplicationEvents: () => Stream.empty,
    }),
    Layer.succeedContext(storage),
    ServerSettings.layerTest({
      dispatchEnabled: options.dispatchEnabled ?? true,
      ...(options.workflow
        ? { dispatchProjectWorkflows: { [projectId]: { "github.com/board": options.workflow } } }
        : {}),
      coordinatorReadyPickup: options.globalEnabled ?? false,
      projectSettingsOverrides:
        options.projectEnabled === null
          ? {}
          : { [projectId]: { coordinatorReadyPickup: options.projectEnabled ?? true } },
    }),
  );
  const context = yield* Layer.build(CoordinatorReady.layer.pipe(Layer.provide(dependencies)));
  const { check, start } = Context.get(context, CoordinatorReady.CoordinatorReady);
  return {
    check: (snapshot: ProjectBoard) => check(projectId, snapshot),
    start,
    messages,
    checkedSnapshot: Deferred.await(checkedSnapshot),
    checkedBusy: Deferred.await(checkedBusy),
    firstBoardAttempt: Deferred.await(firstBoardAttempt),
    setThreads: (next: ReadonlyArray<OrchestrationV2ThreadShell>) => {
      customThreads = [...next];
    },
    emitEvent: (event: OrchestrationV2DomainEvent) => Queue.offer(domainEvents, event),
    releaseQueue: () => {
      queueBusy = false;
    },
    sent: Deferred.await(sent),
    finishRun: Effect.gen(function* () {
      activeRunId = null;
      const { providerInstanceId, modelSelection, createdAt } = thread(older, "01");
      yield* Queue.offer(domainEvents, {
        id: EventId.make("finished"),
        type: "run.updated",
        threadId: older,
        runId,
        occurredAt: createdAt,
        payload: {
          id: runId,
          threadId: older,
          ordinal: 1,
          status: "completed",
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("active-message"),
          rootNodeId: null,
          activeAttemptId: null,
          requestedAt: createdAt,
          startedAt: createdAt,
          completedAt: createdAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }),
  };
});

it.effect(
  "batches new Ready issues for the oldest coordinator and remembers offers until Ready ends",
  () =>
    Effect.gen(function* () {
      const { check, messages } = yield* setup();
      const snapshot = board(issue(1), issue(2), issue(3, "backlog"));
      yield* Effect.all([check(snapshot), check(snapshot)], { concurrency: "unbounded" });
      assert.lengthOf(messages, 1);
      assert.equal(messages[0]?.mode, "queue");
      assert.equal(messages[0]?.threadId, older);
      assert.include(messages[0]?.text, '#1 "Issue 1"');
      assert.include(messages[0]?.text, '#2 "Issue 2"');
      assert.notInclude(messages[0]?.text, '#3 "Issue 3"');
      yield* check(board(issue(1, "backlog"), issue(2)));
      yield* check(snapshot);
      assert.lengthOf(messages, 2);
      assert.include(messages[1]?.text, '#1 "Issue 1"');
      assert.notInclude(messages[1]?.text, '#2 "Issue 2"');
    }),
);

it.effect("waits for the chosen coordinator even while another is idle, and honors holds", () =>
  Effect.gen(function* () {
    const snapshot = board(
      issue(1),
      issue(2, "ready", ["Needs you"]),
      issue(3, "ready", ["needs coordinator"]),
    );
    const { check, start, checkedBusy, messages, finishRun, sent } = yield* setup({
      busyBoard: snapshot,
    });
    yield* start();
    yield* checkedBusy;
    assert.isEmpty(messages);
    yield* finishRun;
    yield* sent;
    assert.lengthOf(messages, 1);
    assert.include(messages[0]?.text, '#1 "Issue 1"');
    assert.notInclude(messages[0]?.text, '#2 "Issue 2"');
    assert.notInclude(messages[0]?.text, '#3 "Issue 3"');
    yield* check(board(issue(1), issue(2), issue(3, "ready", ["needs coordinator"])));
    assert.lengthOf(messages, 2);
    assert.include(messages[1]?.text, '#2 "Issue 2"');
  }),
);

it.effect("does not send when queued work makes an apparently idle coordinator busy", () =>
  Effect.gen(function* () {
    const { check, messages, releaseQueue } = yield* setup({ queueBusy: true });
    const snapshot = board(issue(1));
    yield* check(snapshot);
    assert.isEmpty(messages);
    releaseQueue();
    yield* check(snapshot);
    assert.lengthOf(messages, 1);
  }),
);

it.effect("does not resend a batch with an accepted receipt after the send result was lost", () =>
  Effect.gen(function* () {
    const { check, messages } = yield* setup({ failAfterAcceptedSend: true });
    yield* check(board(issue(1)));
    assert.lengthOf(messages, 1);
    yield* check(board(issue(1), issue(2)));
    assert.lengthOf(messages, 2);
    assert.notInclude(messages[1]?.text, '#1 "Issue 1"');
    assert.include(messages[1]?.text, '#2 "Issue 2"');
  }),
);

it.effect("offers a Ready issue again after its hold label is removed", () =>
  Effect.gen(function* () {
    const { check, messages } = yield* setup();
    const ready = board(issue(1));
    yield* check(ready);
    assert.lengthOf(messages, 1);
    yield* check(board(issue(1, "ready", ["Needs you"])));
    assert.lengthOf(messages, 1);
    yield* check(ready);
    assert.lengthOf(messages, 2);
    assert.include(messages[1]?.text, '#1 "Issue 1"');
  }),
);

it.effect("recovers from a board subscription startup failure without a settings change", () =>
  Effect.gen(function* () {
    const { start, firstBoardAttempt, messages, sent } = yield* setup({
      watchBoard: board(issue(1)),
      failFirstBoardSubscription: true,
    });
    yield* start();
    yield* firstBoardAttempt;
    assert.isEmpty(messages);
    yield* TestClock.adjust("1 second");
    yield* sent;
    assert.lengthOf(messages, 1);
  }),
);

it.effect("starts a watcher for a registered project that inherits the global setting", () =>
  Effect.gen(function* () {
    const { start, messages, sent } = yield* setup({
      watchBoard: board(issue(1)),
      projectEnabled: null,
      globalEnabled: true,
    });
    yield* start();
    yield* sent;
    assert.lengthOf(messages, 1);
  }),
);

it.effect.each([
  { projectEnabled: false },
  { projectEnabled: false, globalEnabled: true },
  { dispatchEnabled: false },
])("sends nothing with pickup disabled by %j", (options) =>
  Effect.gen(function* () {
    const { check, messages } = yield* setup(options);
    yield* check(board(issue(1)));
    assert.isEmpty(messages);
  }),
);

it.effect("gates pickup at capacity and prunes holds without consuming an offer", () =>
  Effect.gen(function* () {
    const workflow = {
      fieldId: "status",
      roles: { ready: "ready", active: "active" },
      limits: { active: 2, backlog: 1 },
    };
    const { check, messages } = yield* setup({ workflow });
    const snapshot = (...items: ProjectBoardItem[]) => {
      const result = board(...items);
      return {
        ...result,
        workflow: {
          ...resolveDispatchWorkflow(result, workflow),
          counts: countProjectStatus(items, workflow.fieldId),
        },
      };
    };
    const activePr = { ...issue(30, "active"), kind: "pr" as const };
    const activeDraft = { ...issue(31, "active"), kind: "draft" as const, number: null };
    const activeIssue = issue(32, "active");
    const backlog = issue(33, "backlog");
    yield* check(snapshot(issue(1), activePr, backlog));
    assert.lengthOf(messages, 1);

    yield* check(
      snapshot(issue(1, "ready", ["Needs you"]), issue(2), activePr, activeDraft, backlog),
    );
    yield* check(snapshot(issue(1), issue(2), activePr, activeDraft, activeIssue, backlog));
    assert.lengthOf(messages, 1);

    const below = snapshot(issue(1), issue(2), activePr, backlog);
    yield* check({ ...below, partial: true });
    assert.lengthOf(messages, 1);
    yield* check(below);
    assert.lengthOf(messages, 2);
    assert.include(messages[1]?.text, '#1 "Issue 1"');
    assert.notInclude(messages[1]?.text, '#2 "Issue 2"');
    assert.include(messages[1]?.text, "WIP limit of 2 cards");

    yield* check(snapshot(issue(1, "active"), issue(2), activePr, backlog));
    assert.lengthOf(messages, 2);
    yield* check(snapshot(issue(1, "done"), issue(2), activePr, backlog));
    assert.lengthOf(messages, 3);
    assert.include(messages[2]?.text, '#2 "Issue 2"');
  }),
);

it.effect(
  "prefers a pinned top-level thread over an older unpinned thread and falls back on unpin",
  () =>
    Effect.gen(function* () {
      const pinnedNewer = thread(newer, "02", {
        pinnedAt: DateTime.makeUnsafe("2026-11-03T00:00:00.000Z"),
      });
      const unpinnedOlder = thread(older, "01");
      const { check, messages, setThreads } = yield* setup({
        threads: [unpinnedOlder, pinnedNewer],
      });
      yield* check(board(issue(1)));
      assert.lengthOf(messages, 1);
      assert.equal(messages[0]?.threadId, newer);

      setThreads([unpinnedOlder, thread(newer, "02", { pinnedAt: null })]);
      yield* check(board(issue(1), issue(2)));
      assert.lengthOf(messages, 2);
      assert.equal(messages[1]?.threadId, older);
      assert.include(messages[1]?.text, '#2 "Issue 2"');

      const pinnedOlder = thread(older, "01", {
        pinnedAt: DateTime.makeUnsafe("2026-11-04T00:00:00.000Z"),
      });
      setThreads([pinnedNewer, pinnedOlder]);
      yield* check(board(issue(1), issue(2), issue(3)));
      assert.lengthOf(messages, 3);
      assert.equal(messages[2]?.threadId, older);
      assert.include(messages[2]?.text, '#3 "Issue 3"');
    }),
);

it.effect(
  "excludes delegated children, side chats, settled, snoozed, archived, deleted, and superseded threads",
  () =>
    Effect.gen(function* () {
      const successor = ThreadId.make("start-fresh-successor");
      const pinnedAt = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
      const ineligible: ReadonlyArray<OrchestrationV2ThreadShell> = [
        thread(ThreadId.make("subagent"), "01", {
          pinnedAt,
          lineage: {
            rootThreadId: older,
            parentThreadId: older,
            relationshipToParent: "subagent",
          },
        }),
        thread(ThreadId.make("remote-delegated"), "01", {
          pinnedAt,
          delegatedFrom: {
            environmentId: EnvironmentId.make("remote-env"),
            threadId: older,
            title: "Parent",
          },
        }),
        thread(ThreadId.make("side-chat"), "01", {
          pinnedAt,
          lineage: {
            rootThreadId: older,
            parentThreadId: older,
            relationshipToParent: "fork",
            sideChat: true,
          },
        }),
        thread(ThreadId.make("workflow-step"), "01", {
          pinnedAt,
          lineage: {
            rootThreadId: older,
            parentThreadId: null,
            relationshipToParent: null,
            workflowStep: true,
          },
        }),
        thread(ThreadId.make("settled-at"), "01", {
          pinnedAt,
          settledAt: DateTime.makeUnsafe("2026-11-02T00:00:00.000Z"),
        }),
        thread(ThreadId.make("settled-override"), "01", {
          pinnedAt,
          settledOverride: "settled",
        }),
        thread(ThreadId.make("snoozed"), "01", {
          pinnedAt,
          snoozedUntil: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
        }),
        thread(ThreadId.make("archived"), "01", {
          pinnedAt,
          archivedAt: DateTime.makeUnsafe("2026-11-02T00:00:00.000Z"),
        }),
        thread(ThreadId.make("deleted"), "01", {
          pinnedAt,
          deletedAt: DateTime.makeUnsafe("2026-11-02T00:00:00.000Z"),
        }),
        thread(older, "01", {
          pinnedAt,
          successorThreadId: successor,
        }),
      ];
      const { check, messages, setThreads } = yield* setup({ threads: ineligible });
      yield* check(board(issue(1)));
      assert.isEmpty(messages);

      setThreads([...ineligible, thread(successor, "06")]);
      yield* check(board(issue(1)));
      assert.lengthOf(messages, 1);
      assert.equal(messages[0]?.threadId, successor);
      assert.include(messages[0]?.text, '#1 "Issue 1"');
    }),
);

it.effect("treats a thread whose snooze has already expired as eligible", () =>
  Effect.gen(function* () {
    const woken = ThreadId.make("woken");
    const { check, messages } = yield* setup({
      threads: [
        thread(woken, "02", {
          snoozedUntil: DateTime.makeUnsafe("1969-12-31T23:59:59.000Z"),
        }),
      ],
    });
    yield* check(board(issue(1)));
    assert.lengthOf(messages, 1);
    assert.equal(messages[0]?.threadId, woken);
  }),
);

it.effect("re-evaluates immediately in watch on thread.created without any tags", () =>
  Effect.gen(function* () {
    const created = thread(ThreadId.make("fresh-top-level"), "03");
    const { start, checkedSnapshot, setThreads, emitEvent, sent, messages } = yield* setup({
      watchBoard: board(issue(1)),
      threads: [],
    });
    yield* start();
    yield* checkedSnapshot;
    assert.isEmpty(messages);

    setThreads([created]);
    yield* emitEvent({
      id: EventId.make("evt-created"),
      type: "thread.created",
      threadId: created.id,
      occurredAt: created.createdAt,
      payload: appThread(created),
    });
    yield* sent;
    assert.lengthOf(messages, 1);
    assert.equal(messages[0]?.threadId, created.id);
  }),
);

it.effect("re-evaluates immediately in watch on thread.pinned", () =>
  Effect.gen(function* () {
    const busyOlder = thread(older, "01", { activeRunId: RunId.make("busy") });
    const idleNewer = thread(newer, "02");
    const { start, checkedBusy, setThreads, emitEvent, sent, messages } = yield* setup({
      watchBoard: board(issue(1)),
      threads: [busyOlder, idleNewer],
    });
    yield* start();
    yield* checkedBusy;
    assert.isEmpty(messages);

    const pinnedNewer = thread(newer, "02", {
      pinnedAt: DateTime.makeUnsafe("2026-11-03T00:00:00.000Z"),
    });
    setThreads([busyOlder, pinnedNewer]);
    yield* emitEvent({
      id: EventId.make("evt-pinned"),
      type: "thread.pinned",
      threadId: pinnedNewer.id,
      occurredAt: pinnedNewer.updatedAt,
      payload: appThread(pinnedNewer),
    });
    yield* sent;
    assert.lengthOf(messages, 1);
    assert.equal(messages[0]?.threadId, newer);
  }),
);

it.effect("re-evaluates immediately in watch on thread.settled", () =>
  Effect.gen(function* () {
    const busyOlder = thread(older, "01", { activeRunId: RunId.make("busy") });
    const idleNewer = thread(newer, "02");
    const { start, checkedBusy, setThreads, emitEvent, sent, messages } = yield* setup({
      watchBoard: board(issue(1)),
      threads: [busyOlder, idleNewer],
    });
    yield* start();
    yield* checkedBusy;
    assert.isEmpty(messages);

    const settledOlder = thread(older, "01", {
      settledAt: DateTime.makeUnsafe("2026-11-03T00:00:00.000Z"),
      settledOverride: "settled",
    });
    setThreads([settledOlder, idleNewer]);
    yield* emitEvent({
      id: EventId.make("evt-settled"),
      type: "thread.settled",
      threadId: settledOlder.id,
      occurredAt: settledOlder.updatedAt,
      payload: appThread(settledOlder),
    });
    yield* sent;
    assert.lengthOf(messages, 1);
    assert.equal(messages[0]?.threadId, newer);
  }),
);

it.effect("hands off immediately in watch to a Start-fresh successor", () =>
  Effect.gen(function* () {
    const successor = thread(ThreadId.make("successor"), "03");
    const busyOlder = thread(older, "01", { activeRunId: RunId.make("busy") });
    const { start, checkedBusy, setThreads, emitEvent, sent, messages } = yield* setup({
      watchBoard: board(issue(1)),
      threads: [busyOlder],
    });
    yield* start();
    yield* checkedBusy;
    assert.isEmpty(messages);

    const retiredOlder = thread(older, "01", {
      activeRunId: RunId.make("busy"),
      successorThreadId: successor.id,
    });
    setThreads([retiredOlder, successor]);
    yield* emitEvent({
      id: EventId.make("evt-start-fresh"),
      type: "thread.metadata-updated",
      threadId: retiredOlder.id,
      occurredAt: successor.createdAt,
      payload: {
        ...appThread(retiredOlder),
        retirement: { successorThreadId: successor.id, pendingTaskIds: [] },
      },
    });
    yield* sent;
    assert.lengthOf(messages, 1);
    assert.equal(messages[0]?.threadId, successor.id);
  }),
);

it.effect("offers nothing while the server drains and keeps the issues for its release", () =>
  Effect.gen(function* () {
    const drain = yield* ServerDrain.ServerDrain;
    yield* drain.setDraining(true);
    const snapshot = board(issue(1));
    const { check, start, messages, firstBoardAttempt, sent } = yield* setup({
      watchBoard: snapshot,
    });
    yield* start();
    yield* firstBoardAttempt;
    assert.isUndefined(yield* check(snapshot));
    for (let turn = 0; turn < 50; turn += 1) yield* Effect.yieldNow;
    assert.lengthOf(messages, 0);

    yield* drain.setDraining(false);
    yield* sent;
    assert.lengthOf(messages, 1);
    assert.include(messages[0]?.text, '#1 "Issue 1"');
  }).pipe(Effect.provide(ServerDrain.layer)),
);
