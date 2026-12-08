import {
  isDelegatedAppThread,
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type ProjectId,
  type ProviderThreadId,
  type RoleModel,
  type RoleModelsTable,
  WorkerComplexity,
  WorkerRole,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../../serverSettings.ts";
import { readRoleModelsTable } from "./RoleModelsFile.ts";

export const ROLE_MODELS_APP_CONTEXT_KEY = "t3_role_models";

export interface RoleModelsAppContextEntry {
  readonly key: typeof ROLE_MODELS_APP_CONTEXT_KEY;
  readonly text: string;
}

type RoleModelsThread = Pick<
  OrchestrationV2AppThread,
  "projectId" | "lineage" | "delegatedFrom" | "delegatedRole" | "linkOrigin" | "forkedFrom"
>;

const encodeTableJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const MAX_VALUE_CHARS = 120;
const MAX_PATH_CHARS = 300;

const escapeXml = (text: string, max = MAX_VALUE_CHARS) =>
  (text.length > max ? `${text.slice(0, max)}…` : text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

export const canDelegateWithRoleModels = (
  thread: Pick<RoleModelsThread, "lineage" | "delegatedFrom" | "delegatedRole" | "linkOrigin">,
): boolean =>
  (!isDelegatedAppThread(thread) || thread.delegatedRole === "orchestrator") &&
  (thread.linkOrigin === undefined || !linkOriginIsFenced(thread.linkOrigin));

function formatPick(pick: RoleModel): string {
  const effort =
    pick.effort === undefined
      ? ""
      : pick.effort === "orchestrator"
        ? " effort=orchestrator"
        : ` ${escapeXml(pick.effort.id)}=${escapeXml(String(pick.effort.value))}`;
  return `${escapeXml(pick.instanceId)} ${escapeXml(pick.model)}${effort}`;
}

export function formatRoleModelsTable(table: RoleModelsTable): string {
  if (table.path === null) {
    return "No role-models.json is active now; this supersedes any earlier role models table. Pick `delegate_task` targets yourself.";
  }
  const lines = [
    `Role models table (${table.source}: ${escapeXml(table.path, MAX_PATH_CHARS)}); this supersedes any earlier role models table or \`orchestrator_capabilities.roleModels\` snapshot. Each slot is a \`delegate_task\` target: providerInstanceId, model, then its effort option; effort=orchestrator means you choose the effort.`,
  ];
  if (table.coordinator !== null) {
    lines.push(`- coordinator (advisory): ${formatPick(table.coordinator)}`);
  }
  for (const role of WorkerRole.literals) {
    const levels = table.roles[role];
    const parts = WorkerComplexity.literals.flatMap((level) => {
      const pick = levels?.[level];
      return pick === undefined ? [] : [`${level} ${formatPick(pick)}`];
    });
    if (parts.length > 0) lines.push(`- ${role}: ${parts.join("; ")}`);
  }
  if (lines.length === 1) lines.push("The table has no valid slots.");
  return lines.join("\n");
}

export class RoleModelsContext extends Context.Service<
  RoleModelsContext,
  {
    readonly forTurn: (input: {
      readonly thread: RoleModelsThread;
      readonly providerThreadId: ProviderThreadId;
    }) => Effect.Effect<ReadonlyArray<RoleModelsAppContextEntry>>;
    readonly forSteer: (
      providerThreadId: ProviderThreadId,
    ) => Effect.Effect<ReadonlyArray<RoleModelsAppContextEntry>>;
    /** The table a coordinator just read from `orchestrator_capabilities`, so its next turn stays quiet. */
    readonly recordObserved: (input: {
      readonly providerThreadId: ProviderThreadId;
      readonly table: RoleModelsTable;
    }) => Effect.Effect<void>;
  }
>()("t3/dispatch/orchestration-v2/RoleModelsContext") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  // `diverged` is unused since the table moved to role-models.json; kept so existing databases load.
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_role_models_context (
      provider_thread_id TEXT PRIMARY KEY,
      baseline_json TEXT NOT NULL,
      diverged INTEGER NOT NULL DEFAULT 0
    )
  `;

  const dispatchEnabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.dispatchEnabled !== false),
    Effect.orElseSucceed(() => false),
  );

  const snapshot = Effect.fn("RoleModelsContext.snapshot")(function* (
    workspaceRoot: string | undefined,
  ) {
    const table = yield* readRoleModelsTable(workspaceRoot).pipe(Effect.provide(files));
    return { table, json: yield* encodeTableJson(table) };
  });

  const projectRoot = (projectId: ProjectId) =>
    sql<{ readonly workspace_root: string }>`
      SELECT workspace_root FROM projection_projects WHERE project_id = ${projectId} LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]?.workspace_root));

  const providerThreadRoot = (providerThreadId: ProviderThreadId) =>
    sql<{ readonly workspace_root: string }>`
      SELECT p.workspace_root
      FROM orchestration_v2_projection_provider_threads pt
      JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
      JOIN projection_projects p ON p.project_id = t.project_id
      WHERE pt.provider_thread_id = ${providerThreadId}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]?.workspace_root));

  const readBaseline = (providerThreadId: ProviderThreadId) =>
    sql<{ readonly baseline_json: string }>`
      SELECT baseline_json FROM thread_role_models_context
      WHERE provider_thread_id = ${providerThreadId}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]?.baseline_json));

  const storeBaseline = (providerThreadId: ProviderThreadId, json: string) => sql`
    INSERT INTO thread_role_models_context (provider_thread_id, baseline_json, diverged)
    VALUES (${providerThreadId}, ${json}, 0)
    ON CONFLICT(provider_thread_id) DO UPDATE SET baseline_json = excluded.baseline_json
  `;

  /** Emits the table when it differs from what the thread last saw, and records it as seen. */
  const emitIfChanged = Effect.fn("RoleModelsContext.emitIfChanged")(function* (
    providerThreadId: ProviderThreadId,
    baseline: string | undefined,
    current: { readonly table: RoleModelsTable; readonly json: string },
  ) {
    if (baseline === current.json) return [] as ReadonlyArray<RoleModelsAppContextEntry>;
    yield* storeBaseline(providerThreadId, current.json);
    // A thread's first look at an absent table has nothing to say.
    if (baseline === undefined && current.table.path === null) return [];
    return [
      { key: ROLE_MODELS_APP_CONTEXT_KEY, text: formatRoleModelsTable(current.table) },
    ] as const;
  });

  const quietly =
    (message: string) =>
    <E, R>(effect: Effect.Effect<ReadonlyArray<RoleModelsAppContextEntry>, E, R>) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning(message, { cause }).pipe(
            Effect.as([] as ReadonlyArray<RoleModelsAppContextEntry>),
          ),
        ),
      );

  const forTurn: RoleModelsContext["Service"]["forTurn"] = Effect.fn("RoleModelsContext.forTurn")(
    function* (input) {
      if (!canDelegateWithRoleModels(input.thread) || !(yield* dispatchEnabled)) return [];
      return yield* Effect.gen(function* () {
        const current = yield* snapshot(yield* projectRoot(input.thread.projectId));
        const own = yield* readBaseline(input.providerThreadId);
        // A fork already carries the table its parent saw in its history.
        const baseline =
          own ??
          (input.thread.forkedFrom?.type === "provider_thread"
            ? yield* readBaseline(input.thread.forkedFrom.providerThreadId)
            : undefined);
        if (own === undefined && baseline !== undefined) {
          yield* storeBaseline(input.providerThreadId, baseline);
        }
        return yield* emitIfChanged(input.providerThreadId, baseline, current);
      }).pipe(quietly("Failed to read or update thread role models context."));
    },
  );

  const forSteer: RoleModelsContext["Service"]["forSteer"] = Effect.fn(
    "RoleModelsContext.forSteer",
  )(function* (providerThreadId) {
    if (!(yield* dispatchEnabled)) return [];
    return yield* Effect.gen(function* () {
      const baseline = yield* readBaseline(providerThreadId);
      if (baseline === undefined) return [];
      // Without its project, a steer could compare against the wrong table; the next turn checks.
      const workspaceRoot = yield* providerThreadRoot(providerThreadId);
      if (workspaceRoot === undefined) return [];
      const current = yield* snapshot(workspaceRoot);
      return yield* emitIfChanged(providerThreadId, baseline, current);
    }).pipe(quietly("Failed to read thread role models context for steer."));
  });

  const recordObserved: RoleModelsContext["Service"]["recordObserved"] = Effect.fn(
    "RoleModelsContext.recordObserved",
  )(function* (input) {
    if (!(yield* dispatchEnabled)) return;
    const json = yield* encodeTableJson(input.table).pipe(Effect.option);
    if (Option.isNone(json)) return;
    yield* storeBaseline(input.providerThreadId, json.value).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to record observed thread role models.", { cause }),
      ),
    );
  });

  return RoleModelsContext.of({ forTurn, forSteer, recordObserved });
});

export const layer = Layer.effect(RoleModelsContext, make);
