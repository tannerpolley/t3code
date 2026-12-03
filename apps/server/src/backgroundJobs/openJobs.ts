import type * as SqlClient from "effect/sql/SqlClient";

export const BACKGROUND_JOB_MESSAGE_PREFIX = "message:background-job:";

/** A `background_jobs` row whose thread still has work coming: a live job, or an undelivered wake. */
export const isOpenJob = (sql: SqlClient.SqlClient) =>
  sql`(status IN ('starting', 'running', 'stopping') OR wake = 'pending')`;
