import {
  IssueTrackerKind,
  ProjectId,
  projectStatusValue,
  projectWorkflow,
  uniqueStatusOption,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type ProjectBoard,
  type ProjectBoardItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as IssueService from "../../issue/IssueService.ts";
import * as ThreadIssueService from "../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked, withoutParentSpan } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { KeyValues, store } from "../../workflows/stepServices.ts";
import { isCoordinatorReadyPickupEnabled } from "./CoordinatorThreads.ts";

const IDLE_GRACE_MS = Duration.toMillis("15 minutes");
const EVENT_DEBOUNCE = "2 seconds";
// Longer than GitHubProjects caches a board, so the recheck sees what an event changed on GitHub.
const BOARD_RECHECK = "65 seconds";
const SAFETY_INTERVAL = "5 minutes";

const Fact = Schema.Literals(["active", "review", "idle", "done"]);
type Fact = typeof Fact.Type;
const CardRecord = Schema.Struct({
  projectId: ProjectId,
  fact: Fact,
  /** The status the card rested in before work moved it. */
  from: Schema.optionalKey(Schema.String),
});
type CardRecord = typeof CardRecord.Type;
const RECORDS = "dispatch/issue-status/";

type Shell = OrchestrationV2ThreadShell;

const issueRef = (scope: string, key: string | number) => `${scope}#${key}`.toLowerCase();

function isWorkerLive(thread: Shell) {
  return (
    (thread.activityRunStatus ?? null) !== null ||
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status) ||
    thread.pendingRuntimeRequest !== null ||
    (thread.limitRecovery?.autoResume === true &&
      thread.limitRecovery.runId === thread.latestRunId &&
      thread.settledOverride !== "settled") ||
    backgroundWorkHoldsCompletion(
      (thread.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
    )
  );
}

function hasOpenPullRequest(item: ProjectBoardItem, threads: ReadonlyArray<Shell>) {
  const closing = [
    ...(item.pullRequest ? [item.pullRequest] : []),
    ...(item.linkedPullRequests ?? []),
  ];
  if (closing.some(({ state, isDraft }) => state.toUpperCase() === "OPEN" && isDraft !== true))
    return true;
  // The board already answered for a pull request that closes the issue; its snapshot may be older.
  const answered = new Set(closing.map(({ url }) => url.toLowerCase()));
  const named = new RegExp(`(?<!\\w)#${item.number}(?!\\d)`);
  return threads.some((thread) =>
    visibleThreadPullRequests(thread.pullRequests ?? []).some(
      ({ host, repository, url, snapshot }) =>
        snapshot?.state === "open" &&
        !snapshot.isDraft &&
        host.toLowerCase() === "github.com" &&
        repository.toLowerCase() === item.repository.toLowerCase() &&
        !answered.has(url.toLowerCase()) &&
        named.test(snapshot.title),
    ),
  );
}

type Plan =
  /** Nothing to write yet; look again once `at` passes. */
  | { readonly wait: true; readonly at?: number }
  | {
      readonly wait: false;
      readonly record: Omit<CardRecord, "projectId">;
      readonly move?: { readonly optionId: string; readonly fromOptionId?: string };
    };

/** What a card needs so its status tells the fact. `undefined`: the card already told it. */
function planCard(input: {
  readonly board: ProjectBoard;
  readonly item: ProjectBoardItem;
  readonly previous: CardRecord | undefined;
  readonly fact: Fact;
  readonly idleSince: number;
  readonly now: number;
  readonly readyPickup: boolean;
}): Plan | undefined {
  const { board, item, previous, fact } = input;
  if (previous?.fact === fact) return undefined;
  const { fieldId, roles } = projectWorkflow(board);
  const value = projectStatusValue(item, fieldId);
  const status = typeof value === "string" ? value : undefined;
  const working = [roles.active.optionId, roles.review.optionId].filter((id) => id !== null);
  const isWorking = status !== undefined && working.includes(status);
  const isResting =
    status !== undefined &&
    !isWorking &&
    status !== roles.waiting.optionId &&
    status !== roles.done.optionId;
  const from = isResting ? status : previous?.from;
  const record = { fact, ...(from === undefined ? {} : { from }) };
  const moveTo = (optionId: string | null): Plan => {
    if (optionId === null) return { wait: true };
    return optionId === status
      ? { wait: false, record }
      : { wait: false, record, move: { optionId } };
  };
  switch (fact) {
    case "active":
      return moveTo(roles.active.optionId);
    case "review":
      return moveTo(roles.review.optionId ?? roles.active.optionId);
    case "done": {
      // A column outside the workflow, such as Canceled or Released, can say more than Done.
      const mapped = Object.values(roles).some(({ optionId }) => optionId === status);
      const completed = item.closeReason === undefined || item.closeReason === "completed";
      return status !== undefined && !mapped && (previous === undefined || !completed)
        ? { wait: false, record }
        : moveTo(roles.done.optionId);
    }
    case "idle": {
      const due = input.idleSince + IDLE_GRACE_MS;
      if (input.now < due) return { wait: true, at: due };
      if (!isWorking) return { wait: false, record };
      const options = board.fields.find(({ id }) => id === fieldId)?.options;
      const ready = roles.ready.optionId;
      const intake = roles.intake.optionId;
      const target =
        roles.waiting.optionId ??
        [from, uniqueStatusOption(options, "Backlog")?.id, intake].find(
          (id) =>
            id != null &&
            !working.includes(id) &&
            options?.some((option) => option.id === id) === true &&
            // Ready would offer the issue again, unless it is also intake and nothing picks it up.
            (id !== ready || (id === intake && !input.readyPickup)),
        );
      return target == null
        ? { wait: true }
        : { wait: false, record, move: { optionId: target, fromOptionId: status } };
    }
  }
}

function changesIssueWork(event: OrchestrationV2DomainEvent) {
  switch (event.type) {
    case "run.created":
    case "run.updated":
    case "run.background-work-cancelled":
    case "thread.issue-synced":
    case "thread.pull-request-synced":
    case "thread.pull-request-link-updated":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
      return true;
    default:
      return false;
  }
}

/** Keeps the Project card of an issue on the status its delegated work and pull requests are in. */
export class IssueStatusSync extends Context.Service<
  IssueStatusSync,
  {
    /** Answers whether the project's issues have a linked Project board, whose cards this owns. */
    readonly sync: (projectId: ProjectId) => Effect.Effect<boolean>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/dispatch/project/IssueStatusSync") {}

const make = Effect.gen(function* () {
  const issues = yield* IssueService.IssueService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const values = yield* KeyValues;
  const scope = yield* Scope.Scope;
  const locks = yield* KeyedLock.make<ProjectId>();
  const timers = yield* FiberMap.make<string>();

  const threadProjects = new Map<ThreadId, ReadonlySet<ProjectId>>();
  const workedIssues = new Set<string>();
  const idleSince = new Map<string, number>();
  const retry = new Set<ProjectId>();
  let historyRead = false;

  const readLinks = Effect.fn("IssueStatusSync.readLinks")(function* () {
    const links = (yield* threadIssues.links({ includeArchived: !historyRead })).filter(
      ({ host }) => host.toLowerCase() === "github.com",
    );
    historyRead = true;
    threadProjects.clear();
    for (const link of links) {
      if (link.worker) workedIssues.add(issueRef(link.scope, link.key));
      if (!link.archived)
        threadProjects.set(
          link.threadId,
          new Set([...(threadProjects.get(link.threadId) ?? []), link.projectId]),
        );
    }
    return links;
  });

  // A timer only starts the sync, so replacing the timer never interrupts a write.
  const syncAfter = (
    kind: "event" | "recheck" | "grace",
    projectId: ProjectId,
    delay: Duration.Input,
  ) =>
    FiberMap.run(
      timers,
      `${kind}:${projectId}`,
      Effect.sleep(delay).pipe(
        Effect.andThen(Effect.forkIn(withoutParentSpan(sync(projectId)), scope)),
      ),
      { onlyIfMissing: kind === "event" },
    ).pipe(Effect.asVoid);

  const syncBoard = Effect.fn("IssueStatusSync.syncBoard")(function* (
    projectId: ProjectId,
    board: ProjectBoard,
  ) {
    const prefix = `${RECORDS}${board.id}/`;
    const records = new Map(
      (yield* store.entries(prefix, CardRecord)).map(({ key, value }) => [
        key.slice(prefix.length),
        value,
      ]),
    );
    const links = yield* readLinks();
    const cards = board.items.flatMap((item) => {
      if (item.kind !== "issue" || item.number === null) return [];
      const ref = issueRef(item.repository, item.number);
      return workedIssues.has(ref) || records.has(ref) ? [{ item, ref, number: item.number }] : [];
    });
    if (cards.length === 0) return false;
    const refs = new Set(cards.map(({ ref }) => ref));
    const linked = links.filter(
      (link) => !link.archived && refs.has(issueRef(link.scope, link.key)),
    );
    const shells = new Map(
      linked.length === 0
        ? []
        : (yield* threads.getShellSnapshot({
            location: "active",
            threadIds: [...new Set(linked.map(({ threadId }) => threadId))],
          })).threads.map((thread) => [thread.id, thread]),
    );
    const readyPickup = isCoordinatorReadyPickupEnabled(yield* settings.getSettings, projectId);
    const { fieldId, roles } = projectWorkflow(board);
    const now = yield* Clock.currentTimeMillis;
    let nextGrace: number | undefined;
    let failed = false;

    for (const { item, ref, number } of cards) {
      const key = `${prefix}${ref}`;
      const own = linked.filter((link) => issueRef(link.scope, link.key) === ref);
      const shellsOf = (some: typeof own) =>
        some.flatMap(({ threadId }) => shells.get(threadId) ?? []);
      const live = shellsOf(own.filter(({ worker }) => worker)).filter(isWorkerLive);
      const inReview =
        fieldId !== null &&
        roles.review.optionId !== null &&
        projectStatusValue(item, fieldId) === roles.review.optionId;
      const fact: Fact =
        item.state !== "open"
          ? "done"
          : hasOpenPullRequest(item, shellsOf(own)) ||
              // A reviewer alone does not take an issue out of review.
              (inReview && live.length > 0 && live.every((t) => t.delegatedRole === "review"))
            ? "review"
            : live.length > 0
              ? "active"
              : "idle";
      if (fact === "idle") idleSince.set(key, idleSince.get(key) ?? now);
      else idleSince.delete(key);

      // Cards GitHub withheld can hide a pull request, so a partial board never ends one's review.
      if (
        board.partial === true &&
        (fact === "idle" || (fact === "active" && records.get(ref)?.fact === "review"))
      )
        continue;

      const plan = planCard({
        board,
        item,
        previous: records.get(ref),
        fact,
        idleSince: idleSince.get(key) ?? now,
        now,
        readyPickup,
      });
      if (plan === undefined) continue;
      if (plan.wait) {
        if (plan.at !== undefined) nextGrace = Math.min(plan.at, nextGrace ?? plan.at);
        continue;
      }
      const { move, record } = plan;
      const settled =
        move === undefined ||
        fieldId === null ||
        (yield* (
          issues.moveProjectIssue?.(
            {
              projectId,
              tracker: IssueTrackerKind.make("github"),
              host: "github.com",
              scope: item.repository,
              key: String(number),
            },
            { boardId: board.id, fieldId, ...move },
          ) ?? Effect.succeed(false)
        ).pipe(
          // A guarded move that found the card elsewhere lost to a person, whose choice stands.
          Effect.map((moved) => moved || move.fromOptionId !== undefined),
          Effect.catch((cause) =>
            Effect.logWarning("Could not sync an issue's Project status", {
              projectId,
              issue: item.url,
              fact,
              reason: cause.message,
            }).pipe(
              Effect.map(() => {
                failed = true;
                return false;
              }),
            ),
          ),
        ));
      if (settled) yield* store.entry(key, CardRecord).set({ projectId, ...record });
    }
    if (nextGrace !== undefined) yield* syncAfter("grace", projectId, nextGrace - now);
    return failed;
  });

  const sync: IssueStatusSync["Service"]["sync"] = Effect.fn("IssueStatusSync.sync")(
    function* (projectId: ProjectId) {
      const result = yield* (
        issues.projectBoard?.(projectId) ??
        Effect.succeed({ status: "missing", canCreate: false } as const)
      );
      if (result.status === "missing") {
        retry.delete(projectId);
        return false;
      }
      const incomplete =
        result.status !== "ready" ||
        (yield* syncBoard(projectId, result.board)) ||
        result.board.partial === true;
      if (incomplete) retry.add(projectId);
      else retry.delete(projectId);
      return true;
    },
    (effect, projectId) =>
      locks.withLock(projectId, effect).pipe(
        Effect.provideService(KeyValues, values),
        Effect.catchCause((cause) => {
          retry.add(projectId);
          return Effect.logWarning("Issue status sync failed", { projectId, cause }).pipe(
            Effect.as(true),
          );
        }),
      ),
  );

  const recorded = Effect.fn("IssueStatusSync.recorded")(
    function* () {
      return (yield* store.entries(RECORDS, CardRecord)).map(({ value }) => value);
    },
    Effect.provideService(KeyValues, values),
  );

  const start = Effect.fn("IssueStatusSync.start")(function* () {
    yield* forkParked(
      threads.streamDomainEvents.pipe(
        Stream.filter(changesIssueWork),
        Stream.runForEach((event) =>
          Effect.forEach(
            new Set([
              ...(threadProjects.get(event.threadId) ?? []),
              ...("issues" in event.payload
                ? (event.payload.issues ?? []).map(({ projectId }) => projectId)
                : []),
            ]),
            (projectId) =>
              Effect.andThen(
                syncAfter("event", projectId, EVENT_DEBOUNCE),
                syncAfter("recheck", projectId, BOARD_RECHECK),
              ),
            { discard: true },
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Issue status sync stopped following threads", { cause }),
        ),
      ),
    );
    const sweep = Effect.gen(function* () {
      const projects = new Set([
        ...(yield* readLinks()).map(({ projectId }) => projectId),
        ...(yield* recorded()).map(({ projectId }) => projectId),
      ]);
      yield* Effect.forEach(projects, sync, { discard: true });
    });
    const recheckWorking = Effect.gen(function* () {
      const working = (yield* recorded()).filter(
        ({ fact }) => fact === "active" || fact === "review",
      );
      yield* Effect.forEach(
        new Set([...working.map(({ projectId }) => projectId), ...retry]),
        sync,
        {
          discard: true,
        },
      );
    });
    const logged = Effect.catchCause((cause) =>
      Effect.logWarning("Issue status sweep failed", { cause }),
    );
    yield* forkParked(
      sweep.pipe(
        logged,
        Effect.andThen(
          recheckWorking.pipe(logged, Effect.schedule(Schedule.spaced(SAFETY_INTERVAL))),
        ),
      ),
    );
  });

  return IssueStatusSync.of({ sync, start });
});

export const layer = Layer.effect(IssueStatusSync, make);
