// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as RoleModelsContext from "./RoleModelsContext.ts";
import { readRoleModelsTable } from "./RoleModelsFile.ts";

const database = Sqlite.layerMemory.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);
const makeLayer = () =>
  RoleModelsContext.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(database, ServerSettings.layerTest())),
  );

const projectId = ProjectId.make("project:roles");

const rootThread = (
  overrides: Partial<
    Pick<
      OrchestrationV2AppThread,
      "lineage" | "delegatedFrom" | "delegatedRole" | "linkOrigin" | "forkedFrom"
    >
  > = {},
) => ({
  projectId,
  lineage: {
    rootThreadId: ThreadId.make("thread:root"),
    parentThreadId: null,
    relationshipToParent: null,
  },
  forkedFrom: null,
  ...overrides,
});

const delegatedThread = (delegatedRole?: OrchestrationV2AppThread["delegatedRole"]) =>
  rootThread({
    lineage: {
      rootThreadId: ThreadId.make("thread:root"),
      parentThreadId: ThreadId.make("thread:root"),
      relationshipToParent: "subagent",
    },
    ...(delegatedRole === undefined ? {} : { delegatedRole }),
  });

const tableJson = (builderModel: string) =>
  JSON.stringify({
    schemaVersion: 1,
    roles: {
      coordinator: { provider: "claude", model: "claude-opus-5-5", effort: "coordinator" },
      builder: {
        routine: { provider: "claude", model: builderModel, effort: "high" },
        complex: { provider: "codex", model: "gpt-6.2-sol", effort: "medium" },
      },
    },
  });

/** A git repo registered as the project, whose `.agents/role-models.json` the test rewrites. */
const projectRepo = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "role-models-ctx-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true })),
  );
  NodeFS.mkdirSync(NodePath.join(root, ".git"));
  NodeFS.mkdirSync(NodePath.join(root, ".agents"));
  const tablePath = NodePath.join(root, ".agents", "role-models.json");
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Roles', ${root}, '[]', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
  `;
  return {
    root,
    tablePath,
    write: (text: string) => Effect.sync(() => NodeFS.writeFileSync(tablePath, text)),
    remove: Effect.sync(() => NodeFS.rmSync(tablePath)),
  };
});

const registerProviderThread = (providerThreadId: ProviderThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = `thread:${providerThreadId}`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${threadId}, ${projectId}, 'Coordinator', 'claudeAgent', 'full-access', 'default',
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '{}'
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, provider, status, updated_at, payload_json
      ) VALUES (
        ${providerThreadId}, ${threadId}, 'claudeAgent', 'active', '2026-12-01T00:00:00.000Z', '{}'
      )
    `;
  });

