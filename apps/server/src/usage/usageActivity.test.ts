import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../persistence/Sqlite.ts";
import { activityQuery, readActivity } from "./usageActivity.ts";

const now = Date.parse("2026-12-02T18:00:00.000Z");
const hoursAgo = (hours: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(now - hours * 3_600_000));

it.effect("groups recent runs and ranks threads by tokens, then runs", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const sql = yield* SqlClient.SqlClient;
    for (const [id, driver, payload] of [
      ["coord", "antigravity", {}],
      ["review", "antigravity", { delegatedRole: "review" }],
      ["analysis", "claudeAgent", { delegatedFrom: { role: "scientific_research" } }],
      ["delegate", "codex", { lineage: { relationshipToParent: "subagent" } }],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, title, project_id, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json)
        VALUES (${id}, ${id}, 'project', ${driver}, 'full-access', 'default',
          ${hoursAgo(200)}, ${hoursAgo(1)}, ${JSON.stringify(payload)})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, driver, status, updated_at, payload_json)
        VALUES (${id}, ${id}, ${driver + "Account"}, ${driver}, 'ready', ${hoursAgo(1)}, '{}')
      `;
    }
    const runs = [
      { thread: "coord", model: "gemini-4-neon-high", hours: 24, tokens: [50, 10] },
      { thread: "coord", model: "gemini-4-neon-high", hours: 2, tokens: [] },
      {
        thread: "review",
        model: "gemini-4-carbon",
        options: { thought_level: "medium" },
        hours: 1,
        tokens: [900],
      },
      {
        thread: "review",
        model: "gemini-4-carbon",
        options: [{ id: "thought_level", value: "high" }],
        hours: 25,
        tokens: [],
      },
      {
        thread: "analysis",
        model: "claude-alias",
        reportedModel: "claude-sonnet",
        options: [{ id: "effort", value: "low" }],
        hours: 168,
        tokens: [65],
      },
      { thread: "delegate", model: "gpt", hours: 168.01, tokens: [1000] },
      { thread: "delegate", model: "gpt", hours: 0, tokens: [], active: true },
      { thread: "delegate", model: "gpt", hours: -1, tokens: [10] },
      { thread: "delegate", model: "gpt", hours: 1, tokens: [], dropped: true },
    ];
    for (const [index, run] of runs.entries()) {
      const runId = `run-${index}`;
      const at = hoursAgo(run.hours);
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES (${runId}, ${run.thread}, ${index + 1}, 'provider', 'completed', ${at}, ${at},
          ${JSON.stringify({ modelSelection: { model: run.model, options: run.options } })})
      `;
      for (const [attempt, inputTokens] of (run.tokens.length ? run.tokens : [null]).entries()) {
        const attemptId = `${runId}-${attempt}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts
            (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
          VALUES (${attemptId}, ${run.thread}, ${runId}, ${attempt + 1}, 'node', 'provider', ${run.thread}, 'completed', '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_turns
            (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
              started_at, completed_at, payload_json)
          VALUES (${attemptId}, ${run.thread}, ${run.thread}, 'node', ${attemptId}, ${index * 2 + attempt + 1},
            'completed', ${at}, ${run.active ? null : at}, ${JSON.stringify({
              model: run.reportedModel,
              promptDropped: run.dropped,
              turnTokenUsage:
                inputTokens === null
                  ? undefined
                  : { inputTokens, outputTokens: 5, cachedInputTokens: 10 },
            })})
        `;
      }
    }

    const result = yield* readActivity({ hiddenDrivers: [] });
    assert.sameDeepMembers<unknown>(
      [...result.last24Hours.breakdown],
      [
        {
          driver: "antigravity",
          model: "gemini-4-neon",
          effort: "high",
          role: "coordinator",
          runs: 2,
          recordedTokens: 70,
        },
        {
          driver: "antigravity",
          model: "gemini-4-carbon",
          effort: "medium",
          role: "review",
          runs: 1,
          recordedTokens: 905,
        },
        {
          driver: "codex",
          model: "gpt",
          effort: null,
          role: "delegated",
          runs: 1,
          recordedTokens: null,
        },
      ],
    );
    assert.sameDeepMembers<unknown>(
      [...result.last7Days.breakdown],
      [
        ...result.last24Hours.breakdown,
        {
          driver: "antigravity",
          model: "gemini-4-carbon",
          effort: "high",
          role: "review",
          runs: 1,
          recordedTokens: null,
        },
        {
          driver: "claudeAgent",
          model: "claude-sonnet",
          effort: "low",
          role: "scientific_research",
          runs: 1,
          recordedTokens: 70,
        },
      ],
    );
    assert.deepStrictEqual(
      result.last24Hours.topThreads.map(({ threadId, runs }) => [threadId, runs]),
      [
        ["review", 1],
        ["coord", 2],
        ["delegate", 1],
      ],
    );
    assert.deepStrictEqual(
      result.last7Days.topThreads.map(({ threadId, runs }) => [threadId, runs]),
      [
        ["review", 2],
        ["coord", 2],
        ["analysis", 1],
        ["delegate", 1],
      ],
    );

    const filtered = yield* readActivity({
      hiddenDrivers: [ProviderDriverKind.make("antigravity")],
    });
    assert.deepStrictEqual(
      filtered.last7Days.topThreads.map(({ threadId }) => threadId),
      ["analysis", "delegate"],
    );
    assert.deepStrictEqual(
      filtered.last24Hours.breakdown.map(({ driver }) => driver),
      ["codex"],
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("merges downgraded scientific_review into review totals for older clients", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const sql = yield* SqlClient.SqlClient;
    for (const [id, role, tokens] of [
      ["sw-review", "review", 100],
      ["sci-review", "scientific_review", 250],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, title, project_id, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json)
        VALUES (${id}, ${id}, 'project', 'codex', 'full-access', 'default',
          ${hoursAgo(10)}, ${hoursAgo(1)}, ${JSON.stringify({ delegatedRole: role })})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, driver, status, updated_at, payload_json)
        VALUES (${id}, ${id}, 'codex', 'codex', 'ready', ${hoursAgo(1)}, '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES (${"run-" + id}, ${id}, 1, 'codex', 'completed', ${hoursAgo(1)}, ${hoursAgo(1)},
          ${JSON.stringify({ modelSelection: { model: "gpt-6.2-astra", options: [{ id: "reasoningEffort", value: "high" }] } })})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts
          (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
        VALUES (${"attempt-" + id}, ${id}, ${"run-" + id}, 1, 'node', 'codex', ${id}, 'completed', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
            started_at, completed_at, payload_json)
        VALUES (${"turn-" + id}, ${id}, ${id}, 'node', ${"attempt-" + id}, 1, 'completed',
          ${hoursAgo(1)}, ${hoursAgo(1)}, ${JSON.stringify({
            turnTokenUsage: { inputTokens: tokens, outputTokens: 5 },
          })})
      `;
    }

    const modern = yield* readActivity(
      { hiddenDrivers: [] },
      { scientificDelegatedRole: true, roleModelsV2: true, scientificReviewRole: true },
    );
    assert.sameDeepMembers<unknown>(
      [...modern.last24Hours.breakdown],
      [
        {
          driver: "codex",
          model: "gpt-6.2-astra",
          effort: "high",
          role: "review",
          runs: 1,
          recordedTokens: 105,
        },
        {
          driver: "codex",
          model: "gpt-6.2-astra",
          effort: "high",
          role: "scientific_review",
          runs: 1,
          recordedTokens: 255,
        },
      ],
    );

    const legacy = yield* readActivity(
      { hiddenDrivers: [] },
      { scientificDelegatedRole: true, roleModelsV2: true, scientificReviewRole: false },
    );
    assert.deepStrictEqual(legacy.last24Hours.breakdown, [
      {
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-6.2-astra",
        effort: "high",
        role: "review",
        runs: 2,
        recordedTokens: 360,
      },
    ]);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it.effect("searches recent turns first even with a competing thread deletion index", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE INDEX orchestration_v2_threads_deleted_idx
      ON orchestration_v2_projection_threads(deleted_at, thread_id)
    `;
    const plan = yield* sql<{ detail: string }>`
      EXPLAIN QUERY PLAN ${activityQuery(sql, { hiddenDrivers: [] }, now)}
    `;
    assert.match(
      plan[0]?.detail ?? "",
      /^SEARCH turn USING INDEX orchestration_v2_projection_provider_turns_activity_idx\b/u,
      plan.map(({ detail }) => detail).join("\n"),
    );
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
