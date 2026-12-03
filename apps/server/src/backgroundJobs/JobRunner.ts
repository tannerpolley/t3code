// @effect-diagnostics nodeBuiltinImport:off -- the job environment needs the host home directory.
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { AGENT_SLICE, stateDirHash } from "../process/agentScope.ts";
import * as ProcessRunner from "../processRunner.ts";
import { createTerminalSpawnEnv } from "../terminal/Manager.ts";

export class JobRunnerError extends Schema.TaggedError<JobRunnerError>()("JobRunnerError", {
  operation: Schema.Literals(["prepare", "spawn", "inspect", "stop"]),
  units: Schema.Array(Schema.String),
  exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
  stderr: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Could not ${this.operation} background job ${this.units.join(", ")}.`;
  }
}

/** A row or caller named a unit that this server's state directory did not create. */
export class JobUnitNotOwnedError extends Schema.TaggedError<JobUnitNotOwnedError>()(
  "JobUnitNotOwnedError",
  { unit: Schema.String },
) {
  override get message(): string {
    return `Unit ${this.unit} does not belong to this T3 Code server.`;
  }
}

interface JobUnitState {
  /** `ended` units are still loaded, so their `result` is readable. */
  readonly state: "active" | "ended" | "not-found";
  readonly result: string;
}

export class JobRunner extends Context.Service<
  JobRunner,
  {
    /** False without a systemd user session, where no job can start. */
    readonly available: Effect.Effect<boolean>;
    readonly unitFor: (jobId: string) => string;
    readonly ownsUnit: (unit: string) => boolean;
    readonly spawn: (input: {
      readonly unit: string;
      readonly jobDir: string;
      readonly threadId: string;
      readonly command: string;
      readonly cwd: string;
      readonly timeoutMinutes: number | undefined;
    }) => Effect.Effect<void, JobRunnerError | JobUnitNotOwnedError>;
    /** Fails as a whole when systemd cannot answer; a unit missing from the map is unknown. */
    readonly inspect: (
      units: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, JobUnitState>, JobRunnerError | JobUnitNotOwnedError>;
    /** Returns once the unit has stopped; a unit that is already gone is a success. */
    readonly stop: (unit: string) => Effect.Effect<void, JobRunnerError | JobUnitNotOwnedError>;
    /** Unloads a failed unit, which systemd otherwise keeps. */
    readonly release: (unit: string) => Effect.Effect<void, JobUnitNotOwnedError>;
  }
>()("t3/backgroundJobs/JobRunner") {}

const SYSTEMCTL_TIMEOUT = "10 seconds";
const STOP_GRACE_SECONDS = 10;
const UNIT_NOT_LOADED_EXIT_CODE = 5;
// Shells refuse assignment to these, which would end the script before the command runs.
const SHELL_READONLY_NAMES = new Set([
  "BASHOPTS",
  "BASH_VERSINFO",
  "EUID",
  "PPID",
  "SHELLOPTS",
  "UID",
]);

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * systemd unloads a finished unit, so the `exit` file is the job's result. The script deletes
 * itself first because it holds the environment; the shell keeps reading it through its open file.
 */
function jobScript(input: {
  readonly jobDir: string;
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const exports = Object.entries(input.env).flatMap(([name, value]) =>
    value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !SHELL_READONLY_NAMES.has(name)
      ? [`export ${name}=${quote(value)}`]
      : [],
  );
  return [
    "#!/bin/sh",
    `job=${quote(input.jobDir)}`,
    'rm -f -- "$job/run.sh"',
    'exec </dev/null >>"$job/output.log" 2>&1',
    "(",
    ...exports,
    `cd -- ${quote(input.cwd)} || exit 1`,
    "shell=bash",
    "command -v bash >/dev/null 2>&1 || shell=/bin/sh",
    `exec "$shell" -c ${quote(input.command)}`,
    ")",
    "code=$?",
    'printf "%s\\n" "$code" >"$job/exit.tmp" && mv -f -- "$job/exit.tmp" "$job/exit"',
    "exit 0",
    "",
  ].join("\n");
}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const slice = yield* Config.String("T3CODE_BACKGROUND_JOB_SLICE").pipe(
    Config.withDefault(AGENT_SLICE),
  );
  const prefix = `t3code-job-${stateDirHash(stateDir)}-`;
  const ownsUnit = (unit: string) => unit.startsWith(prefix) && unit.endsWith(".service");
  const assertOwned = (unit: string) =>
    ownsUnit(unit) ? Effect.void : Effect.fail(new JobUnitNotOwnedError({ unit }));

  // A wrapper earlier on PATH (a guard in ~/.local/bin) may rewrite options or the slice.
  const resolve = (command: string) =>
    resolveCommandPath(command, {
      env: {
        ...hostEnvironment,
        PATH: ["/usr/bin", "/bin", hostEnvironment.PATH ?? ""].join(":"),
      },
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );

  const commands = yield* Effect.gen(function* () {
    if (platform !== "linux" || !hostEnvironment.XDG_RUNTIME_DIR) return undefined;
    const systemdRun = yield* resolve("systemd-run");
    const systemctl = yield* resolve("systemctl");
    if (systemdRun === null || systemctl === null) return undefined;
    const probe = yield* runner
      .run({
        command: systemctl,
        args: ["--user", "show", "--property=Version"],
        timeout: SYSTEMCTL_TIMEOUT,
      })
      .pipe(Effect.option);
    return probe._tag === "Some" && probe.value.code === 0 ? { systemdRun, systemctl } : undefined;
  }).pipe(
    Effect.cachedWithTTL((exit) =>
      Exit.isSuccess(exit) && exit.value !== undefined ? Duration.infinity : "1 minute",
    ),
  );

  const run = Effect.fnUntraced(function* (
    operation: JobRunnerError["operation"],
    units: ReadonlyArray<string>,
    binary: "systemdRun" | "systemctl",
    args: ReadonlyArray<string>,
    timeout: ProcessRunner.ProcessRunInput["timeout"] = SYSTEMCTL_TIMEOUT,
  ) {
    const resolved = yield* commands;
    if (resolved === undefined) return yield* new JobRunnerError({ operation, units });
    return yield* runner
      .run({ command: resolved[binary], args, timeout })
      .pipe(Effect.mapError((cause) => new JobRunnerError({ operation, units, cause })));
  });

  const spawn: JobRunner["Service"]["spawn"] = Effect.fn("JobRunner.spawn")(function* (input) {
    yield* assertOwned(input.unit);
    const script = path.join(input.jobDir, "run.sh");
    yield* Effect.gen(function* () {
      yield* fileSystem.makeDirectory(input.jobDir, { recursive: true, mode: 0o700 });
      yield* fileSystem.writeFileString(path.join(input.jobDir, "output.log"), "", { mode: 0o600 });
      yield* fileSystem.writeFileString(
        script,
        jobScript({
          ...input,
          env: createTerminalSpawnEnv(
            hostEnvironment,
            null,
            platform,
            NodeOS.homedir(),
            input.threadId,
          ),
        }),
        { mode: 0o700 },
      );
    }).pipe(
      Effect.mapError(
        (cause) => new JobRunnerError({ operation: "prepare", units: [input.unit], cause }),
      ),
    );
    const spawned = yield* run("spawn", [input.unit], "systemdRun", [
      "--user",
      "--quiet",
      `--unit=${input.unit}`,
      `--slice=${slice}`,
      "--description=T3 Code background job",
      `--property=TimeoutStopSec=${STOP_GRACE_SECONDS}s`,
      ...(input.timeoutMinutes === undefined
        ? []
        : [`--property=RuntimeMaxSec=${input.timeoutMinutes * 60}`]),
      "--",
      "/bin/sh",
      script,
    ]);
    if (spawned.code !== 0) {
      return yield* new JobRunnerError({
        operation: "spawn",
        units: [input.unit],
        exitCode: spawned.code,
        stderr: spawned.stderr.trim(),
      });
    }
  });

  const inspect: JobRunner["Service"]["inspect"] = Effect.fn("JobRunner.inspect")(
    function* (units) {
      yield* Effect.forEach(units, assertOwned, { discard: true });
      const states = new Map<string, JobUnitState>();
      if (units.length === 0) return states;
      const shown = yield* run("inspect", units, "systemctl", [
        "--user",
        "show",
        "--property=Id,LoadState,ActiveState,Result",
        "--",
        ...units,
      ]);
      if (shown.code !== 0) {
        return yield* new JobRunnerError({
          operation: "inspect",
          units,
          exitCode: shown.code,
          stderr: shown.stderr.trim(),
        });
      }
      for (const block of shown.stdout.split(/\n\n+/)) {
        const value = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(block)?.[1];
        const unit = value("Id");
        const loadState = value("LoadState");
        const activeState = value("ActiveState");
        if (unit === undefined || loadState === undefined || activeState === undefined) continue;
        states.set(unit, {
          state:
            loadState === "not-found"
              ? "not-found"
              : activeState === "inactive" || activeState === "failed"
                ? "ended"
                : "active",
          result: value("Result") ?? "",
        });
      }
      return states;
    },
  );

  const stop: JobRunner["Service"]["stop"] = Effect.fn("JobRunner.stop")(function* (unit) {
    yield* assertOwned(unit);
    const stopped = yield* run(
      "stop",
      [unit],
      "systemctl",
      ["--user", "stop", "--", unit],
      `${STOP_GRACE_SECONDS + 10} seconds`,
    );
    if (stopped.code !== 0 && stopped.code !== UNIT_NOT_LOADED_EXIT_CODE) {
      return yield* new JobRunnerError({
        operation: "stop",
        units: [unit],
        exitCode: stopped.code,
        stderr: stopped.stderr.trim(),
      });
    }
  });

  const release: JobRunner["Service"]["release"] = Effect.fn("JobRunner.release")(function* (unit) {
    yield* assertOwned(unit);
    yield* run("stop", [unit], "systemctl", ["--user", "reset-failed", "--", unit]).pipe(
      Effect.ignore,
    );
  });

  return JobRunner.of({
    available: commands.pipe(Effect.map((resolved) => resolved !== undefined)),
    unitFor: (jobId) => `${prefix}${jobId}.service`,
    ownsUnit,
    spawn,
    inspect,
    stop,
    release,
  });
});

export const layer = Layer.effect(JobRunner, make);
