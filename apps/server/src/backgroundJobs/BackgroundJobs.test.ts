// @effect-diagnostics nodeBuiltinImport:off -- the fake runner writes job files as a unit would.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderTurnStartServiceTestkit from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ServerDrain from "../orchestration-v2/ServerDrain.ts";
import { threadHoldsDrain } from "../orchestration-v2/ServerDrainMonitor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as BackgroundJobs from "./BackgroundJobs.ts";
import * as JobRunner from "./JobRunner.ts";

const driver = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const projectId = ProjectId.make("project:jobs");
const UNIT_PREFIX = "t3code-job-test-";

type UnitState =
  Effect.Success<ReturnType<JobRunner.JobRunner["Service"]["inspect"]>> extends ReadonlyMap<
    string,
    infer State
  >
    ? State
    : never;

/** Units as systemd would report them. A unit nobody lists is `not-found`. */
class FakeSystemd extends Context.Service<
  FakeSystemd,
  {
    available: boolean;
    readonly units: Map<string, UnitState>;
    /** Every unit that was named in a stop or an inspect. */
    readonly touched: Set<string>;
    readonly stopped: Array<string>;
    beforeInspectReply: Effect.Effect<void>;
    beforeSpawn: Effect.Effect<void>;
    onStop: (unit: string) => void;
    failing: ReadonlySet<"spawn" | "inspect" | "stop">;
  }
>()("t3/backgroundJobs/BackgroundJobs.test/FakeSystemd") {}

const layerFakeSystemd = Layer.sync(FakeSystemd, () => ({
  available: true,
  units: new Map<string, UnitState>(),
  touched: new Set<string>(),
  stopped: [] as Array<string>,
  beforeInspectReply: Effect.void,
  beforeSpawn: Effect.void,
  onStop: () => {},
  failing: new Set<"spawn" | "inspect" | "stop">(),
}));

const layerJobRunner = Layer.effect(
  JobRunner.JobRunner,
  Effect.gen(function* () {
    const systemd = yield* FakeSystemd;
    const failWhen = (operation: "spawn" | "inspect" | "stop", units: ReadonlyArray<string>) =>
      Effect.suspend(() =>
        systemd.failing.has(operation)
          ? Effect.fail(new JobRunner.JobRunnerError({ operation, units }))
          : Effect.void,
      );
    return JobRunner.JobRunner.of({
      available: Effect.sync(() => systemd.available),
      unitFor: (jobId) => `${UNIT_PREFIX}${jobId}.service`,
      ownsUnit: (unit) => unit.startsWith(UNIT_PREFIX),
      spawn: ({ unit, jobDir }) =>
        Effect.gen(function* () {
          NodeFS.mkdirSync(jobDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(jobDir, "output.log"), "");
          yield* failWhen("spawn", [unit]);
          yield* systemd.beforeSpawn;
          systemd.units.set(unit, { state: "active", result: "success" });
        }),
      inspect: (units) =>
        Effect.gen(function* () {
          units.forEach((unit) => systemd.touched.add(unit));
          yield* failWhen("inspect", units);
          const states = new Map(
            units.map((unit) => [
              unit,
              systemd.units.get(unit) ?? { state: "not-found" as const, result: "success" },
            ]),
          );
          yield* systemd.beforeInspectReply;
          return states;
        }),
      stop: (unit) =>
        Effect.gen(function* () {
          systemd.touched.add(unit);
          yield* failWhen("stop", [unit]);
          systemd.stopped.push(unit);
          systemd.onStop(unit);
          systemd.units.delete(unit);
        }),
      release: () => Effect.void,
    });
  }),
);

const layerPlatformTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-background-jobs-" });
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  // Turns start in the projection only, so no session opens.
  orchestrationAdapter: {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("unused openSession"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const noEnrichment = {
  repositoryIdentity: null,
  faviconPath: null,
  repositoryIdentityResolved: false,
};

const layerJobs = BackgroundJobs.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerJobRunner,
      RuntimeLayer.layerThreadManagementProvided,
      ProjectionStore.layer,
      ProjectStore.layer,
    ),
  ),
);

