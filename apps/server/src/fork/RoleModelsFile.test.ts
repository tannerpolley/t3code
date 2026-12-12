// oxlint-disable effecttsgo/node-builtin-import -- Test fixture creates temporary directories synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { parseRoleModelsTable, readRoleModelsTable as readTable } from "./RoleModelsFile.ts";

const readRoleModelsTable = (workspaceRoot: string, home: string) =>
  readTable(workspaceRoot).pipe(Effect.provideService(HostProcess.HomeDirectory, home));

const slot = (provider: string, model: string, effort: string | null) => ({
  provider,
  model,
  effort,
});

const table = (builder: ReturnType<typeof slot>) =>
  JSON.stringify({
    schemaVersion: 1,
    roles: {
      coordinator: slot("antigravity", "gemini-4-neon", "coordinator"),
      builder: { routine: builder, complex: slot("codex", "gpt-6.2-sol", null) },
      reviewer: { routine: slot("nope", "x", "high"), complex: slot("claude", "-bad", "high") },
    },
  });

function scratch() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "role-models-"));
  const write = (path: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, path), text);
  };
  return { root, write, [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true }) };
}

it("maps providers, effort keys and the coordinator sentinel, and drops invalid slots", () => {
  expect(parseRoleModelsTable(table(slot("claude", "claude-sonnet-5-5", "high")))).toEqual({
    coordinator: { instanceId: "antigravity", model: "gemini-4-neon", effort: "orchestrator" },
    roles: {
      builder: {
        routine: {
          instanceId: "claudeAgent",
          model: "claude-sonnet-5-5",
          effort: { id: "effort", value: "high" },
        },
        complex: { instanceId: "codex", model: "gpt-6.2-sol" },
      },
    },
  });
  expect(
    parseRoleModelsTable(
      JSON.stringify({
        schemaVersion: 1,
        roles: { scout: { complex: slot("antigravity", "gemini-4-hydrogen", "medium") } },
      }),
    ).roles.scout?.complex?.effort,
  ).toEqual({ id: "thought_level", value: "medium" });
  expect(parseRoleModelsTable("{not json")).toEqual({ coordinator: null, roles: {} });
  expect(parseRoleModelsTable(JSON.stringify({ schemaVersion: 2, roles: {} }))).toEqual({
    coordinator: null,
    roles: {},
  });
});

it.effect("finds the repo table up to the git root, else the global one, else none", () =>
  Effect.gen(function* () {
    using dir = scratch();
    const home = NodePath.join(dir.root, "home");
    const repo = NodePath.join(dir.root, "repo");
    const nested = NodePath.join(repo, "packages", "app");
    NodeFS.mkdirSync(nested, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(repo, ".git"));

    expect(yield* readRoleModelsTable(nested, home)).toEqual({
      source: "none",
      path: null,
      coordinator: null,
      roles: {},
    });

    dir.write("home/.agents/role-models.json", table(slot("claude", "claude-opus-5-5", "high")));
    const global = yield* readRoleModelsTable(nested, home);
    expect(global.source).toBe("global");
    expect(global.path).toBe(NodePath.join(home, ".agents", "role-models.json"));
    // The home folder's own table is the global one, never a repo table.
    expect(yield* readRoleModelsTable(home, home)).toEqual(global);

    // A table above the git root does not count as the repo's own.
    dir.write(".agents/role-models.json", table(slot("codex", "outside", "low")));
    expect((yield* readRoleModelsTable(nested, home)).source).toBe("global");

    dir.write("repo/.agents/role-models.json", table(slot("codex", "gpt-6-luna", "low")));
    const repoTable = yield* readRoleModelsTable(nested, home);
    expect(repoTable.source).toBe("repo");
    expect(repoTable.path).toBe(NodePath.join(repo, ".agents", "role-models.json"));
    expect(repoTable.roles.builder?.routine).toEqual({
      instanceId: "codex",
      model: "gpt-6-luna",
      effort: { id: "reasoningEffort", value: "low" },
    });

    // Outside a repo only the folder itself counts.
    const loose = NodePath.join(dir.root, "loose", "child");
    NodeFS.mkdirSync(loose, { recursive: true });
    dir.write("loose/.agents/role-models.json", table(slot("codex", "parent", "low")));
    expect((yield* readRoleModelsTable(loose, home)).source).toBe("global");

    dir.write("home/.agents/role-models.json", "{broken");
    expect(yield* readRoleModelsTable(loose, home)).toEqual({
      source: "global",
      path: NodePath.join(home, ".agents", "role-models.json"),
      coordinator: null,
      roles: {},
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