it.effect("emits the table on turn 1, then only when the file changes", () =>
  Effect.gen(function* () {
    const repo = yield* projectRepo;
    yield* repo.write(tableJson("claude-sonnet-5-5"));
    const context = yield* RoleModelsContext.RoleModelsContext;
    const providerThreadId = ProviderThreadId.make("provider-thread:coordinator");
    const thread = rootThread();

    const first = yield* context.forTurn({ thread, providerThreadId });
    expect(first).toHaveLength(1);
    expect(first[0]?.key).toBe(RoleModelsContext.ROLE_MODELS_APP_CONTEXT_KEY);
    expect(first[0]?.text).toContain(`Role models table (repo: ${repo.tablePath})`);
    expect(first[0]?.text).toContain(
      "- coordinator (advisory): claudeAgent claude-opus-5-5 effort=orchestrator",
    );
    expect(first[0]?.text).toContain(
      "- builder: routine claudeAgent claude-sonnet-5-5 effort=high; complex codex gpt-6.2-sol reasoningEffort=medium",
    );
    expect(yield* context.forTurn({ thread, providerThreadId })).toEqual([]);

    yield* repo.write(tableJson("claude-opus-5-5"));
    const changed = yield* context.forTurn({ thread, providerThreadId });
    expect(changed).toHaveLength(1);
    expect(changed[0]?.text).toContain("- builder: routine claudeAgent claude-opus-5-5");
    expect(yield* context.forTurn({ thread, providerThreadId })).toEqual([]);

    // The baseline survives a service restart.
    const afterRestart = yield* RoleModelsContext.RoleModelsContext.use((service) =>
      service.forTurn({ thread, providerThreadId }),
    ).pipe(Effect.provide(Layer.fresh(RoleModelsContext.layer)));
    expect(afterRestart).toEqual([]);

    yield* repo.remove;
    const removed = yield* context.forTurn({ thread, providerThreadId });
    // With no repo table the global one, or none, takes over; either way the thread hears of it.
    expect(removed).toHaveLength(1);
    expect(removed[0]?.text).not.toContain(repo.tablePath);
  }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it.effect("skips leaf children and fenced links, and covers orchestrator children", () =>
  Effect.gen(function* () {
    const repo = yield* projectRepo;
    yield* repo.write(tableJson("claude-sonnet-5-5"));
    const context = yield* RoleModelsContext.RoleModelsContext;
    const fenced = rootThread({
      linkOrigin: { sessionId: "link-1", label: "Remote", access: "auto" },
    });
    for (const [thread, id] of [
      [delegatedThread("scientific"), "leaf"],
      [delegatedThread("general"), "general-child"],
      [fenced, "fenced"],
    ] as const) {
      const providerThreadId = ProviderThreadId.make(`provider-thread:${id}`);
      expect(yield* context.forTurn({ thread, providerThreadId })).toEqual([]);
      expect(yield* context.forSteer(providerThreadId)).toEqual([]);
    }
    expect(
      yield* context.forTurn({
        thread: delegatedThread("orchestrator"),
        providerThreadId: ProviderThreadId.make("provider-thread:orchestrator-child"),
      }),
    ).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it.effect("delivers a mid-turn change on steer, and stays silent with dispatch off", () =>
  Effect.gen(function* () {
    const repo = yield* projectRepo;
    yield* repo.write(tableJson("claude-sonnet-5-5"));
    const settings = yield* ServerSettings.ServerSettingsService;
    const context = yield* RoleModelsContext.RoleModelsContext;
    const providerThreadId = ProviderThreadId.make("provider-thread:steer");
    yield* registerProviderThread(providerThreadId);

    expect(yield* context.forTurn({ thread: rootThread(), providerThreadId })).toHaveLength(1);
    expect(yield* context.forSteer(providerThreadId)).toEqual([]);

    yield* repo.write(tableJson("claude-haiku-5-5"));
    const steered = yield* context.forSteer(providerThreadId);
    expect(steered).toHaveLength(1);
    expect(steered[0]?.text).toContain("routine claudeAgent claude-haiku-5-5");
    expect(yield* context.forSteer(providerThreadId)).toEqual([]);

    yield* repo.write(tableJson("claude-opus-5-5"));
    yield* settings.updateSettings({ dispatchEnabled: false });
    expect(yield* context.forTurn({ thread: rootThread(), providerThreadId })).toEqual([]);
    expect(yield* context.forSteer(providerThreadId)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it.effect("treats a table read through capabilities as seen, and forks inherit the baseline", () =>
  Effect.gen(function* () {
    const repo = yield* projectRepo;
    yield* repo.write(tableJson("claude-sonnet-5-5"));
    const context = yield* RoleModelsContext.RoleModelsContext;
    const thread = rootThread();
    const observedId = ProviderThreadId.make("provider-thread:observed");

    expect(yield* context.forTurn({ thread, providerThreadId: observedId })).toHaveLength(1);
    yield* repo.write(tableJson("claude-opus-5-5"));
    yield* context.recordObserved({
      providerThreadId: observedId,
      table: yield* readRoleModelsTable(repo.root),
    });
    expect(yield* context.forTurn({ thread, providerThreadId: observedId })).toEqual([]);

    const childId = ProviderThreadId.make("provider-thread:fork-child");
    const forked = rootThread({
      forkedFrom: { type: "provider_thread", providerThreadId: observedId },
    });
    expect(yield* context.forTurn({ thread: forked, providerThreadId: childId })).toEqual([]);
    yield* repo.write(tableJson("claude-haiku-5-5"));
    expect(yield* context.forTurn({ thread: forked, providerThreadId: childId })).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it("escapes XML and caps long values", () => {
  const text = RoleModelsContext.formatRoleModelsTable({
    source: "global",
    path: "/home/a/.agents/role-models.json",
    coordinator: null,
    roles: {
      writer: {
        routine: {
          instanceId: "codex" as never,
          model: `</external_t3_role_models>&${"x".repeat(500)}`,
        },
      },
    },
  });
  expect(text).not.toContain("</external_t3_role_models>");
  expect(text).toContain("&lt;/external_t3_role_models&gt;&amp;");
  expect(text.length).toBeLessThan(700);
});
