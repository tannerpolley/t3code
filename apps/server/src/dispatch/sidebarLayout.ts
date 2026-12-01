import {
  type AddSidebarFolderProjectsInput,
  type AddSidebarFolderProjectsResult,
  CommandId,
  EMPTY_SIDEBAR_LAYOUT,
  ProjectId,
  SidebarLayout,
  SidebarLayoutError,
  type SidebarLayoutMutation,
  type SidebarLayoutRecord,
  type SidebarLayoutUpdate,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectService from "../project/ProjectService.ts";
import { subscribeBeforeSnapshot } from "../utils/subscribeBeforeSnapshot.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";

function applyMutation(layout: SidebarLayout, mutation: SidebarLayoutMutation): SidebarLayout {
  const sections = layout.sidebarProjectSections;
  switch (mutation.type) {
    case "add": {
      const next = sections.some((section) => section.id === mutation.sectionId)
        ? layout
        : {
            ...layout,
            sidebarProjectSections: [
              ...sections,
              { id: mutation.sectionId, name: mutation.name, projectKeys: [], collapsed: false },
            ],
          };
      return mutation.projectIds === undefined
        ? next
        : applyMutation(next, {
            type: "move",
            sectionId: mutation.sectionId,
            projectIds: mutation.projectIds,
          });
    }
    case "rename":
    case "collapse":
      return {
        ...layout,
        sidebarProjectSections: sections.map((section) =>
          section.id !== mutation.sectionId
            ? section
            : mutation.type === "rename"
              ? { ...section, name: mutation.name }
              : { ...section, collapsed: mutation.collapsed },
        ),
      };
    case "color":
    case "linkFolder":
      return {
        ...layout,
        sidebarProjectSections: sections.map((section) => {
          if (section.id !== mutation.sectionId) return section;
          const next = { ...section };
          if (mutation.type === "color") {
            if (mutation.color === null) delete next.color;
            else next.color = mutation.color;
          } else if (mutation.folderPath === null) delete next.folderPath;
          else next.folderPath = mutation.folderPath;
          return next;
        }),
      };
    case "delete": {
      const deleted = sections.find((section) => section.id === mutation.sectionId);
      return {
        ...layout,
        sidebarProjectSections: sections
          .filter((section) => section.id !== mutation.sectionId)
          .map((section) => {
            const next = { ...section };
            if (next.parentId === mutation.sectionId) {
              if (deleted?.parentId === undefined) delete next.parentId;
              else next.parentId = deleted.parentId;
            }
            if (next.childOrder)
              next.childOrder = next.childOrder.filter(
                (key) => key !== `section:${mutation.sectionId}`,
              );
            return next;
          }),
      };
    }
    case "move": {
      const moved = new Set<string>(mutation.projectIds);
      return {
        ...layout,
        sidebarProjectSections: sections.map((section) => {
          const projectKeys = section.projectKeys.filter((key) => !moved.has(key));
          const childOrder = section.childOrder?.filter((key) => !moved.has(key));
          if (section.id === mutation.sectionId) {
            projectKeys.push(...moved);
            childOrder?.push(...moved);
          }
          return { ...section, projectKeys, ...(childOrder === undefined ? {} : { childOrder }) };
        }),
      };
    }
    case "expandProjects":
      return {
        ...layout,
        projectExpandedById: {
          ...layout.projectExpandedById,
          ...Object.fromEntries(mutation.projectIds.map((id) => [id, mutation.expanded])),
        },
      };
    case "placeThreads":
      return { ...layout, threadRanks: { ...layout.threadRanks, ...mutation.ranks } };
    case "hideProjects": {
      const ids = new Set(layout.hiddenProjectIds);
      for (const id of mutation.projectIds) {
        if (mutation.hidden) ids.add(id);
        else ids.delete(id);
      }
      const next = { ...layout };
      if (ids.size > 0) next.hiddenProjectIds = [...ids];
      else delete next.hiddenProjectIds;
      return next;
    }
    case "hideSection":
      return {
        ...layout,
        sidebarProjectSections: sections.map((section) =>
          section.id === mutation.sectionId ? setSectionHidden(section, mutation.hidden) : section,
        ),
      };
    case "showHidden": {
      const next = {
        ...layout,
        sidebarProjectSections: sections.map((section) => setSectionHidden(section, false)),
      };
      delete next.hiddenProjectIds;
      return next;
    }
  }
}

function setSectionHidden(
  section: SidebarLayout["sidebarProjectSections"][number],
  hidden: boolean,
) {
  if (hidden) return { ...section, hidden: true as const };
  if (!section.hidden) return section;
  const next = { ...section };
  delete next.hidden;
  return next;
}

export class SidebarLayoutService extends Context.Service<
  SidebarLayoutService,
  {
    readonly get: Effect.Effect<SidebarLayoutRecord, SidebarLayoutError>;
    readonly update: (
      input: SidebarLayoutUpdate,
    ) => Effect.Effect<SidebarLayoutRecord, SidebarLayoutError>;
    readonly addFolderProjects: (
      input: AddSidebarFolderProjectsInput,
    ) => Effect.Effect<
      AddSidebarFolderProjectsResult,
      SidebarLayoutError,
      ProjectService.ProjectService | WorkspaceFolders.WorkspaceFolders | SecureRandom.SecureRandom
    >;
    readonly stream: Stream.Stream<SidebarLayoutRecord, SidebarLayoutError>;
  }
>()("t3/dispatch/sidebarLayout/SidebarLayoutService") {}

const isSidebarLayoutError = Schema.is(SidebarLayoutError);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Preserve the fork's table and keep its schema outside the upstream migration ledger.
  yield* sql`CREATE TABLE IF NOT EXISTS sidebar_layout (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL,
    legacy_imported_at TEXT,
    legacy_import_id TEXT,
    layout_json TEXT NOT NULL
  )`;
  const mutex = yield* Semaphore.make(1);
  const changes = yield* PubSub.sliding<SidebarLayoutRecord>(1);
  const json = Schema.fromJsonString(SidebarLayout);
  const decode = Schema.decodeUnknownEffect(json);
  const encode = Schema.encodeEffect(json);
  const get = Effect.fn("SidebarLayout.get")(
    function* () {
      const [row] = yield* sql<{ revision: number; layout_json: string }>`
      SELECT revision, layout_json FROM sidebar_layout WHERE id = 1
    `;
      return row === undefined
        ? { revision: 0, layout: EMPTY_SIDEBAR_LAYOUT }
        : { revision: row.revision, layout: yield* decode(row.layout_json) };
    },
    Effect.mapError((cause) => new SidebarLayoutError({ reason: "read", cause })),
  );
  const persist = Effect.fn("SidebarLayout.persist")(function* (record: SidebarLayoutRecord) {
    const encoded = yield* encode(record.layout);
    yield* sql`
      INSERT INTO sidebar_layout (id, revision, layout_json)
      VALUES (1, ${record.revision}, ${encoded})
      ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, layout_json = excluded.layout_json
    `;
  });
  const update = Effect.fn("SidebarLayout.update")(
    function* ({ revision, mutation }: SidebarLayoutUpdate) {
      const current = yield* get();
      if (current.revision !== revision) return yield* new SidebarLayoutError({ reason: "stale" });
      if (
        "sectionId" in mutation &&
        mutation.type !== "add" &&
        mutation.sectionId !== null &&
        !current.layout.sidebarProjectSections.some((section) => section.id === mutation.sectionId)
      ) {
        return yield* new SidebarLayoutError({ reason: "missing-section" });
      }
      if (
        "projectIds" in mutation &&
        mutation.projectIds !== undefined &&
        (mutation.type !== "hideProjects" || mutation.hidden)
      ) {
        const ids = [...new Set(mutation.projectIds)];
        const rows = yield* sql<{ project_id: string }>`
        SELECT project_id FROM projection_projects
        WHERE deleted_at IS NULL AND ${sql.in("project_id", ids)}
      `;
        if (rows.length !== ids.length)
          return yield* new SidebarLayoutError({ reason: "missing-project" });
      }
      if (mutation.type === "placeThreads") {
        const ids = Object.keys(mutation.ranks);
        if (ids.length === 0) return current;
        const rows = yield* sql<{ thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND archived_at IS NULL AND ${sql.in("thread_id", ids)}
      `;
        if (rows.length !== ids.length)
          return yield* new SidebarLayoutError({ reason: "missing-thread" });
      }
      const next = { revision: revision + 1, layout: applyMutation(current.layout, mutation) };
      yield* persist(next);
      return next;
    },
    (write) =>
      mutex.withPermits(1)(
        sql.withTransaction(write).pipe(
          Effect.mapError((cause) =>
            isSidebarLayoutError(cause)
              ? cause
              : new SidebarLayoutError({ reason: "write", cause }),
          ),
          Effect.tap((next) => PubSub.publish(changes, next)),
          Effect.uninterruptible,
        ),
      ),
  );
  const addFolderProjects = Effect.fn("SidebarLayout.addFolderProjects")(
    function* ({ sectionId, folderPath, paths }: AddSidebarFolderProjectsInput) {
      const projectService = yield* ProjectService.ProjectService;
      const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
      const random = yield* SecureRandom.SecureRandom;
      let current = yield* get();
      const section = current.layout.sidebarProjectSections.find(({ id }) => id === sectionId);
      if (!section) return yield* new SidebarLayoutError({ reason: "missing-section" });
      if (section.folderPath !== folderPath)
        return yield* new SidebarLayoutError({ reason: "folder-changed" });

      const requested = new Set(paths);
      const { projects } = yield* workspaceFolders.scanSidebarProjects({
        workspaceRoot: folderPath,
      });
      let added = 0;
      let failed = 0;
      for (const project of projects) {
        if (!requested.has(project.path)) continue;
        const projectId = ProjectId.make(yield* random.uuidV4());
        const next = {
          revision: current.revision + 1,
          layout: applyMutation(current.layout, {
            type: "move",
            sectionId,
            projectIds: [projectId],
          }),
        };
        const saved = yield* Effect.gen(function* () {
          const result = yield* projectService
            .create(
              {
                commandId: CommandId.make(yield* random.uuidV4()),
                projectId,
                title: project.name,
                workspaceRoot: project.path,
              },
              persist(next),
            )
            .pipe(Effect.result);
          // A failure while reading the created project can follow its committed write.
          const committed = result._tag === "Success" || (yield* get()).revision === next.revision;
          if (committed) yield* PubSub.publish(changes, next);
          return committed;
        }).pipe(Effect.uninterruptible);
        if (saved) {
          current = next;
          added++;
        } else {
          failed++;
        }
      }
      return { added, failed };
    },
    (effect) => mutex.withPermits(1)(effect),
  );
  const stream = Stream.unwrap(
    subscribeBeforeSnapshot(changes, get(), mutex).pipe(
      Effect.map(({ latest, changes }) => Stream.concat(Stream.succeed(latest), changes)),
    ),
  );
  return SidebarLayoutService.of({ get: get(), update, addFolderProjects, stream });
});

export const layer = Layer.effect(SidebarLayoutService, make);
