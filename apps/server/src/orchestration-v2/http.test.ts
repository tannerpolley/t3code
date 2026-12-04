import {
  AuthSessionId,
  type AuthEnvironmentScope,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  ROLE_MODELS_V2_CAPABILITY,
  SCIENTIFIC_DELEGATED_ROLE_CAPABILITY,
  SCIENTIFIC_REVIEW_ROLE_CAPABILITY,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadTranscript,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import { threadTranscriptHeader } from "@t3tools/shared/threadTranscript";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SidebarLayout from "../dispatch/sidebarLayout.ts";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { ProjectEnrichmentService } from "../project/ProjectEnrichmentService.ts";
import * as OrchestrationHttp from "./http.ts";
import { OrchestratorProjectionError } from "./Orchestrator.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

class TranscriptTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.orchestration,
) {}
const decodeTranscript = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadTranscript),
);

const now = DateTime.makeUnsafe("2026-09-29T00:00:00.000Z");
const environmentId = EnvironmentId.make("source-بيئة");
const output = "Full tool output. ".repeat(4_000);
const thread = Schema.decodeSync(OrchestrationV2AppThread)({
  id: "source-thread",
  projectId: "source-project",
  title: "Source 界\nconversation",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: "source-thread", parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});
const items = Schema.decodeUnknownSync(Schema.Array(OrchestrationV2TurnItem))(
  Array.from({ length: 200 }, (_, position) => ({
    id: `item-${position}`,
    threadId: "source-thread",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: position,
    type: "command_execution",
    status: "completed",
    title: "Read notes",
    input: "cat notes.md",
    output: position === 0 ? output : "Done",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  })),
);

const rolledBackRun = Schema.decodeSync(OrchestrationV2Run)({
  id: "run:rolled-back",
  threadId: "source-thread",
  ordinal: 1,
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: "message:rolled-back",
  rootNodeId: null,
  activeAttemptId: null,
  status: "rolled_back",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
});

// Serves the orchestration HTTP routes over real stores; `allowed` gates the read scope.
const serveOrchestrationHttp = (
  allowed: () => boolean,
  getThreadSnapshot?: ThreadManagementService.ThreadManagementServiceShape["getThreadSnapshot"],
) =>
  Effect.gen(function* () {
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "thread-transcript" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { runEffectWorker: false },
    );
    const services = yield* Layer.build(
      Layer.mergeAll(
        runtime,
        ThreadManagementService.layer.pipe(
          Layer.provide(Layer.mergeAll(runtime, CommandReceiptStore.layer)),
        ),
        OrchestrationEventStore.layer,
        ProjectStore.layer,
        SidebarLayout.layer,
      ).pipe(
        Layer.provideMerge(ServerSettings.layerTest({})),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    );
    const eventSink = Context.get(services, EventSinkV2);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("create-source"),
          type: "thread.created",
          threadId: thread.id,
          occurredAt: now,
          payload: thread,
        },
      ],
    });
    const routes = HttpApiBuilder.layer(TranscriptTestApi).pipe(
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          Effect.suspend(() =>
            effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("test-session"),
                subject: "test",
                method: "bearer-access-token",
                scopes: new Set<AuthEnvironmentScope>(allowed() ? ["orchestration:read"] : []),
              }),
            ),
          ),
        ),
      ),
      Layer.provide(
        Layer.succeedContext(
          getThreadSnapshot === undefined
            ? services
            : Context.add(services, ThreadManagementService.ThreadManagementService, {
                ...Context.get(services, ThreadManagementService.ThreadManagementService),
                getThreadSnapshot,
              }),
        ),
      ),
      Layer.provide(Layer.mock(ProjectEnrichmentService)({})),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    return { services, eventSink, handler };
  });

