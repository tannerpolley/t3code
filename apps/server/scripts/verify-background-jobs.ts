// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off globalConsole:off globalJsonInEffect:off - Host-side verifier that kills real servers and reads their files.
/**
 * Proves that background jobs outlive a killed server. It needs a systemd user session, so CI cannot
 * run it: `node apps/server/scripts/verify-background-jobs.ts`. Everything lives in a temp directory,
 * and a fake ACP agent (this file with `--agent`) starts the jobs, so it costs nothing.
 */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSqlite from "node:sqlite";

/** T3's MCP bridge as ACP names it: a command and the thread's credential in `env`. */
interface McpServer {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

const callTool = (server: McpServer, name: string, args: object) =>
  new Promise<string>((resolve) =>
    NodeChildProcess.execFile(
      server.command,
      server.args.flatMap((arg) =>
        arg === "acp-mcp-bridge" ? ["acp-mcp-call", name, JSON.stringify(args)] : [arg],
      ),
      {
        env: {
          ...process.env,
          ...Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])),
        },
      },
      (_error, stdout, stderr) => resolve(stdout + stderr),
    ),
  );

function runAgent() {
  const sessions = new Map<string, McpServer>();
  const send = (message: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const handle = async (method: string, params: any): Promise<object> => {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [],
          agentInfo: { name: "verify-background-jobs", version: "1" },
        };
      case "session/new":
      case "session/load": {
        const sessionId = params.sessionId ?? `session-${process.pid}-${sessions.size}`;
        sessions.set(sessionId, params.mcpServers[0]);
        return method === "session/new" ? { sessionId } : {};
      }
      case "session/prompt": {
        const prompt = params.prompt.map((block: { text?: string }) => block.text ?? "").join("\n");
        const command = /start job: `(.+)`/.exec(prompt)?.[1];
        const text =
          command === undefined
            ? "Noted."
            : await callTool(sessions.get(params.sessionId)!, "t3_job_start", { command });
        send({
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          },
        });
        return { stopReason: "end_turn" };
      }
      default:
        return {};
    }
  };
  NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined || method === undefined) return;
    handle(method, params).then(
      (result) => send({ id, result }),
      (error) => send({ id, error: { code: -32603, message: String(error) } }),
    );
  });
}

