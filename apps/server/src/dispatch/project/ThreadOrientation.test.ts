import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  type ProjectBoardResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as IssueService from "../../issue/IssueService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ThreadOrientation from "./ThreadOrientation.ts";

const projectId = ProjectId.make("orientation");
const selfId = ThreadId.make("self");
const coordinator = {
  id: selfId,
  projectId,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: selfId },
} as OrchestrationV2AppThread;
const worker = {
  ...coordinator,
  id: ThreadId.make("worker"),
  delegatedRole: "builder",
  delegatedFrom: {
    environmentId: "env",
    threadId: ThreadId.make("parent"),
    title: "Parent <coord>",
  },
  issues: [{ displayKey: "#7", title: "Fix & ship" }],
} as unknown as OrchestrationV2AppThread;

const shell = (id: string, title: string, overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    id: ThreadId.make(id),
    title,
    status: "running",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    deletedAt: null,
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const board: ProjectBoardResult = {
  status: "ready",
  board: {
    id: "board",
    title: "Board",
    url: "https://github.com/orgs/o/projects/1",
    viewer: "me",
    cost: 0,
    fields: [
      {
        id: "status",
        name: "Status",
        type: "SINGLE_SELECT",
        options: [
          { id: "ready", name: "Ready", color: null },
          { id: "active", name: "In progress", color: null },
        ],
      },
    ],
    items: [
      ["1", "Ready one", "ready"],
      ["2", "Active <one>", "active"],
      ["3", "Ready two", "ready"],
    ].map(([number, title, status]) => ({
      id: `item-${number}`,
      kind: "issue" as const,
      title: title!,
      url: `https://github.com/o/r/issues/${number}`,
      number: Number(number),
      state: "open" as const,
      repository: "o/r",
      author: null,
      labels: [],
      assignees: [],
      milestone: null,
      issueType: null,
      subIssues: null,
      pullRequest: null,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
      fields: [{ fieldId: "status", values: [status!] }],
    })),
    views: [],
    labels: [],
    assignees: [],
    milestones: [],
    types: [],
  },
};

it("orients a delegated worker by role, parent and linked issues only", () => {
  const text = ThreadOrientation.formatThreadOrientation({
    thread: worker,
    artifacts: [{ path: "README.md", label: null, section: "Files" }],
    threads: [shell("other", "Other")],
    board,
  });
  expect(text).toContain(
    "Role: delegated worker (builder), parent thread parent (Parent &lt;coord&gt;)",
  );
  expect(text).toContain("Linked issues:\n- #7 Fix &amp; ship");
  expect(text).not.toContain("README.md");
  expect(text).not.toContain("Other");
  expect(text).not.toContain("Ready");
});

it("orients a coordinator with artifacts, threads and the cached board inside the byte cap", () => {
  const text = ThreadOrientation.formatThreadOrientation({
    thread: coordinator,
    artifacts: [
      { path: "docs/plan.md", label: "Plan", section: "Docs" },
      { path: "README.md", label: null, section: "Files" },
    ],
    threads: [
      shell("a", "Build <x>"),
      shell("b", "Worker", { delegatedFrom: worker.delegatedFrom }),
    ],
    board,
  });
  expect(text).toContain("Role: coordinator");
  expect(text).toContain("- docs/plan.md (Plan) [Docs]\n- README.md\n");
  expect(text).toContain("- running: Build &lt;x&gt;\n- running, worker: Worker");
  expect(text).toContain("- Ready: 2 (#1 Ready one; #3 Ready two)");
  expect(text).toContain("- In progress: 1 (#2 Active &lt;one&gt;)");

  const crowded = ThreadOrientation.formatThreadOrientation({
    thread: coordinator,
    artifacts: Array.from({ length: 40 }, (_, i) => ({
      path: `${"deep/".repeat(20)}${i}.md`,
      label: "🧭".repeat(30),
      section: "Files",
    })),
    threads: Array.from({ length: 40 }, (_, i) => shell(`t${i}`, "x".repeat(200))),
    board,
  });
  expect(Buffer.byteLength(crowded)).toBeLessThanOrEqual(2_000);
  expect(crowded).toContain("more");
});

const database = Sqlite.layerMemory.pipe(Layer.provideMerge(NodeServices.layer));

const serviceLayer = (
  peek: NonNullable<IssueService.IssueService["Service"]["peekProjectBoard"]>,
) =>
  ThreadOrientation.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getShellSnapshot: (options) =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads:
                options?.projectId === projectId
                  ? [
                      shell("self", "Me"),
                      shell("live", "Live work"),
                      shell("archived", "Old", { archivedAt: DateTime.nowUnsafe() }),
                      shell("settled", "Done", { settledOverride: "settled" }),
                    ]
                  : [],
              archivedThreads: [],
            }),
        }),
        Layer.mock(IssueService.IssueService)({ peekProjectBoard: peek }),
      ),
    ),
    Layer.provideMerge(database),
  );

const seedArtifacts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS project_artifacts (
    id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, path TEXT NOT NULL, label TEXT,
    added_by TEXT NOT NULL, section TEXT NOT NULL DEFAULT 'Files', description TEXT
  )`;
  yield* sql`INSERT INTO project_artifacts (id, project_id, path, label, added_by)
    VALUES ('a', ${projectId}, 'notes.md', 'Notes', 'user'), ('b', 'elsewhere', 'x.md', NULL, 'user')`;
});

it.effect("reads pins, other live threads and a warm board for a coordinator", () =>
  Effect.gen(function* () {
    yield* seedArtifacts;
    const orientation = yield* ThreadOrientation.ThreadOrientation;
    const [entry] = yield* orientation.forThread(coordinator);
    expect(entry?.key).toBe("t3_thread_orientation");
    expect(entry?.text).toContain("Pinned project artifacts:\n- notes.md (Notes)");
    expect(entry?.text).not.toContain("x.md");
    expect(entry?.text).toContain("- running: Live work");
    expect(entry?.text).not.toMatch(/Me|Old|Done/u);
    expect(entry?.text).toContain("- Ready: 2");
  }).pipe(Effect.provide(serviceLayer(() => Effect.succeed(board)))),
);

it.effect("omits the board when its cache is cold or the peek fails", () =>
  Effect.gen(function* () {
    const orientation = yield* ThreadOrientation.ThreadOrientation;
    const [entry] = yield* orientation.forThread(coordinator);
    // No artifacts table yet: the pins section is dropped, not the block.
    expect(entry?.text).toContain("- running: Live work");
    expect(entry?.text).not.toContain("Pinned");
    expect(entry?.text).not.toContain("Issue board");
  }).pipe(Effect.provide(serviceLayer(() => Effect.undefined))),
);

it.live("stops waiting on a slow board peek", () =>
  Effect.gen(function* () {
    const orientation = yield* ThreadOrientation.ThreadOrientation;
    const [entry] = yield* orientation.forThread(coordinator);
    expect(entry?.text).toContain("- running: Live work");
    expect(entry?.text).not.toContain("Issue board");
  }).pipe(Effect.provide(serviceLayer(() => Effect.never))),
);