it.effect("exports full history with size, scope, and missing-thread checks", () =>
  Effect.gen(function* () {
    let allowed = true;
    const { services, eventSink, handler } = yield* serveOrchestrationHttp(() => allowed);
    const read = (threadId: ThreadId) =>
      Effect.promise(() =>
        handler(
          new Request(`http://localhost/api/orchestration/threads/${threadId}/transcript`, {
            headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
          }),
        ),
      );

    const readTranscriptError = Context.get(
      services,
      ThreadManagementService.ThreadManagementService,
    )
      .getThreadTranscript(thread.id)
      .pipe(
        Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        Effect.flip,
      );

    const emptyResponse = yield* read(thread.id);
    expect(emptyResponse.status).toBe(200);
    expect(
      (yield* decodeTranscript(yield* Effect.promise(() => emptyResponse.json()))).items,
    ).toEqual([]);
    yield* eventSink.write({
      events: items.map((item) => ({
        id: EventId.make(`create-${item.id}`),
        type: "turn-item.updated" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: item,
      })),
    });

    const response = yield* read(thread.id);
    expect(response.status).toBe(200);
    const transcript = yield* decodeTranscript(yield* Effect.promise(() => response.json()));
    expect(transcript.items).toHaveLength(200);
    expect(transcript.items[0]?.item).toMatchObject({ output });
    expect(transcript.items[0]?.visibility).toBe("local");
    expect(transcript.items[199]?.position).toBe(199);

    const emptyOutputRows = transcript.items.map((row, position) =>
      position === 0 ? { ...row, item: { ...row.item, output: "" } } : row,
    );
    const header = threadTranscriptHeader(environmentId, transcript);
    const baseSize =
      Buffer.byteLength(header, "utf8") +
      emptyOutputRows.reduce(
        (size, row) => size + Buffer.byteLength(`${JSON.stringify(row)}\n`, "utf8"),
        0,
      );
    const boundaryOutput = "界" + "x".repeat(PROVIDER_SEND_TURN_MAX_FILE_BYTES - baseSize - 3);
    for (const [suffix, expectedStatus] of [
      ["", 200],
      ["x", 400],
    ] as const) {
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`boundary-${expectedStatus}`),
            type: "turn-item.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: {
              ...items.find((item) => item.type === "command_execution")!,
              output: boundaryOutput + suffix,
            },
          },
        ],
      });
      const response = yield* read(thread.id);
      expect(response.status).toBe(expectedStatus);
      if (expectedStatus === 200) continue;
      expect(yield* readTranscriptError).toBeInstanceOf(
        ThreadManagementService.ThreadTranscriptTooLargeError,
      );
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        _tag: "EnvironmentRequestInvalidError",
        reason: "thread_transcript_too_large",
      });
    }

    const sql = Context.get(services, SqlClient.SqlClient);
    const commandItemId = items.find((item) => item.type === "command_execution")!.id;
    const setCommandPayload = (payload: Statement.Fragment) => sql`
      UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload}
      WHERE turn_item_id = ${commandItemId}
    `;
    const fill = (bytes: number) => sql`printf('%.*c', ${bytes}, 'x')`;
    // Stored bytes the export drops do not count, and neither does a row SQLite cannot parse:
    // only what the export keeps can reject it.
    yield* setCommandPayload(sql`json_set(
      payload_json, '$.output', 'x',
      '$.droppedLegacyField', ${fill(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1)}
    )`);
    expect((yield* read(thread.id)).status).toBe(200);
    const deepField = sql`'"droppedDeepField":' || printf('%.*c', 1001, '[') || printf('%.*c', 1001, ']') || ','`;
    yield* setCommandPayload(
      sql`replace(payload_json, '"droppedLegacyField":', ${deepField} || '"droppedLegacyField":')`,
    );
    expect((yield* read(thread.id)).status).toBe(200);
    // Tool output over the limit rejects the export, here as the content array a dynamic tool
    // stores. Its only read is the size.
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool'
      WHERE turn_item_id = ${commandItemId}
    `;
    yield* setCommandPayload(sql`json_set(
      replace(payload_json, ${deepField}, ''), '$.type', 'dynamic_tool', '$.toolName', NULL,
      '$.output',
      json_array(json_object('type', 'text', 'text', ${fill(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1)}))
    )`);
    const reads: Array<string> = [];
    expect(
      yield* readTranscriptError.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          reads.push(statement.compile()[0]);
          return Effect.succeed(statement);
        }),
      ),
    ).toBeInstanceOf(ThreadManagementService.ThreadTranscriptTooLargeError);
    expect(reads).toEqual([expect.stringContaining("octet_length(payload_json)")]);
    expect((yield* read(thread.id)).status).toBe(400);
    // The export leaves a rolled back run out, so its output cannot reject it.
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("create-rolled-back-run"),
          type: "run.created",
          threadId: thread.id,
          occurredAt: now,
          payload: rolledBackRun,
        },
      ],
    });
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items SET run_id = ${rolledBackRun.id}
      WHERE turn_item_id = ${commandItemId}
    `;
    yield* setCommandPayload(sql`json_set(payload_json, '$.runId', ${rolledBackRun.id})`);
    const withoutRolledBackRun = yield* read(thread.id);
    expect(withoutRolledBackRun.status).toBe(200);
    expect(
      (yield* decodeTranscript(yield* Effect.promise(() => withoutRolledBackRun.json()))).items,
    ).toHaveLength(199);

    expect((yield* read(ThreadId.make("missing"))).status).toBe(404);
    allowed = false;
    expect((yield* read(thread.id)).status).toBe(403);
  }),
);