async function verify() {
  const root = NodePath.resolve(import.meta.dirname, "../../..");
  const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-background-jobs-"));
  const home = NodePath.join(temp, "t3");
  const project = NodePath.join(temp, "project");
  const database = NodePath.join(home, "userdata", "statev2.sqlite");
  const jobs = NodePath.join(home, "userdata", "jobs");
  const bin = NodePath.join(root, "apps/server/src/bin.ts");
  // Not the caller's whole environment: run from a T3 Code thread, that names the live server.
  const env = {
    HOME: temp,
    PATH: process.env.PATH,
    USER: process.env.USER,
    SHELL: "/bin/bash",
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    T3CODE_BACKGROUND_JOB_SLICE: process.env.T3CODE_BACKGROUND_JOB_SLICE,
    T3CODE_TELEMETRY_ENABLED: "false",
  };
  NodeFS.mkdirSync(project);
  NodeFS.mkdirSync(NodePath.dirname(database), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(home, "userdata", "settings.json"),
    JSON.stringify({
      providerInstances: {
        jobAgent: {
          driver: "acpRegistry",
          displayName: "Job agent",
          config: {
            source: "local",
            commandPath: process.execPath,
            commandArgs: [import.meta.filename, "--agent"],
          },
        },
      },
    }),
  );

  const started = Date.now();
  const log = (text: string) =>
    console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s] ${text}`);
  const until = async <A>(what: string, read: () => A | undefined, seconds = 90): Promise<A> => {
    for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline;) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Timed out waiting until ${what}. Server log: ${temp}/server.log`);
  };
  const query = (sql: string, ...values: Array<string>): Array<any> => {
    const db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
    try {
      return db.prepare(sql).all(...values);
    } finally {
      db.close();
    }
  };
  const cli = (...args: Array<string>) =>
    NodeChildProcess.execFileSync(process.execPath, [bin, ...args, "--base-dir", home], {
      cwd: project,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const unitState = (unit: string) =>
    NodeChildProcess.spawnSync("systemctl", ["--user", "is-active", unit], {
      encoding: "utf8",
    }).stdout.trim();

  const reservation = NodeNet.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => reservation.once("listening", resolve));
  const { port } = reservation.address() as NodeNet.AddressInfo;
  await new Promise((resolve) => reservation.close(resolve));

  let server: NodeChildProcess.ChildProcess | undefined;
  const boot = async () => {
    const output = NodeFS.openSync(NodePath.join(temp, "server.log"), "a");
    const child = NodeChildProcess.spawn(
      process.execPath,
      [bin, "serve", project, "--base-dir", home, "--host", "127.0.0.1", "--port", String(port)],
      { cwd: project, env, stdio: ["ignore", output, output] },
    );
    server = child;
    for (const deadline = Date.now() + 90_000; Date.now() < deadline;) {
      const up = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`).then(
        (response) => response.ok,
        () => false,
      );
      if (up) return log(`server up, pid ${child.pid}`);
      NodeAssert.equal(child.exitCode, null, `server exited, see ${temp}/server.log`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Server did not start. Log: ${temp}/server.log`);
  };
  const crash = async () => {
    const child = server!;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    NodeAssert.equal(child.signalCode, "SIGKILL");
    log(`SIGKILL server pid ${child.pid}: gone`);
  };
  const startJob = async (command: string) => {
    const thread = cli(
      "thread",
      "start",
      project,
      `start job: \`${command}\``,
      "--provider=jobAgent",
      "--model=default",
    );
    const job = await until("the job runs", () =>
      query("SELECT * FROM background_jobs WHERE thread_id = ?", thread).find(
        (row) => row.status === "running",
      ),
    );
    log(`thread ${thread} started ${job.unit}: ${command}`);
    return job as { job_id: string; thread_id: string; unit: string };
  };
  const wakes = (job: { thread_id: string }) =>
    query(
      `SELECT payload_json FROM orchestration_v2_projection_messages
        WHERE thread_id = ? AND json_extract(payload_json, '$.notification') IS NOT NULL`,
      job.thread_id,
    ).map((row) => JSON.parse(row.payload_json).text as string);
  const assertOneWake = (job: { thread_id: string }) => {
    const [text, ...more] = wakes(job);
    NodeAssert.equal(more.length, 0, "the thread got more than one message");
    NodeAssert.match(text!, /exited with code 5/);
    NodeAssert.match(text!, /Last lines:\ndone$/);
    return text!;
  };
  const delivered = (job: { job_id: string }) =>
    until("the job's message is delivered", () =>
      query("SELECT wake FROM background_jobs WHERE job_id = ?", job.job_id)[0]?.wake ===
      "delivered"
        ? true
        : undefined,
    );

  const units: Array<string> = [];
  try {
    await boot();
    cli("project", "add", project);

    log("--- the job ends after the restart");
    const first = await startJob("sleep 40; echo done; exit 5");
    units.push(first.unit);
    await crash();
    NodeAssert.equal(unitState(first.unit), "active", "the job died with the server");
    log(`${first.unit} is active with the server gone`);
    await boot();
    NodeAssert.equal(unitState(first.unit), "active", "the job ended before the restart was done");
    NodeAssert.equal(wakes(first).length, 0);
    await delivered(first);
    log(`one message:\n${assertOneWake(first)}`);

    log("--- the job ends while the server is down");
    const second = await startJob("sleep 5; echo done; exit 5");
    units.push(second.unit);
    await crash();
    NodeAssert.equal(unitState(second.unit), "active", "the job died with the server");
    await until("the job ends", () =>
      NodeFS.existsSync(NodePath.join(jobs, second.job_id, "exit")) ? true : undefined,
    );
    log("the job ended with no server running");
    NodeAssert.equal(wakes(second).length, 0);
    await boot();
    await delivered(second);
    log(`one message:\n${assertOneWake(second)}`);

    log("--- another crash after both were delivered");
    await crash();
    await boot();
    // Three 5-second reconcile ticks.
    await new Promise((resolve) => setTimeout(resolve, 16_000));
    assertOneWake(first);
    assertOneWake(second);
    log("still one message per job");
    console.log("PASSED");
    server!.kill("SIGTERM");
    await new Promise((resolve) => server!.once("exit", resolve));
    NodeFS.rmSync(temp, { recursive: true, force: true });
  } finally {
    if (server?.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    for (const unit of units) {
      NodeChildProcess.spawnSync("systemctl", ["--user", "stop", unit], { stdio: "ignore" });
      NodeChildProcess.spawnSync("systemctl", ["--user", "reset-failed", unit], {
        stdio: "ignore",
      });
    }
  }
}

if (process.argv.includes("--agent")) runAgent();
else await verify();
