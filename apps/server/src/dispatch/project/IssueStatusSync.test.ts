import { assert, it } from "@effect/vitest";
import {
  dispatchTemplates,
  EventId,
  IssueOperationError,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  resolveDispatchWorkflow,
  RunId,
  templateWorkflow,
  ThreadId,
  type DispatchTemplate,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ProjectBoard,
  type ProjectBoardItem,
  type ProjectBoardResult,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as IssueService from "../../issue/IssueService.ts";
import { v2PullRequestThread } from "../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ThreadIssueService from "../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { layerKeyValues } from "../../workflows/stepServices.ts";
import * as IssueStatusSync from "./IssueStatusSync.ts";

const projectId = ProjectId.make("project");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test" };

const pullRequest = (
  title: string,
  overrides: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> = {},
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/app",
  number: 90,
  url: "https://github.com/acme/app/pull/90",
  source: "agent",
  linkedAt: "2026-11-01T00:00:00.000Z",
  snapshot: {
    state: "open",
    title,
    headBranch: "work",
    baseBranch: "main",
    isDraft: false,
    updatedAt: null,
    syncedAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  },
  stack: null,
});

const closingPullRequest = (isDraft = false) => ({
  number: 91,
  url: "https://github.com/acme/app/pull/91",
  title: "Fix it",
  state: "OPEN",
  isDraft,
  checks: null,
});

interface Linked {
  readonly id: string;
  readonly issues: ReadonlyArray<number>;
  /** False for a coordinator. */
  readonly worker?: boolean;
  readonly archived?: boolean;
  readonly running?: boolean;
  readonly shell?: Partial<OrchestrationV2ThreadShell>;
}

