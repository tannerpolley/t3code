import {
  isDelegatedAppThread,
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import { type ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import {
  readRoleModelsTable,
  ROLE_LEVELS,
  type RoleModel,
  type RoleModelsTable,
  WORKER_ROLES,
} from "./RoleModelsFile.ts";

const ROLE_MODELS_APP_CONTEXT_KEY = "t3_role_models";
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
  const lines = [
    `Role models table (${table.source}: ${escapeXml(table.path ?? "", MAX_PATH_CHARS)}). Each slot is a \`delegate_task\` target: provider instance, model, then its effort option for \`target.options\`; effort=orchestrator means you choose the effort.`,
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
    /** Current role-models.json entry for a coordinator; provider adapters deduplicate by key/digest. */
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
  // Tracks coordinator workspace roots so steers can resolve the project table without a DB column.
  const workspaceByProviderThread = new Map<ProviderThreadId, string>();

  const rememberWorkspace = (providerThreadId: ProviderThreadId, workspaceRoot: string) => {
    workspaceByProviderThread.delete(providerThreadId);
    workspaceByProviderThread.set(providerThreadId, workspaceRoot);
    if (workspaceByProviderThread.size > MAX_TRACKED_PROVIDER_THREADS) {
      workspaceByProviderThread.delete(workspaceByProviderThread.keys().next().value!);
    }
  };

  const readEntry = Effect.fn("RoleModelsContext.readEntry")(function* (workspaceRoot: string) {
    const table = yield* readRoleModelsTable(workspaceRoot).pipe(
      Effect.provide(files),
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
    if (table.path === null) return [];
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
      rememberWorkspace(providerThreadId, project.value.workspaceRoot);
      return yield* readEntry(project.value.workspaceRoot);
    },
    quietly,
  );

  const forSteer: RoleModelsContext["Service"]["forSteer"] = Effect.fn(
    "RoleModelsContext.forSteer",
  )(function* (providerThreadId) {
    const workspaceRoot = workspaceByProviderThread.get(providerThreadId);
    if (workspaceRoot === undefined) return [];
    return yield* readEntry(workspaceRoot);
  }, quietly);

  return RoleModelsContext.of({ forTurn, forSteer });
});

export const layer = Layer.effect(RoleModelsContext, make);
