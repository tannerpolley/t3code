import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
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
  lineage: {
    parentThreadId: ThreadId.make("lineage-7f3a"),
    relationshipToParent: "subagent",
    rootThreadId: ThreadId.make("lineage-7f3a"),
  },
  delegatedFrom: {
    environmentId: "env",
    threadId: ThreadId.make("delegator-9c1e"),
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

it("tells a delegated worker to report at the end without naming its parent thread", () => {
  const text = ThreadOrientation.formatThreadOrientation({
    thread: worker,
    brief: { path: ".agents/overview.md", text: "Secret plan" },
    threads: [shell("other", "Other")],
  });
  expect(text).toMatch(/^Thread orientation\. Role: delegated worker\./u);
  expect(text).toContain("report once in your final response");
  expect(text).toContain("Never call t3_thread_send");
  expect(text).toContain("BLOCKED:");
  expect(text).not.toMatch(/delegator-9c1e|lineage-7f3a/u);
  expect(text).toContain("Linked issues:\n- #7 Fix &amp; ship");
  expect(text).not.toContain("Secret plan");
  expect(text).not.toContain("Other");
});

it("orients a coordinator with the brief and other threads inside the byte caps", () => {
  const text = ThreadOrientation.formatThreadOrientation({
    thread: coordinator,
    brief: { path: ".agents/overview.md", text: "# Goal\n\nShip <x> & y\n" },
    threads: [shell("a", "Build <x>")],
  });
  expect(text).toContain("Role: coordinator");
  expect(text).toContain(
    "Project brief (.agents/overview.md):\n# Goal\n\nShip &lt;x&gt; &amp; y\n",
  );
  expect(text).toContain("Other active threads in this project:\n- running: Build &lt;x&gt;");

  const crowded = ThreadOrientation.formatThreadOrientation({
    thread: coordinator,
    brief: { path: ".agents/overview.md", text: "<&>".repeat(1_000) },
    threads: Array.from({ length: 40 }, (_, i) => shell(`t${i}`, "🧭".repeat(60))),
  });
  expect(Buffer.byteLength(crowded)).toBeLessThanOrEqual(2_000);
  expect(crowded).toContain("- …32 more");
  const brief = crowded.split("\n")[2]!;
  expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(1_000);
  expect(brief).toMatch(/^(&lt;&amp;&gt;)+(&lt;|&lt;&amp;)?…$/u);
});

const serviceLayer = (
  workspaceRoot: string,
  threads: ProjectionStore.ProjectionStoreV2Shape["getShellSnapshot"],
) =>
  ThreadOrientation.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({ workspaceRoot } as ProjectStore.ProjectRow)
                : Option.none(),
            ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({ getShellSnapshot: threads }),
        NodeServices.layer,
      ),
    ),
  );

const liveThreads: ProjectionStore.ProjectionStoreV2Shape["getShellSnapshot"] = (options) =>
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
  } as unknown as Effect.Success<
    ReturnType<ProjectionStore.ProjectionStoreV2Shape["getShellSnapshot"]>
  >);

const orient = (root: string, threads = liveThreads, thread = coordinator) =>
  Effect.gen(function* () {
    const orientation = yield* ThreadOrientation.ThreadOrientation;
    const entries = yield* orientation.forThread(thread);
    expect(entries.map(({ key }) => key)).toEqual(["t3_thread_orientation"]);
    return entries[0]!.text;
  }).pipe(Effect.provide(serviceLayer(root, threads)));

const tempRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-orientation-" });
  const write = (relative: string, text: string) =>
    fs
      .makeDirectory(path.dirname(path.join(root, relative)), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(path.join(root, relative), text)));
  return { root, write };
});

it.effect("reads the .agents brief and the other live threads for a coordinator", () =>
  Effect.gen(function* () {
    const { root, write } = yield* tempRoot;
    yield* write(".agents/overview.md", "Agents brief");
    yield* write(".t3/overview.md", "T3 brief");
    const text = yield* orient(root);
    expect(text).toContain("Project brief (.agents/overview.md):\nAgents brief");
    expect(text).not.toContain("T3 brief");
    expect(text).toContain("- running: Live work");
    expect(text).not.toMatch(/Me|Old|Done/u);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("falls back to the .t3 brief when the .agents brief is missing or blank", () =>
  Effect.gen(function* () {
    const { root, write } = yield* tempRoot;
    yield* write(".agents/overview.md", "  \n");
    yield* write(".t3/overview.md", "T3 brief");
    expect(yield* orient(root)).toContain("Project brief (.t3/overview.md):\nT3 brief");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("drops only the section whose read fails", () =>
  Effect.gen(function* () {
    const { root } = yield* tempRoot;
    const text = yield* orient(root, () =>
      Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId: selfId })),
    );
    expect(text).toBe(
      "Thread orientation. Role: coordinator (a top-level thread the owner talks to).",
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reads nothing for a delegated worker", () =>
  Effect.gen(function* () {
    const text = yield* orient(
      "/nonexistent",
      () => Effect.die("worker read the projection"),
      worker,
    );
    expect(text).toContain("Role: delegated worker");
  }),
);
