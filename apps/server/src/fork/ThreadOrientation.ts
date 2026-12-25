import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const THREAD_ORIENTATION_APP_CONTEXT_KEY = "t3_thread_orientation";

const MAX_BYTES = 2_000;
const BRIEF_MAX_BYTES = 1_000;
const TITLE_MAX_BYTES = 80;
const LIST_LIMIT = 8;
const BRIEF_PATHS = [".agents/overview.md", ".t3/overview.md"] as const;

export interface OrientationInput {
  readonly thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom" | "issues">;
  readonly brief?: { readonly path: string; readonly text: string };
  readonly threads?: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "title" | "status">>;
}

export class ThreadOrientation extends Context.Service<
  ThreadOrientation,
  {
    readonly forThread: (
      thread: OrchestrationV2AppThread,
    ) => Effect.Effect<ReadonlyArray<{ readonly key: string; readonly text: string }>>;
  }
>()("t3/fork/ThreadOrientation") {}

const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Escapes `text` and cuts it so the escaped result fits `maxBytes`, never mid-entity. */
const clip = (text: string, maxBytes: number) => {
  const escaped = escape(text);
  if (Buffer.byteLength(escaped) <= maxBytes) return escaped;
  let result = "";
  let remaining = maxBytes - Buffer.byteLength("…");
  for (const character of text) {
    const piece = escape(character);
    remaining -= Buffer.byteLength(piece);
    if (remaining < 0) break;
    result += piece;
  }
  return result + "…";
};

const short = (text: string, maxBytes = TITLE_MAX_BYTES) =>
  clip(text.replace(/\s+/gu, " ").trim(), maxBytes);

export function formatThreadOrientation(input: OrientationInput): string {
  const { thread } = input;
  const coordinator = !isDelegatedAppThread(thread);
  let text = coordinator
    ? "Thread orientation. Role: coordinator (a top-level thread the owner talks to)."
    : // No parent thread id or title here: workers used them to message the parent mid-run.
      "Thread orientation. Role: delegated worker. Work the brief silently and report once in your final response; T3 delivers it to your parent automatically. Never call t3_thread_send to message or steer your parent mid-run. If genuinely blocked on scope, authority, or a destructive action, stop and start your final response with BLOCKED:";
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

  if (input.brief) {
    add(`Project brief (${input.brief.path}):\n${clip(input.brief.text.trim(), BRIEF_MAX_BYTES)}`);
  }
  section(
    "Other active threads in this project:",
    (input.threads ?? []).map((other) => `- ${other.status}: ${short(other.title)}`),
  );
  return text;
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const omitOnFailure = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.tapError((error) => Effect.logDebug("Thread orientation read failed.", error)),
      Effect.option,
      Effect.map(Option.getOrUndefined),
    );

  const readBrief = Effect.fn("ThreadOrientation.readBrief")(function* (
    projectId: OrchestrationV2AppThread["projectId"],
  ) {
    const project = yield* projects.get(projectId);
    if (Option.isNone(project)) return undefined;
    for (const relative of BRIEF_PATHS) {
      const text = yield* fileSystem
        .readFileString(path.join(project.value.workspaceRoot, relative))
        .pipe(Effect.option);
      if (Option.isSome(text) && text.value.trim() !== "")
        return { path: relative, text: text.value };
    }
    return undefined;
  });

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
    const [brief, snapshot] = yield* Effect.all(
      [
        omitOnFailure(readBrief(thread.projectId)),
        omitOnFailure(
          projections.getShellSnapshot({ location: "active", projectId: thread.projectId }),
        ),
      ],
      { concurrency: "unbounded" },
    );
    return entry({
      ...(brief === undefined ? {} : { brief }),
      ...(snapshot === undefined
        ? {}
        : {
            threads: snapshot.threads.filter(
              (other) =>
                other.id !== thread.id &&
                other.deletedAt === null &&
                other.archivedAt === null &&
                other.settledAt === null &&
                other.settledOverride !== "settled" &&
                isListedThreadLineage(other.lineage),
            ),
          }),
    });
  });

  return ThreadOrientation.of({ forThread });
});

export const layer = Layer.effect(ThreadOrientation, make);