const setup = Effect.fn("IssueStatusSync.testSetup")(function* (
  options: {
    readonly template?: DispatchTemplate;
    readonly unmap?: ReadonlyArray<"waiting" | "review" | "active">;
  } = {},
) {
  const template = options.template ?? "dispatch";
  const field = {
    id: "status",
    name: "Status",
    type: "SINGLE_SELECT",
    options: dispatchTemplates[template].statuses.map((name) => ({ id: name, name, color: null })),
  };
  const mapped = templateWorkflow(template, field)!;
  const workflow = {
    ...mapped,
    roles: {
      ...mapped.roles,
      ...Object.fromEntries((options.unmap ?? []).map((role) => [role, null])),
    },
  };
  const world = {
    threads: [] as ReadonlyArray<Linked>,
    cards: new Map<number, { status: string } & Partial<ProjectBoardItem>>(),
    /** Replaces the board read, as a rate limit does. */
    read: undefined as ProjectBoardResult | undefined,
    partial: false,
    failWrites: false,
  };
  const writes: string[] = [];
  const written = yield* Queue.unbounded<string>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  /** One per pull: the service has handled every event before it. */
  const pulls = yield* Queue.unbounded<void>();

  const item = ([number, { status, ...card }]: [
    number,
    { status: string } & Partial<ProjectBoardItem>,
  ]): ProjectBoardItem => ({
    id: String(number),
    kind: "issue",
    title: `Issue ${number}`,
    url: `https://github.com/acme/app/issues/${number}`,
    number,
    state: "open",
    repository: "acme/app",
    author: null,
    labels: [],
    assignees: [],
    milestone: null,
    issueType: null,
    subIssues: null,
    pullRequest: null,
    createdAt: "2026-11-01",
    updatedAt: "2026-11-01",
    fields: [{ fieldId: "status", values: [status] }],
    ...card,
  });
  const board = (): ProjectBoard => ({
    id: "board",
    title: "Board",
    url: "https://github.com/users/acme/projects/1",
    viewer: "acme",
    cost: 1,
    ...(world.partial ? { partial: true } : {}),
    workflow: { ...resolveDispatchWorkflow({ fields: [field] }, workflow), counts: {} },
    fields: [field],
    items: [...world.cards].map(item),
    views: [],
    labels: [],
    assignees: [],
    milestones: [],
    types: [],
  });
  const shell = (linked: Linked): OrchestrationV2ThreadShell => {
    const createdAt = "2026-11-01T00:00:00.000Z";
    return {
      ...v2PullRequestThread({
        id: ThreadId.make(linked.id),
        projectId,
        title: linked.id,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        pullRequests: [],
        latestUserMessageAt: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
      }),
      ...(linked.running ? { status: "running", activityRunStatus: "running" } : {}),
      ...linked.shell,
    };
  };

  const storage = yield* Layer.build(layerKeyValues.pipe(Layer.provide(Sqlite.layerMemory)));
  const dependencies = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getShellSnapshot: (query) =>
        Effect.sync(() => ({
          schemaVersion: 1,
          snapshotSequence: 0,
          threads: world.threads
            .filter(
              ({ id, archived }) => !archived && query?.threadIds?.includes(ThreadId.make(id)),
            )
            .map(shell),
          archivedThreads: [],
        })),
      streamDomainEvents: Stream.fromEffectRepeat(
        Effect.andThen(Queue.offer(pulls, undefined), Queue.take(events)),
      ),
    }),
    Layer.mock(ThreadIssueService.ThreadIssueService)({
      links: ({ includeArchived }) =>
        Effect.sync(() =>
          world.threads
            .filter(({ archived }) => includeArchived || !archived)
            .flatMap(({ id, issues, worker = true, archived = false }) =>
              issues.map((number) => ({
                threadId: ThreadId.make(id),
                projectId,
                host: "github.com",
                scope: "Acme/App",
                key: String(number),
                archived,
                worker,
              })),
            ),
        ),
    }),
    Layer.mock(IssueService.IssueService)({
      projectBoard: () =>
        Effect.sync(() => world.read ?? ({ status: "ready", board: board() } as const)),
      moveProjectIssue: ({ key }, { optionId, fromOptionId }) =>
        Effect.gen(function* () {
          if (world.failWrites)
            return yield* new IssueOperationError({
              operation: "moveProjectIssue",
              detail: "GitHub is unavailable.",
            });
          const card = world.cards.get(Number(key));
          if (!card || (fromOptionId !== undefined && card.status !== fromOptionId)) return false;
          world.cards.set(Number(key), { ...card, status: optionId });
          writes.push(`#${key} ${optionId}`);
          yield* Queue.offer(written, `#${key} ${optionId}`);
          return true;
        }),
    }),
    Layer.succeedContext(storage),
  );
  /** A server process: a second one shares the stored records but no memory. */
  const boot = Layer.build(
    Layer.fresh(IssueStatusSync.layer).pipe(Layer.provide(dependencies)),
  ).pipe(Effect.map(Context.get(IssueStatusSync.IssueStatusSync)));
  const service = yield* boot;
  return {
    world,
    writes,
    written: Queue.take(written),
    sync: service.sync(projectId),
    start: service.start,
    boot,
    status: (number: number) => world.cards.get(number)?.status,
    /** Returns once the service has handled the event. */
    runUpdated: Effect.fnUntraced(function* (id: string) {
      const at = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
      const runId = RunId.make(`${id}:run`);
      yield* Queue.take(pulls);
      yield* Queue.offer(events, {
        id: EventId.make(`${id}:event`),
        type: "run.updated",
        threadId: ThreadId.make(id),
        runId,
        occurredAt: at,
        payload: {
          id: runId,
          threadId: ThreadId.make(id),
          ordinal: 1,
          status: "completed",
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message"),
          rootNodeId: null,
          activeAttemptId: null,
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* Queue.take(pulls);
      yield* Queue.offer(pulls, undefined);
    }),
  };
});

const running: Linked = { id: "worker", issues: [1], running: true };
const stopped: Linked = { id: "worker", issues: [1] };

it.effect("rests a card in Needs you only after 15 idle minutes, driven by thread events", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    t.world.cards.set(1, { status: "Ready" });
    t.world.threads = [stopped];
    yield* t.start();
    yield* t.sync;
    assert.isEmpty(t.writes);

    t.world.threads = [running];
    yield* t.runUpdated("worker");
    yield* TestClock.adjust("2 seconds");
    assert.equal(yield* t.written, "#1 In progress");

    t.world.threads = [stopped];
    yield* t.runUpdated("worker");
    yield* TestClock.adjust("2 seconds");
    yield* t.sync;
    yield* TestClock.adjust("14 minutes");
    yield* t.sync;
    assert.deepEqual(t.writes, ["#1 In progress"]);
    yield* TestClock.adjust("1 minute");
    assert.equal(yield* t.written, "#1 Needs you");
  }),
);

