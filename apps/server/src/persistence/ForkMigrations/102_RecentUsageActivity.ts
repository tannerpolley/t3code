import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_activity_idx
    ON orchestration_v2_projection_provider_turns(julianday(COALESCE(completed_at, started_at)))
    WHERE run_attempt_id IS NOT NULL
  `;
});
