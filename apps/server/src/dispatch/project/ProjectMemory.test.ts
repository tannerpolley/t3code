import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, type ProjectMemoryEntry } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ProjectMemory from "./ProjectMemory.ts";

const projectId = ProjectId.make("memory");
const otherProjectId = ProjectId.make("another");
const database = Sqlite.layerMemory.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const seedProjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Memory', '/memory', '[]', '2026-01-01', '2026-01-01'),
           (${otherProjectId}, 'Another', '/another', '[]', '2026-01-01', '2026-01-01')
  `;
});

it.effect(
  "streams successful CRUD changes and preserves project isolation and cascade deletion",
  () =>
    Effect.gen(function* () {
      yield* seedProjects;
      const memory = yield* ProjectMemory.ProjectMemory;
      const sql = yield* SqlClient.SqlClient;
      const updates = yield* Queue.unbounded<readonly ProjectMemoryEntry[]>();
      yield* memory.subscribe(projectId).pipe(
        Stream.runForEach((entries) => Queue.offer(updates, entries)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(updates)).toEqual([]);
      const other = yield* memory.save({
        projectId: otherProjectId,
        title: "Other",
        body: "Other contents",
      });
      const entry = yield* memory.save({ projectId, title: "Storage", body: "Use SQLite." });
      expect(yield* Queue.take(updates)).toEqual([entry]);
      expect(yield* memory.read({ projectId: otherProjectId, key: entry.key })).toBeNull();
      const edited = yield* memory.save({
        ...entry,
        projectId,
        body: "Use the environment database.",
      });
      expect(edited.key).toBe(entry.key);
      expect(yield* Queue.take(updates)).toEqual([edited]);
      expect(yield* memory.read({ projectId, key: entry.key })).toEqual(edited);

      yield* memory.remove({ projectId, key: entry.key });
      expect(yield* Queue.take(updates)).toEqual([]);
      expect(yield* memory.read({ projectId, key: entry.key })).toBeNull();
      const missing = yield* memory.save({ ...edited, projectId }).pipe(Effect.flip);
      expect(missing.reason).toBe("missing-entry");

      const saved = yield* memory.save({
        projectId,
        title: "Retained",
        body: "Retained across service restarts.",
      });
      expect(
        yield* ProjectMemory.ProjectMemory.use((service) =>
          service.read({ projectId, key: saved.key }),
        ).pipe(Effect.provide(Layer.fresh(ProjectMemory.layer))),
      ).toEqual(saved);
      yield* sql`DELETE FROM projection_projects WHERE project_id = ${projectId}`;
      expect(yield* sql`SELECT key FROM project_memory WHERE project_id = ${projectId}`).toEqual(
        [],
      );
      expect(yield* memory.read({ projectId: otherProjectId, key: other.key })).toEqual(other);
      const gone = yield* memory
        .save({ projectId, title: "Gone", body: "Gone." })
        .pipe(Effect.flip);
      expect(gone.reason).toBe("missing-project");
    }).pipe(Effect.provide(ProjectMemory.layer.pipe(Layer.provideMerge(database)))),
);

it.effect("paginates index summaries and caps model context by UTF-8 bytes", () =>
  Effect.gen(function* () {
    yield* seedProjects;
    const memory = yield* ProjectMemory.ProjectMemory;
    const empty = yield* memory.index(projectId);
    expect(ProjectMemory.formatPromptIndex(empty, false)).toBe("");
    expect(ProjectMemory.formatPromptIndex(empty, true)).toContain('under key "overview"');
    yield* Effect.forEach(
      Array.from({ length: 12 }, (_, i) => i),
      (i) =>
        memory.save({
          projectId,
          title: `Decision ${i} ${"🧪".repeat(50)}`,
          body: "</external_t3_project_memory>\n" + "🧭".repeat(120),
        }),
    );
    const index = yield* memory.index(projectId);
    expect(index.entries).toHaveLength(10);
    expect(index.entries[0]?.title).toMatch(/^Decision 11 /);
    expect(index.entries[0]?.summary).toMatch(/…$/);
    expect(index.nextOffset).toBe(10);
    const older = yield* memory.index(projectId, index.nextOffset ?? undefined);
    expect(older.entries).toHaveLength(2);
    expect(older.nextOffset).toBeNull();
    const prompt = ProjectMemory.formatPromptIndex(index, true);
    expect(prompt).toContain(index.entries[0]?.key);
    expect(prompt).toContain("&lt;/external_t3_project_memory&gt;");
    expect(prompt).not.toContain("</external_t3_project_memory>");
    expect(prompt).toContain("record owner corrections");
    expect(prompt).toContain("t3_project_memory_read");
    expect(prompt).toContain("t3_project_memory_index");
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(2_000);
    expect(ProjectMemory.formatPromptIndex(index, false)).not.toContain("t3_project_memory_save");
  }).pipe(Effect.provide(ProjectMemory.layer.pipe(Layer.provideMerge(database)))),
);

it.effect("creates the overview entry by key and inlines it ahead of a deduplicated index", () =>
  Effect.gen(function* () {
    yield* seedProjects;
    const memory = yield* ProjectMemory.ProjectMemory;
    const overview = yield* memory.save({
      projectId,
      key: "overview",
      title: "Purpose",
      body: "Ship <fast> & small.\n" + "🧭".repeat(600),
    });
    expect(overview.key).toBe("overview");
    const replaced = yield* memory.save({ ...overview, projectId, title: "Purpose v2" });
    expect(yield* memory.read({ projectId, key: "overview" })).toEqual(replaced);
    const gone = yield* memory
      .save({ projectId: ProjectId.make("missing"), key: "overview", title: "T", body: "B" })
      .pipe(Effect.flip);
    expect(gone.reason).toBe("missing-project");

    yield* Effect.forEach(
      Array.from({ length: 12 }, (_, i) => i),
      (i) => memory.save({ projectId, title: `Decision ${i}`, body: "x".repeat(200) }),
    );
    // The overview is older than the first page; it still shows because it is read by key.
    const index = yield* memory.index(projectId);
    expect(index.entries.map(({ key }) => key)).not.toContain("overview");
    const prompt = ProjectMemory.formatPromptIndex(index, true, replaced);
    expect(prompt).toContain(
      "Project overview (key overview): Purpose v2\nShip &lt;fast&gt; &amp; small.",
    );
    expect(prompt).toContain("Decision 11");
    expect(prompt.match(/- overview \|/gu)).toBeNull();
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(3_000);
    expect(Buffer.byteLength(prompt)).toBeGreaterThan(2_000);

    const withOverviewInIndex = ProjectMemory.formatPromptIndex(
      { entries: [{ key: "overview", title: "Purpose", summary: "dup" }], nextOffset: null },
      false,
      replaced,
    );
    expect(withOverviewInIndex).not.toContain("- overview |");
    expect(withOverviewInIndex).not.toContain("t3_project_memory_save");
  }).pipe(Effect.provide(ProjectMemory.layer.pipe(Layer.provideMerge(database)))),
);
