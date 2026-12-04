import {
  OrchestratorMcpTaskRole,
  ProviderOptionSelections,
  REASONING_EFFORT_OPTION_IDS,
  type ProviderDriverKind,
  type ThreadId,
  type UsageActivityInput,
  type UsageActivityPeriod,
  UsageActivityReadError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  type DelegatedRoleCapabilities,
  roleForClient,
} from "../orchestration-v2/WireProjection.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const TOP_THREADS = 5;
const isRole = Schema.is(OrchestratorMcpTaskRole);
const decodeOptions = Schema.decodeUnknownOption(Schema.fromJsonString(ProviderOptionSelections));
const antigravityEffort = /-(extra-low|low|medium|high)$/u;

interface ActivityRow {
  readonly runId: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly requestedModel: string;
  readonly options: string | null;
  readonly role: string | null;
  readonly delegated: number;
  readonly last24Hours: number;
  readonly recordedTokens: number | null;
}

interface Totals {
  readonly runIds: Set<string>;
  recordedTokens: number | null;
}

function record<K, V>(groups: Map<K, V & Totals>, key: K, dimensions: V, row: ActivityRow) {
  let group = groups.get(key);
  if (group === undefined) {
    group = { ...dimensions, runIds: new Set(), recordedTokens: null };
    groups.set(key, group);
  }
  group.runIds.add(row.runId);
  if (row.recordedTokens !== null) {
    group.recordedTokens = (group.recordedTokens ?? 0) + row.recordedTokens;
  }
}

function period(
  rows: readonly ActivityRow[],
  client?: DelegatedRoleCapabilities,
): UsageActivityPeriod {
  const breakdown = new Map<
    string,
    Omit<UsageActivityPeriod["breakdown"][number], "runs" | "recordedTokens"> & Totals
  >();
  const threads = new Map<ThreadId, { threadId: ThreadId; title: string } & Totals>();
  for (const row of rows) {
    const { driver, threadId, title } = row;
    const selections = Option.getOrElse(decodeOptions(row.options), () => []);
    const effortSelection = selections.find(({ id }) =>
      REASONING_EFFORT_OPTION_IDS.includes(id),
    )?.value;
    const encodedEffort =
      driver === "antigravity"
        ? (antigravityEffort.exec(row.model) ?? antigravityEffort.exec(row.requestedModel))
        : null;
    const effort =
      typeof effortSelection === "string" ? effortSelection : (encodedEffort?.[1] ?? null);
    const model = encodedEffort ? row.model.replace(antigravityEffort, "") : row.model;
    const rawRole = isRole(row.role) ? row.role : undefined;
    const role =
      rawRole !== undefined
        ? client !== undefined
          ? roleForClient(rawRole, client)
          : rawRole
        : row.delegated
          ? "delegated"
          : "coordinator";
    record(
      breakdown,
      JSON.stringify([driver, model, effort, role]),
      { driver, model, effort, role },
      row,
    );
    record(threads, threadId, { threadId, title }, row);
  }
  const counts = [...breakdown.values()].map(({ runIds, ...row }) => ({
    ...row,
    runs: runIds.size,
  }));
  const ranked = [...threads.values()].map(({ runIds, ...row }) => ({
    ...row,
    runs: runIds.size,
  }));
  return {
    breakdown: counts.sort(
      (a, b) =>
        a.driver.localeCompare(b.driver) || b.runs - a.runs || a.model.localeCompare(b.model),
    ),
    topThreads: ranked
      .sort(
        (a, b) =>
          (b.recordedTokens ?? 0) - (a.recordedTokens ?? 0) ||
          b.runs - a.runs ||
          a.threadId.localeCompare(b.threadId),
      )
      .slice(0, TOP_THREADS),
  };
}

export function activityQuery(sql: SqlClient.SqlClient, input: UsageActivityInput, now: number) {
  const daysAgo = (days: number) => DateTime.formatIso(DateTime.makeUnsafe(now - days * DAY_MS));
  // CROSS JOIN keeps SQLite from starting with the thread deletion index and walking run history.
  return sql<ActivityRow>`
    SELECT
      run.run_id AS runId,
      thread.thread_id AS threadId,
      thread.title,
      COALESCE(provider.driver, provider.provider) AS driver,
      COALESCE(
        json_extract(turn.payload_json, '$.model'),
        CASE WHEN json_array_length(turn.payload_json, '$.turnTokenUsage.models') = 1
          THEN json_extract(turn.payload_json, '$.turnTokenUsage.models[0]') END,
        json_extract(run.payload_json, '$.modelSelection.model')
      ) AS model,
      json_extract(run.payload_json, '$.modelSelection.model') AS requestedModel,
      json_extract(run.payload_json, '$.modelSelection.options') AS options,
      COALESCE(
        json_extract(thread.payload_json, '$.delegatedRole'),
        json_extract(thread.payload_json, '$.delegatedFrom.role')
      ) AS role,
      (
        json_extract(run.payload_json, '$.delegatedTaskId') IS NOT NULL
        OR json_extract(thread.payload_json, '$.delegatedFrom') IS NOT NULL
        OR COALESCE(json_extract(thread.payload_json, '$.lineage.relationshipToParent') = 'subagent', 0)
      ) AS delegated,
      julianday(COALESCE(turn.completed_at, turn.started_at)) >= julianday(${daysAgo(1)}) AS last24Hours,
      CASE WHEN
        json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens') IS NOT NULL
        OR json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens') IS NOT NULL
      THEN
        COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.inputTokens'), 0)
        + COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.outputTokens'), 0)
      END AS recordedTokens
    FROM orchestration_v2_projection_provider_turns AS turn
    CROSS JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = turn.run_attempt_id
    CROSS JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
    CROSS JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
    CROSS JOIN orchestration_v2_projection_provider_threads AS provider
      ON provider.provider_thread_id = turn.provider_thread_id
    WHERE turn.run_attempt_id IS NOT NULL
      AND julianday(COALESCE(turn.completed_at, turn.started_at))
        BETWEEN julianday(${daysAgo(7)}) AND julianday(${daysAgo(0)})
      AND turn.started_at IS NOT NULL
      AND thread.deleted_at IS NULL
      AND NOT COALESCE(json_extract(turn.payload_json, '$.promptDropped'), 0)
      AND NOT COALESCE(json_extract(turn.payload_json, '$.turnTokenUsage.localCommand'), 0)
      ${
        input.hiddenDrivers.length > 0
          ? sql`AND COALESCE(provider.driver, provider.provider) NOT IN ${sql.in(input.hiddenDrivers)}`
          : sql``
      }
  `;
}

export const readActivity = Effect.fn("UsageService.readActivity")(function* (
  input: UsageActivityInput,
  client?: DelegatedRoleCapabilities,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* activityQuery(sql, input, now).pipe(
    Effect.mapError((cause) => new UsageActivityReadError({ cause })),
  );
  return {
    last24Hours: period(
      rows.filter((row) => row.last24Hours),
      client,
    ),
    last7Days: period(rows, client),
  };
});
