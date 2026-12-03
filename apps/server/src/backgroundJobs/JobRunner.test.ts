// @effect-diagnostics nodeBuiltinImport:off -- the tests run real job scripts in a temp dir.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as JobRunner from "./JobRunner.ts";

const JOB_ID = "0123456789ab";
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-job-runner-" });

interface Reply {
  readonly code?: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

/** Fakes of both binaries on PATH, so the suite also runs where systemd is not installed. */
const withFakeSystemd = <A, E>(
  body: (input: {
    readonly runner: JobRunner.JobRunner["Service"];
    readonly calls: ReadonlyArray<ProcessRunner.ProcessRunInput>;
    readonly binDir: string;
    readonly unit: string;
    readonly jobDir: string;
    readonly cwd: string;
  }) => Effect.Effect<A, E>,
  {
    env = {},
    platform = "linux",
    slice,
    reply = () => ({}),
  }: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly slice?: string;
    readonly reply?: (args: ReadonlyArray<string>) => Reply;
  } = {},
) =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const binDir = NodePath.join(cwd, "bin");
    NodeFS.mkdirSync(binDir);
    for (const name of ["systemd-run", "systemctl"]) {
      NodeFS.writeFileSync(NodePath.join(binDir, name), "#!/bin/sh\n", { mode: 0o755 });
    }
    const calls: Array<ProcessRunner.ProcessRunInput> = [];
    const layerRunner = JobRunner.layer.pipe(
      Layer.provide(
        Layer.mock(ProcessRunner.ProcessRunner)({
          run: (input) =>
            Effect.sync(() => {
              calls.push(input);
              const { code = 0, stdout = "", stderr = "" } = reply(input.args);
              return { code, stdout, stderr } as ProcessRunner.ProcessRunOutput;
            }),
        }),
      ),
    );
    return yield* Effect.gen(function* () {
      const runner = yield* JobRunner.JobRunner;
      return yield* body({
        runner,
        calls,
        binDir,
        unit: runner.unitFor(JOB_ID),
        jobDir: NodePath.join(stateDir, "jobs", JOB_ID),
        cwd,
      });
    }).pipe(
      Effect.provide(
        layerRunner.pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: slice ? { T3CODE_BACKGROUND_JOB_SLICE: slice } : {} }),
            ),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: cwd,
        XDG_RUNTIME_DIR: cwd,
        ...env,
      }),
    );
  }).pipe(Effect.provide(layerConfig.pipe(Layer.provideMerge(NodeServices.layer))));

const runScript = (jobDir: string, env: NodeJS.ProcessEnv = {}) =>
  NodeChildProcess.spawnSync("/bin/sh", [NodePath.join(jobDir, "run.sh")], {
    env: { PATH: "/usr/bin:/bin", ...env },
  });
const read = (jobDir: string, file: string) =>
  NodeFS.readFileSync(NodePath.join(jobDir, file), "utf8");