it.effect("writes nothing when another worker starts within the grace period", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    t.world.cards.set(1, { status: "Backlog" });
    t.world.threads = [running];
    yield* t.sync;
    t.world.threads = [stopped];
    yield* t.sync;
    yield* TestClock.adjust("14 minutes");
    t.world.threads = [stopped, { ...running, id: "second" }];
    yield* t.sync;
    yield* TestClock.adjust("14 minutes");
    t.world.threads = [stopped, { ...stopped, id: "second" }];
    yield* t.sync;
    yield* TestClock.adjust("14 minutes");
    yield* t.sync;
    assert.deepEqual(t.writes, ["#1 In progress"]);
  }),
);

it.effect.each([
  { name: "the status it came from", from: "Backlog", unmap: ["waiting"], to: "Backlog" },
  { name: "Backlog when it came from Ready", from: "Ready", unmap: ["waiting"], to: "Backlog" },
  { name: "intake on a board without Backlog", template: "bugs", from: "Triaged", to: "Triaged" },
  {
    name: "nowhere when intake is shared with Ready",
    template: "simple",
    from: "Todo",
    to: undefined,
  },
] as const)("without a waiting status, rests a card in $name", (scenario) =>
  Effect.gen(function* () {
    const options = { unmap: [], ...scenario };
    const t = yield* setup(options);
    const review = "template" in scenario && scenario.template === "bugs";
    t.world.cards.set(1, {
      status: scenario.from,
      ...(review ? { pullRequest: closingPullRequest() } : {}),
    });
    t.world.threads = [running];
    yield* t.sync;
    const working = review ? "Fixed" : "In progress";
    assert.equal(t.status(1), working);
    t.world.cards.set(1, { status: working });
    t.world.threads = [stopped];
    yield* t.sync;
    yield* TestClock.adjust("15 minutes");
    yield* t.sync;
    assert.equal(t.status(1), scenario.to ?? working);
  }),
);

it.effect("keeps no issue active for a running coordinator linked to several", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    t.world.cards.set(1, { status: "In progress" }).set(2, { status: "In progress" });
    t.world.cards.set(3, { status: "In progress" });
    t.world.threads = [
      { id: "coordinator", issues: [1, 2, 3], worker: false, running: true },
      stopped,
      { id: "other", issues: [2], archived: true },
    ];
    yield* t.sync;
    yield* TestClock.adjust("15 minutes");
    yield* t.sync;
    // Issue 3 never had a worker, so its card is a person's.
    assert.deepEqual(t.writes.toSorted(), ["#1 Needs you", "#2 Needs you"]);
  }),
);

