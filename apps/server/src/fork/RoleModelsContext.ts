import {
  isDelegatedAppThread,
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type ProviderThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import {
  readRoleModelsTable,
  ROLE_LEVELS,
  type RoleModel,
  type RoleModelsTable,
  WORKER_ROLES,
} from "./RoleModelsFile.ts";

const ROLE_MODELS_APP_CONTEXT_KEY = "t3_role_models";
// Baselines live in memory so the database stays upstream's; a restart re-sends the table once.
const MAX_TRACKED_PROVIDER_THREADS = 500;
const MAX_VALUE_CHARS = 120;
const MAX_PATH_CHARS = 300;

interface RoleModelsAppContextEntry {
  readonly key: string;
  readonly text: string;
}

type RoleModelsThread = Pick<
  OrchestrationV2AppThread,
  "projectId" | "lineage" | "delegatedFrom" | "linkOrigin"
>;

const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const quietly = <E>(effect: Effect.Effect<ReadonlyArray<RoleModelsAppContextEntry>, E>) =>
  effect.pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Failed to read the role models table.", { cause }).pipe(Effect.as([])),
    ),
  );

const escapeXml = (text: string, max = MAX_VALUE_CHARS) =>
  (text.length > max ? `${text.slice(0, max)}…` : text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

function formatPick(pick: RoleModel): string {
  const effort =
    pick.effort === undefined
      ? ""
      : pick.effort === "orchestrator"
        ? " effort=orchestrator"
        : ` ${escapeXml(pick.effort.id)}=${escapeXml(pick.effort.value)}`;
  return `${escapeXml(pick.instanceId)} ${escapeXml(pick.model)}${effort}`;
}

function formatRoleModelsTable(table: RoleModelsTable): string {
  if (table.path === null) {
    return "No role-models.json is active now; this supersedes any earlier role models table. Pick `delegate_task` targets yourself.";
  }
  const lines = [
    `Role models table (${table.source}: ${escapeXml(table.path, MAX_PATH_CHARS)}); this supersedes any earlier role models table. Each slot is a \`delegate_task\` target: provider instance, model, then its effort option for \`target.options\`; effort=orchestrator means you choose the effort.`,
  ];
  if (table.coordinator !== null) {
    lines.push(`- coordinator (advisory): ${formatPick(table.coordinator)}`);
  }
  for (const role of WORKER_ROLES) {
    const parts = ROLE_LEVELS.flatMap((level) => {
      const pick = table.roles[role]?.[level];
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
    /** The table on a coordinator's first turn, then again only after the file changes. */
    readonly forTurn: (input: {
      readonly thread: RoleModelsThread;
      readonly providerThreadId: ProviderThreadId;
    }) => Effect.Effect<ReadonlyArray<RoleModelsAppContextEntry>>;
    readonly forSteer: (
      providerThreadId: ProviderThreadId,
    ) => Effect.Effect<ReadonlyArray<RoleModelsAppContextEntry>>;
  }
>()("t3/fork/RoleModelsContext") {}

const make = Effect.gen(function* () {
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const home = yield* HostProcess.HomeDirectory;
  const projects = yield* ProjectStoreV2;
  // Insertion order doubles as recency, so the first key is the stalest.
  const baselines = new Map<
    ProviderThreadId,
    { readonly workspaceRoot: string; readonly json: string }
  >();

  /** Emits the table when it differs from what the thread last saw, and records it as seen. */
  const emitIfChanged = Effect.fn("RoleModelsContext.emitIfChanged")(function* (
    providerThreadId: ProviderThreadId,
    workspaceRoot: string,
  ) {
    const table = yield* readRoleModelsTable(workspaceRoot).pipe(
      Effect.provide(files),
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
    const json = yield* encodeJson(table);
    const baseline = baselines.get(providerThreadId);
    baselines.delete(providerThreadId);
    baselines.set(providerThreadId, { workspaceRoot, json });
    if (baselines.size > MAX_TRACKED_PROVIDER_THREADS) {
      baselines.delete(baselines.keys().next().value!);
    }
    if (baseline?.json === json) return [];
    // A thread's first look at an absent table has nothing to say.
    if (baseline === undefined && table.path === null) return [];
    return [{ key: ROLE_MODELS_APP_CONTEXT_KEY, text: formatRoleModelsTable(table) }];
  });

  const forTurn: RoleModelsContext["Service"]["forTurn"] = Effect.fn("RoleModelsContext.forTurn")(
    function* ({ thread, providerThreadId }) {
      if (
        isDelegatedAppThread(thread) ||
        (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin))
      ) {
        return [];
      }
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return [];
      return yield* emitIfChanged(providerThreadId, project.value.workspaceRoot);
    },
    quietly,
  );

  const forSteer: RoleModelsContext["Service"]["forSteer"] = Effect.fn(
    "RoleModelsContext.forSteer",
  )(function* (providerThreadId) {
    // Only threads a turn already recorded are coordinators with a known project.
    const baseline = baselines.get(providerThreadId);
    if (baseline === undefined) return [];
    return yield* emitIfChanged(providerThreadId, baseline.workspaceRoot);
  }, quietly);

  return RoleModelsContext.of({ forTurn, forSteer });
});

export const layer = Layer.effect(RoleModelsContext, make);
