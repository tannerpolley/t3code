import {
  DelegationComplexity,
  DelegationModelRole,
  isDelegatedAppThread,
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type ProviderThreadId,
  type RoleModel,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { availableRoleModels } from "../../mcp/delegatedTaskModes.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";

export const ROLE_MODELS_APP_CONTEXT_KEY = "t3_role_models";

export interface RoleModelsAppContextEntry {
  readonly key: typeof ROLE_MODELS_APP_CONTEXT_KEY;
  readonly text: string;
}

export type DelegationRoleModels = ReturnType<typeof availableRoleModels>;

type RoleModelsThread = Pick<
  OrchestrationV2AppThread,
  "lineage" | "delegatedFrom" | "delegatedRole" | "linkOrigin" | "forkedFrom"
>;

interface StoredRoleModelsRow {
  readonly baseline_json: string;
  readonly diverged: number;
}

const escapeXml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const canDelegateWithRoleModels = (
  thread: Pick<RoleModelsThread, "lineage" | "delegatedFrom" | "delegatedRole" | "linkOrigin">,
): boolean =>
  (!isDelegatedAppThread(thread) || thread.delegatedRole === "orchestrator") &&
  (thread.linkOrigin === undefined || !linkOriginIsFenced(thread.linkOrigin));

function normalizeRoleModel(pick: RoleModel): RoleModel {
  return {
    instanceId: pick.instanceId,
    model: pick.model,
    ...(pick.effort === undefined
      ? {}
      : {
          effort:
            pick.effort === "orchestrator"
              ? "orchestrator"
              : { id: pick.effort.id, value: pick.effort.value },
        }),
  };
}

const encodeRoleModelsJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

function canonicalRoleModels(roleModels: DelegationRoleModels): DelegationRoleModels {
  const canonical: DelegationRoleModels = {};
  for (const role of DelegationModelRole.literals) {
    const levels = roleModels[role];
    if (levels === undefined) continue;
    const normalizedLevels: { routine?: RoleModel; complex?: RoleModel } = {};
    for (const complexity of DelegationComplexity.literals) {
      const pick = levels[complexity];
      if (pick !== undefined) {
        normalizedLevels[complexity] = normalizeRoleModel(pick);
      }
    }
    if (normalizedLevels.routine !== undefined || normalizedLevels.complex !== undefined) {
      canonical[role] = normalizedLevels;
    }
  }
  return canonical;
}

function formatRolePick(pick: RoleModel): string {
  const effort =
    pick.effort === undefined
      ? ""
      : pick.effort === "orchestrator"
        ? " (effort=orchestrator)"
        : ` (${escapeXml(pick.effort.id)}=${escapeXml(String(pick.effort.value))})`;
  return `provider=${escapeXml(pick.instanceId)} model=${escapeXml(pick.model)}${effort}`;
}

export function formatRoleModelsUpdate(roleModels: DelegationRoleModels): string {
  const canonical = canonicalRoleModels(roleModels);
  const lines: Array<string> = [];
  for (const role of DelegationModelRole.literals) {
    const levels = canonical[role];
    if (levels === undefined) continue;
    const parts: Array<string> = [];
    for (const complexity of DelegationComplexity.literals) {
      const pick = levels[complexity];
      if (pick !== undefined) {
        parts.push(`${complexity}: ${formatRolePick(pick)}`);
      }
    }
    if (parts.length > 0) {
      lines.push(`- ${role}: ${parts.join("; ")}`);
    }
  }
  const header =
    "Role models settings changed; this supersedes any earlier `orchestrator_capabilities.roleModels` snapshot.";
  if (lines.length === 0) {
    return `${header} No delegation role models are currently configured.`;
  }
  return `${header} Current \`roleModels\` for \`delegate_task\`:\n${lines.join("\n")}\nUnlisted roles have no configured role model.`;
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
    readonly recordObserved: (input: {
      readonly providerThreadId: ProviderThreadId;
      readonly roleModels: DelegationRoleModels;
    }) => Effect.Effect<void>;
  }
>()("t3/dispatch/orchestration-v2/RoleModelsContext") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);

  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_role_models_context (
      provider_thread_id TEXT PRIMARY KEY,
      baseline_json TEXT NOT NULL,
      diverged INTEGER NOT NULL DEFAULT 0
    )
  `;

  const currentSnapshot = Effect.gen(function* () {
    const settings = yield* Effect.option(serverSettings.getSettings);
    if (Option.isNone(settings) || settings.value.dispatchEnabled === false) {
      return null;
    }
    const providers = Option.isSome(providerRegistry)
      ? yield* providerRegistry.value.getProviders.pipe(Effect.orElseSucceed(() => []))
      : [];
    const roleModels = canonicalRoleModels(availableRoleModels(settings.value, providers));
    const json = yield* encodeRoleModelsJson(roleModels).pipe(Effect.option);
    if (Option.isNone(json)) return null;
    return {
      roleModels,
      json: json.value,
    };
  });

  const readRow = (providerThreadId: ProviderThreadId) =>
    sql<StoredRoleModelsRow>`
      SELECT baseline_json, diverged
      FROM thread_role_models_context
      WHERE provider_thread_id = ${providerThreadId}
      LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]));

  const markDiverged = (providerThreadId: ProviderThreadId) => sql`
    UPDATE thread_role_models_context
    SET diverged = 1
    WHERE provider_thread_id = ${providerThreadId} AND diverged = 0
  `;

  const evaluateExisting = Effect.fn("RoleModelsContext.evaluateExisting")(function* (
    providerThreadId: ProviderThreadId,
    row: StoredRoleModelsRow,
    current: { readonly roleModels: DelegationRoleModels; readonly json: string },
  ) {
    if (row.diverged === 0 && row.baseline_json === current.json) {
      return [] as ReadonlyArray<RoleModelsAppContextEntry>;
    }
    if (row.diverged === 0) {
      yield* markDiverged(providerThreadId);
    }
    return [
      {
        key: ROLE_MODELS_APP_CONTEXT_KEY,
        text: formatRoleModelsUpdate(current.roleModels),
      },
    ] as const;
  });

  const forTurn: RoleModelsContext["Service"]["forTurn"] = Effect.fn("RoleModelsContext.forTurn")(
    function* (input) {
      if (!canDelegateWithRoleModels(input.thread)) return [];
      const current = yield* currentSnapshot;
      if (current === null) return [];

      return yield* Effect.gen(function* () {
        const existing = yield* readRow(input.providerThreadId);
        if (existing !== undefined) {
          return yield* evaluateExisting(input.providerThreadId, existing, current);
        }

        const forkedParent =
          input.thread.forkedFrom?.type === "provider_thread"
            ? yield* readRow(input.thread.forkedFrom.providerThreadId)
            : undefined;
        if (forkedParent !== undefined) {
          const diverged =
            forkedParent.diverged !== 0 || forkedParent.baseline_json !== current.json ? 1 : 0;
          yield* sql`
            INSERT INTO thread_role_models_context (provider_thread_id, baseline_json, diverged)
            VALUES (${input.providerThreadId}, ${forkedParent.baseline_json}, ${diverged})
            ON CONFLICT(provider_thread_id) DO NOTHING
          `;
          if (diverged === 0) return [];
          return [
            {
              key: ROLE_MODELS_APP_CONTEXT_KEY,
              text: formatRoleModelsUpdate(current.roleModels),
            },
          ] as const;
        }

        yield* sql`
          INSERT INTO thread_role_models_context (provider_thread_id, baseline_json, diverged)
          VALUES (${input.providerThreadId}, ${current.json}, 0)
          ON CONFLICT(provider_thread_id) DO NOTHING
        `;
        return [] as ReadonlyArray<RoleModelsAppContextEntry>;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to read or update thread role models context.", { cause }).pipe(
            Effect.as([] as ReadonlyArray<RoleModelsAppContextEntry>),
          ),
        ),
      );
    },
  );

  const forSteer: RoleModelsContext["Service"]["forSteer"] = Effect.fn(
    "RoleModelsContext.forSteer",
  )(function* (providerThreadId) {
    const current = yield* currentSnapshot;
    if (current === null) return [];

    return yield* Effect.gen(function* () {
      const existing = yield* readRow(providerThreadId);
      if (existing === undefined) return [];
      return yield* evaluateExisting(providerThreadId, existing, current);
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read thread role models context for steer.", { cause }).pipe(
          Effect.as([] as ReadonlyArray<RoleModelsAppContextEntry>),
        ),
      ),
    );
  });

  const recordObserved: RoleModelsContext["Service"]["recordObserved"] = Effect.fn(
    "RoleModelsContext.recordObserved",
  )(function* (input) {
    const settings = yield* Effect.option(serverSettings.getSettings);
    if (Option.isNone(settings) || settings.value.dispatchEnabled === false) return;
    const json = yield* encodeRoleModelsJson(canonicalRoleModels(input.roleModels)).pipe(
      Effect.option,
    );
    if (Option.isNone(json)) return;
    // Only refresh the pre-divergence baseline so already-diverged threads keep emitting for adapter dedup.
    yield* sql`
      INSERT INTO thread_role_models_context (provider_thread_id, baseline_json, diverged)
      VALUES (${input.providerThreadId}, ${json.value}, 0)
      ON CONFLICT(provider_thread_id) DO UPDATE
      SET baseline_json = excluded.baseline_json
      WHERE diverged = 0
    `.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to record observed thread role models.", { cause }),
      ),
    );
  });

  return RoleModelsContext.of({ forTurn, forSteer, recordObserved });
});

export const layer = Layer.effect(RoleModelsContext, make);
