import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  IssueDetail,
  dispatchRoleMove,
  projectStatusValue,
  projectWorkflow,
  resolveDispatchWorkflow,
  type DispatchRoleMove,
  type ProjectBoard,
  type ProjectBoardResult,
} from "@t3tools/contracts";

import {
  dispatchBoardReply,
  dispatchFixture,
  dispatchIssueCard,
} from "../../../../packages/source-control-github/src/server/GitHubIssueTracker.testkit.ts";

type WorkflowBody = (
  payload: unknown,
  run: { readonly id: string },
) => Effect.Effect<unknown, string>;

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return { execFile: Object.assign(() => {}, { [promisify.custom]: execFile }) };
});

const project = "/workspace/repo";
const url = "https://github.com/acme/repo/issues/42";
const pr = "https://github.com/acme/repo/pull/10";
const detail = {
  title: "Issue title",
  body: "",
  comments: [],
  labels: [],
  writable: true,
  state: { name: "Todo", category: "open" },
  states: [{ name: "Completed", category: "closed", closeReason: "completed" }],
};

const board: ProjectBoard = {
  id: "P",
  title: "Board",
  url: "https://github.com/users/octocat/projects/1",
  items: [],
  fields: [
    {
      id: "F",
      name: "Stage",
      type: "SINGLE_SELECT",
      options: [
        { id: "D", name: "Verified", color: null },
        { id: "V", name: "Validate", color: null },
      ],
    },
  ],
};

function recordPipeline(recorded: Map<string, unknown>) {
  for (const [name, value] of Object.entries({
    repository: { repository: "acme/repo", base: "main", number: "42", baseHead: "base" },
    admission: detail,
    "find-worktree": "/worktree",
    "review-snapshot": { head: "reviewed", patch: "patch" },
    checks: "",
    "submit-reviewed-head": "merged",
    "verify-reviewed-merge": undefined,
  }))
    recorded.set(name, value);
  execFile.mockImplementation(async (file: string, args: string[]) => ({
    stdout: file === "git" ? "https://github.com/acme/repo.git" : args[1] === "list" ? "[]" : pr,
  }));
}

const mappedBoard = (roles: { done?: string; review?: string | null }): ProjectBoard => ({
  ...board,
  workflow: { ...resolveDispatchWorkflow(board, { fieldId: "F", limits: {}, roles }), counts: {} },
});

async function loadWorkflows() {
  vi.resetModules();
  vi.stubEnv("T3_ISSUE_PIPELINE_PROJECTS", JSON.stringify([project]));
  vi.stubEnv("T3_MERGE_CLEANUP_PROJECTS", JSON.stringify([project]));
  const definitions = new Map<string, WorkflowBody>();
  const setState = vi.fn<
    (_issue: unknown, _state: string, _options?: unknown) => Effect.Effect<void, string>
  >(() => Effect.void);
  const setProjectRole = vi.fn<
    (_issue: unknown, _move: DispatchRoleMove) => Effect.Effect<boolean, string>
  >(() => Effect.succeed(true));
  const completeProjectCard = vi.fn<(_issue: unknown) => Effect.Effect<boolean, string>>(() =>
    Effect.succeed(true),
  );
  const projectBoard = vi.fn<() => Effect.Effect<ProjectBoardResult, Error>>();
  const hasCoordinator = vi.fn((_project: string): Effect.Effect<boolean> => Effect.succeed(false));
  const agent = vi.fn((_name: string) =>
    Effect.succeed({ value: { approved: true, finding: "" } }),
  );
  const ask = vi.fn(() => Effect.void);
  const start = vi.fn(() => Effect.succeed({ runId: "started" }));
  const recorded = new Map<string, unknown>();
  const step = <A, E>(name: string, _options: unknown, effect: Effect.Effect<A, E>) =>
    recorded.has(name) ? Effect.succeed(recorded.get(name) as A) : effect;
  vi.stubGlobal("Effect", Effect);
  vi.stubGlobal("Schema", Schema);
  vi.stubGlobal("Option", Option);
  vi.stubGlobal("T3", {
    dispatchRoleMove,
    projectStatusValue,
    projectWorkflow,
    IssueDetail,
    workflow: (name: string, _options: unknown, body: WorkflowBody) => definitions.set(name, body),
    step: Object.assign(step, {
      try: <A, E>(name: string, options: unknown, effect: Effect.Effect<A, E>) =>
        step(name, options, effect).pipe(
          Effect.map((value) => ({ outcome: "done", value })),
          Effect.catch((reason) => Effect.succeed({ outcome: "failed", reason: String(reason) })),
        ),
    }),
    issues: {
      hasCoordinator,
      projectBoard,
      setState,
      setProjectRole,
      completeProjectCard,
      read: () => Effect.succeed(detail),
    },
    pullRequests: { opened: vi.fn(), wait: () => Effect.succeedSome({ state: "merged" }) },
    agent,
    ask,
    every: vi.fn(),
    runs: () => Effect.succeed([]),
    skip: (reason: string) => Effect.fail(reason),
    start,
    stop: (reason: string) => Effect.fail(reason),
    store: {
      entry: () => ({ get: Effect.succeedNone, set: () => Effect.void, delete: Effect.void }),
    },
    subject: () => Effect.void,
    title: () => Effect.void,
    within: (_key: string, _options: unknown, effect: unknown) => effect,
  });
  const files = [
    "../../../../workflows/issue-pipeline.ts",
    "../../../../workflows/merge-cleanup.ts",
  ];
  for (const file of files) await import(NodeURL.fileURLToPath(new URL(file, import.meta.url)));
  const run = (name: string, payload: unknown) => definitions.get(name)!(payload, { id: "run" });
  return {
    run,
    agent,
    ask,
    start,
    setState,
    setProjectRole,
    completeProjectCard,
    projectBoard,
    hasCoordinator,
    recorded,
  };
}

