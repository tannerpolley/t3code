// oxlint-disable effecttsgo/node-builtin-import -- Test fixture creates temporary directories synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as RoleModelsContext from "./RoleModelsContext.ts";

const database = Sqlite.layerMemory.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);
const projectId = ProjectId.make("project:roles");

const rootThread = (
  overrides: Partial<
    Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom" | "linkOrigin">
  > = {},
) => ({
  projectId,
  lineage: {
    rootThreadId: ThreadId.make("thread:root"),
    parentThreadId: null,
    relationshipToParent: null,
  },
  ...overrides,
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

/** A git repo registered as the project; the home folder never exists, so no global table leaks in. */
const setup = Effect.gen(function* () {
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
  const context = yield* Effect.service(RoleModelsContext.RoleModelsContext).pipe(
    Effect.provide(RoleModelsContext.layer.pipe(Layer.provide(ProjectStore.layer))),
    Effect.provideService(HostProcess.HomeDirectory, NodePath.join(root, "no-home")),
  );
  return {
    context,
    tablePath,
    write: (text: string) => Effect.sync(() => NodeFS.writeFileSync(tablePath, text)),
    remove: Effect.sync(() => NodeFS.rmSync(tablePath)),
  };
});

it.effect(
  "returns current role-models.json state on turns and steers so adapters handle dedup and compaction",
  () =>
    Effect.gen(function* () {
      const { context, tablePath, write, remove } = yield* setup;
      const providerThreadId = ProviderThreadId.make("provider-thread:coordinator");
      const thread = rootThread();

      // No table yet: nothing to emit.
      expect(yield* context.forTurn({ thread, providerThreadId })).toEqual([]);

      yield* write(tableJson("claude-sonnet-5-5"));
      const first = yield* context.forTurn({ thread, providerThreadId });
      expect(first).toHaveLength(1);
      expect(first[0]?.key).toBe("t3_role_models");
      expect(first[0]?.text).toContain(`Role models table (repo: ${tablePath})`);
      expect(first[0]?.text).toContain(
        "- coordinator (advisory): claudeAgent claude-opus-5-5 effort=orchestrator",
      );
      expect(first[0]?.text).toContain(
        "- builder: routine claudeAgent claude-sonnet-5-5 effort=high; complex codex gpt-6.2-sol reasoningEffort=medium",
      );
      // Repeated turns and steers return the same entry so adapters can dedup, defer past slash
      // commands, and restore after compaction.
      expect(yield* context.forTurn({ thread, providerThreadId })).toEqual(first);
      expect(yield* context.forSteer(providerThreadId)).toEqual(first);

      yield* write(tableJson("claude-opus-5-5"));
      const steered = yield* context.forSteer(providerThreadId);
      expect(steered[0]?.text).toContain("- builder: routine claudeAgent claude-opus-5-5");

      yield* write(tableJson("<b>&"));
      expect((yield* context.forTurn({ thread, providerThreadId }))[0]?.text).toContain(
        "routine claudeAgent &lt;b&gt;&amp; effort=high",
      );

      yield* remove;
      expect(yield* context.forTurn({ thread, providerThreadId })).toEqual([]);
      expect(yield* context.forSteer(providerThreadId)).toEqual([]);
    }).pipe(Effect.provide(database)),
);

it.effect("stays quiet for delegated, fenced and unseen threads", () =>
  Effect.gen(function* () {
    const { context, write } = yield* setup;
    yield* write(tableJson("claude-sonnet-5-5"));
    const subagent = rootThread({
      lineage: {
        rootThreadId: ThreadId.make("thread:root"),
        parentThreadId: ThreadId.make("thread:root"),
        relationshipToParent: "subagent",
      },
    });
    const fenced = rootThread({ linkOrigin: { sessionId: "link-session", label: "Laptop" } });
    for (const thread of [subagent, fenced]) {
      expect(
        yield* context.forTurn({ thread, providerThreadId: ProviderThreadId.make("pt:child") }),
      ).toEqual([]);
    }
    expect(yield* context.forSteer(ProviderThreadId.make("pt:child"))).toEqual([]);

    const fullAccess = rootThread({
      linkOrigin: { sessionId: "link-session", label: "Laptop", access: "full-access" },
    });
    expect(
      yield* context.forTurn({
        thread: fullAccess,
        providerThreadId: ProviderThreadId.make("pt:linked"),
      }),
    ).toHaveLength(1);
  }).pipe(Effect.provide(database)),
);
