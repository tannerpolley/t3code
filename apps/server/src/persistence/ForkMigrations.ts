import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import ForkMigration0101 from "./ForkMigrations/101_LatestProviderTurnUsage.ts";
import ForkMigration0102 from "./ForkMigrations/102_RecentUsageActivity.ts";
import ForkMigration0103 from "./ForkMigrations/103_BackgroundJobs.ts";
import PeerLinkReachabilityErrors from "./Migrations/120_PeerLinkReachabilityErrors.ts";

// Fork schema numbers its own ledger, so it never takes an id upstream will use. Ids 1-37 are
// retired from the pre-rebuild fork (which kept t3_fork_migrations across cutover), so rebuilt
// fork migrations start at 101. Register every fork migration here, not in Migrations.ts.
const forkMigrationEntries = [
  [101, "LatestProviderTurnUsage", ForkMigration0101],
  [102, "RecentUsageActivity", ForkMigration0102],
  [103, "BackgroundJobs", ForkMigration0103],
] as const;

export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);

const latestForkMigrationId = Math.max(...forkMigrationEntries.map(([id]) => id));

// Earlier fork builds recorded these in upstream's ledger. Upstream uses the same ids for its own
// migrations, so a row is the fork's only when both its id and its name match.
const LEGACY_FORK_ROWS = [
  { id: 122, name: "LatestProviderTurnUsage", forkId: 101 },
  { id: 123, name: "RecentUsageActivity", forkId: 102 },
  { id: 124, name: "BackgroundJobs", forkId: 103 },
] as const;

type MigrationRow = { readonly id: number; readonly name: string };

/** The upstream ledger as startup's repair leaves it, for checks that read it before startup. */
export const withoutLegacyForkRows = (history: ReadonlyArray<MigrationRow>) =>
  history.filter(
    (row) => !LEGACY_FORK_ROWS.some(({ id, name }) => row.id === id && row.name === name),
  );

const createForkLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS t3_fork_migrations (
      migration_id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `;
});

const hasLegacyForkRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations WHERE migration_id >= 120
  `;
  return (
    withoutLegacyForkRows(recorded).length < recorded.length ||
    recorded.some(({ id, name }) => id === 120 && name === "LatestProviderTurnUsage")
  );
});

/** Needs the upstream ledger to exist. */
export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (yield* hasLegacyForkRows) return true;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 't3_fork_migrations'
  `;
  if (tables.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM t3_fork_migrations
  `;
  return (latest?.id ?? 0) < latestForkMigrationId;
});

/** Moves the fork's rows out of upstream's ledger, so upstream's migrations can run at those ids. */
export const repairForkMigrationHistory = Effect.fn("repairForkMigrationHistory")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repaired = yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0 || !(yield* hasLegacyForkRows)) return false;
      yield* createForkLedger;
      for (const { id, name, forkId } of LEGACY_FORK_ROWS) {
        yield* sql`
          INSERT OR IGNORE INTO t3_fork_migrations (migration_id, name, created_at)
          SELECT ${forkId}, name, created_at FROM effect_sql_migrations
          WHERE migration_id = ${id} AND name = ${name}
        `;
        yield* sql`
          DELETE FROM effect_sql_migrations WHERE migration_id = ${id} AND name = ${name}
        `;
      }
      // The first fork builds took id 120, so upstream's migration 120 never ran there.
      const usageAt120 = yield* sql`
        SELECT 1 FROM effect_sql_migrations
        WHERE migration_id = 120 AND name = 'LatestProviderTurnUsage'
      `;
      if (usageAt120.length > 0) {
        yield* PeerLinkReachabilityErrors;
        yield* sql`
          UPDATE effect_sql_migrations SET name = 'PeerLinkReachabilityErrors'
          WHERE migration_id = 120 AND name = 'LatestProviderTurnUsage'
        `;
      }
      return true;
    }),
  );
  if (repaired) yield* Effect.log("Moved fork migrations out of the upstream migration history");
});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* () {
  yield* createForkLedger;
  return yield* Migrator.make({})({
    table: "t3_fork_migrations",
    loader: Migrator.fromRecord(
      Object.fromEntries(
        forkMigrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
      ),
    ),
  });
});