describe("JobRunner", () => {
  it.effect("starts a service in the configured slice with a 10s stop and the time limit", () =>
    withFakeSystemd(
      Effect.fnUntraced(function* ({ runner, calls, unit, jobDir, cwd }) {
        yield* runner.spawn({
          unit,
          jobDir,
          threadId: "thread-1",
          command: "true",
          cwd,
          timeoutMinutes: 90,
        });
        assert.match(unit, /^t3code-job-[0-9a-f]+-0123456789ab\.service$/);
        const args = calls.at(-1)?.args ?? [];
        expect(args).toEqual(
          expect.arrayContaining([
            "--user",
            `--unit=${unit}`,
            "--slice=agents.slice",
            "--property=TimeoutStopSec=10s",
            "--property=RuntimeMaxSec=5400",
          ]),
        );
        expect(args.slice(-3)).toEqual(["--", "/bin/sh", NodePath.join(jobDir, "run.sh")]);
        // systemd would unload a failed unit at once, and its `oom-kill` result with it.
        expect(args).not.toContain("--collect");
        expect(args).not.toContain("--scope");
      }),
      { slice: "agents.slice" },
    ),
  );

  it.effect.runIf(NodeFS.existsSync("/usr/bin/systemd-run"))(
    "prefers the system binaries to wrappers earlier on PATH",
    () =>
      withFakeSystemd(
        Effect.fnUntraced(function* ({ runner, calls, unit, jobDir, cwd }) {
          yield* runner.spawn({
            unit,
            jobDir,
            threadId: "thread-1",
            command: "true",
            cwd,
            timeoutMinutes: undefined,
          });
          expect(calls.map((call) => call.command)).toEqual([
            "/usr/bin/systemctl",
            "/usr/bin/systemd-run",
          ]);
        }),
      ),
  );

  it.effect("keeps the exit code, log and user environment of a job, and no secrets on disk", () =>
    withFakeSystemd(
      Effect.fnUntraced(function* ({ runner, unit, jobDir, cwd }) {
        yield* runner.spawn({
          unit,
          jobDir,
          threadId: "thread-1",
          command: `echo "out $PLAIN [$T3CODE_AGENT_THREAD_ID] [$ELECTRON_RUN_AS_NODE]"; pwd; type ml 2>&1; echo err >&2; exit 3`,
          cwd,
          timeoutMinutes: undefined,
        });
        assert.equal(NodeFS.statSync(jobDir).mode & 0o777, 0o700);
        runScript(jobDir);
        assert.equal(read(jobDir, "exit"), "3\n");
        const log = read(jobDir, "output.log");
        expect(log).toContain("out it's $HOME `x`");
        expect(log).toContain(NodeFS.realpathSync(cwd));
        expect(log).toContain("err\n");
        // An exported bash function is no valid name; `export` would have ended the script.
        expect(log).not.toContain("ml is a function");
        expect(log).not.toContain("not a valid identifier");
        expect(NodeFS.readdirSync(jobDir).toSorted()).toEqual(["exit", "output.log"]);
      }),
      {
        env: {
          PLAIN: "it's $HOME `x`",
          "BASH_FUNC_ml%%": "() { echo hi; }",
          UID: "1000",
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
    ),
  );

  it.effect("records a missing directory as exit 1 without running the command", () =>
    withFakeSystemd(
      Effect.fnUntraced(function* ({ runner, unit, jobDir, cwd }) {
        yield* runner.spawn({
          unit,
          jobDir,
          threadId: "thread-1",
          command: "echo ran",
          cwd: NodePath.join(cwd, "missing"),
          timeoutMinutes: undefined,
        });
        runScript(jobDir);
        assert.equal(read(jobDir, "exit"), "1\n");
        expect(read(jobDir, "output.log")).not.toContain("ran\n");
      }),
    ),
  );

  it.effect("reads every unit's state from one systemctl call", () =>
    withFakeSystemd(
      Effect.fnUntraced(function* ({ runner, calls }) {
        const units = ["a", "b", "c", "d"].map(runner.unitFor);
        const states = yield* runner.inspect(units);
        expect([...states]).toEqual([
          [units[0], { state: "active", result: "success" }],
          [units[1], { state: "ended", result: "oom-kill" }],
          [units[2], { state: "active", result: "success" }],
          [units[3], { state: "not-found", result: "success" }],
        ]);
        assert.lengthOf(
          calls.filter((call) => call.args.includes("show") && call.args.includes("--")),
          1,
        );
      }),
      {
        reply: (args) => {
          const states = [
            "LoadState=loaded\nActiveState=active\nResult=success",
            "LoadState=loaded\nActiveState=failed\nResult=oom-kill",
            "LoadState=loaded\nActiveState=deactivating\nResult=success",
            "LoadState=not-found\nActiveState=inactive\nResult=success",
          ];
          return {
            stdout: args
              .slice(args.indexOf("--") + 1)
              .map((unit, index) => `Id=${unit}\n${states[index]}\n`)
              .join("\n"),
          };
        },
      },
    ),
  );

  it.effect("refuses units that another state directory or program created", () =>
    withFakeSystemd(
      Effect.fnUntraced(function* ({ runner, calls, unit }) {
        for (const foreign of [
          "t3code-job-ffffffffffff-0123456789ab.service",
          "sshd.service",
          unit.replace(".service", ".scope"),
        ]) {
          assert.isFalse(runner.ownsUnit(foreign));
          for (const refused of [
            runner.stop(foreign),
            runner.release(foreign),
            runner.inspect([unit, foreign]),
          ]) {
            assert.equal((yield* Effect.flip(refused))._tag, "JobUnitNotOwnedError");
          }
        }
        assert.lengthOf(calls, 0);
      }),
    ),
  );

  it.effect("treats a unit that is already gone as stopped, and reports other failures", () =>
    withFakeSystemd(
      Effect.fnUntraced(function* ({ runner }) {
        yield* runner.stop(runner.unitFor("gone"));
        const error = yield* Effect.flip(runner.stop(runner.unitFor("stuck")));
        assert.equal(error._tag, "JobRunnerError");
      }),
      {
        reply: (args) =>
          args.includes("stop") ? { code: args.at(-1)?.includes("gone") ? 5 : 1 } : {},
      },
    ),
  );

  it.effect.each([
    { name: "another platform", platform: "darwin" as const },
    { name: "no runtime directory", env: { XDG_RUNTIME_DIR: undefined } },
    { name: "a user manager that does not answer", reply: () => ({ code: 1 }) },
  ])("is unavailable on $name", ({ name: _name, ...options }) =>
    withFakeSystemd(
      Effect.fnUntraced(function* ({ runner, calls, unit, jobDir, cwd }) {
        assert.isFalse(yield* runner.available);
        yield* Effect.flip(
          runner.spawn({
            unit,
            jobDir,
            threadId: "thread-1",
            command: "true",
            cwd,
            timeoutMinutes: undefined,
          }),
        );
        assert.isFalse(calls.some((call) => call.args.includes(`--unit=${unit}`)));
      }),
      options,
    ),
  );
});

const hasUserManager =
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeChildProcess.spawnSync("systemctl", ["--user", "show", "--property=Version"]).status === 0;

// Skipped without a systemd user session, the only place these jobs run.
describe.runIf(hasUserManager)("JobRunner on systemd", () => {
  const withJob = <A, E>(
    command: string,
    body: (input: {
      readonly runner: JobRunner.JobRunner["Service"];
      readonly unit: string;
      readonly jobDir: string;
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const runner = yield* JobRunner.JobRunner;
      const unit = runner.unitFor(JOB_ID);
      const jobDir = NodePath.join(stateDir, "jobs", JOB_ID);
      yield* Effect.acquireRelease(
        runner.spawn({
          unit,
          jobDir,
          threadId: "thread-1",
          command,
          cwd: stateDir,
          timeoutMinutes: undefined,
        }),
        () => runner.stop(unit).pipe(Effect.andThen(runner.release(unit)), Effect.ignore),
      );
      return yield* body({ runner, unit, jobDir });
    }).pipe(
      Effect.provide(
        JobRunner.layer.pipe(
          Layer.provide(ProcessRunner.layer),
          Layer.provideMerge(layerConfig),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

  const until = <E>(check: Effect.Effect<boolean, E>) =>
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the milestones belong to a real systemd unit, which this process gets no event from.
    check.pipe(Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("50 millis") }));

  it.live("records a real job's exit code and log, under the job slice", () =>
    withJob("echo hi; cat /proc/self/cgroup; exit 3", ({ runner, unit, jobDir }) =>
      Effect.gen(function* () {
        yield* until(Effect.sync(() => NodeFS.existsSync(NodePath.join(jobDir, "exit"))));
        assert.equal(read(jobDir, "exit"), "3\n");
        expect(read(jobDir, "output.log")).toMatch(
          new RegExp(`^hi\n.*/app-t3code-agents\\.slice/${unit.replaceAll(".", "\\.")}\n`, "s"),
        );
        // systemd forgets a clean exit, so the sidecar is the only record of it.
        yield* until(
          runner
            .inspect([unit])
            .pipe(Effect.map((states) => states.get(unit)?.state === "not-found")),
        );
      }),
    ),
  );

  it.live("stops a real job and every process it started", () =>
    withJob("sleep 600 & cat /proc/self/cgroup; echo ready; wait", ({ runner, unit, jobDir }) =>
      Effect.gen(function* () {
        yield* until(Effect.sync(() => read(jobDir, "output.log").includes("ready\n")));
        const cgroup = read(jobDir, "output.log").split("::")[1]!.split("\n")[0]!;
        const procs = NodePath.join("/sys/fs/cgroup", cgroup, "cgroup.procs");
        assert.isAbove(NodeFS.readFileSync(procs, "utf8").trim().split("\n").length, 1);
        assert.equal((yield* runner.inspect([unit])).get(unit)?.state, "active");
        yield* runner.stop(unit);
        assert.notEqual((yield* runner.inspect([unit])).get(unit)?.state, "active");
        assert.isFalse(NodeFS.existsSync(procs));
      }),
    ),
  );
});
