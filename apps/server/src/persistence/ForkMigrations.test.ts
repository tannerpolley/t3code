import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { isRunningDatabaseMigrations } from "@t3tools/shared/databaseMigrationLog";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import { BUILD_MIGRATION_HEAD, databaseMigrationHead } from "./databaseMigrationHead.ts";
import { forkMigrationManifest } from "./ForkMigrations.ts";
import LatestProviderTurnUsage from "./ForkMigrations/101_LatestProviderTurnUsage.ts";
import RecentUsageActivity from "./ForkMigrations/102_RecentUsageActivity.ts";
import BackgroundJobs from "./ForkMigrations/103_BackgroundJobs.ts";
import { hasPendingMigrations, migrationManifest, runMigrations } from "./Migrations.ts";

type Entry = readonly [id: number, name: string];

// Upstream's migrations at and after the fork's old ids. Once a sync brings them in, the manifest
// holds them and these cases run the real ones.
const UPSTREAM_AFTER_121: ReadonlyArray<Entry> = [
  [122, "WorkflowOpenedRunReceipts"],
  [123, "WorkflowRunTagIndex"],
  [124, "PullRequestThreadIndex"],
  [125, "WorkflowRunReferenceLookup"],
  [126, "ScheduledTaskPendingOutcome"],
];

const upstreamAfter = (id: number) => migrationManifest.filter((entry) => entry[0] > id);

const ledger = (table: "effect_sql_migrations" | "t3_fork_migrations") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
    `;
    return rows.map((row): Entry => [row.migration_id, row.name]);
  });

const hasForkLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`SELECT 1 FROM sqlite_master WHERE name = 't3_fork_migrations'`;
  return tables.length > 0;
});

const forkSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE name IN (
      'background_jobs', 'background_jobs_status_wake_idx', 'background_jobs_thread_idx',
      'orchestration_v2_projection_provider_turns_usage_idx',
      'orchestration_v2_projection_provider_turns_activity_idx'
    ) ORDER BY name
  `;
  return rows.map((row) => row.name);
});

const FORK_SCHEMA = [
  "background_jobs",
  "background_jobs_status_wake_idx",
  "background_jobs_thread_idx",
  "orchestration_v2_projection_provider_turns_activity_idx",
  "orchestration_v2_projection_provider_turns_usage_idx",
];

const runUpstream = (migrations: Parameters<typeof Migrator.fromRecord>[0]) =>
  Migrator.make({})({ loader: Migrator.fromRecord(migrations) });

// What fork builds before t3_fork_migrations left behind.
const seedLegacyForkHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 121 });
  yield* runUpstream({
    "122_LatestProviderTurnUsage": LatestProviderTurnUsage,
    "123_RecentUsageActivity": RecentUsageActivity,
    "124_BackgroundJobs": BackgroundJobs,
  });
  yield* sql`
    UPDATE effect_sql_migrations SET created_at = '2026-12-01 00:00:0' || (migration_id - 121)
    WHERE migration_id > 121
  `;
  yield* sql`
    INSERT INTO background_jobs
      (job_id, thread_id, started_by_thread_id, unit, label, command, cwd, status, started_at, wake)
    VALUES ('job-1', 'thread-1', 'thread-1', 'unit-1', 'Build', 'true', '/tmp', 'running',
      '2026-12-01', 'pending')
  `;
});