it.effect.each([
  { name: "a closing pull request", card: { pullRequest: closingPullRequest() }, to: "In review" },
  { name: "a closing draft", card: { linkedPullRequests: [closingPullRequest(true)] } },
  { name: "a title naming the issue", pr: pullRequest("Fix the board (#1)"), to: "In review" },
  { name: "a title naming issue 12", pr: pullRequest("Fix the board (#12)") },
  { name: "a title naming another repository", pr: pullRequest("Port acme/lib#1") },
  { name: "a draft naming the issue", pr: pullRequest("#1", { isDraft: true }) },
  { name: "a merged pull request", pr: pullRequest("#1", { state: "merged" }) },
  { name: "an archived thread's open snapshot", pr: pullRequest("#1"), archived: true },
])("while a worker runs, $name decides review", ({ card, pr, archived, to }) =>
  Effect.gen(function* () {
    const t = yield* setup();
    t.world.cards.set(1, { status: "In progress", ...card });
    t.world.threads = [
      running,
      ...(pr
        ? [{ id: "pr", issues: [1], archived: archived ?? false, shell: { pullRequests: [pr] } }]
        : []),
    ];
    yield* t.sync;
    assert.deepEqual(t.writes, to ? [`#1 ${to}`] : []);
  }),
);

it.effect("shows review as active where no review status is mapped", () =>
  Effect.gen(function* () {
    const t = yield* setup({ template: "simple" });
    t.world.cards.set(1, { status: "Todo", pullRequest: closingPullRequest() });
    t.world.threads = [stopped];
    yield* t.sync;
    assert.equal(t.status(1), "In progress");
  }),
);

it.effect.each([
  { delegatedRole: "review", card: { pullRequest: closingPullRequest() } },
  { delegatedRole: "review", card: {} },
  { delegatedRole: "scientific_review", card: {} },
] as const)(
  "leaves an In review card there when a reviewer is delegated, with %j",
  ({ delegatedRole, card }) =>
    Effect.gen(function* () {
      const t = yield* setup();
      t.world.cards.set(1, { status: "In review", ...card });
      t.world.threads = [{ ...running, shell: { delegatedRole } }];
      yield* t.sync;
      assert.isEmpty(t.writes);
      // Dragging the card while only a reviewer runs must not pull it back to In progress.
      for (const dragged of ["Backlog", "Needs you"] as const) {
        t.world.cards.set(1, { status: dragged, ...card });
        yield* t.sync;
        assert.equal(t.status(1), dragged);
      }
      assert.isEmpty(t.writes);
      // An implementer does take an issue without a pull request out of review.
      t.world.cards.set(1, { status: "In review", ...card });
      t.world.threads = [running];
      yield* t.sync;
      assert.deepEqual(t.writes, "pullRequest" in card ? [] : ["#1 In progress"]);
    }),
);

it.effect("leaves a dragged card alone until the work changes", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    t.world.cards.set(1, { status: "Ready" });
    t.world.threads = [running];
    yield* t.sync;
    t.world.cards.set(1, { status: "Backlog" });
    yield* t.sync;
    t.world.threads = [stopped];
    yield* t.sync;
    yield* TestClock.adjust("15 minutes");
    yield* t.sync;
    assert.equal(t.status(1), "Backlog");
    t.world.cards.set(1, { status: "In progress" });
    yield* TestClock.adjust("1 hour");
    yield* t.sync;
    assert.equal(t.status(1), "In progress");
    assert.deepEqual(t.writes, ["#1 In progress"]);
    t.world.cards.set(1, { status: "Backlog" });
    t.world.threads = [running];
    yield* t.sync;
    assert.deepEqual(t.writes, ["#1 In progress", "#1 In progress"]);
  }),
);

it.effect("after a restart, rests only workers that stay stopped through the grace period", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    t.world.cards.set(1, { status: "Ready" }).set(2, { status: "Ready" });
    t.world.threads = [running, { id: "resumes", issues: [2], running: true }];
    yield* t.sync;

    t.world.threads = [
      { ...stopped, archived: true },
      { id: "resumes", issues: [2] },
    ];
    yield* TestClock.adjust("1 hour");
    const restarted = yield* t.boot;
    yield* restarted.start();
    yield* restarted.sync(projectId);
    assert.lengthOf(t.writes, 2);
    yield* TestClock.adjust("1 minute");
    t.world.threads = [{ id: "resumes", issues: [2], running: true }];
    yield* TestClock.adjust("14 minutes");
    yield* restarted.sync(projectId);
    assert.equal(t.status(1), "Needs you");
    assert.equal(t.status(2), "In progress");
  }),
);

