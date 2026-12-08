import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  IssueTrackerKind,
  SourceControlProviderKind,
  type OrchestrationProjectShell,
  type ProjectBoard,
  type ProjectId,
} from "@t3tools/contracts";
import type {
  IssueTrackerApi,
  ProjectIssueMove,
} from "@t3tools/source-control-core/server/IssueTracker";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

import * as IssueService from "../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { ServerSettingsService } from "../../serverSettings.ts";

const projectId = "p" as ProjectId;
const ref = {
  projectId,
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "acme/web",
};
const shell: OrchestrationProjectShell = {
  id: projectId,
  title: "web",
  workspaceRoot: "/w/web",
  repositoryIdentity: {
    canonicalKey: normalizeGitRemoteUrl("https://github.com/acme/web.git"),
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/web.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "acme/web",
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-01T00:00:00Z",
};

const board = (intake: string | null): ProjectBoard => ({
  id: "PV_1",
  title: "Board",
  url: "https://github.com/users/acme/projects/1",
  fields: [
    {
      id: "F",
      name: "Status",
      type: "SINGLE_SELECT",
      options: [
        { id: "B", name: intake ?? "Todo", color: null },
        { id: "R", name: "In review", color: null },
      ],
    },
  ],
  items: [
    {
      id: "CARD_42",
      kind: "issue",
      title: "Issue",
      url: "https://github.com/acme/web/issues/42",
      number: 42,
      state: "open",
      repository: "acme/web",
      labels: [],
      pullRequests: [],
      updatedAt: "2026-07-01T00:00:00Z",
      fields: [{ fieldId: "F", values: ["B"] }],
    },
  ],
});

function fixture(intake: string | null = "Backlog") {
  const calls: Array<readonly [string, unknown]> = [];
  const record =
    <A>(name: string, value: A) =>
    (input: unknown) => {
      calls.push([name, input]);
      return Effect.succeed(value);
    };
  const projectBoard: NonNullable<IssueTrackerApi["projectBoard"]> = {
    get: () => Effect.succeed({ status: "ready", board: board(intake) }),
    subscribe: () => {
      throw new Error("unused");
    },
    create: () => Effect.die("unused"),
    addStatuses: () => Effect.die("unused"),
    move: (_scope, input) => record("move", { status: "moved" } as const)(input),
    moveIssue: (input) => record("moveIssue", true)(input.move),
    setRole: () => Effect.die("unused"),
    completeCard: () => Effect.die("unused"),
    addSubIssue: (input) => record("addSubIssue", undefined)(input.key),
  };
  const tracker: IssueTrackerApi = {
    kind: ref.tracker,
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: false,
      templates: false,
      linkedPullRequests: true,
      events: true,
      search: true,
    },
    projectBoard,
    getViewer: () => Effect.succeed("octocat"),
    listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
    getIssue: () => Effect.die("unused"),
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
    create: (input) =>
      record("create", {
        key: "43",
        displayKey: "#43",
        url: "https://github.com/acme/web/issues/43",
      })({ type: input.type, milestone: input.milestone }),
    setState: (input) => record("setState", undefined)(input.state),
  };
  const service = IssueService.IssueService.pipe(
    Effect.provide(
      IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () => Effect.succeed(new Map()),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([tracker]),
            ),
            Layer.mock(ProjectService.ProjectService)({
              listShells: () => Effect.succeed([shell]),
              getShell: () => Effect.succeed(Option.some(shell)),
            }),
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: () => Effect.succeed(null),
            }),
            ServerSettingsService.layerTest({ dispatchEnabled: true }).pipe(Layer.orDie),
          ),
        ),
      ),
    ),
  );
  return { service, calls };
}

describe("Dispatch Project board issues", () => {
  it.effect("moves only cards and statuses on the board this project shows", () =>
    Effect.gen(function* () {
      const { service, calls } = fixture();
      const issues = yield* service;
      const move = (input: { itemId: string; optionId: string; fieldId?: string }) =>
        issues.moveProjectBoardItem!({ projectId, boardId: "PV_1", ...input }).pipe(Effect.result);
      expect((yield* move({ itemId: "OTHER_REPO_CARD", optionId: "R" }))._tag).toBe("Failure");
      expect((yield* move({ itemId: "CARD_42", optionId: "GONE" }))._tag).toBe("Failure");
      expect((yield* move({ itemId: "CARD_42", optionId: "R", fieldId: "X" }))._tag).toBe(
        "Failure",
      );
      expect(calls).toEqual([]);
      expect(yield* move({ itemId: "CARD_42", optionId: "R" })).toMatchObject({
        _tag: "Success",
        success: { status: "moved" },
      });
      expect(calls).toEqual([
        ["move", { boardId: "PV_1", itemId: "CARD_42", optionId: "R", fieldId: "F" }],
      ]);
    }),
  );

  it.effect("sets a Project status by name and falls back to the tracker's own states", () =>
    Effect.gen(function* () {
      const { service, calls } = fixture();
      const issues = yield* service;
      yield* issues.setState({ ...ref, key: "42", state: "in review", projectStatus: true });
      yield* issues.setState({ ...ref, key: "42", state: "Completed", projectStatus: true });
      yield* issues.setState({ ...ref, key: "42", state: "In review" });
      expect(calls).toEqual([
        ["moveIssue", { boardId: "PV_1", fieldId: "F", optionId: "R" } satisfies ProjectIssueMove],
        ["setState", "Completed"],
        ["setState", "In review"],
      ]);
    }),
  );

  it.effect("files a typed issue under its parent at the intake status", () =>
    Effect.gen(function* () {
      const { service, calls } = fixture();
      const issues = yield* service;
      const input = { ...ref, title: "New", body: "", labels: [], assignees: [] };
      expect(yield* issues.create({ ...input, type: "Task", milestone: 2, parent: 42 })).toEqual({
        key: "43",
        displayKey: "#43",
        url: "https://github.com/acme/web/issues/43",
      });
      expect(calls).toEqual([
        ["create", { type: "Task", milestone: 2 }],
        ["addSubIssue", "42"],
        ["moveIssue", { boardId: "PV_1", fieldId: "F", optionId: "B", add: true }],
      ]);
    }),
  );

  it.effect("adds a new issue without a status and warns when intake is unmapped", () =>
    Effect.gen(function* () {
      const { service, calls } = fixture(null);
      const issues = yield* service;
      const created = yield* issues.create({
        ...ref,
        title: "New",
        body: "",
        labels: [],
        assignees: [],
      });
      expect(created.projectWarning).toContain("intake status");
      expect(calls.at(-1)).toEqual([
        "moveIssue",
        { boardId: "PV_1", fieldId: "F", optionId: null, add: true },
      ]);
    }),
  );
});
