import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS background_jobs (
      job_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      started_by_thread_id TEXT NOT NULL,
      unit TEXT NOT NULL,
      label TEXT NOT NULL,
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL,
      exit_code INTEGER,
      reason TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      wake TEXT NOT NULL,
      wake_attempts INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS background_jobs_status_wake_idx ON background_jobs(status, wake)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS background_jobs_thread_idx ON background_jobs(thread_id)
  `;
});
