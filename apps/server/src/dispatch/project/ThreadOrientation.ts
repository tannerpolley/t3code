import {
  isDelegatedAppThread,
  isListedThreadLineage,
  projectBoardStatusField,
  projectStatusValue,
  projectWorkflow,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  type ProjectBoardResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as IssueService from "../../issue/IssueService.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";

export const THREAD_ORIENTATION_APP_CONTEXT_KEY = "t3_thread_orientation";

const MAX_BYTES = 2_000;
const TITLE_MAX_BYTES = 80;
const LIST_LIMIT = 8;
const BOARD_TITLES = 3;
// The board line is a bonus: a slow tracker lookup must not delay the turn.
const BOARD_PEEK_TIMEOUT = "300 millis";

export interface OrientationArtifact {
  readonly path: string;
  readonly label: string | null;
  readonly section: string;
}

export interface OrientationInput {
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "id" | "lineage" | "delegatedFrom" | "delegatedRole" | "issues"
  >;
  readonly artifacts?: ReadonlyArray<OrientationArtifact>;
  readonly threads?: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "id" | "title" | "status" | "lineage" | "delegatedFrom">
  >;
  readonly board?: ProjectBoardResult;
}

export class ThreadOrientation extends Context.Service<
  ThreadOrientation,
  {
    readonly forThread: (
      thread: OrchestrationV2AppThread,
    ) => Effect.Effect<ReadonlyArray<{ readonly key: string; readonly text: string }>>;
  }
>()("t3/dispatch/project/ThreadOrientation") {}

const quote = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const short = (text: string, maxBytes = TITLE_MAX_BYTES) => {
  const line = text.replace(/\s+/gu, " ").trim();
  if (Buffer.byteLength(line) <= maxBytes) return quote(line);
  let result = "";
  let remaining = maxBytes - Buffer.byteLength("…");
  for (const character of line) {
    remaining -= Buffer.byteLength(character);
    if (remaining < 0) break;
    result += character;
  }
  return quote(result + "…");
};

function boardLines(result: ProjectBoardResult): string[] {
  if (result.status !== "ready") return [];
  const field = projectBoardStatusField(result.board);
  if (!field) return [];
  const { roles } = projectWorkflow(result.board);
  return (["ready", "active"] as const).flatMap((role) => {
    const optionId = roles[role].optionId;
    if (optionId === null) return [];
    const items = result.board.items.filter(
      (item) => item.state === "open" && projectStatusValue(item, field.id) === optionId,
    );
    const name = field.options.find(({ id }) => id === optionId)?.name ?? role;
    const titles = items
      .slice(0, BOARD_TITLES)
      .map((item) => `${item.number === null ? "" : `#${item.number} `}${short(item.title, 60)}`);
    return [
      `- ${short(name, 30)}: ${items.length}${titles.length ? ` (${titles.join("; ")})` : ""}`,
    ];
  });
}

export function formatThreadOrientation(input: OrientationInput): string {
  const { thread } = input;
  const coordinator = !isDelegatedAppThread(thread);
  const parentId = thread.delegatedFrom?.threadId ?? thread.lineage.parentThreadId;
  const role = coordinator
    ? "Thread orientation. Role: coordinator (a top-level thread the owner talks to)."
    : `Thread orientation. Role: delegated worker${
        thread.delegatedRole ? ` (${thread.delegatedRole})` : ""
      }${parentId ? `, parent thread ${parentId}` : ""}${
        thread.delegatedFrom?.title ? ` (${short(thread.delegatedFrom.title)})` : ""
      }. Work the brief; report back to the parent.`;
  let text = role;
  const add = (line: string) => {
    if (Buffer.byteLength(text + "\n" + line) > MAX_BYTES) return false;
    text += "\n" + line;
    return true;
  };
  const section = (heading: string, lines: ReadonlyArray<string>) => {
    if (lines.length === 0 || !add(heading)) return;
    let shown = 0;
    for (const line of lines.slice(0, LIST_LIMIT)) {
      if (!add(line)) break;
      shown += 1;
    }
    if (shown < lines.length) add(`- …${lines.length - shown} more`);
  };

  section(
    "Linked issues:",
    (thread.issues ?? []).map(
      ({ displayKey, title }) => `- ${short(displayKey, 40)} ${short(title)}`,
    ),
  );
  if (!coordinator) return text;

  section(
    "Pinned project artifacts:",
    (input.artifacts ?? []).map(
      ({ path, label, section }) =>
        `- ${short(path, 120)}${label ? ` (${short(label)})` : ""}${
          section === "Files" ? "" : ` [${short(section, 40)}]`
        }`,
    ),
  );
  section(
    "Other active threads in this project:",
    (input.threads ?? []).map(
      (other) =>
        `- ${other.status}${isDelegatedAppThread(other) ? ", worker" : ""}: ${short(other.title)}`,
    ),
  );
  if (input.board) section("Issue board (cached):", boardLines(input.board));
  return text;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const issues = yield* Effect.serviceOption(IssueService.IssueService);

  const omitOnFailure = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.tapError((error) => Effect.logDebug("Thread orientation read failed.", error)),
      Effect.option,
      Effect.map(Option.getOrUndefined),
    );

  const forThread: ThreadOrientation["Service"]["forThread"] = Effect.fn(
    "ThreadOrientation.forThread",
  )(function* (thread) {
    const entry = (input: Omit<OrientationInput, "thread">) => [
      {
        key: THREAD_ORIENTATION_APP_CONTEXT_KEY,
        text: formatThreadOrientation({ thread, ...input }),
      },
    ];
    if (isDelegatedAppThread(thread)) return entry({});
    const peek = Option.isSome(issues) ? issues.value.peekProjectBoard : undefined;
    const [artifacts, threads, board] = yield* Effect.all(
      [
        omitOnFailure(sql<OrientationArtifact>`
          SELECT path, label, section FROM project_artifacts
          WHERE project_id = ${thread.projectId} ORDER BY rowid
        `),
        omitOnFailure(
          projections.getShellSnapshot({ location: "active", projectId: thread.projectId }),
        ),
        peek === undefined
          ? Effect.undefined
          : omitOnFailure(peek(thread.projectId)).pipe(
              Effect.timeoutOption(BOARD_PEEK_TIMEOUT),
              Effect.map(Option.getOrUndefined),
            ),
      ],
      { concurrency: "unbounded" },
    );
    return entry({
      ...(artifacts === undefined ? {} : { artifacts }),
      ...(threads === undefined
        ? {}
        : {
            threads: threads.threads.filter(
              (other) =>
                other.id !== thread.id &&
                other.deletedAt === null &&
                other.archivedAt === null &&
                other.settledAt === null &&
                other.settledOverride !== "settled" &&
                other.successorThreadId === undefined &&
                isListedThreadLineage(other.lineage),
            ),
          }),
      ...(board === undefined ? {} : { board }),
    });
  });

  return ThreadOrientation.of({ forThread });
});

export const layer = Layer.effect(ThreadOrientation, make);
