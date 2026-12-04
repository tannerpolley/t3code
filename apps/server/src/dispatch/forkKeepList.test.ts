// An upstream sync can drop fork code without a conflict or a type error. These catch that.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ServerSettings, ServerSettingsPatch } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { forkMigrationManifest } from "../persistence/ForkMigrations.ts";
import { migrationManifest } from "../persistence/Migrations.ts";
import * as Sqlite from "../persistence/Sqlite.ts";

describe("fork keep list", () => {
  it("keeps fork migrations out of upstream's manifest", () => {
    const upstream = new Set<string>(migrationManifest.map(([, name]) => name));
    const fork = new Set<string>([
      "LatestProviderTurnUsage",
      "RecentUsageActivity",
      "BackgroundJobs",
      ...forkMigrationManifest.map(([, name]) => name),
    ]);
    assert.deepStrictEqual(
      [...fork].filter((name) => upstream.has(name)),
      [],
    );
  });

  it.effect("runs the fork's migrations when the server opens its database", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM t3_fork_migrations ORDER BY migration_id`,
        forkMigrationManifest.map(([migration_id, name]) => ({ migration_id, name })),
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM background_jobs`, []);
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it("keeps fork settings readable and writable, with Dispatch on by default", () => {
    assert.isTrue(DEFAULT_SERVER_SETTINGS.dispatchEnabled);
    const settings = {
      dispatchEnabled: false,
      coordinatorReadyPickup: true,
      verifyDelegatedTasks: true,
      roleModels: { coordinator: { instanceId: "codex", model: "gpt-5.4" } },
      threadRetirementRuns: 5,
      autoStartFreshOnRetirement: false,
      codexDefaultSpeed: "fast",
      autoUseExpiringResetCredits: true,
      notificationNtfyTopic: "alerts",
    };
    for (const schema of [ServerSettings, ServerSettingsPatch]) {
      const decoded: object = Schema.decodeUnknownSync(schema)(settings);
      assert.deepInclude(decoded, settings);
    }
  });

  it.effect("keeps every path the fork guide's keep list names", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.resolve(import.meta.dirname, "../../../..");
      const guide = yield* fs.readFileString(path.join(root, "docs/operations/fork.md"));
      const keepList = /^## Keep list$([\s\S]*?)^## /m.exec(guide)?.[1] ?? "";
      const paths = [...keepList.matchAll(/`((?:apps|packages|workflows)\/[^`\s]+)`/g)].map(
        (match) => match[1]!,
      );
      // The workflow loader only reads the root of workflows/.
      assert.includeMembers(paths, ["workflows/issue-pipeline.ts", "workflows/merge-cleanup.ts"]);
      const missing = yield* Effect.filter(paths, (file) =>
        fs.exists(path.join(root, file)).pipe(Effect.map((exists) => !exists)),
      );
      assert.deepStrictEqual(missing, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