describe("fork migrations", () => {
  it.effect("creates the fork schema in its own ledger on a new database", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* runMigrations(), migrationManifest);

      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger("t3_fork_migrations"), forkMigrationManifest);
      assert.deepStrictEqual(yield* forkSchema, FORK_SCHEMA);
      assert.isFalse(yield* hasPendingMigrations());
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("moves the fork's rows out of upstream's ledger, leaving their ids to upstream", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const databasePath = `${yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-ledger-" })}/statev2.sqlite`;

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedLegacyForkHistory;
        const jobs = yield* sql`SELECT * FROM background_jobs`;
        assert.lengthOf(jobs, 1);

        // An update checks the database before the new build's startup can repair it.
        assert.equal(databaseMigrationHead(databasePath), BUILD_MIGRATION_HEAD);
        assert.equal(
          runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL }).status,
          "ready",
        );

        assert.isTrue(yield* hasPendingMigrations());
        let output = "";
        const logger = Logger.make(({ message }) => {
          output += `${String(message)}\n`;
        });
        assert.deepStrictEqual(
          yield* runMigrations().pipe(
            Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          ),
          upstreamAfter(121),
        );
        assert.include(output, "Moved fork migrations");
        // The desktop waits past its readiness budget until the finished line arrives.
        assert.isFalse(isRunningDatabaseMigrations(output));

        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
        assert.deepStrictEqual(
          yield* sql`SELECT migration_id, name, created_at FROM t3_fork_migrations
            WHERE migration_id >= 101 ORDER BY migration_id`,
          [
            {
              migration_id: 101,
              name: "LatestProviderTurnUsage",
              created_at: "2026-12-01 00:00:01",
            },
            {
              migration_id: 102,
              name: "RecentUsageActivity",
              created_at: "2026-12-01 00:00:02",
            },
            { migration_id: 103, name: "BackgroundJobs", created_at: "2026-12-01 00:00:03" },
          ],
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM background_jobs`, jobs);
        assert.deepStrictEqual(yield* forkSchema, FORK_SCHEMA);

        // query_only rejects BEGIN IMMEDIATE, so this also proves a second start writes nothing.
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        yield* sql`PRAGMA query_only = OFF`;

        const upstream = UPSTREAM_AFTER_121.filter(([id]) => id > BUILD_MIGRATION_HEAD);
        const ran: Array<string> = [];
        assert.deepStrictEqual(
          yield* runUpstream(
            Object.fromEntries(
              upstream.map(([id, name]) => [`${id}_${name}`, Effect.sync(() => ran.push(name))]),
            ),
          ),
          upstream,
        );
        assert.deepStrictEqual(
          ran,
          upstream.map(([, name]) => name),
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), [
          ...migrationManifest,
          ...upstream,
        ]);
        assert.deepStrictEqual(yield* ledger("t3_fork_migrations"), forkMigrationManifest);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("finishes a history that stopped partway through the fork's old ids", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 121 });
      yield* runUpstream({ "122_LatestProviderTurnUsage": LatestProviderTurnUsage });

      assert.deepStrictEqual(yield* runMigrations(), upstreamAfter(121));
      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger("t3_fork_migrations"), forkMigrationManifest);
      assert.deepStrictEqual(yield* forkSchema, FORK_SCHEMA);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("moves every row or none", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacyForkHistory;
      const before = yield* ledger("effect_sql_migrations");
      yield* sql`
        CREATE TRIGGER fail_repair BEFORE DELETE ON effect_sql_migrations
        WHEN OLD.migration_id = 124
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END
      `;

      assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), before);
      assert.isFalse(yield* hasForkLedger);

      yield* sql`DROP TRIGGER fail_repair`;
      assert.deepStrictEqual(yield* runMigrations(), upstreamAfter(121));
      assert.deepStrictEqual(yield* ledger("t3_fork_migrations"), forkMigrationManifest);
      assert.lengthOf(yield* sql`SELECT 1 FROM background_jobs`, 1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("never takes an upstream row at one of the fork's old ids", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 121 });
      yield* runUpstream({
        "122_WorkflowOpenedRunReceipts": Effect.void,
        "123_RecentUsageActivity": RecentUsageActivity,
        "124_BackgroundJobs": BackgroundJobs,
      });
      const upstreamRow = sql`SELECT * FROM effect_sql_migrations WHERE migration_id = 122`;
      const before = yield* upstreamRow;
      assert.lengthOf(before, 1);

      assert.deepStrictEqual(yield* runMigrations(), upstreamAfter(122));
      assert.deepStrictEqual(yield* upstreamRow, before);
      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), [
        ...migrationManifest.filter(([id]) => id <= 121),
        [122, "WorkflowOpenedRunReceipts"],
        ...upstreamAfter(122),
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database that recorded the fork's usage index as migration 120", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 119 });
      yield* runUpstream({ "120_LatestProviderTurnUsage": LatestProviderTurnUsage });
      yield* sql`
        INSERT INTO peer_environment_links (
          environment_id, secret_name, label, urls_json, access, linked_at, expires_at, last_error
        ) VALUES (
          'peer', 'secret-peer', 'Box', '[]', 'auto',
          '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 'Box did not answer.'
        )
      `;

      assert.deepStrictEqual(yield* runMigrations(), upstreamAfter(120));
      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger("t3_fork_migrations"), forkMigrationManifest);
      assert.deepStrictEqual(
        yield* sql`SELECT last_error FROM peer_environment_links WHERE environment_id = 'peer'`,
        [{ last_error: null }],
      );
      assert.lengthOf(
        yield* sql`SELECT 1 FROM pragma_table_info('agent_feedback') WHERE name = 'error_code'`,
        1,
      );
      assert.deepStrictEqual(yield* forkSchema, FORK_SCHEMA);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "preserves retired pre-rebuild rows 1-36 in t3_fork_migrations while repairing 122-124",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedLegacyForkHistory;
        yield* sql`
          CREATE TABLE t3_fork_migrations (
            migration_id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          )
        `;
        const retired: Array<{
          readonly migration_id: number;
          readonly name: string;
          readonly created_at: string;
        }> = [];
        for (let id = 1; id <= 36; id++) {
          const name =
            id === 1
              ? "ProjectionMessagesLatestAssistant"
              : id === 36
                ? "UpstreamUsageLimitIndex"
                : `RetiredForkMigration${id}`;
          const created_at = `2026-10-${String(Math.min(id, 31)).padStart(2, "0")} 00:00:00`;
          retired.push({ migration_id: id, name, created_at });
          yield* sql`
            INSERT INTO t3_fork_migrations (migration_id, name, created_at)
            VALUES (${id}, ${name}, ${created_at})
          `;
        }

        assert.isTrue(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations(), upstreamAfter(121));
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
        assert.deepStrictEqual(
          yield* sql`SELECT migration_id, name, created_at FROM t3_fork_migrations
            WHERE migration_id <= 36 ORDER BY migration_id`,
          retired,
        );
        assert.deepStrictEqual(
          yield* sql`SELECT migration_id, name, created_at FROM t3_fork_migrations
            WHERE migration_id >= 101 ORDER BY migration_id`,
          [
            {
              migration_id: 101,
              name: "LatestProviderTurnUsage",
              created_at: "2026-12-01 00:00:01",
            },
            {
              migration_id: 102,
              name: "RecentUsageActivity",
              created_at: "2026-12-01 00:00:02",
            },
            { migration_id: 103, name: "BackgroundJobs", created_at: "2026-12-01 00:00:03" },
          ],
        );
        assert.lengthOf(yield* sql`SELECT 1 FROM background_jobs`, 1);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "runs remaining fork migrations when t3_fork_migrations holds retired 1-36 and history stopped at 122",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 121 });
        yield* runUpstream({ "122_LatestProviderTurnUsage": LatestProviderTurnUsage });
        yield* sql`
          CREATE TABLE t3_fork_migrations (
            migration_id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          )
        `;
        for (let id = 1; id <= 36; id++) {
          yield* sql`
            INSERT INTO t3_fork_migrations (migration_id, name, created_at)
            VALUES (${id}, ${`RetiredForkMigration${id}`}, '2026-11-24 00:00:00')
          `;
        }

        assert.isTrue(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations(), upstreamAfter(121));
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
        assert.deepStrictEqual(
          yield* sql<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name FROM t3_fork_migrations
            WHERE migration_id >= 101 ORDER BY migration_id
          `,
          forkMigrationManifest.map(([migration_id, name]) => ({ migration_id, name })),
        );
        assert.deepStrictEqual(yield* forkSchema, FORK_SCHEMA);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