const decodeThreadSnapshot = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadDetailSnapshot),
);

it.effect("streams the full snapshot with the endpoint's errors", () =>
  Effect.gen(function* () {
    const { services, eventSink, handler } = yield* serveOrchestrationHttp(() => true);
    yield* eventSink.write({
      events: items.map((item) => ({
        id: EventId.make(`create-${item.id}`),
        type: "turn-item.updated" as const,
        threadId: thread.id,
        occurredAt: now,
        payload: item,
      })),
    });
    const read = (serve: typeof handler, threadId: ThreadId) =>
      Effect.promise(() =>
        serve(
          new Request(`http://localhost/api/orchestration/threads/${threadId}`, {
            headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
          }),
        ),
      );
    const snapshot = yield* Context.get(
      services,
      ThreadManagementService.ThreadManagementService,
    ).getThreadSnapshot(thread.id);

    const response = yield* read(handler, thread.id);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    const body = decodeThreadSnapshot(yield* Effect.promise(() => response.json()));
    expect(body.snapshotSequence).toBe(snapshot.snapshotSequence);
    expect(body.projection.turnItems).toHaveLength(snapshot.projection.turnItems.length);

    const missing = yield* read(handler, ThreadId.make("missing"));
    expect(missing.status).toBe(404);
    expect(yield* Effect.promise(() => missing.json())).toMatchObject({
      _tag: "EnvironmentResourceNotFoundError",
      reason: "thread_not_found",
    });
    const failing = yield* serveOrchestrationHttp(
      () => true,
      (threadId) =>
        Effect.fail(new OrchestratorProjectionError({ threadId, cause: new Error("disk I/O") })),
    );
    const failed = yield* read(failing.handler, thread.id);
    expect(failed.status).toBe(500);
    expect(yield* Effect.promise(() => failed.json())).toMatchObject({
      _tag: "EnvironmentInternalError",
      reason: "orchestration_thread_snapshot_failed",
    });
    // A projection its schema rejects is an empty 500, as a failed response encoding is.
    const [first, ...rest] = snapshot.projection.turnItems;
    const unencodable = yield* serveOrchestrationHttp(
      () => true,
      () =>
        Effect.succeed({
          ...snapshot,
          projection: {
            ...snapshot.projection,
            turnItems: [
              { ...first!, status: "unknown" } as unknown as OrchestrationV2TurnItem,
              ...rest,
            ],
          },
        }),
    );
    const rejected = yield* read(unencodable.handler, thread.id);
    expect(rejected.status).toBe(500);
    expect(yield* Effect.promise(() => rejected.text())).toBe("");
  }),
);

it.effect("negotiates delegated roles on HTTP shell and thread snapshots", () =>
  Effect.gen(function* () {
    const { eventSink, handler } = yield* serveOrchestrationHttp(() => true);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("set-scientific-role"),
          type: "thread.metadata-updated",
          threadId: thread.id,
          occurredAt: now,
          payload: {
            ...thread,
            delegatedRole: "scientific_review",
            delegatedFrom: {
              environmentId: EnvironmentId.make("parent-host"),
              threadId: thread.id,
              title: "Parent",
              role: "scientific",
            },
          },
        },
      ],
    });
    for (const [capabilities, expectedRole, expectedFrom] of [
      [[], "review", "implementation"],
      [[SCIENTIFIC_DELEGATED_ROLE_CAPABILITY, ROLE_MODELS_V2_CAPABILITY], "review", "scientific"],
      [
        [
          SCIENTIFIC_DELEGATED_ROLE_CAPABILITY,
          ROLE_MODELS_V2_CAPABILITY,
          SCIENTIFIC_REVIEW_ROLE_CAPABILITY,
        ],
        "scientific_review",
        "scientific",
      ],
    ] as const) {
      const get = (route: string) =>
        Effect.promise(async () => {
          const url = new URL(`http://localhost/api/orchestration/${route}`);
          if (capabilities.length > 0) {
            url.searchParams.set(CLIENT_CAPABILITIES_QUERY_PARAM, capabilities.join(","));
          }
          const response = await handler(
            new Request(url, {
              headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
            }),
          );
          expect(response.status).toBe(200);
          return response.json();
        });
      const expected = { delegatedRole: expectedRole, delegatedFrom: { role: expectedFrom } };
      const shell = yield* get("shell");
      const detail = decodeThreadSnapshot(yield* get(`threads/${thread.id}`));
      expect(shell).toMatchObject({
        threads: expect.arrayContaining([
          expect.objectContaining({
            id: thread.id,
            ...expected,
            delegatedFrom: expect.objectContaining(expected.delegatedFrom),
          }),
        ]),
      });
      expect(detail.projection.thread).toMatchObject(expected);
      const bounded = yield* get(`threads/${thread.id}/bounded`);
      expect(bounded).toMatchObject({ projection: { thread: expected } });
    }
  }),
);

