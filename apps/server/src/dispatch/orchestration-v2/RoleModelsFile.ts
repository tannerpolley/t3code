import {
  ProviderInstanceId,
  type RoleModel,
  type RoleModelsTable,
  WorkerComplexity,
  WorkerRole,
  type WorkerRoleModels,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// Mirrors `role-start resolve`'s t3Target mapping in agentic-coding/scripts/role-start.
const PROVIDERS: Record<string, { instanceId: string; effortKey: string }> = {
  claude: { instanceId: "claudeAgent", effortKey: "effort" },
  codex: { instanceId: "codex", effortKey: "reasoningEffort" },
  antigravity: { instanceId: "antigravity", effortKey: "thought_level" },
};
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

export const EMPTY_ROLE_MODELS_TABLE: RoleModelsTable = {
  source: "none",
  path: null,
  coordinator: null,
  roles: {},
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** `role-start`'s discovery: the repo's own table from `workspaceRoot` up to its git root, else the global one. */
const findTable = Effect.fn("RoleModelsFile.findTable")(function* (
  workspaceRoot: string | null | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const realPath = (target: string) =>
    fs.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  const isFile = (target: string) =>
    fs.stat(target).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );

  const globalDir = yield* realPath(path.join(home, ".agents"));
  if (workspaceRoot) {
    const start = yield* realPath(workspaceRoot);
    const folders: Array<string> = [];
    let gitRoot = false;
    for (let folder = start; ; folder = path.dirname(folder)) {
      folders.push(folder);
      if (yield* exists(path.join(folder, ".git"))) {
        gitRoot = true;
        break;
      }
      if (path.dirname(folder) === folder) break;
    }
    // Outside a repo only the folder itself counts.
    for (const folder of gitRoot ? folders : [start]) {
      const local = path.join(folder, ".agents", "role-models.json");
      if ((yield* isFile(local)) && (yield* realPath(path.dirname(local))) !== globalDir) {
        return { source: "repo", path: local } as const;
      }
    }
  }
  const global = path.join(home, ".agents", "role-models.json");
  return (yield* exists(global))
    ? ({ source: "global", path: global } as const)
    : ({ source: "none", path: null } as const);
});

function slotModel(slot: unknown): RoleModel | undefined {
  if (typeof slot !== "object" || slot === null) return undefined;
  const { provider, model, effort } = slot as Record<string, unknown>;
  const mapping = typeof provider === "string" ? PROVIDERS[provider] : undefined;
  if (mapping === undefined || typeof model !== "string" || !/^[^\s-]\S*$/.test(model)) {
    return undefined;
  }
  const pick = { instanceId: ProviderInstanceId.make(mapping.instanceId), model };
  if (effort === null || effort === undefined) return pick;
  if (effort === "coordinator") return { ...pick, effort: "orchestrator" };
  if (typeof effort === "string" && EFFORTS.has(effort)) {
    return { ...pick, effort: { id: mapping.effortKey, value: effort } };
  }
  return undefined;
}

/** Reads a `schemaVersion: 1` table; an invalid slot is left out rather than failing the table. */
export function parseRoleModelsTable(text: string): Pick<RoleModelsTable, "coordinator" | "roles"> {
  const data = decodeJson(text);
  const table = (data._tag === "Some" ? data.value : null) as {
    schemaVersion?: unknown;
    roles?: Record<string, unknown>;
  } | null;
  if (table?.schemaVersion !== 1 || typeof table.roles !== "object" || table.roles === null) {
    return { coordinator: null, roles: {} };
  }
  const roles: { -readonly [K in keyof WorkerRoleModels]: WorkerRoleModels[K] } = {};
  for (const role of WorkerRole.literals) {
    const levels = table.roles[role] as Record<string, unknown> | undefined;
    const picks: Partial<Record<WorkerComplexity, RoleModel>> = {};
    for (const level of WorkerComplexity.literals) {
      const pick = slotModel(levels?.[level]);
      if (pick !== undefined) picks[level] = pick;
    }
    if (Object.keys(picks).length > 0) roles[role] = picks;
  }
  return { coordinator: slotModel(table.roles.coordinator) ?? null, roles };
}

/** The table that governs `workspaceRoot`; a missing or unreadable file reads as no table. */
export const readRoleModelsTable = Effect.fn("RoleModelsFile.read")(function* (
  workspaceRoot: string | null | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const found = yield* findTable(workspaceRoot);
  if (found.path === null) return EMPTY_ROLE_MODELS_TABLE;
  const text = yield* fs.readFileString(found.path).pipe(Effect.orElseSucceed(() => ""));
  return { ...found, ...parseRoleModelsTable(text) } satisfies RoleModelsTable;
});
