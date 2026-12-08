import {
  delegatedLeafSkill,
  isDelegatedAppThread,
  ProjectMemoryError,
  type OrchestrationV2AppThread,
  type ProjectId,
  type ProjectMemoryDeleteInput,
  type ProjectMemoryEntry,
  type ProjectMemoryIndex,
  type ProjectMemorySaveInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

type MemoryEffect<A> = Effect.Effect<A, ProjectMemoryError>;

export class ProjectMemory extends Context.Service<
  ProjectMemory,
  {
    readonly index: (projectId: ProjectId, offset?: number) => MemoryEffect<ProjectMemoryIndex>;
    readonly read: (input: ProjectMemoryDeleteInput) => MemoryEffect<ProjectMemoryEntry | null>;
    readonly save: (input: ProjectMemorySaveInput) => MemoryEffect<ProjectMemoryEntry>;
    readonly remove: (input: ProjectMemoryDeleteInput) => MemoryEffect<void>;
    readonly subscribe: (
      projectId: ProjectId,
    ) => Stream.Stream<readonly ProjectMemoryEntry[], ProjectMemoryError>;
  }
>()("t3/dispatch/project/ProjectMemory") {}

export const canWriteProjectMemory = (
  thread: Pick<OrchestrationV2AppThread, "delegatedRole" | "lineage" | "delegatedFrom">,
) => !isDelegatedAppThread(thread) && delegatedLeafSkill(thread.delegatedRole) === undefined;

export const PROJECT_MEMORY_OVERVIEW_KEY = "overview";

const PAGE_SIZE = 10;
const PROMPT_MAX_BYTES = 2_000;
const PROMPT_WITH_OVERVIEW_MAX_BYTES = 3_000;
const OVERVIEW_MAX_BYTES = 1_500;
const SUMMARY_MAX_BYTES = 120;

const trimToBytes = (text: string, maxBytes: number) => {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let result = "";
  let remaining = maxBytes - Buffer.byteLength("…");
  for (const character of text) {
    remaining -= Buffer.byteLength(character);
    if (remaining < 0) break;
    result += character;
  }
  return result + "…";
};

const singleLine = (text: string) => text.replace(/\s+/gu, " ").trim();

// App-context blocks use XML-like delimiters. Keep stored titles and summaries inside the block.
const quote = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function formatPromptIndex(
  index: ProjectMemoryIndex,
  canWrite: boolean,
  overview: ProjectMemoryEntry | null = null,
): string {
  const entries = index.entries.filter(({ key }) => key !== PROJECT_MEMORY_OVERVIEW_KEY);
  if (overview === null && entries.length === 0) {
    return canWrite
      ? `Project memory is empty. Save the project's purpose and working rules under key "${PROJECT_MEMORY_OVERVIEW_KEY}" with t3_project_memory_save so new threads see it here, and record decisions and owner corrections there as they come up.`
      : "";
  }
  const maxBytes = overview === null ? PROMPT_MAX_BYTES : PROMPT_WITH_OVERVIEW_MAX_BYTES;
  let text =
    "Project memory index. Use t3_project_memory_read to open an entry by key." +
    (canWrite
      ? " Record project decisions and constraints in project memory and record owner corrections as soon as they are made with t3_project_memory_save."
      : "");
  if (overview !== null) {
    text +=
      `\nProject overview (key ${PROJECT_MEMORY_OVERVIEW_KEY}): ${quote(singleLine(overview.title))}\n` +
      trimToBytes(quote(overview.body.trim()), OVERVIEW_MAX_BYTES);
  }
  const more = "\nUse t3_project_memory_index to see more entries.";
  for (const { key, title, summary } of entries) {
    const line = `\n- ${key} | ${quote(singleLine(title))}: ${quote(summary)}`;
    if (Buffer.byteLength(text + line + more) > maxBytes) return text + more;
    text += line;
  }
  return index.nextOffset === null ? text : text + more;
}

export function memoryAppContext(
  index: ProjectMemoryIndex,
  thread: Parameters<typeof canWriteProjectMemory>[0],
  overview: ProjectMemoryEntry | null = null,
) {
  const text = formatPromptIndex(index, canWriteProjectMemory(thread), overview);
  return text === "" ? [] : [{ key: "t3_project_memory", text }];
}

const storageError = () => new ProjectMemoryError({ reason: "storage" });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.unbounded<ProjectId>();

  yield* sql`
    CREATE TABLE IF NOT EXISTS project_memory (
      project_id TEXT NOT NULL REFERENCES projection_projects(project_id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, key)
    )
  `;

  const liveProject = (projectId: ProjectId) => sql`
    EXISTS (SELECT 1 FROM projection_projects WHERE project_id = ${projectId} AND deleted_at IS NULL)
  `;
  const entries = (projectId: ProjectId) => sql`
    SELECT key, title, body FROM project_memory
    WHERE project_id = ${projectId} AND ${liveProject(projectId)}
    ORDER BY updated_at DESC, rowid DESC
  `;

  const list = Effect.fn("ProjectMemory.list")((projectId: ProjectId) =>
    sql<ProjectMemoryEntry>`${entries(projectId)}`.pipe(Effect.mapError(storageError)),
  );

  const index: ProjectMemory["Service"]["index"] = Effect.fn("ProjectMemory.index")(function* (
    projectId,
    offset = 0,
  ) {
    const page = yield* sql<ProjectMemoryEntry>`
        ${entries(projectId)} LIMIT ${PAGE_SIZE + 1} OFFSET ${offset}
      `.pipe(Effect.mapError(storageError));
    return {
      entries: page.slice(0, PAGE_SIZE).map(({ key, title, body }) => ({
        key,
        title,
        summary: trimToBytes(singleLine(body), SUMMARY_MAX_BYTES),
      })),
      nextOffset: page.length > PAGE_SIZE ? offset + PAGE_SIZE : null,
    };
  });

  const read: ProjectMemory["Service"]["read"] = Effect.fn("ProjectMemory.read")(function* ({
    projectId,
    key,
  }) {
    const [entry] = yield* sql<ProjectMemoryEntry>`
        SELECT key, title, body FROM project_memory
        WHERE project_id = ${projectId} AND key = ${key} AND ${liveProject(projectId)}
      `.pipe(Effect.mapError(storageError));
    return entry ?? null;
  });

  const publishWrite = <A>(projectId: ProjectId, write: MemoryEffect<A>) =>
    write.pipe(
      Effect.tap(() => PubSub.publish(changes, projectId)),
      Effect.uninterruptible,
    );

  const save: ProjectMemory["Service"]["save"] = Effect.fn("ProjectMemory.save")(function* ({
    projectId,
    key,
    title,
    body,
  }) {
    const timestamp = yield* Clock.currentTimeMillis;
    const write =
      key === undefined
        ? sql<ProjectMemoryEntry>`
            INSERT INTO project_memory (project_id, key, title, body, updated_at)
            SELECT ${projectId}, ${yield* random.uuidV4()}, ${title}, ${body}, ${timestamp}
            WHERE ${liveProject(projectId)}
            RETURNING key, title, body
          `
        : key === PROJECT_MEMORY_OVERVIEW_KEY
          ? sql<ProjectMemoryEntry>`
            INSERT INTO project_memory (project_id, key, title, body, updated_at)
            SELECT ${projectId}, ${key}, ${title}, ${body}, ${timestamp}
            WHERE ${liveProject(projectId)}
            ON CONFLICT (project_id, key) DO UPDATE
              SET title = excluded.title, body = excluded.body, updated_at = excluded.updated_at
            RETURNING key, title, body
          `
          : sql<ProjectMemoryEntry>`
            UPDATE project_memory SET title = ${title}, body = ${body}, updated_at = ${timestamp}
            WHERE project_id = ${projectId} AND key = ${key} AND ${liveProject(projectId)}
            RETURNING key, title, body
          `;
    return yield* publishWrite(
      projectId,
      write.pipe(
        Effect.mapError(storageError),
        Effect.flatMap(([entry]) =>
          entry === undefined
            ? Effect.fail(
                new ProjectMemoryError({
                  reason:
                    key === undefined || key === PROJECT_MEMORY_OVERVIEW_KEY
                      ? "missing-project"
                      : "missing-entry",
                }),
              )
            : Effect.succeed(entry),
        ),
      ),
    );
  });

  const remove: ProjectMemory["Service"]["remove"] = Effect.fn("ProjectMemory.remove")(
    ({ projectId, key }) =>
      publishWrite(
        projectId,
        sql`
          DELETE FROM project_memory
          WHERE project_id = ${projectId} AND key = ${key} AND ${liveProject(projectId)}
        `.pipe(Effect.asVoid, Effect.mapError(storageError)),
      ),
  );

  const subscribe = (projectId: ProjectId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(Stream.succeed(projectId), Stream.fromSubscription(subscription)).pipe(
          Stream.filter((changed) => changed === projectId),
          Stream.mapEffect(() => list(projectId)),
        );
      }),
    );

  return ProjectMemory.of({ index, read, save, remove, subscribe });
});

export const layer = Layer.effect(ProjectMemory, make);
