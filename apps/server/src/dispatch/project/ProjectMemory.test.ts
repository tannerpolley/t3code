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
    expect(ProjectMemory.formatPromptIndex(yield* memory.index(projectId), true)).toBe("");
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