it.effect("moves a closed issue to Done, but not out of a status outside the workflow", () =>
  Effect.gen(function* () {
    const t = yield* setup({ template: "linear" });
    const closed = { state: "closed", closeReason: "completed" } as const;
    t.world.cards.set(1, { status: "In progress", ...closed });
    t.world.cards.set(2, { status: "Canceled", state: "closed", closeReason: "not-planned" });
    t.world.threads = [{ ...running, issues: [1, 2] }];
    yield* t.sync;
    assert.deepEqual(t.writes, ["#1 Done"]);
  }),
);

it.effect("retries after a rate limit or a failed write, and reports a missing board", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    t.world.cards.set(1, { status: "Ready" });
    t.world.threads = [running];
    t.world.read = { status: "rate-limited", detail: "Slow down." };
    yield* t.start();
    assert.isTrue(yield* t.sync);
    t.world.read = undefined;
    t.world.failWrites = true;
    assert.isTrue(yield* t.sync);
    assert.isEmpty(t.writes);
    t.world.failWrites = false;
    yield* TestClock.adjust("5 minutes");
    assert.equal(yield* t.written, "#1 In progress");
    t.world.read = { status: "missing", canCreate: true };
    assert.isFalse(yield* t.sync);
  }),
);

it.effect("starts work on a partial board but never ends it there", () =>
  Effect.gen(function* () {
    const t = yield* setup();
    t.world.partial = true;
    t.world.cards.set(1, { status: "Ready" });
    t.world.threads = [running];
    yield* t.sync;
    t.world.cards.set(1, { status: "In progress", pullRequest: closingPullRequest() });
    yield* t.sync;
    t.world.cards.set(1, { status: "In review" });
    yield* t.sync;
    t.world.threads = [stopped];
    yield* t.sync;
    yield* TestClock.adjust("15 minutes");
    yield* t.sync;
    assert.deepEqual(t.writes, ["#1 In progress", "#1 In review"]);
  }),
);

it.effect("leaves cards alone where the active status is unmapped", () =>
  Effect.gen(function* () {
    const t = yield* setup({ unmap: ["active", "review"] });
    t.world.cards.set(1, { status: "Ready" });
    t.world.threads = [running];
    yield* t.sync;
    t.world.cards.set(1, { status: "Ready", pullRequest: closingPullRequest() });
    yield* t.sync;
    assert.isEmpty(t.writes);
  }),
);

it.effect.each([
  { name: "queued", shell: { status: "queued" }, live: true },
  { name: "waiting on the user", shell: { activityRunStatus: "waiting" }, live: true },
  {
    name: "waiting on a subagent",
    shell: {
      pendingBackgroundTasks: [{ taskId: "child", kind: "subagent" }],
    },
    live: true,
  },
  {
    name: "watching only its pull request",
    shell: {
      pendingBackgroundTasks: [{ taskId: "pull-request-watch:1", kind: "background_task" }],
    },
    live: false,
  },
  {
    name: "resuming after a usage limit",
    shell: {
      status: "failed",
      latestRunId: RunId.make("limited"),
      limitRecovery: {
        runId: RunId.make("limited"),
        resetAt: "2026-11-01T05:00:00.000Z",
        autoResume: true,
      },
    },
    live: true,
  },
  { name: "failed", shell: { status: "failed" }, live: false },
] satisfies ReadonlyArray<{
  name: string;
  shell: Partial<OrchestrationV2ThreadShell>;
  live: boolean;
}>)("a worker that is $name is live: $live", ({ shell, live }) =>
  Effect.gen(function* () {
    const t = yield* setup();
    t.world.cards.set(1, { status: "Ready" });
    t.world.threads = [{ ...stopped, shell }];
    yield* t.sync;
    assert.equal(t.status(1), live ? "In progress" : "Ready");
  }),
);