it.effect("blocks pipeline pickup when Projects permission is missing", () =>
  Effect.gen(function* () {
    try {
      const { run, projectBoard } = yield* Effect.promise(loadWorkflows);
      projectBoard.mockReturnValue(Effect.succeed({ status: "grant-access", credential: "gh" }));
      execFile.mockImplementation(async (file: string) => ({
        stdout:
          file === "git"
            ? "https://github.com/acme/repo.git"
            : JSON.stringify({ url, status: { name: "Todo" }, labels: { nodes: [] } }),
      }));
      expect(yield* run("issue-pipeline-poll", {})).toMatchObject({
        failures: [{ project, reason: expect.stringContaining("Grant GitHub Projects access") }],
        selected: [],
      });
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }),
);

it.effect("admits Todo issues when the tracker explicitly has no linked board", () =>
  Effect.gen(function* () {
    try {
      const { run, agent, projectBoard, setState, setProjectRole, recorded } =
        yield* Effect.promise(loadWorkflows);
      projectBoard.mockReturnValue(Effect.succeed({ status: "missing", canCreate: true }));
      execFile.mockImplementation(async (file: string) => ({
        stdout:
          file === "git"
            ? "https://github.com/acme/repo.git"
            : JSON.stringify({ url, status: { name: "Todo" }, labels: { nodes: [] } }),
      }));
      expect(yield* run("issue-pipeline-poll", {})).toEqual({
        failures: [],
        selected: ["started"],
      });
      recordPipeline(recorded);
      recorded.delete("admission");
      expect(yield* run("issue-pipeline", { project, url })).toEqual({ pr, head: "reviewed" });
      for (const [step, model] of [
        ["implement", "gpt-6.2-sol"],
        ["review", "gpt-6.2-astra"],
      ]) {
        expect(agent).toHaveBeenCalledWith(
          step,
          expect.objectContaining({
            model: {
              instanceId: "codex",
              model,
              options: [{ id: "reasoningEffort", value: "high" }],
            },
          }),
        );
      }
      expect(setState).toHaveBeenCalledWith({ project, url }, "In progress", {
        projectStatus: false,
      });
      expect(setProjectRole).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }),
);

it.effect.each([
  { scenario: "still Ready", liveStatus: "R", admit: true },
  { scenario: "moved back to Backlog", liveStatus: "B", admit: false },
  { scenario: "removed", liveStatus: null, admit: false },
])(
  "admits a cached Ready card only if it is still Ready live ($scenario)",
  ({ liveStatus, admit }) =>
    Effect.gen(function* () {
      try {
        const { run, agent, projectBoard, setState, setProjectRole, recorded } =
          yield* Effect.promise(loadWorkflows);
        recordPipeline(recorded);
        recorded.delete("admission");
        const field = {
          __typename: "ProjectV2SingleSelectField",
          id: "F",
          name: "Status",
          dataType: "SINGLE_SELECT",
          options: [
            { id: "R", name: "Ready", color: "BLUE", description: "" },
            { id: "B", name: "Backlog", color: "GRAY", description: "" },
            { id: "A", name: "In progress", color: "YELLOW", description: "" },
          ],
        };
        const { tracker, requests } = dispatchFixture((operation) => {
          switch (operation) {
            case "DispatchBoard":
              return dispatchBoardReply(board, [field], [dispatchIssueCard(url, field.id, "R")]);
            case "IssueNodeId":
              return {
                data: { repository: { issue: { id: "I_42", state: "OPEN", stateReason: null } } },
              };
            case "DispatchProjectTarget":
              return {
                data: {
                  viewer: { id: "U_1" },
                  repository: {
                    id: "R_1",
                    viewerPermission: "ADMIN",
                    projectsV2: {
                      nodes: [
                        {
                          id: board.id,
                          title: board.title,
                          url: board.url,
                          field,
                          fields: { nodes: [field] },
                        },
                      ],
                    },
                  },
                },
              };
            case "DispatchIssueProjectItems":
              return {
                data: {
                  node: {
                    __typename: "Issue",
                    projectItems: {
                      nodes: liveStatus
                        ? [
                            {
                              id: "CARD_42",
                              project: { id: board.id },
                              fieldValues: dispatchIssueCard(url, field.id, liveStatus).fieldValues,
                            },
                          ]
                        : [],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              };
            case "DispatchMoveIssue":
              return {
                data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "CARD_42" } } },
              };
            default:
              throw new Error(`Unexpected request: ${operation}`);
          }
        });
        const api = (yield* tracker).projectBoard;
        const readBoard = api.get("acme/repo");
        expect(yield* readBoard).toMatchObject({ status: "ready" });
        projectBoard.mockReturnValue(readBoard);
        setProjectRole.mockImplementation((_issue, move) =>
          api
            .setRole({
              cwd: project,
              host: "github.com",
              scope: "acme/repo",
              key: "42",
              move,
              dispatchWorkflows: {},
            })
            .pipe(Effect.mapError(String)),
        );

        const result = yield* Effect.result(run("issue-pipeline", { project, url }));
        const moveIndex = requests.findIndex(([operation]) => operation === "DispatchMoveIssue");
        const admissionRequests = requests.slice(0, moveIndex < 0 ? undefined : moveIndex);
        expect(requests.filter(([operation]) => operation === "DispatchMoveIssue")).toEqual(
          admit
            ? [
                [
                  "DispatchMoveIssue",
                  {
                    input: {
                      projectId: "P",
                      itemId: "CARD_42",
                      fieldId: "F",
                      value: { singleSelectOptionId: "A" },
                    },
                  },
                ],
              ]
            : [],
        );
        expect(agent.mock.calls.some(([name]) => name === "implement")).toBe(admit);
        expect(result).toMatchObject(
          admit
            ? { _tag: "Success", success: { pr, head: "reviewed" } }
            : { _tag: "Failure", failure: "Issue is no longer eligible" },
        );
        expect(
          admissionRequests.filter(([operation]) => operation === "DispatchBoard"),
        ).toHaveLength(1);
        expect(
          requests.filter(([operation]) => operation === "DispatchIssueProjectItems"),
        ).toHaveLength(1);
        expect(setState).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }),
);

it.effect("keeps the poll and worker out of a project with a coordinator", () =>
  Effect.gen(function* () {
    try {
      const { run, start, setState, projectBoard, hasCoordinator, recorded } =
        yield* Effect.promise(loadWorkflows);
      hasCoordinator.mockReturnValue(Effect.succeed(true));
      recorded.set("repository", {
        repository: "acme/repo",
        base: "main",
        number: "42",
        baseHead: "base",
      });

      expect(yield* run("issue-pipeline-poll", {})).toEqual({ failures: [], selected: [] });
      const skipReason = yield* run("issue-pipeline", { project, url }).pipe(
        Effect.match({ onFailure: (reason) => reason, onSuccess: () => null }),
      );
      expect(skipReason).toBe("Issue is no longer eligible");
      expect(hasCoordinator.mock.calls).toEqual([[project], [project]]);
      expect(start).not.toHaveBeenCalled();
      expect(projectBoard).not.toHaveBeenCalled();
      expect(setState).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }),
);

it.effect.each([
  {
    workflow: "issue-pipeline",
    scenario: "the card was removed within the board cache window",
    cache: "removed",
  },
  { workflow: "merge-cleanup", scenario: "Done is mapped on a board with no card", cache: "empty" },
  { workflow: "issue-pipeline", scenario: "the board cache says missing", cache: "missing" },
  { workflow: "merge-cleanup", scenario: "the board cache says missing", cache: "missing" },
  {
    workflow: "issue-pipeline",
    scenario: "an unrelated redacted card made the board partial",
    cache: "partial",
  },
  { workflow: "issue-pipeline", scenario: "no Project is linked", cache: "unlinked" },
])("$workflow checks the live card when $scenario", ({ workflow, cache }) =>
  Effect.gen(function* () {
    try {
      const { run, projectBoard, setState, setProjectRole, completeProjectCard, recorded } =
        yield* Effect.promise(loadWorkflows);
      const pipeline = workflow === "issue-pipeline";
      const hasLiveCard = cache === "missing" || cache === "partial";
      let hasCard = pipeline;
      let completing = false;
      const field = {
        __typename: "ProjectV2SingleSelectField",
        id: "F",
        name: "Status",
        dataType: "SINGLE_SELECT",
        options: [
          { id: "D", name: "Done", color: "GREEN", description: "" },
          { id: "V", name: "In review", color: "BLUE", description: "" },
        ],
      };
      const { tracker, requests } = dispatchFixture((operation, { metadata }) => {
        switch (operation) {
          case "DispatchBoard":
            if (completing && cache === "missing")
              return {
                data: {
                  viewer: { login: "octocat" },
                  rateLimit: null,
                  repository: { viewerPermission: "ADMIN", projectsV2: { nodes: [] } },
                },
              };
            const cards: unknown[] = hasCard ? [dispatchIssueCard(url, field.id, "V")] : [];
            if (completing && cache === "partial")
              cards.push({
                ...dispatchIssueCard("https://github.com/acme/repo/issues/43", field.id, "V"),
                content: null,
              });
            return dispatchBoardReply(board, metadata ? [field] : undefined, cards);
          case "DispatchProjectTarget":
            return {
              data: {
                viewer: { id: "U_1" },
                repository: {
                  id: "R_1",
                  viewerPermission: "ADMIN",
                  projectsV2: {
                    nodes:
                      completing && cache === "unlinked"
                        ? []
                        : [
                            {
                              id: board.id,
                              title: board.title,
                              url: board.url,
                              field,
                              fields: { nodes: [field] },
                            },
                          ],
                  },
                },
              },
            };
          case "IssueNodeId":
            return {
              data: { repository: { issue: { id: "I_42", state: "OPEN", stateReason: null } } },
            };
          case "DispatchIssueProjectItems":
            return {
              data: {
                node: {
                  __typename: "Issue",
                  projectItems: {
                    nodes: hasCard
                      ? [{ id: "CARD_42", project: { id: board.id }, fieldValues: { nodes: [] } }]
                      : [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            };
          case "DispatchAddIssue":
            hasCard = true;
            return { data: { addProjectV2ItemById: { item: { id: "CARD_42" } } } };
          case "DispatchMoveIssue":
            return {
              data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "CARD_42" } } },
            };
          default:
            throw new Error(`Unexpected request: ${operation}`);
        }
      });
      const api = (yield* tracker).projectBoard;
      const issueTarget = { cwd: project, host: "github.com", scope: "acme/repo", key: "42" };
      const readBoard = api.get("acme/repo");
      let completionStart = 0;
      const cacheBeforeCompletion = Effect.gen(function* () {
        completing = true;
        const cached = yield* readBoard;
        if (cache === "missing") expect(cached).toMatchObject({ status: "missing" });
        if (cache === "partial") expect(cached).toMatchObject({ board: { partial: true } });
        completionStart = requests.length;
        hasCard = hasLiveCard;
      });
      projectBoard.mockReturnValue(readBoard);
      setProjectRole.mockImplementation((_issue, move) =>
        api
          .setRole({
            ...issueTarget,
            move,
            dispatchWorkflows: {},
          })
          .pipe(
            Effect.tap(() => (move.role === "review" ? cacheBeforeCompletion : Effect.void)),
            Effect.mapError(String),
          ),
      );
      completeProjectCard.mockImplementation(() =>
        api.completeCard({ ...issueTarget, dispatchWorkflows: {} }).pipe(Effect.mapError(String)),
      );
      if (pipeline) {
        recordPipeline(recorded);
        expect(yield* run(workflow, { project, url })).toEqual({ pr, head: "reviewed" });
        if (cache === "unlinked")
          expect(setState).toHaveBeenCalledExactlyOnceWith({ project, url }, "Done", {
            projectStatus: false,
          });
        else expect(setState).not.toHaveBeenCalled();
        expect(completionStart).toBeGreaterThan(0);
      } else {
        recorded.set("clean up creator", {
          worktree: project,
          issueUrls: [url],
          deleteBranch: false,
        });
        yield* cacheBeforeCompletion;
        yield* run(workflow, { projectId: project, repository: "acme/repo", host: "github.com" });
        expect(setState.mock.calls.map(([, state, options]) => [state, options])).toEqual([
          ["Completed", { projectStatus: false }],
        ]);
      }
      const completion = requests.slice(completionStart).map(([operation]) => operation);
      expect(completion).not.toContain("DispatchAddIssue");
      if (cache === "unlinked") expect(completion).not.toContain("DispatchIssueProjectItems");
      else expect(completion).toContain("DispatchIssueProjectItems");
      expect(completion).not.toContain("DispatchBoard");
      expect(
        requests.slice(completionStart).filter(([operation]) => operation === "DispatchMoveIssue"),
      ).toEqual(
        hasLiveCard
          ? [
              [
                "DispatchMoveIssue",
                {
                  input: {
                    projectId: "P",
                    itemId: "CARD_42",
                    fieldId: "F",
                    value: { singleSelectOptionId: "D" },
                  },
                },
              ],
            ]
          : [],
      );
      expect(hasCard).toBe(hasLiveCard);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }),
);

it.effect.each([
  { scenario: "the review move failed", mode: "failed", moves: ["review"] },
  { scenario: "review is unmapped", mode: "unmapped", moves: [] },
  { scenario: "the review move succeeded", mode: "mapped", moves: ["review"] },
])(
  "only completes an existing card after the pipeline PR merges when $scenario",
  ({ mode, moves }) =>
    Effect.gen(function* () {
      try {
        const { run, ask, setProjectRole, completeProjectCard, setState, projectBoard, recorded } =
          yield* Effect.promise(loadWorkflows);
        recordPipeline(recorded);
        const liveBoard: ProjectBoard = {
          ...mappedBoard({ review: mode === "unmapped" ? null : "V", done: "D" }),
          items: [
            {
              id: "CARD_42",
              kind: "issue",
              title: detail.title,
              url,
              number: 42,
              state: "open",
              repository: "acme/repo",
              labels: [],
              pullRequests: [],
              updatedAt: "2026-11-26T00:00:00Z",
              fields: [],
            },
          ],
        };
        projectBoard.mockReturnValue(Effect.succeed({ status: "ready", board: liveBoard }));
        setProjectRole.mockImplementation((_issue, move) =>
          mode === "failed" && move.role === "review"
            ? Effect.fail("Projects write denied")
            : Effect.succeed(true),
        );
        expect(yield* run("issue-pipeline", { project, url })).toEqual({ pr, head: "reviewed" });
        expect(setProjectRole.mock.calls.map(([, move]) => move.role)).toEqual(moves);
        expect(completeProjectCard).toHaveBeenCalledExactlyOnceWith({ project, url });
        expect(setState).not.toHaveBeenCalled();
        expect(ask).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }),
);