it.effect("leaves older settled threads out of the HTTP shell only when asked", () =>
  Effect.gen(function* () {
    const { services, eventSink, handler } = yield* serveOrchestrationHttp(() => true);
    yield* eventSink.write({
      events: Array.from({ length: 27 }, (_, index) => {
        const id = ThreadId.make(`settled-${index}`);
        return {
          id: EventId.make(`create-${id}`),
          type: "thread.created" as const,
          threadId: id,
          occurredAt: now,
          payload: {
            ...thread,
            id,
            lineage: { ...thread.lineage, rootThreadId: id },
            settledOverride: "settled" as const,
            settledAt: DateTime.makeUnsafe(Date.UTC(2026, 8, 1 + index)),
          },
        };
      }),
    });
    const shell = (query: string) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://localhost/api/orchestration/shell${query}`, {
            headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
          }),
        );
        return (await response.json()) as {
          readonly snapshotSequence: number;
          readonly projectIdentities?: string;
          readonly threads: ReadonlyArray<{ readonly id: string }>;
          readonly olderSettled?: { readonly counts: ReadonlyArray<unknown> };
        };
      });

    const full = yield* shell("");
    expect(full.threads).toHaveLength(28);
    expect(full.olderSettled).toBeUndefined();
    const cut = yield* shell("?omitOlderSettled=1");
    expect(cut.threads.map((row) => row.id).toSorted()).toEqual(
      [thread.id, ...Array.from({ length: 25 }, (_, index) => `settled-${index + 2}`)].toSorted(),
    );
    expect(cut.olderSettled?.counts).toEqual([{ projectId: thread.projectId, count: 2 }]);

    // A client that holds rows the socket can replay from keeps them; any other cursor reloads.
    expect(full.projectIdentities).toBeTypeOf("string");
    expect(yield* shell(`?resumeFrom=${full.snapshotSequence}`)).toEqual({ resumable: true });
    expect(yield* shell(`?resumeFrom=${full.snapshotSequence - 1}`)).toEqual({ resumable: true });
    for (const cursor of [full.snapshotSequence + 1, "x"]) {
      expect((yield* shell(`?omitOlderSettled=1&resumeFrom=${cursor}`)).threads).toHaveLength(26);
    }

    const placed = ThreadId.make("settled-0");
    const layout = Context.get(services, SidebarLayout.SidebarLayoutService);
    yield* layout.update({
      revision: 0,
      mutation: { type: "placeThreads", ranks: { [placed]: "m" } },
    });
    const reloaded = yield* shell("?omitOlderSettled=1");
    expect(reloaded.threads.map((row) => row.id).toSorted()).toEqual(
      [...cut.threads.map((row) => row.id), placed].toSorted(),
    );
    expect(reloaded.olderSettled?.counts).toEqual(cut.olderSettled?.counts);

    const settings = Context.get(services, ServerSettings.ServerSettingsService);
    yield* settings.updateSettings({ dispatchEnabled: false });
    expect((yield* shell("?omitOlderSettled=1")).threads.map((row) => row.id)).not.toContain(
      placed,
    );
    yield* settings.updateSettings({ dispatchEnabled: true });
    expect((yield* shell("?omitOlderSettled=1")).threads.map((row) => row.id)).toContain(placed);
  }),
);
