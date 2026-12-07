import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SidebarLayout from "./sidebarLayout.ts";

it.effect(
  "reads the old layout as-is and persists placement without replacing concurrent edits",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.scoped(Layer.build(SidebarLayout.layer));
      const layout = {
        sidebarProjectSections: [
          {
            id: "parent",
            name: "Research",
            collapsed: false,
            projectKeys: [],
            childOrder: ["section:child"],
          },
          {
            id: "child",
            name: "Research",
            collapsed: true,
            projectKeys: ["project"],
            parentId: "parent",
          },
        ],
        projectExpandedById: { project: false },
        projectOrder: ["project"],
        sidebarOtherProjectsExpanded: true,
      };
      yield* sql`
      INSERT INTO sidebar_layout VALUES (1, 12, 'imported-at', 'preserve-id', ${JSON.stringify(layout)})
    `;
      yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES ('project', 'Project', '/project', '[]', '2026-01-01', '2026-01-01')
    `;
      yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('thread', 'project', 'Thread', 'codex', 'full-access', 'default', '2026-01-01', '2026-01-01', '{}')
    `;
      const thread = ThreadId.make("thread");
      yield* Effect.gen(function* () {
        const service = yield* SidebarLayout.SidebarLayoutService;
        const [initial] = yield* service.stream.pipe(Stream.take(1), Stream.runCollect);
        assert.deepStrictEqual(initial, { revision: 12, layout });
        const renamed = yield* service.update({
          revision: 12,
          mutation: { type: "rename", sectionId: "child", name: "Reading" },
        });
        assert.equal(renamed.layout.sidebarProjectSections[1]?.id, "child");
        const stale = yield* service
          .update({ revision: 12, mutation: { type: "placeThreads", ranks: { [thread]: "m" } } })
          .pipe(Effect.flip);
        assert.equal(stale.reason, "stale");
        const moved = yield* service.update({
          revision: 13,
          mutation: {
            type: "add",
            sectionId: "new",
            name: "Review",
            projectIds: [ProjectId.make("project")],
          },
        });
        assert.deepStrictEqual(moved.layout.sidebarProjectSections[1]?.projectKeys, []);
        assert.deepStrictEqual(moved.layout.sidebarProjectSections[2]?.projectKeys, ["project"]);
        yield* service.update({
          revision: 14,
          mutation: { type: "placeThreads", ranks: { [thread]: "m" } },
        });
      }).pipe(Effect.provide(Layer.fresh(SidebarLayout.layer)));

      const reloaded = yield* Effect.gen(function* () {
        const service = yield* SidebarLayout.SidebarLayoutService;
        return yield* service.get;
      }).pipe(Effect.provide(Layer.fresh(SidebarLayout.layer)));
      assert.equal(reloaded.revision, 15);
      assert.equal(reloaded.layout.sidebarProjectSections[1]?.name, "Reading");
      assert.equal(reloaded.layout.sidebarProjectSections[1]?.parentId, "parent");
      assert.equal(reloaded.layout.sidebarProjectSections[1]?.collapsed, true);
      assert.deepStrictEqual(reloaded.layout.threadRanks, { [thread]: "m" });
      const [row] = yield* sql<{
        legacy_import_id: string;
      }>`SELECT legacy_import_id FROM sidebar_layout`;
      assert.equal(row?.legacy_import_id, "preserve-id");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("publishes project and section hide changes and restores the saved layout", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* SidebarLayout.SidebarLayoutService;
    const projectId = ProjectId.make("project");
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES ('project', 'Project', '/project', '[]', '2026-01-01', '2026-01-01')
    `;
    const sectionId = "research";
    const original = yield* service.update({
      revision: 0,
      mutation: { type: "add", sectionId, name: "Research", projectIds: [projectId] },
    });
    const subscribed = yield* Deferred.make<void>();
    const subscriber = yield* service.stream.pipe(
      Stream.tap(() => Deferred.succeed(subscribed, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkScoped,
    );
    yield* Deferred.await(subscribed);
    const hideProject = yield* service.update({
      revision: original.revision,
      mutation: { type: "hideProjects", projectIds: [projectId], hidden: true },
    });
    const records = yield* Fiber.join(subscriber);
    assert.deepStrictEqual(records, [original, hideProject]);
    assert.deepStrictEqual(hideProject.layout.hiddenProjectIds, [projectId]);
    const hideSection = yield* service.update({
      revision: hideProject.revision,
      mutation: { type: "hideSection", sectionId, hidden: true },
    });
    assert.equal(hideSection.layout.sidebarProjectSections[0]?.hidden, true);
    assert.deepStrictEqual(yield* service.get, hideSection);
    const unhideSection = yield* service.update({
      revision: hideSection.revision,
      mutation: { type: "hideSection", sectionId, hidden: false },
    });
    assert.deepStrictEqual(
      unhideSection.layout.sidebarProjectSections,
      original.layout.sidebarProjectSections,
    );
    assert.deepStrictEqual(unhideSection.layout.hiddenProjectIds, [projectId]);
    const unhideProject = yield* service.update({
      revision: unhideSection.revision,
      mutation: { type: "hideProjects", projectIds: [projectId], hidden: false },
    });
    assert.deepStrictEqual(unhideProject.layout, original.layout);
    const hiddenAgain = yield* service.update({
      revision: unhideProject.revision,
      mutation: { type: "hideSection", sectionId, hidden: true },
    });
    const both = yield* service.update({
      revision: hiddenAgain.revision,
      mutation: { type: "hideProjects", projectIds: [projectId], hidden: true },
    });
    const showHidden = yield* service.update({
      revision: both.revision,
      mutation: { type: "showHidden" },
    });
    assert.deepStrictEqual(showHidden.layout, original.layout);
  }).pipe(
    Effect.scoped,
    Effect.provide(SidebarLayout.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect("sets, replaces and clears the saved section color", () =>
  Effect.gen(function* () {
    const service = yield* SidebarLayout.SidebarLayoutService;
    const sectionId = "research";
    const original = yield* service.update({
      revision: 0,
      mutation: { type: "add", sectionId, name: "Research" },
    });
    const colored = yield* service.update({
      revision: original.revision,
      mutation: { type: "color", sectionId, color: "blue" },
    });
    assert.deepStrictEqual((yield* service.get).layout.sidebarProjectSections[0], {
      ...original.layout.sidebarProjectSections[0]!,
      color: "blue",
    });
    const recolored = yield* service.update({
      revision: colored.revision,
      mutation: { type: "color", sectionId, color: "violet" },
    });
    assert.equal((yield* service.get).layout.sidebarProjectSections[0]?.color, "violet");
    yield* service.update({
      revision: recolored.revision,
      mutation: { type: "color", sectionId, color: null },
    });
    assert.deepStrictEqual((yield* service.get).layout, original.layout);
  }).pipe(Effect.provide(SidebarLayout.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)))),
);

it.effect("reorders projects in a section and outside sections, keeping every other slot", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* SidebarLayout.SidebarLayoutService;
    const [a, b, c, outside] = ["a", "b", "c", "outside"].map((id) => ProjectId.make(id)) as [
      ProjectId,
      ProjectId,
      ProjectId,
      ProjectId,
    ];
    for (const id of [a, b, c, outside]) {
      yield* sql`
        INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${id}, ${id}, ${`/${id}`}, '[]', '2026-01-01', '2026-01-01')
      `;
    }
    const layout = {
      sidebarProjectSections: [
        { id: "plain", name: "Plain", collapsed: false, projectKeys: [a, b, c] },
        {
          id: "mixed",
          name: "Mixed",
          collapsed: false,
          projectKeys: [a, b, c],
          childOrder: [a, "section:listed", b],
        },
        { id: "listed", name: "Listed", collapsed: false, projectKeys: [], parentId: "mixed" },
        { id: "late", name: "Late", collapsed: false, projectKeys: [], parentId: "mixed" },
      ],
      projectExpandedById: {},
      projectOrder: ["hidden", a, "elsewhere", b],
      sidebarOtherProjectsExpanded: true,
    };
    yield* sql`INSERT INTO sidebar_layout VALUES (1, 1, NULL, NULL, ${JSON.stringify(layout)})`;
    let revision = 1;
    const reorder = (sectionId: string | null, projectIds: ProjectId[]) =>
      service
        .update({ revision, mutation: { type: "reorderProjects", sectionId, projectIds } })
        .pipe(Effect.tap((record) => Effect.sync(() => (revision = record.revision))));

    // `outside` is not in the section, so it must not join it.
    const plain = (yield* reorder("plain", [c, outside, a, b])).layout;
    assert.deepStrictEqual(plain.sidebarProjectSections[0]?.projectKeys, [c, a, b]);
    assert.deepStrictEqual(plain.sidebarProjectSections[0]?.childOrder, [c, a, b]);
    assert.deepStrictEqual(
      plain.sidebarProjectSections.slice(1),
      layout.sidebarProjectSections.slice(1),
    );

    const mixed = (yield* reorder("mixed", [c, a, b])).layout.sidebarProjectSections[1];
    assert.deepStrictEqual(mixed?.childOrder, [c, "section:listed", a, "section:late", b]);
    assert.deepStrictEqual(mixed?.projectKeys, [c, a, b]);

    // A project the client does not show keeps its slot.
    const partial = (yield* reorder("mixed", [b, c])).layout.sidebarProjectSections[1];
    assert.deepStrictEqual(partial?.childOrder, [b, "section:listed", a, "section:late", c]);

    const unsectioned = (yield* reorder(null, [b, c, a])).layout;
    assert.deepStrictEqual(unsectioned.projectOrder, ["hidden", b, "elsewhere", c, a]);

    const saved = yield* service.get;
    const reason = (update: Parameters<typeof service.update>[0]) =>
      service.update(update).pipe(
        Effect.flip,
        Effect.map((error) => error.reason),
      );
    const mutation = { type: "reorderProjects", sectionId: "plain", projectIds: [b, a] } as const;
    assert.equal(yield* reason({ revision: 1, mutation }), "stale");
    assert.equal(
      yield* reason({ revision, mutation: { ...mutation, sectionId: "gone" } }),
      "missing-section",
    );
    assert.equal(
      yield* reason({
        revision,
        mutation: { ...mutation, sectionId: null, projectIds: [a, ProjectId.make("gone")] },
      }),
      "missing-project",
    );
    assert.deepStrictEqual(yield* service.get, saved);
  }).pipe(
    Effect.provide(SidebarLayout.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);