// As in production, archive and delete reach the jobs through the effect worker's cleanup.
const layerTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProjectionStore.layer,
  layerJobs,
).pipe(
  Layer.provide(
    ResourceCleanupService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerJobs,
          Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
          Layer.mock(PreviewManager.PreviewManager)({ close: () => Effect.void }),
          Layer.mock(DeviceService.DeviceService)({ sessionsForThread: () => Effect.succeed([]) }),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            deleteForThread: () => Effect.void,
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
  Layer.provide(Scheduler.layer.pipe(Layer.provide(ServerDrain.layer))),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      peek: () => Effect.succeed(noEnrichment),
      getAvailable: () => Effect.succeed(noEnrichment),
      readRepositoryIdentity: () => Effect.succeed(null),
      refreshRepositoryIdentity: () => Effect.void,
      request: () => Effect.void,
      invalidate: () => Effect.void,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(Layer.merge(SqlitePersistence.layerMemory, layerFakeSystemd)),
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
  Layer.provideMerge(layerServerConfig),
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
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sink = yield* EventSink.EventSinkV2;
  const jobs = yield* BackgroundJobs.BackgroundJobs;
  const systemd = yield* FakeSystemd;
  const sql = yield* SqlClient.SqlClient;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  yield* (yield* ProjectService.ProjectService).create({
    commandId: CommandId.make("project:create"),
    projectId,
    title: "Jobs",
    workspaceRoot: process.cwd(),
  });

  const create = Effect.fnUntraced(function* (name: string) {
    const threadId = ThreadId.make(`thread:${name}`);
    yield* threads.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${name}:create`),
      threadId,
      projectId,
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    return threadId;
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
  const startTurn = Effect.fnUntraced(function* (threadId: ThreadId) {
    yield* threads.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}:turn`),
      threadId,
      messageId: MessageId.make(`${threadId}:turn`),
      text: "Run the solver",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    const run = (yield* threads.getThreadProjection(threadId)).runs[0]!;
    yield* setStatus(run, "running");
    return run;
  });
  const jobDir = (jobId: string) => NodePath.join(stateDir, "jobs", jobId);
  const unitOf = (jobId: string) => `${UNIT_PREFIX}${jobId}.service`;
  /** The job's script ended: its exit code is on disk and systemd unloaded the unit. */
  const exits = (jobId: string, code: number, log = "") =>
    Effect.sync(() => {
      NodeFS.appendFileSync(NodePath.join(jobDir(jobId), "output.log"), log);
      NodeFS.writeFileSync(NodePath.join(jobDir(jobId), "exit"), `${code}\n`);
      systemd.units.delete(unitOf(jobId));
    });
  const row = (jobId: string) =>
    sql<{
      readonly thread_id: string;
      readonly status: string;
      readonly exit_code: number | null;
      readonly reason: string | null;
      readonly wake: string;
    }>`SELECT thread_id, status, exit_code, reason, wake FROM background_jobs
      WHERE job_id = ${jobId}`.pipe(Effect.map(([found]) => found));
  const wakes = (threadId: ThreadId) =>
    threads
      .getThreadProjection(threadId)
      .pipe(
        Effect.map(({ messages }) =>
          messages.filter((message) => message.notification !== undefined),
        ),
      );
  const archive = (threadId: ThreadId) =>
    threads
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`${threadId}:archive`),
        threadId,
      })
      .pipe(Effect.andThen(worker.drain()));
  return {
    threads,
    jobs,
    systemd,
    sql,
    worker,
    create,
    startTurn,
    setStatus,
    jobDir,
    unitOf,
    exits,
    row,
    wakes,
    archive,
  };
});

const messageIdOf = (jobId: string) => MessageId.make(`message:background-job:${jobId}`);

