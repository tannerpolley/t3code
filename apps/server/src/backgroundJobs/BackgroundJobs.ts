import {
  type BackgroundJob,
  type BackgroundJobReason,
  CommandId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import * as Context from "effect/Context";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as JobRunner from "./JobRunner.ts";
import { BACKGROUND_JOB_MESSAGE_PREFIX, isOpenJob } from "./openJobs.ts";

export class BackgroundJobsUnavailableError extends Schema.TaggedError<BackgroundJobsUnavailableError>()(
  "BackgroundJobsUnavailableError",
  {},
) {
  override get message(): string {
    return "Background jobs need a systemd user session on this host.";
  }
}

export class BackgroundJobNotFoundError extends Schema.TaggedError<BackgroundJobNotFoundError>()(
  "BackgroundJobNotFoundError",
  { jobId: Schema.String },
) {
  override get message(): string {
    return `This thread has no background job ${this.jobId}.`;
  }
}

export class BackgroundJobCwdError extends Schema.TaggedError<BackgroundJobCwdError>()(
  "BackgroundJobCwdError",
  { cwd: Schema.NullOr(Schema.String) },
) {
  override get message(): string {
    return this.cwd === null
      ? "This thread has no workspace. Pass `cwd`."
      : `\`cwd\` is not a directory: ${this.cwd}`;
  }
}

export class BackgroundJobStartError extends Schema.TaggedError<BackgroundJobStartError>()(
  "BackgroundJobStartError",
  { jobId: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "systemd did not start the background job.";
  }
}

export class BackgroundJobsError extends Schema.TaggedError<BackgroundJobsError>()(
  "BackgroundJobsError",
  {
    operation: Schema.Literals(["start", "status", "stop", "release"]),
    threadId: ThreadId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} background jobs.`;
  }
}

export class BackgroundJobs extends Context.Service<
  BackgroundJobs,
  {
    readonly available: Effect.Effect<boolean>;
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly command: string;
      readonly cwd?: string | undefined;
      readonly label?: string | undefined;
      readonly timeoutMinutes?: number | undefined;
    }) => Effect.Effect<
      {
        readonly jobId: string;
        readonly status: "running";
        readonly logPath: string;
        readonly startedAt: string;
      },
      | BackgroundJobsUnavailableError
      | BackgroundJobCwdError
      | BackgroundJobStartError
      | BackgroundJobsError
    >;
    /** Without `jobId`: the thread's live jobs and its latest finished ones, without log tails. */
    readonly status: (input: {
      readonly threadId: ThreadId;
      readonly jobId?: string | undefined;
      readonly tailLines?: number | undefined;
    }) => Effect.Effect<
      ReadonlyArray<BackgroundJob>,
      BackgroundJobNotFoundError | BackgroundJobsError
    >;
    readonly stop: (input: {
      readonly threadId: ThreadId;
      readonly jobId: string;
    }) => Effect.Effect<BackgroundJob, BackgroundJobNotFoundError | BackgroundJobsError>;
    /** Stops an archived or deleted thread's jobs, or moves them to the thread that continues it. */
    readonly releaseThread: (threadId: ThreadId) => Effect.Effect<void, BackgroundJobsError>;
    readonly reconcile: Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/backgroundJobs/BackgroundJobs") {}

type JobStatus = "starting" | BackgroundJob["status"];

interface JobRow {
  readonly job_id: string;
  readonly thread_id: string;
  readonly started_by_thread_id: string;
  readonly unit: string;
  readonly label: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: JobStatus;
  readonly exit_code: number | null;
  readonly reason: BackgroundJobReason | null;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly wake: "pending" | "delivered" | "none" | "undeliverable";
  readonly wake_attempts: number;
}

type Owner =
  | { readonly kind: "live"; readonly threadId: ThreadId }
  | { readonly kind: "gone"; readonly threadId: ThreadId };

const LIVE_STATUSES: ReadonlyArray<JobStatus> = ["starting", "running", "stopping"];
const STATUS_TAIL_BYTES = 8 * 1024;
const WAKE_TAIL_BYTES = 4 * 1024;
const DEFAULT_TAIL_LINES = 40;
const SHOWN_COMMAND_CHARS = 300;
const LABEL_CHARS = 80;
const LISTED_FINISHED_JOBS = 10;
const MAX_WAKE_ATTEMPTS = 20;
const FINISHED_RETENTION = { days: 7 };
// A spawn answers well within this, so an older `starting` row was left by a crash or a timeout.
const STARTING_GRACE = { minutes: 1 };

const isRefusal = Schema.is(
  Schema.Union([
    BackgroundJobsUnavailableError,
    BackgroundJobNotFoundError,
    BackgroundJobCwdError,
    BackgroundJobStartError,
  ]),
);

const wrapFailures =
  (operation: BackgroundJobsError["operation"]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>, { threadId }: { readonly threadId: ThreadId }) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isRefusal(cause) ? cause : new BackgroundJobsError({ operation, threadId, cause }),
      ),
    );

const isLive = (row: JobRow) => LIVE_STATUSES.includes(row.status);

const clip = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1)}…`;

const reasonFor = (result: string): BackgroundJobReason | undefined =>
  result === "oom-kill" || result === "timeout"
    ? result
    : result === "signal" || result === "core-dump"
      ? "signal"
      : undefined;

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

const formatLogSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 ** 2
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

function endedAs(row: JobRow): string {
  if (row.status === "exited") {
    return `exited with code ${row.exit_code}${row.reason === "oom-kill" ? " after running out of memory" : ""}`;
  }
  if (row.status === "stopped") return "was stopped";
  switch (row.reason) {
    case "oom-kill":
      return "was killed because it ran out of memory";
    case "timeout":
      return "reached its time limit and was stopped";
    case "signal":
      return "was killed by a signal";
    case "never-started":
      return "never started";
    default:
      return "was lost: its process is gone and left no exit code";
  }
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runner = yield* JobRunner.JobRunner;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const scheduler = yield* Scheduler.Scheduler;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  const jobDir = (jobId: string) => path.join(stateDir, "jobs", jobId);
  const logPath = (jobId: string) => path.join(jobDir(jobId), "output.log");

  const readExit = Effect.fnUntraced(
    function* (jobId: string) {
      const file = path.join(jobDir(jobId), "exit");
      const code = Number.parseInt(yield* fileSystem.readFileString(file), 10);
      const { mtime } = yield* fileSystem.stat(file);
      return Number.isInteger(code)
        ? { code, endedAt: Option.map(mtime, (date) => date.toISOString()) }
        : undefined;
    },
    (effect) =>
      // Any other read failure leaves the result unknown instead of reporting a lost job.
      effect.pipe(Effect.catchIf(isNotFound, () => Effect.undefined)),
  );

  const readTail = (jobId: string, limit: { readonly bytes: number; readonly lines: number }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(logPath(jobId), { flag: "r" });
        const logBytes = Number((yield* file.stat).size);
        const start = Math.max(0, logBytes - limit.bytes);
        yield* file.seek(BigInt(start), "start");
        const chunk = Option.getOrElse(
          yield* file.readAlloc(logBytes - start),
          () => new Uint8Array(),
        );
        // Progress bars end lines with `\r` alone. An invalid byte decodes to three, which would
        // outgrow the cap.
        const lines = new TextDecoder()
          .decode(chunk)
          .replaceAll("�", "?")
          .replace(/\r?\n$/, "")
          .split(/\r\n|\r|\n/);
        if (start > 0 && lines.length > 1) lines.shift();
        return { logBytes, tail: lines.slice(-limit.lines).join("\n") };
      }),
    ).pipe(Effect.orElseSucceed(() => ({ logBytes: 0, tail: "" })));

  const toJob = Effect.fnUntraced(function* (row: JobRow, tailLines?: number) {
    const now = yield* DateTime.now;
    const log =
      tailLines === undefined
        ? {
            logBytes: yield* fileSystem.stat(logPath(row.job_id)).pipe(
              Effect.map(({ size }) => Number(size)),
              Effect.orElseSucceed(() => 0),
            ),
          }
        : yield* readTail(row.job_id, { bytes: STATUS_TAIL_BYTES, lines: tailLines });
    const endedAt = row.ended_at === null ? DateTime.toEpochMillis(now) : Date.parse(row.ended_at);
    return {
      jobId: row.job_id,
      label: row.label,
      command: clip(row.command, SHOWN_COMMAND_CHARS),
      cwd: row.cwd,
      status: row.status === "starting" ? "running" : row.status,
      ...(row.exit_code === null ? {} : { exitCode: row.exit_code }),
      ...(row.reason === null ? {} : { reason: row.reason }),
      startedAt: row.started_at,
      ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
      durationSeconds: Math.max(0, Math.round((endedAt - Date.parse(row.started_at)) / 1000)),
      logPath: logPath(row.job_id),
      ...log,
    } satisfies BackgroundJob;
  });

  const getJob = (jobId: string) =>
    sql<JobRow>`SELECT * FROM background_jobs WHERE job_id = ${jobId}`.pipe(
      Effect.map(([row]) => row),
    );

  const getThreadJob = Effect.fnUntraced(function* (threadId: ThreadId, jobId: string) {
    const row = yield* getJob(jobId);
    if (row === undefined || row.thread_id !== threadId) {
      return yield* new BackgroundJobNotFoundError({ jobId });
    }
    return row;
  });

  const removeJob = Effect.fnUntraced(function* (jobId: string) {
    // The directory goes first: without its row nothing would remove it later.
    yield* fileSystem.remove(jobDir(jobId), { recursive: true, force: true });
    yield* sql`DELETE FROM background_jobs WHERE job_id = ${jobId}`;
  });

  // A delegated child's result waits for its jobs, so check again once one no longer holds it.
  const recheckDelegatedTask = (threadId: string) =>
    threads.recoverDelegatedTask(ThreadId.make(threadId)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not recheck a delegated task after its background job", {
          threadId,
          cause,
        }),
      ),
    );

  const closeWake = Effect.fnUntraced(function* (row: JobRow, wake: JobRow["wake"]) {
    yield* sql`UPDATE background_jobs SET wake = ${wake}
      WHERE job_id = ${row.job_id} AND wake = 'pending'`;
    yield* recheckDelegatedTask(row.thread_id);
  });

  /** Records an end only over the status it was decided from, so a Stop is never lost. */
  const finish = Effect.fnUntraced(function* (
    row: JobRow,
    end: {
      readonly status: "exited" | "stopped" | "lost";
      readonly exitCode?: number;
      readonly reason?: BackgroundJobReason | undefined;
      readonly endedAt?: string | undefined;
    },
  ) {
    const endedAt = end.endedAt ?? DateTime.formatIso(yield* DateTime.now);
    const [finished] = yield* sql<JobRow>`UPDATE background_jobs
      SET status = ${end.status}, exit_code = ${end.exitCode ?? null},
        reason = ${end.reason ?? null}, ended_at = ${endedAt}
      WHERE job_id = ${row.job_id} AND status = ${row.status} RETURNING *`;
    if (finished === undefined) return;
    yield* runner.release(row.unit).pipe(Effect.ignore);
    yield* fileSystem
      .remove(path.join(jobDir(row.job_id), "run.sh"), { force: true })
      .pipe(Effect.ignore);
    if (finished.wake !== "pending") yield* recheckDelegatedTask(finished.thread_id);
  });

  const settle = Effect.fnUntraced(function* (
    row: JobRow,
    units: Effect.Success<ReturnType<JobRunner.JobRunner["Service"]["inspect"]>> | undefined,
  ) {
    // Read after systemd answered: a job can write its exit code and unload in between.
    const exit = yield* readExit(row.job_id);
    const unit = units?.get(row.unit);
    if (exit !== undefined) {
      return yield* finish(row, {
        status: "exited",
        exitCode: exit.code,
        reason: unit?.result === "oom-kill" ? "oom-kill" : undefined,
        endedAt: Option.getOrUndefined(exit.endedAt),
      });
    }
    if (unit === undefined) return;
    if (unit.state === "active") {
      if (row.status === "stopping") yield* runner.stop(row.unit);
      if (row.status === "starting") {
        yield* sql`UPDATE background_jobs SET status = 'running'
          WHERE job_id = ${row.job_id} AND status = 'starting'`;
      }
      return;
    }
    if (row.status === "stopping") return yield* finish(row, { status: "stopped" });
    return yield* finish(row, {
      status: "lost",
      reason: reasonFor(unit.result) ?? (row.status === "starting" ? "never-started" : "unit-gone"),
    });
  });

  const settleAll = Effect.fnUntraced(function* (rows: ReadonlyArray<JobRow>) {
    if (rows.length === 0) return;
    const units = yield* runner.inspect(rows.map((row) => row.unit)).pipe(
      Effect.catch((cause) =>
        // Unknown is not lost: the jobs keep their status until systemd answers.
        Effect.logWarning("Could not read background job units", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    );
    yield* Effect.forEach(
      rows,
      (row) =>
        settle(row, units).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not update a background job", { jobId: row.job_id, cause }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  });

  /** The Stop is stored before systemd is asked, so a crash in between still ends the job. */
  const stopAll = Effect.fnUntraced(function* (rows: ReadonlyArray<JobRow>) {
    const stopping = yield* Effect.forEach(
      rows,
      (row) =>
        sql<JobRow>`UPDATE background_jobs
          SET wake = 'none', status = CASE WHEN status IN ('starting', 'running') THEN 'stopping' ELSE status END
          WHERE job_id = ${row.job_id} RETURNING *`,
    ).pipe(Effect.map((updated) => updated.flat().filter((row) => row.status === "stopping")));
    yield* Effect.forEach(
      stopping,
      (row) =>
        runner
          .stop(row.unit)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not stop a background job", { jobId: row.job_id, cause }),
            ),
          ),
      { concurrency: 4, discard: true },
    );
    yield* settleAll(stopping);
  });

  /** Start fresh hands a thread's work to its successor, so its jobs and their wakes follow. */
  const ownerOf = Effect.fnUntraced(function* (threadId: string) {
    const seen = new Set<string>();
    let current = ThreadId.make(threadId);
    while (true) {
      seen.add(current);
      const thread = yield* projections.findThread(current);
      const successor = thread?.retirement?.successorThreadId;
      if (successor !== undefined && !seen.has(successor)) {
        current = successor;
        continue;
      }
      return {
        kind:
          thread === null || thread.archivedAt !== null || thread.deletedAt !== null
            ? "gone"
            : "live",
        threadId: current,
      } satisfies Owner;
    }
  });

  /** Moves or stops the jobs a thread no longer runs, and returns the ones it keeps. */
  const rehome = Effect.fnUntraced(function* (threadId: string, rows: ReadonlyArray<JobRow>) {
    const owner = yield* ownerOf(threadId);
    if (owner.kind === "gone") {
      yield* stopAll(rows);
      return [];
    }
    if (owner.threadId === threadId) return rows;
    yield* Effect.forEach(
      rows,
      (row) =>
        sql`UPDATE background_jobs SET thread_id = ${owner.threadId} WHERE job_id = ${row.job_id}`,
      { discard: true },
    );
    return [];
  });

  const wakeText = Effect.fnUntraced(function* (row: JobRow) {
    const { logBytes, tail } = yield* readTail(row.job_id, {
      bytes: WAKE_TAIL_BYTES,
      lines: DEFAULT_TAIL_LINES,
    });
    const job = yield* toJob(row);
    return [
      `Background job "${row.label}" (job ${row.job_id}) ${endedAs(row)} after ${formatDuration(job.durationSeconds * 1000)}.`,
      ...(row.started_by_thread_id === row.thread_id
        ? []
        : [`Thread ${row.started_by_thread_id}, which this thread continues, started it.`]),
      `Command: ${job.command}`,
      `Log: ${job.logPath} (${formatLogSize(logBytes)})`,
      ...(tail === "" ? ["The log is empty."] : ["Last lines:", tail]),
    ].join("\n");
  });

  const wake = Effect.fn("BackgroundJobs.wake")(function* (row: JobRow) {
    const messageId = MessageId.make(`${BACKGROUND_JOB_MESSAGE_PREFIX}${row.job_id}`);
    // A crash or failed write after the dispatch leaves the wake pending although it was sent.
    const sent = yield* sql`SELECT 1 FROM orchestration_v2_projection_messages
      WHERE message_id = ${messageId}`;
    if (sent.length > 0) return yield* closeWake(row, "delivered");
    const text = yield* wakeText(row);
    const outcome = yield* threads
      .dispatch({
        type: "message.dispatch",
        // A rejected command keeps its receipt, so each attempt needs its own id.
        commandId: CommandId.make(`server:background-job:${row.job_id}:${row.wake_attempts}`),
        threadId: ThreadId.make(row.thread_id),
        messageId,
        text,
        notification: {
          source: { kind: "command" },
          outcome:
            row.status === "stopped"
              ? "cancelled"
              : row.status === "exited" && row.exit_code === 0
                ? "completed"
                : "failed",
          summary: `Background job "${row.label}" ${endedAs(row)}`,
          detail: text,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.as("delivered" as const),
        Effect.catchTags({
          ThreadManagementProviderInstanceDisabledError: () =>
            Effect.succeed("undeliverable" as const),
          OrchestratorRuntimeModeAboveCeilingError: () => Effect.succeed("undeliverable" as const),
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not send a background job's result", {
            jobId: row.job_id,
            threadId: row.thread_id,
            attempt: row.wake_attempts,
            cause,
          }).pipe(
            Effect.as(
              row.wake_attempts + 1 >= MAX_WAKE_ATTEMPTS
                ? ("undeliverable" as const)
                : ("retry" as const),
            ),
          ),
        ),
      );
    if (outcome !== "retry") return yield* closeWake(row, outcome);
    yield* sql`UPDATE background_jobs SET wake_attempts = wake_attempts + 1
      WHERE job_id = ${row.job_id}`;
  });

  const prune = Effect.gen(function* () {
    const cutoff = DateTime.formatIso(
      DateTime.subtractDuration(yield* DateTime.now, FINISHED_RETENTION),
    );
    const finished = yield* sql<{ readonly job_id: string }>`SELECT job_id FROM background_jobs
      WHERE NOT ${isOpenJob(sql)} AND (
        ended_at < ${cutoff} OR NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = background_jobs.thread_id AND thread.deleted_at IS NULL
        )
      )`;
    yield* Effect.forEach(
      finished,
      ({ job_id: jobId }) =>
        removeJob(jobId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not remove a finished background job", { jobId, cause }),
          ),
        ),
      { discard: true },
    );
  });

  const isYoungStart = (now: DateTime.Utc) => {
    const cutoff = DateTime.formatIso(DateTime.subtractDuration(now, STARTING_GRACE));
    return (row: JobRow) => row.status === "starting" && row.started_at > cutoff;
  };

  const reconcile = Effect.fn("BackgroundJobs.reconcile", { attributes: routineSpan })(
    function* () {
      const open = yield* sql<JobRow>`SELECT * FROM background_jobs WHERE ${isOpenJob(sql)}`;
      const [owned, foreign] = [
        open.filter((row) => runner.ownsUnit(row.unit)),
        open.filter((row) => !runner.ownsUnit(row.unit)),
      ];
      // A copied database lists jobs that another install runs and reports.
      yield* Effect.forEach(
        foreign,
        (row) =>
          sql`UPDATE background_jobs SET wake = 'none',
            status = CASE WHEN status IN ('starting', 'running', 'stopping') THEN 'lost' ELSE status END,
            reason = COALESCE(reason, 'unit-gone'),
            ended_at = COALESCE(ended_at, ${row.started_at})
            WHERE job_id = ${row.job_id}`,
        { discard: true },
      );
      const young = isYoungStart(yield* DateTime.now);
      const byThread = Map.groupBy(
        owned.filter((row) => !young(row)),
        (row) => row.thread_id,
      );
      const kept = yield* Effect.forEach(byThread, ([threadId, rows]) =>
        rehome(threadId, rows).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not read a background job's thread", { threadId, cause }).pipe(
              Effect.as([]),
            ),
          ),
        ),
      ).pipe(Effect.map((rows) => rows.flat()));
      yield* settleAll(kept.filter(isLive));
      const ended = yield* sql<JobRow>`SELECT * FROM background_jobs
        WHERE wake = 'pending' AND status IN ('exited', 'stopped', 'lost')`;
      const keptIds = new Set(kept.map((row) => row.job_id));
      yield* Effect.forEach(
        ended.filter((row) => keptIds.has(row.job_id)),
        (row) =>
          wake(row).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record a background job's wake", {
                jobId: row.job_id,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
      yield* prune;
    },
  );

  const resolveCwd = Effect.fnUntraced(function* (threadId: ThreadId, requested?: string) {
    let cwd = requested ?? null;
    if (cwd === null) {
      const thread = yield* projections.findThread(threadId);
      if (thread !== null) {
        const project = Option.getOrUndefined(yield* projects.get(thread.projectId));
        cwd = thread.worktreePath ?? project?.workspaceRoot ?? null;
      }
    }
    const isDirectory =
      cwd !== null &&
      (yield* fileSystem.stat(cwd).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      ));
    return cwd !== null && isDirectory ? cwd : yield* new BackgroundJobCwdError({ cwd });
  });

  const start: BackgroundJobs["Service"]["start"] = Effect.fn("BackgroundJobs.start")(function* (
    input,
  ) {
    if (!(yield* runner.available)) return yield* new BackgroundJobsUnavailableError();
    const cwd = yield* resolveCwd(input.threadId, input.cwd);
    const jobId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
    const unit = runner.unitFor(jobId);
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const label = clip((input.label ?? input.command).replaceAll(/\s+/g, " "), LABEL_CHARS);
    yield* sql`INSERT INTO background_jobs
        (job_id, thread_id, started_by_thread_id, unit, label, command, cwd, status, started_at, wake)
        VALUES (${jobId}, ${input.threadId}, ${input.threadId}, ${unit}, ${label},
          ${input.command}, ${cwd}, 'starting', ${startedAt}, 'pending')`;
    const started = yield* runner
      .spawn({
        unit,
        jobDir: jobDir(jobId),
        threadId: input.threadId,
        command: input.command,
        cwd,
        timeoutMinutes: input.timeoutMinutes,
      })
      .pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            // systemd may have started the unit before the error or timeout, so only a unit it
            // does not know, without a result, is safe to report as not started.
            const units = yield* runner.inspect([unit]).pipe(Effect.option);
            const state = Option.getOrUndefined(units)?.get(unit)?.state;
            const hasExited = (yield* readExit(jobId)) !== undefined;
            if (state === "not-found" && !hasExited) {
              yield* removeJob(jobId);
              return yield* new BackgroundJobStartError({ jobId, cause });
            }
            yield* Effect.logWarning("Could not confirm a background job's start", {
              jobId,
              state,
              cause,
            });
            return state !== undefined || hasExited;
          }),
        ),
      );
    if (started) {
      const running = yield* sql`UPDATE background_jobs SET status = 'running'
          WHERE job_id = ${jobId} AND status = 'starting' RETURNING job_id`;
      // Stopped, or its thread archived, while systemd was starting it.
      if (running.length === 0) yield* runner.stop(unit);
    }
    return { jobId, status: "running" as const, logPath: logPath(jobId), startedAt };
  }, wrapFailures("start"));

  const status: BackgroundJobs["Service"]["status"] = Effect.fn("BackgroundJobs.status")(
    function* ({ threadId, jobId, tailLines }) {
      if (jobId !== undefined) {
        const row = yield* getThreadJob(threadId, jobId);
        return [yield* toJob(row, tailLines ?? DEFAULT_TAIL_LINES)];
      }
      const rows = yield* sql<JobRow>`SELECT * FROM background_jobs
        WHERE thread_id = ${threadId} ORDER BY started_at DESC, job_id`;
      const finished = rows
        .filter((row) => !isLive(row))
        .toSorted((a, b) => (b.ended_at ?? "").localeCompare(a.ended_at ?? ""));
      return yield* Effect.forEach(
        [...rows.filter(isLive), ...finished.slice(0, LISTED_FINISHED_JOBS)],
        (row) => toJob(row),
      );
    },
    wrapFailures("status"),
  );

  const stop: BackgroundJobs["Service"]["stop"] = Effect.fn("BackgroundJobs.stop")(function* ({
    threadId,
    jobId,
  }) {
    const row = yield* getThreadJob(threadId, jobId);
    if (row.status === "starting" || row.status === "running") yield* stopAll([row]);
    return yield* toJob(yield* getThreadJob(threadId, jobId), DEFAULT_TAIL_LINES);
  }, wrapFailures("stop"));

  const releaseThread: BackgroundJobs["Service"]["releaseThread"] = Effect.fn(
    "BackgroundJobs.releaseThread",
  )(
    function* (threadId) {
      const rows = yield* sql<JobRow>`SELECT * FROM background_jobs
        WHERE thread_id = ${threadId} AND ${isOpenJob(sql)}`;
      if (rows.length > 0) yield* rehome(threadId, rows);
      yield* prune;
    },
    (effect, threadId) => wrapFailures("release")(effect, { threadId }),
  );

  yield* scheduler.register("background-jobs", reconcile());

  return BackgroundJobs.of({
    available: runner.available,
    start,
    status,
    stop,
    releaseThread,
    reconcile: reconcile(),
  });
});

export const layer = Layer.effect(BackgroundJobs, make);