// Reconcile reads every job in the database, so each test gets its own.
describe("BackgroundJobs wakes", () => {
  it.effect("wakes the thread once, also when storing the delivery fails", () =>
    Effect.gen(function* () {
      const { jobs, sql, create, exits, row, wakes } = yield* harness;
      const threadId = yield* create("once");
      const { jobId, logPath } = yield* jobs.start({
        threadId,
        command: "./solve.sh",
        label: "solver",
      });
      yield* jobs.reconcile;
      assert.lengthOf(yield* wakes(threadId), 0);
      yield* exits(jobId, 1, "step 1\nno convergence\n");
      yield* sql`CREATE TRIGGER fail_delivered BEFORE UPDATE ON background_jobs
        WHEN NEW.wake = 'delivered' BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
      yield* jobs.reconcile;
      assert.equal((yield* row(jobId))?.wake, "pending");
      yield* sql`DROP TRIGGER fail_delivered`;
      // As after a dispatch that was stored but whose reply failed: the retry has a new command id.
      yield* sql`UPDATE background_jobs SET wake_attempts = wake_attempts + 1`;
      yield* jobs.reconcile;
      yield* jobs.reconcile;

      const sent = yield* wakes(threadId);
      expect(sent.map((message) => message.id)).toEqual([messageIdOf(jobId)]);
      assert.lengthOf(
        yield* sql`SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}`,
        1,
      );
      expect(sent[0]?.notification).toMatchObject({
        source: { kind: "command" },
        outcome: "failed",
      });
      const text = sent[0]?.text ?? "";
      expect(text).toContain('"solver"');
      expect(text).toContain("exited with code 1");
      expect(text).toContain(logPath);
      expect(text).toContain("Last lines:\nstep 1\nno convergence");
      expect(yield* row(jobId)).toMatchObject({
        status: "exited",
        exit_code: 1,
        wake: "delivered",
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reports a job that ended while the server was down", () =>
    Effect.gen(function* () {
      const { jobs, create, exits, row, wakes } = yield* harness;
      const threadId = yield* create("restart");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      yield* exits(jobId, 7, "finished alone\n");
      // The next server starts with the database, the job directory and nothing in memory.
      const restarted = yield* Layer.fresh(BackgroundJobs.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            layerJobRunner,
            Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
            ProjectionStore.layer,
            ProjectStore.layer,
          ),
        ),
        Layer.provide(layerPlatformTest),
        Layer.build,
        Effect.map((context) => Context.get(context, BackgroundJobs.BackgroundJobs)),
      );
      yield* restarted.reconcile;
      yield* restarted.reconcile;
      const sent = yield* wakes(threadId);
      assert.lengthOf(sent, 1);
      expect(sent[0]?.text).toContain("exited with code 7");
      expect(sent[0]?.text).toContain("finished alone");
      expect(yield* row(jobId)).toMatchObject({ status: "exited", exit_code: 7 });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("queues the wake behind a running turn and starts it once that turn ends", () =>
    Effect.gen(function* () {
      const { threads, jobs, create, startTurn, setStatus, exits } = yield* harness;
      const threadId = yield* create("mid-turn");
      const turn = yield* startTurn(threadId);
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      yield* exits(jobId, 0);
      yield* jobs.reconcile;
      const wakeRun = (yield* threads.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === messageIdOf(jobId),
      );
      assert.equal(wakeRun?.status, "queued");
      const started = yield* threads.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === wakeRun?.id &&
            event.payload.status === "starting",
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* setStatus(turn, "completed");
      yield* Fiber.join(started);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("caps a wake at 6 KB however large the log is, and stores no log text", () =>
    Effect.gen(function* () {
      const { jobs, sql, create, exits, wakes } = yield* harness;
      const threadId = yield* create("big-log");
      const { jobId } = yield* jobs.start({
        threadId,
        command: `./solve.sh ${"--flag ".repeat(2_000)}`,
      });
      const line = (index: number) => `${String(index).padStart(8, "0")} ${"é".repeat(120)}`;
      const lines = Array.from({ length: 1_000 }, (_, index) => line(index)).join("\n");
      yield* exits(jobId, 0, `${"x".repeat(50 * 1024 * 1024)}\n${lines}\n`);
      yield* jobs.reconcile;
      const text = (yield* wakes(threadId))[0]?.text ?? "";
      assert.isAtMost(Buffer.byteLength(text), 6 * 1024);
      const tail = text.split("Last lines:\n")[1]?.split("\n") ?? [];
      assert.isAbove(tail.length, 5);
      expect(tail).toEqual(
        Array.from({ length: tail.length }, (_, index) => line(1_000 - tail.length + index)),
      );
      const [stored] = yield* sql`SELECT * FROM background_jobs WHERE job_id = ${jobId}`;
      expect(JSON.stringify(stored)).not.toContain("éé");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shows the latest states of a progress bar that only writes carriage returns", () =>
    Effect.gen(function* () {
      const { jobs, create, exits } = yield* harness;
      const threadId = yield* create("progress");
      const { jobId } = yield* jobs.start({ threadId, command: "./train.sh" });
      yield* exits(
        jobId,
        0,
        Array.from({ length: 5_000 }, (_, index) => `epoch ${index}`).join("\r"),
      );
      const [job] = yield* jobs.status({ threadId, jobId, tailLines: 2 });
      assert.equal(job?.tail, "epoch 4998\nepoch 4999");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("holds wakes during a drain without holding the drain, and sends them on release", () =>
    Effect.gen(function* () {
      const { threads, jobs, create, exits, wakes } = yield* harness;
      const drain = yield* ServerDrain.ServerDrain;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* create("drain");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      const shell = yield* projections.getThreadShell(threadId);
      const { turnItems } = yield* threads.getThreadProjection(threadId);
      assert.isFalse(threadHoldsDrain(shell!, turnItems));

      yield* drain.setDraining(true);
      yield* exits(jobId, 0);
      yield* TestClock.adjust("30 seconds");
      assert.lengthOf(yield* wakes(threadId), 0);
      const sent = yield* threads.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "message.updated" && event.payload.id === messageIdOf(jobId),
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* drain.setDraining(false);
      yield* Fiber.join(sent);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("retries a wake its thread refuses, then gives up after 20 attempts", () =>
    Effect.gen(function* () {
      const { jobs, sql, create, exits, row, wakes } = yield* harness;
      const threadId = yield* create("refused");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      yield* exits(jobId, 0);
      yield* sql`CREATE TRIGGER refuse BEFORE INSERT ON orchestration_v2_projection_messages
        BEGIN SELECT RAISE(ABORT, 'refused'); END`;
      yield* Effect.repeat(jobs.reconcile, { times: 18 });
      assert.equal((yield* row(jobId))?.wake, "pending");
      yield* jobs.reconcile;
      assert.equal((yield* row(jobId))?.wake, "undeliverable");
      yield* sql`DROP TRIGGER refuse`;
      yield* jobs.reconcile;
      assert.lengthOf(yield* wakes(threadId), 0);
      assert.equal((yield* jobs.status({ threadId, jobId }))[0]?.exitCode, 0);
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("BackgroundJobs reconcile", () => {
  it.effect.each([
    { name: "exit 0", code: 0, unit: undefined, status: "exited", reason: null },
    {
      name: "an exit after an out-of-memory kill",
      code: 137,
      unit: { state: "ended" as const, result: "oom-kill" },
      status: "exited",
      reason: "oom-kill",
    },
    {
      name: "an out-of-memory kill of the whole unit",
      unit: { state: "ended" as const, result: "oom-kill" },
      status: "lost",
      reason: "oom-kill",
    },
    {
      name: "the time limit",
      unit: { state: "ended" as const, result: "timeout" },
      status: "lost",
      reason: "timeout",
    },
    {
      name: "a signal",
      unit: { state: "ended" as const, result: "signal" },
      status: "lost",
      reason: "signal",
    },
    { name: "a unit that is gone", unit: undefined, status: "lost", reason: "unit-gone" },
    {
      name: "a start that a crash cut short",
      from: "starting" as const,
      unit: undefined,
      status: "lost",
      reason: "never-started",
    },
    {
      name: "a start whose unit runs",
      from: "starting" as const,
      unit: { state: "active" as const, result: "success" },
      status: "running",
      reason: null,
    },
  ])("records $name", ({ name: _name, code, from = "running", unit, status, reason }) =>
    Effect.gen(function* () {
      const { jobs, sql, systemd, create, unitOf, exits, row } = yield* harness;
      const threadId = yield* create("classify");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      yield* sql`UPDATE background_jobs SET status = ${from}`;
      if (code !== undefined) yield* exits(jobId, code);
      if (unit === undefined) systemd.units.delete(unitOf(jobId));
      else systemd.units.set(unitOf(jobId), unit);
      yield* TestClock.adjust("61 seconds");
      yield* jobs.reconcile;
      expect(yield* row(jobId)).toMatchObject({ status, reason, exit_code: code ?? null });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("leaves a start in progress alone for its first minute", () =>
    Effect.gen(function* () {
      const { jobs, sql, systemd, create, unitOf, row } = yield* harness;
      const threadId = yield* create("young");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      yield* sql`UPDATE background_jobs SET status = 'starting'`;
      systemd.units.delete(unitOf(jobId));
      yield* TestClock.adjust("30 seconds");
      yield* jobs.reconcile;
      assert.equal((yield* row(jobId))?.status, "starting");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a job's status while systemd does not answer", () =>
    Effect.gen(function* () {
      const { jobs, systemd, create, unitOf, row } = yield* harness;
      const threadId = yield* create("silent");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      systemd.units.delete(unitOf(jobId));
      systemd.failing = new Set(["inspect"]);
      yield* jobs.reconcile;
      assert.equal((yield* row(jobId))?.status, "running");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reports the exit of a job that ends while systemd is being asked", () =>
    Effect.gen(function* () {
      const { jobs, systemd, create, unitOf, exits, row } = yield* harness;
      const threadId = yield* create("sidecar-race");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      systemd.units.delete(unitOf(jobId));
      systemd.beforeInspectReply = exits(jobId, 0);
      yield* jobs.reconcile;
      expect(yield* row(jobId)).toMatchObject({ status: "exited", exit_code: 0, reason: null });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("never touches units or reports jobs that a copied database brought along", () =>
    Effect.gen(function* () {
      const { jobs, sql, systemd, create, jobDir, row, wakes } = yield* harness;
      const threadId = yield* create("copied");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      yield* sql`UPDATE background_jobs SET unit = 't3code-job-other-1.service'`;
      NodeFS.writeFileSync(NodePath.join(jobDir(jobId), "exit"), "0\n");
      systemd.touched.clear();
      yield* jobs.reconcile;
      expect(yield* row(jobId)).toMatchObject({ status: "lost", wake: "none" });
      assert.lengthOf(yield* wakes(threadId), 0);
      assert.equal(systemd.touched.size, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("removes a finished job and its files after a week", () =>
    Effect.gen(function* () {
      const { jobs, create, exits, jobDir, row } = yield* harness;
      const threadId = yield* create("prune");
      const old = yield* jobs.start({ threadId, command: "./solve.sh" });
      const live = yield* jobs.start({ threadId, command: "./watch.sh" });
      yield* exits(old.jobId, 0);
      const ended = DateTime.toDateUtc(yield* DateTime.now);
      NodeFS.utimesSync(NodePath.join(jobDir(old.jobId), "exit"), ended, ended);
      yield* jobs.reconcile;
      yield* TestClock.adjust("6 days");
      yield* jobs.reconcile;
      assert.isTrue(NodeFS.existsSync(jobDir(old.jobId)));
      yield* TestClock.adjust("2 days");
      yield* jobs.reconcile;
      assert.isFalse(NodeFS.existsSync(jobDir(old.jobId)));
      assert.isUndefined(yield* row(old.jobId));
      assert.equal((yield* row(live.jobId))?.status, "running");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("BackgroundJobs start and stop", () => {
  it.effect("refuses to start without a systemd user session, and stores nothing", () =>
    Effect.gen(function* () {
      const { jobs, sql, systemd, create } = yield* harness;
      const threadId = yield* create("unavailable");
      systemd.available = false;
      const error = yield* Effect.flip(jobs.start({ threadId, command: "./solve.sh" }));
      assert.equal(error._tag, "BackgroundJobsUnavailableError");
      assert.lengthOf(yield* sql`SELECT 1 FROM background_jobs`, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a directory that does not exist", () =>
    Effect.gen(function* () {
      const { jobs, sql, create } = yield* harness;
      const threadId = yield* create("cwd");
      const error = yield* Effect.flip(
        jobs.start({ threadId, command: "./solve.sh", cwd: "/does/not/exist" }),
      );
      assert.equal(error._tag, "BackgroundJobCwdError");
      assert.lengthOf(yield* sql`SELECT 1 FROM background_jobs`, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drops a job systemd refused, but keeps one it may have started", () =>
    Effect.gen(function* () {
      const { jobs, sql, systemd, create, row } = yield* harness;
      const threadId = yield* create("spawn");
      systemd.failing = new Set(["spawn"]);
      const error = yield* Effect.flip(jobs.start({ threadId, command: "./solve.sh" }));
      assert.equal(error._tag, "BackgroundJobStartError");
      assert.lengthOf(yield* sql`SELECT 1 FROM background_jobs`, 0);

      // The reply is lost, and systemd does not answer the follow-up question either.
      systemd.failing = new Set(["spawn", "inspect"]);
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      assert.equal((yield* row(jobId))?.status, "starting");
      systemd.failing = new Set();
      systemd.units.set(`${UNIT_PREFIX}${jobId}.service`, { state: "active", result: "success" });
      yield* TestClock.adjust("61 seconds");
      yield* jobs.reconcile;
      assert.equal((yield* row(jobId))?.status, "running");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ends a job whose thread is archived while systemd is still starting it", () =>
    Effect.gen(function* () {
      const { jobs, systemd, create, archive } = yield* harness;
      const threadId = yield* create("start-race");
      const spawning = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      systemd.beforeSpawn = Deferred.succeed(spawning, undefined).pipe(
        Effect.andThen(Deferred.await(reply)),
      );
      const start = yield* jobs.start({ threadId, command: "./solve.sh" }).pipe(Effect.forkScoped);
      yield* Deferred.await(spawning);
      yield* archive(threadId);
      yield* Deferred.succeed(reply, undefined);
      yield* Fiber.join(start);
      yield* jobs.reconcile;
      assert.equal(systemd.units.size, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops a job without waking the thread that asked", () =>
    Effect.gen(function* () {
      const { jobs, systemd, create, unitOf, wakes } = yield* harness;
      const threadId = yield* create("stop");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      const stopped = yield* jobs.stop({ threadId, jobId });
      assert.equal(stopped.status, "stopped");
      expect(systemd.stopped).toEqual([unitOf(jobId)]);
      yield* jobs.reconcile;
      assert.lengthOf(yield* wakes(threadId), 0);
      // A second Stop answers with the same result.
      assert.equal((yield* jobs.stop({ threadId, jobId })).status, "stopped");
      assert.lengthOf(systemd.stopped, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps the exit code of a job that handles the Stop", () =>
    Effect.gen(function* () {
      const { jobs, systemd, create, jobDir, wakes } = yield* harness;
      const threadId = yield* create("graceful");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      systemd.onStop = () => NodeFS.writeFileSync(NodePath.join(jobDir(jobId), "exit"), "0\n");
      expect(yield* jobs.stop({ threadId, jobId })).toMatchObject({
        status: "exited",
        exitCode: 0,
      });
      yield* jobs.reconcile;
      assert.lengthOf(yield* wakes(threadId), 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finishes a Stop that systemd did not answer, without a wake", () =>
    Effect.gen(function* () {
      const { jobs, systemd, create, row, wakes } = yield* harness;
      const threadId = yield* create("stop-retry");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      systemd.failing = new Set(["stop"]);
      assert.equal((yield* jobs.stop({ threadId, jobId })).status, "stopping");
      systemd.failing = new Set();
      yield* jobs.reconcile;
      yield* jobs.reconcile;
      expect(yield* row(jobId)).toMatchObject({ status: "stopped", wake: "none" });
      assert.lengthOf(yield* wakes(threadId), 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not let a reconcile that started earlier undo a Stop", () =>
    Effect.gen(function* () {
      const { jobs, systemd, create, row, wakes } = yield* harness;
      const threadId = yield* create("stop-race");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      const asked = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      systemd.beforeInspectReply = Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(Deferred.await(reply)),
      );
      systemd.units.clear();
      const reconcile = yield* jobs.reconcile.pipe(Effect.forkScoped);
      yield* Deferred.await(asked);
      systemd.beforeInspectReply = Effect.void;
      yield* jobs.stop({ threadId, jobId });
      yield* Deferred.succeed(reply, undefined);
      yield* Fiber.join(reconcile);
      yield* jobs.reconcile;
      expect(yield* row(jobId)).toMatchObject({ status: "stopped", wake: "none" });
      assert.lengthOf(yield* wakes(threadId), 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shows and stops only the asking thread's jobs", () =>
    Effect.gen(function* () {
      const { jobs, systemd, create, unitOf } = yield* harness;
      const owner = yield* create("owner");
      const other = yield* create("other");
      const { jobId } = yield* jobs.start({ threadId: owner, command: "./solve.sh" });
      for (const refused of [
        jobs.status({ threadId: other, jobId }).pipe(Effect.asVoid),
        jobs.stop({ threadId: other, jobId }).pipe(Effect.asVoid),
        jobs.stop({ threadId: owner, jobId: "sshd" }).pipe(Effect.asVoid),
      ]) {
        assert.equal((yield* Effect.flip(refused))._tag, "BackgroundJobNotFoundError");
      }
      assert.lengthOf(yield* jobs.status({ threadId: other }), 0);
      expect((yield* jobs.status({ threadId: owner })).map((job) => job.jobId)).toEqual([jobId]);
      yield* jobs.reconcile;
      assert.lengthOf(systemd.stopped, 0);
      expect([...systemd.touched]).toEqual([unitOf(jobId)]);
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("BackgroundJobs and their thread", () => {
  it.effect("archive stops the thread's jobs without a wake", () =>
    Effect.gen(function* () {
      const { jobs, systemd, create, unitOf, exits, archive, row, wakes } = yield* harness;
      const threadId = yield* create("archive");
      const bystander = yield* create("archive-bystander");
      const running = yield* jobs.start({ threadId, command: "./solve.sh" });
      const ended = yield* jobs.start({ threadId, command: "./build.sh" });
      const other = yield* jobs.start({ threadId: bystander, command: "./solve.sh" });
      yield* exits(ended.jobId, 0);
      yield* archive(threadId);
      yield* jobs.reconcile;
      expect(systemd.stopped).toContain(unitOf(running.jobId));
      expect(systemd.stopped).not.toContain(unitOf(other.jobId));
      expect(yield* row(running.jobId)).toMatchObject({ status: "stopped", wake: "none" });
      expect(yield* row(ended.jobId)).toMatchObject({ status: "exited", wake: "none" });
      assert.equal((yield* row(other.jobId))?.status, "running");
      assert.lengthOf(yield* wakes(threadId), 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delete stops the thread's jobs and removes their files", () =>
    Effect.gen(function* () {
      const { threads, jobs, systemd, worker, create, unitOf, jobDir, row } = yield* harness;
      const threadId = yield* create("delete");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      yield* threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:delete"),
        threadId,
      });
      yield* worker.drain();
      expect(systemd.stopped).toEqual([unitOf(jobId)]);
      assert.isFalse(NodeFS.existsSync(jobDir(jobId)));
      assert.isUndefined(yield* row(jobId));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("Start fresh moves a queued wake to the successor", () =>
    Effect.gen(function* () {
      const { threads, jobs, create, startTurn, exits } = yield* harness;
      const threadId = yield* create("fresh-queued");
      yield* startTurn(threadId);
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh", label: "solver" });
      yield* exits(jobId, 3);
      yield* jobs.reconcile;
      const { successorThreadId } = yield* threads.startFresh({ threadId, handoff: "Go on." });
      yield* jobs.reconcile;
      const source = yield* threads.getThreadProjection(threadId);
      assert.equal(
        source.runs.find((run) => run.userMessageId === messageIdOf(jobId))?.status,
        "cancelled",
      );
      const successor = yield* threads.getThreadProjection(successorThreadId);
      const relayed = successor.messages.filter((message) =>
        message.text.includes("exited with code 3"),
      );
      assert.lengthOf(relayed, 1);
      assert.isTrue(successor.runs.some((run) => run.userMessageId === relayed[0]?.id));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("Start fresh moves a running job, and archiving the old thread keeps it running", () =>
    Effect.gen(function* () {
      const { threads, jobs, systemd, create, exits, archive, row, wakes } = yield* harness;
      const threadId = yield* create("fresh-running");
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      const { successorThreadId } = yield* threads.startFresh({ threadId, handoff: "Go on." });
      yield* archive(threadId);
      assert.lengthOf(systemd.stopped, 0);
      expect(yield* row(jobId)).toMatchObject({ thread_id: successorThreadId, status: "running" });
      assert.equal(
        (yield* jobs.status({ threadId: successorThreadId, jobId }))[0]?.status,
        "running",
      );
      yield* exits(jobId, 0);
      yield* jobs.reconcile;
      assert.lengthOf(yield* wakes(threadId), 0);
      const sent = yield* wakes(successorThreadId);
      assert.lengthOf(sent, 1);
      expect(sent[0]?.text).toContain(threadId);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("Start fresh during a wake still wakes only the successor", () =>
    Effect.gen(function* () {
      const { threads, jobs, systemd, create, startTurn, exits, wakes } = yield* harness;
      const threadId = yield* create("fresh-race");
      yield* startTurn(threadId);
      const { jobId } = yield* jobs.start({ threadId, command: "./solve.sh" });
      yield* exits(jobId, 0);
      systemd.beforeInspectReply = threads
        .startFresh({ threadId, handoff: "Go on." })
        .pipe(Effect.orDie, Effect.asVoid);
      yield* jobs.reconcile;
      yield* jobs.reconcile;
      yield* jobs.reconcile;
      const { successorThreadId } = yield* threads.startFresh({ threadId });
      assert.lengthOf(yield* wakes(threadId), 0);
      assert.lengthOf(yield* wakes(successorThreadId), 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a delegated task stays open until its thread's job has woken it", () =>
    Effect.gen(function* () {
      const { threads, jobs, create, startTurn, setStatus, exits } = yield* harness;
      const parentThreadId = yield* create("delegating");
      const parentRun = yield* startTurn(parentThreadId);
      yield* threads.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("delegating:request"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Run the campaign.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const taskStatus = threads
        .getThreadProjection(parentThreadId)
        .pipe(Effect.map(({ subagents }) => subagents[0]?.status));
      const childThreadId = (yield* threads.getThreadProjection(parentThreadId)).subagents[0]!
        .childThreadId!;
      const { jobId } = yield* jobs.start({ threadId: childThreadId, command: "./campaign.sh" });
      const childRuns = threads
        .getThreadProjection(childThreadId)
        .pipe(Effect.map(({ runs }) => runs));
      yield* setStatus((yield* childRuns)[0]!, "completed");
      yield* threads.recoverDelegatedTask(childThreadId);
      assert.equal(yield* taskStatus, "running");

      yield* exits(jobId, 0);
      yield* jobs.reconcile;
      assert.equal(yield* taskStatus, "running");
      const wakeRun = (yield* childRuns).find((run) => run.userMessageId === messageIdOf(jobId))!;
      yield* setStatus(wakeRun, "completed");
      yield* threads.recoverDelegatedTask(childThreadId);
      assert.equal(yield* taskStatus, "completed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a delegated task ends once the job that held it was stopped", () =>
    Effect.gen(function* () {
      const { threads, jobs, create, startTurn, setStatus } = yield* harness;
      const parentThreadId = yield* create("delegating-stop");
      const parentRun = yield* startTurn(parentThreadId);
      yield* threads.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("delegating-stop:request"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Run the campaign.",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
      });
      const childThreadId = (yield* threads.getThreadProjection(parentThreadId)).subagents[0]!
        .childThreadId!;
      const { jobId } = yield* jobs.start({ threadId: childThreadId, command: "./campaign.sh" });
      yield* setStatus((yield* threads.getThreadProjection(childThreadId)).runs[0]!, "completed");
      yield* threads.recoverDelegatedTask(childThreadId);
      yield* jobs.stop({ threadId: childThreadId, jobId });
      assert.equal(
        (yield* threads.getThreadProjection(parentThreadId)).subagents[0]?.status,
        "completed",
      );
    }).pipe(Effect.provide(layerTest)),
  );
});
