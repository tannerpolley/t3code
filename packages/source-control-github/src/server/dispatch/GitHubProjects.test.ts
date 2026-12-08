import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { IssueTrackerKind, type DispatchWorkflows } from "@t3tools/contracts";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as GitHubIssueTracker from "../GitHubIssueTracker.ts";
import {
  decodeVariables,
  dispatchBoardReply,
  dispatchFixture as makeDispatchFixture,
  dispatchIssueCard,
  transport,
} from "../GitHubIssueTracker.testkit.ts";

const dispatchStatus = {
  id: "PV_1",
  title: "Team planning",
  url: "https://github.com/users/octocat/projects/1",
  field: {
    __typename: "ProjectV2SingleSelectField",
    id: "FIELD_1",
    options: [
      { id: "backlog", name: "Backlog", color: "GREEN", description: "Waiting to start" },
      { id: "progress", name: "In progress", color: "ORANGE", description: "Work has started" },
    ],
  },
};

const dispatchTarget = { cwd: "/w", host: "github.com", scope: "acme/web", key: "42" };

function dispatchFixture(...[respond, source]: Parameters<typeof makeDispatchFixture>) {
  return makeDispatchFixture((operation, variables) => {
    if (operation === "DispatchProjectTarget") {
      expect(typeof variables.workflow, "DispatchProjectTarget.workflow").toBe("boolean");
    }
    if (operation === "DispatchIssueProjectItems") {
      expect(typeof variables.withStatus, "DispatchIssueProjectItems.withStatus").toBe("boolean");
    }
    return respond(operation, variables);
  }, source);
}

const apiTarget = (projects: readonly unknown[]) => ({
  data: {
    viewer: { id: "U_1" },
    repository: { id: "R_1", viewerPermission: "ADMIN", projectsV2: { nodes: projects } },
  },
});
const verifiedIssueReply = {
  data: { repository: { issue: { id: "I_42", state: "OPEN", stateReason: null } } },
};
const addProjectIssueReply = { data: { addProjectV2ItemById: { item: { id: "CARD_42" } } } };
const movedProjectIssueReply = {
  data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "CARD_42" } } },
};
const legacySetupProject = { ...dispatchStatus, title: "T3 Code setup: acme/web" };
const openIssuesReply = (
  nodes: ReadonlyArray<{ id: string; url: string }>,
  endCursor: string | null = null,
) => ({
  data: {
    repository: { issues: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } },
  },
});

function configuredStatusReply(variables: Record<string, unknown>) {
  const { input } = variables as {
    input: {
      singleSelectOptions: ReadonlyArray<{
        id?: string;
        name: string;
        color: string;
        description: string;
      }>;
    };
  };
  const field = {
    ...dispatchStatus.field,
    options: input.singleSelectOptions.map((option) => ({
      ...option,
      id: option.id ?? option.name.toLowerCase().replaceAll(" ", "-"),
    })),
  };
  return { field, reply: { data: { updateProjectV2Field: { projectV2Field: field } } } };
}

describe("Dispatch Projects", () => {
  it.effect("files and moves cards by custom IDs, rejecting stale and unmapped role writes", () =>
    Effect.gen(function* () {
      const id = "custom-field";
      const names = ["New", "Confirmed", "Working", "Checked", "Verified"];
      const options = names.map((name, index) => ({
        id: `opt-${index}`,
        name,
        color: "GREEN",
        description: "",
      }));
      let currentOptions = options;
      const { tracker, requests } = dispatchFixture((operation, { cursor }) => {
        switch (operation) {
          case "IssueNodeId":
            return verifiedIssueReply;
          case "DispatchProjectTarget":
            return apiTarget([
              {
                ...dispatchStatus,
                fields: {
                  nodes: [
                    {
                      __typename: "ProjectV2SingleSelectField",
                      id,
                      name: "Stage",
                      options: currentOptions,
                    },
                  ],
                },
              },
            ]);
          case "DispatchIssueProjectItems":
            return {
              data: {
                node: {
                  __typename: "Issue",
                  projectItems: {
                    nodes:
                      cursor === "linked-project"
                        ? [{ id: "LIVE_CARD_42", project: { id: "PV_1" } }]
                        : [{ id: "OTHER_CARD", project: { id: "PV_2" } }],
                    pageInfo:
                      cursor === "linked-project"
                        ? { hasNextPage: false, endCursor: null }
                        : { hasNextPage: true, endCursor: "linked-project" },
                  },
                },
              },
            };
          case "DispatchIssueOptions":
            return { data: { repository: { id: "R_1" } } };
          case "DispatchCreateIssue":
            return {
              data: {
                createIssue: {
                  issue: { id: "I_43", number: 43, url: "https://github.com/acme/web/issues/43" },
                },
              },
            };
          case "DispatchAddIssue":
            return addProjectIssueReply;
          case "DispatchMoveIssue":
            return movedProjectIssueReply;
          default:
            throw new Error(`Unexpected request: ${operation}`);
        }
      });
      const api = yield* tracker;
      const dispatchWorkflows = {
        "github.com/PV_1": {
          fieldId: id,
          roles: {
            intake: "opt-0",
            ready: "opt-1",
            active: "opt-2",
            review: "opt-3",
            done: "opt-4",
          },
          limits: {},
        },
      };
      const created = yield* api.create({
        ...dispatchTarget,
        useProject: true,
        dispatchWorkflows,
        title: "New issue",
        body: "",
        labels: [],
        assignees: [],
      });
      expect(created).not.toHaveProperty("projectWarning");
      expect(requests.find(([method]) => method === "DispatchCreateIssue")?.[1]).toMatchObject({
        input: { projectV2Ids: ["PV_1"] },
      });
      for (const [role, optionId] of [
        ["active", "opt-2"],
        ["review", "opt-3"],
        ["done", "opt-4"],
      ] as const) {
        yield* api.projectBoard.setRole({
          ...dispatchTarget,
          dispatchWorkflows,
          move: { boardId: "PV_1", fieldId: id, role, optionId },
        });
      }
      const unmapped = yield* Effect.result(
        api.projectBoard.setRole({
          ...dispatchTarget,
          dispatchWorkflows: {
            "github.com/PV_1": { ...dispatchWorkflows["github.com/PV_1"], roles: { review: null } },
          },
          move: { boardId: "PV_1", fieldId: id, role: "review", optionId: "opt-3" },
        }),
      );
      expect(unmapped._tag).toBe("Failure");
      currentOptions = options.filter(({ id }) => id !== "opt-3");
      const stale = yield* Effect.result(
        api.projectBoard.setRole({
          ...dispatchTarget,
          dispatchWorkflows,
          move: { boardId: "PV_1", fieldId: id, role: "review", optionId: "opt-3" },
        }),
      );
      expect(stale._tag).toBe("Failure");
      expect(requests.filter(([method]) => method === "DispatchAddIssue")).toEqual([
        ["DispatchAddIssue", { input: { projectId: "PV_1", contentId: "I_43" } }],
      ]);
      expect(requests.filter(([method]) => method === "DispatchIssueProjectItems")).toEqual(
        Array.from({ length: 3 }, () => [
          ["DispatchIssueProjectItems", { nodeId: "I_42", cursor: null, withStatus: false }],
          [
            "DispatchIssueProjectItems",
            { nodeId: "I_42", cursor: "linked-project", withStatus: false },
          ],
        ]).flat(),
      );
      expect(
        requests
          .filter(([method]) => method === "DispatchMoveIssue")
          .map(([, variables]) => variables),
      ).toEqual(
        ["opt-0", "opt-2", "opt-3", "opt-4"].map((optionId) => ({
          input: {
            fieldId: id,
            projectId: "PV_1",
            itemId: optionId === "opt-0" ? "CARD_42" : "LIVE_CARD_42",
            value: { singleSelectOptionId: optionId },
          },
        })),
      );
    }),
  );

  it.effect("moves a card by issue only while it holds the expected status", () =>
    Effect.gen(function* () {
      const field = { ...dispatchStatus.field, name: "Status" };
      const { tracker, requests } = dispatchFixture((operation) => {
        switch (operation) {
          case "IssueNodeId":
            return verifiedIssueReply;
          case "DispatchProjectTarget":
            return apiTarget([{ ...dispatchStatus, field }]);
          case "DispatchIssueProjectItems":
            return {
              data: {
                node: {
                  __typename: "Issue",
                  projectItems: {
                    nodes: [
                      {
                        id: "LIVE_CARD_42",
                        project: { id: "PV_1" },
                        fieldValues: {
                          nodes: [
                            {
                              __typename: "ProjectV2ItemFieldSingleSelectValue",
                              field: { __typename: "ProjectV2SingleSelectField", id: field.id },
                              optionId: "progress",
                            },
                          ],
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            };
          case "DispatchMoveIssue":
            return movedProjectIssueReply;
          default:
            throw new Error(`Unexpected request: ${operation}`);
        }
      });
      const api = yield* tracker;
      const move = (optionId: string, fromOptionId: string) =>
        api.projectBoard.moveIssue({
          ...dispatchTarget,
          dispatchWorkflows: {},
          move: { boardId: "PV_1", fieldId: field.id, optionId, fromOptionId },
        });
      expect(yield* move("backlog", "backlog")).toBe(false);
      expect((yield* Effect.result(move("deleted", "progress")))._tag).toBe("Failure");
      expect(requests.some(([method]) => method === "DispatchMoveIssue")).toBe(false);
      expect(yield* move("backlog", "progress")).toBe(true);
      expect(requests.at(-1)).toEqual([
        "DispatchMoveIssue",
        {
          input: {
            fieldId: field.id,
            projectId: "PV_1",
            itemId: "LIVE_CARD_42",
            value: { singleSelectOptionId: "backlog" },
          },
        },
      ]);
    }),
  );

  it.effect("adds Needs you after In progress without replacing linked-board option IDs", () =>
    Effect.gen(function* () {
      const custom = {
        id: "extra",
        name: "Blocked",
        color: "RED",
        description: "Awaiting a decision",
      };
      let field = {
        ...dispatchStatus.field,
        options: [
          ...dispatchStatus.field.options,
          { id: "ready", name: "Ready", color: "PINK", description: "Ready for pickup" },
          { id: "review", name: "In Review", color: "BLUE", description: "Needs review" },
          { id: "done", name: "Done", color: "GREEN", description: "Finished" },
          custom,
        ],
      };
      const existingOptions = field.options;
      const { tracker, requests } = dispatchFixture((operation, variables) => {
        if (operation === "DispatchProjectTarget") return apiTarget([{ ...dispatchStatus, field }]);
        if (operation === "DispatchConfigureStatus") {
          const configured = configuredStatusReply(variables);
          field = configured.field;
          return configured.reply;
        }
        throw new Error(`Unexpected request: ${operation}`);
      });
      const api = yield* tracker;
      expect(yield* api.projectBoard.addStatuses("acme/web", "PV_1")).toEqual({
        status: "created",
      });
      expect(requests[1]).toMatchObject([
        "DispatchConfigureStatus",
        {
          input: {
            singleSelectOptions: [
              ...existingOptions.slice(0, 2),
              { name: "Needs you", color: "RED" },
              ...existingOptions.slice(2),
            ],
          },
        },
      ]);
      const save = vi.fn(() => Effect.void);
      expect((yield* Effect.result(api.projectBoard.create("acme/web", "bugs", save)))._tag).toBe(
        "Failure",
      );
      expect(yield* api.projectBoard.addStatuses("acme/web", "PV_1")).toEqual({
        status: "created",
      });
      expect(requests.slice(2).map(([operation]) => operation)).toEqual([
        "DispatchProjectTarget",
        "DispatchProjectTarget",
      ]);
      expect(save).not.toHaveBeenCalled();
    }),
  );

  it.effect.each(["archived", "hidden", "absent"] as const)(
    "uses live membership for ordinary moves when the cached card is %s",
    (visibility) =>
      Effect.gen(function* () {
        const card = dispatchIssueCard(
          "https://github.com/acme/web/issues/42",
          "FIELD_1",
          "backlog",
        );
        const field = { ...dispatchStatus.field, name: "Status" };
        const { tracker, requests } = dispatchFixture((operation, variables) => {
          switch (operation) {
            case "DispatchBoard":
              return dispatchBoardReply(dispatchStatus, [field], [card]);
            case "IssueNodeId":
              return verifiedIssueReply;
            case "DispatchProjectTarget":
              return apiTarget([dispatchStatus]);
            case "DispatchIssueProjectItems":
              if (variables.nodeId === card.id && visibility === "absent")
                return {
                  data: { node: null },
                  errors: [{ type: "NOT_FOUND", path: ["node"], message: "Card was removed." }],
                };
              return {
                data: {
                  node:
                    variables.nodeId === card.id
                      ? {
                          __typename: "ProjectV2Item",
                          id: card.id,
                          isArchived: visibility === "archived",
                          project: { id: dispatchStatus.id },
                          content: visibility === "hidden" ? null : card.content,
                        }
                      : {
                          __typename: "Issue",
                          projectItems: {
                            nodes: [],
                            pageInfo: { hasNextPage: false, endCursor: null },
                          },
                        },
                },
              };
            case "DispatchAddIssue":
              return addProjectIssueReply;
            case "DispatchMoveIssue":
              return movedProjectIssueReply;
            default:
              throw new Error(`Unexpected request: ${operation}`);
          }
        });
        const api = yield* tracker;
        const { id: boardId } = dispatchStatus;
        const fieldId = field.id;
        const optionId = "progress";
        expect(yield* api.projectBoard.get("acme/web")).toMatchObject({
          status: "ready",
          board: { items: [{ id: card.id }] },
        });
        expect(
          yield* api.projectBoard.setRole({
            ...dispatchTarget,
            dispatchWorkflows: {},
            move: { boardId, fieldId, optionId, role: "active" },
          }),
        ).toBe(false);
        yield* api.setState({ ...dispatchTarget, useProject: true, state: "In progress" });
        const boardMove = yield* Effect.result(
          api.projectBoard.move("acme/web", { boardId, fieldId, itemId: card.id, optionId }),
        );
        expect(requests).toEqual([
          ["DispatchBoard", { owner: "acme", name: "web", cursor: null, metadata: true }],
          ["IssueNodeId", { owner: "acme", name: "web", number: 42 }],
          ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
          ["DispatchIssueProjectItems", { nodeId: "I_42", cursor: null, withStatus: false }],
          ["IssueNodeId", { owner: "acme", name: "web", number: 42 }],
          ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
          ["DispatchIssueProjectItems", { nodeId: "I_42", cursor: null, withStatus: false }],
          ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
          ["DispatchIssueProjectItems", { nodeId: card.id, cursor: null, withStatus: false }],
        ]);
        expect(boardMove).toMatchObject({
          _tag: "Failure",
          failure: { detail: "This card is no longer on the linked GitHub Project." },
        });
      }),
  );

  it.effect.each(["DraftIssue", "PullRequest"] as const)(
    "moves a live %s card on the linked board",
    (__typename) =>
      Effect.gen(function* () {
        const boardId = dispatchStatus.id;
        const { tracker, requests } = dispatchFixture((operation) => {
          switch (operation) {
            case "DispatchProjectTarget":
              return apiTarget([dispatchStatus]);
            case "DispatchIssueProjectItems":
              return {
                data: {
                  node: {
                    __typename: "ProjectV2Item",
                    id: "CARD_42",
                    isArchived: false,
                    project: { id: boardId },
                    content:
                      __typename === "DraftIssue"
                        ? { __typename }
                        : { __typename, repository: { nameWithOwner: "ACME/web" } },
                  },
                },
              };
            case "DispatchMoveIssue":
              return movedProjectIssueReply;
            default:
              throw new Error(`Unexpected request: ${operation}`);
          }
        });
        const api = yield* tracker;
        expect(
          yield* api.projectBoard.move("acme/web", {
            boardId,
            itemId: "CARD_42",
            optionId: "progress",
          }),
        ).toEqual({ status: "moved" });
        expect(requests).toEqual([
          ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
          ["DispatchIssueProjectItems", { nodeId: "CARD_42", cursor: null, withStatus: false }],
          [
            "DispatchMoveIssue",
            {
              input: {
                projectId: boardId,
                itemId: "CARD_42",
                fieldId: "FIELD_1",
                value: { singleSelectOptionId: "progress" },
              },
            },
          ],
        ]);
      }),
  );

  it.effect("closes and reopens an issue on a linked Project", () =>
    Effect.gen(function* () {
      const { tracker, requests } = dispatchFixture((operation) => {
        if (operation === "IssueNodeId") return verifiedIssueReply;
        if (operation === "DispatchProjectTarget") return apiTarget([dispatchStatus]);
        if (operation === "PATCH") return {};
        throw new Error(`Unexpected request: ${operation}`);
      });
      const api = yield* tracker;
      yield* api.setState({ ...dispatchTarget, useProject: true, state: "closed" });
      yield* api.setState({ ...dispatchTarget, useProject: true, state: "Open" });
      expect(requests.filter(([operation]) => operation === "PATCH")).toEqual([
        ["PATCH", { state: "closed" }],
        ["PATCH", { state: "open" }],
      ]);
    }),
  );

  it.effect("files an issue and warns when a linked Project has no Backlog option", () =>
    Effect.gen(function* () {
      const { tracker } = dispatchFixture((operation) => {
        if (operation === "DispatchProjectTarget")
          return apiTarget([
            {
              ...dispatchStatus,
              field: {
                ...dispatchStatus.field,
                options: [{ id: "todo", name: "Todo", color: "GRAY", description: "" }],
              },
            },
          ]);
        if (operation === "DispatchIssueOptions") return { data: { repository: { id: "R_1" } } };
        if (operation === "DispatchCreateIssue")
          return {
            data: {
              createIssue: {
                issue: { id: "I_43", number: 43, url: "https://github.com/acme/web/issues/43" },
              },
            },
          };
        throw new Error(`Unexpected request: ${operation}`);
      });
      const api = yield* tracker;
      expect(
        yield* api.create({
          ...dispatchTarget,
          title: "New issue",
          body: "",
          labels: [],
          assignees: [],
          useProject: true,
        }),
      ).toMatchObject({
        key: "43",
        projectWarning: expect.stringContaining("intake status"),
      });
    }),
  );

  it.effect(
    "pages Project items, shares the result by repository, and refreshes it after a Project write",
    () =>
      Effect.gen(function* () {
        let optionId = "backlog";
        let writeAllowed = true;
        const { tracker, requests } = dispatchFixture((operation, variables) => {
          switch (operation) {
            case "IssueNodeId":
              return verifiedIssueReply;
            case "DispatchProjectTarget":
              return apiTarget([dispatchStatus]);
            case "DispatchIssueProjectItems":
              return {
                data: {
                  node:
                    variables.nodeId === "I_42"
                      ? {
                          __typename: "Issue",
                          projectItems: {
                            nodes: [{ id: "CARD_42", project: { id: dispatchStatus.id } }],
                            pageInfo: { hasNextPage: false, endCursor: null },
                          },
                        }
                      : {
                          __typename: "ProjectV2Item",
                          id: variables.nodeId,
                          project: { id: dispatchStatus.id },
                          isArchived: false,
                          content: {
                            __typename: "Issue",
                            repository: {
                              nameWithOwner:
                                variables.nodeId === "outside" ? "acme/other" : "acme/web",
                            },
                          },
                        },
                },
              };
            case "DispatchMoveIssue": {
              if (!writeAllowed)
                return {
                  errors: [
                    {
                      type: "INSUFFICIENT_SCOPES",
                      message: "This mutation requires the project scope.",
                    },
                  ],
                };
              const { input } = variables as { input: { value: { singleSelectOptionId: string } } };
              optionId = input.value.singleSelectOptionId;
              return movedProjectIssueReply;
            }
            case "DispatchBoard": {
              const issue = {
                id: "CARD_42",
                updatedAt: "2026-11-26T00:00:00Z",
                fieldValues: {
                  nodes: [
                    {
                      __typename: "ProjectV2ItemFieldSingleSelectValue",
                      field: { __typename: "ProjectV2SingleSelectField", id: "FIELD_1" },
                      optionId,
                    },
                  ],
                },
                content: {
                  __typename: "Issue",
                  number: 42,
                  state: "OPEN",
                  stateReason: null,
                  updatedAt: "2026-11-25T00:00:00Z",
                  title: "Move this card",
                  url: "https://github.com/acme/web/issues/42",
                  repository: { nameWithOwner: "acme/web" },
                  labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
                  closedByPullRequestsReferences: {
                    nodes: [
                      {
                        number: 5,
                        pullRequestState: "OPEN",
                        isDraft: true,
                        url: "https://github.com/acme/web/pull/5",
                      },
                    ],
                  },
                },
              };
              return {
                data: {
                  repository: {
                    viewerPermission: "ADMIN",
                    projectsV2: {
                      nodes: [
                        {
                          id: dispatchStatus.id,
                          url: dispatchStatus.url,
                          title: "Team planning",
                          ...(variables.metadata
                            ? {
                                fields: {
                                  nodes: [
                                    {
                                      ...dispatchStatus.field,
                                      name: "Status",
                                    },
                                    { __typename: "ProjectV2Field" },
                                  ],
                                },
                              }
                            : {}),
                          items:
                            variables.cursor === null
                              ? {
                                  pageInfo: { hasNextPage: true, endCursor: "next" },
                                  nodes: [issue],
                                }
                              : {
                                  pageInfo: { hasNextPage: false, endCursor: null },
                                  nodes: [
                                    {
                                      ...issue,
                                      id: "CARD_43",
                                      content: {
                                        ...issue.content,
                                        number: 43,
                                        state: "CLOSED",
                                        stateReason: "NOT_PLANNED",
                                      },
                                    },
                                    {
                                      ...issue,
                                      id: "outside",
                                      content: {
                                        ...issue.content,
                                        repository: { nameWithOwner: "acme/other" },
                                      },
                                    },
                                  ],
                                },
                        },
                      ],
                    },
                  },
                },
              };
            }
            default:
              throw new Error(`Unexpected GraphQL operation: ${operation}`);
          }
        });
        const api = yield* tracker;
        const first = yield* api.projectBoard.get("Acme/Web");
        expect(first).toMatchObject({
          status: "ready",
          board: {
            workflow: { counts: { backlog: 3 } },
            fields: [
              {
                id: "FIELD_1",
                type: "SINGLE_SELECT",
                options: [{ color: "GREEN", description: "Waiting to start" }, { color: "ORANGE" }],
              },
            ],
            items: [
              {
                id: "CARD_42",
                updatedAt: "2026-11-25T00:00:00Z",
                labels: [{ name: "bug", color: "d73a4a" }],
                pullRequests: [{ number: 5, state: "OPEN", isDraft: true }],
                fields: [{ fieldId: "FIELD_1", values: ["backlog"] }],
              },
              { id: "CARD_43", state: "closed", closeReason: "not-planned" },
            ],
          },
        });
        if (first.status === "ready") expect(first.board.fields).toHaveLength(1);
        expect(yield* api.projectBoard.get("acme/web")).toEqual(first);
        expect(requests).toEqual([
          ["DispatchBoard", { owner: "acme", name: "web", cursor: null, metadata: true }],
          ["DispatchBoard", { owner: "acme", name: "web", cursor: "next", metadata: false }],
        ]);

        expect(
          yield* api.setState({ ...dispatchTarget, useProject: true, state: "In progress" }),
        ).toBeUndefined();
        expect(requests.slice(2)).toEqual([
          ["IssueNodeId", { owner: "acme", name: "web", number: 42 }],
          ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
          ["DispatchIssueProjectItems", { nodeId: "I_42", cursor: null, withStatus: false }],
          [
            "DispatchMoveIssue",
            {
              input: {
                projectId: "PV_1",
                itemId: "CARD_42",
                fieldId: "FIELD_1",
                value: { singleSelectOptionId: "progress" },
              },
            },
          ],
        ]);
        expect(yield* api.projectBoard.get("acme/web")).toMatchObject({
          board: { items: [{ fields: [{ values: ["progress"] }] }, { id: "CARD_43" }] },
        });
        const move = { boardId: "PV_1", itemId: "CARD_42", optionId: "backlog" };
        const foreign = yield* Effect.result(
          api.projectBoard.move("acme/web", { ...move, itemId: "outside" }),
        );
        expect(foreign._tag).toBe("Failure");

        writeAllowed = false;
        expect(yield* api.projectBoard.move("acme/web", move)).toEqual({
          status: "grant-access",
          credential: "gh",
        });
        expect(yield* api.projectBoard.get("acme/web")).toMatchObject({
          board: { items: [{ fields: [{ values: ["progress"] }] }, { id: "CARD_43" }] },
        });

        writeAllowed = true;
        const before = requests.length;
        expect(yield* api.projectBoard.move("acme/web", move)).toEqual({ status: "moved" });
        expect(requests.slice(before)).toEqual([
          ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
          ["DispatchIssueProjectItems", { nodeId: "CARD_42", cursor: null, withStatus: false }],
          [
            "DispatchMoveIssue",
            {
              input: {
                projectId: "PV_1",
                itemId: "CARD_42",
                fieldId: "FIELD_1",
                value: { singleSelectOptionId: "backlog" },
              },
            },
          ],
        ]);
        expect(yield* api.projectBoard.get("acme/web")).toMatchObject({
          board: { items: [{ fields: [{ values: ["backlog"] }] }, { id: "CARD_43" }] },
        });
        const settings = yield* Queue.unbounded<DispatchWorkflows>();
        const workflow = {
          fieldId: "FIELD_1",
          roles: { active: "progress" },
          limits: { progress: 1 },
        };
        const changed = { "github.com/PV_1": workflow };
        const beforeSettingsChange = requests.length;
        const snapshots = yield* api.projectBoard
          .subscribe("acme/web", Stream.concat(Stream.make(changed), Stream.fromQueue(settings)))
          .pipe(
            Stream.tap((snapshot) =>
              snapshot.status === "ready" &&
              snapshot.board.workflow?.settings?.limits.progress === 1
                ? Queue.offer(settings, { "github.com/PV_1": { ...workflow, limits: {} } })
                : Effect.void,
            ),
            Stream.take(2),
            Stream.runCollect,
          );
        expect(
          snapshots.map(
            (snapshot) => snapshot.status === "ready" && snapshot.board.workflow?.settings?.limits,
          ),
        ).toEqual([{ progress: 1 }, {}]);
        expect(requests).toHaveLength(beforeSettingsChange);
      }),
  );

  it.effect(
    "distinguishes missing scopes from a missing Project and preserves repo-status fallback",
    () =>
      Effect.gen(function* () {
        const scopeError = {
          errors: [
            {
              type: "INSUFFICIENT_SCOPES",
              message:
                "The 'projectsV2' field requires one of the following scopes: ['read:project'].",
            },
          ],
        };
        const repoStatusReply = {
          data: {
            repository: {
              planningStatuses: {
                nodes: [
                  {
                    id: "IS_2",
                    name: "In progress",
                    category: { key: "started", state: "OPEN", stateReason: null },
                  },
                ],
              },
              issue: { viewerCanSetStatus: true, status: null },
            },
          },
        };
        const denied = dispatchFixture((operation) => {
          switch (operation) {
            case "DispatchBoard":
            case "DispatchProjectTarget":
              return scopeError;
            case "IssueNodeId":
              return verifiedIssueReply;
            case "IssueStatuses":
              return repoStatusReply;
            case "SetIssueStatus":
              return { data: { setIssueStatus: { clientMutationId: null } } };
            default:
              throw new Error(`Unexpected GraphQL operation: ${operation}`);
          }
        });
        const unauthorised = yield* denied.tracker;
        expect(yield* unauthorised.projectBoard.get("acme/web")).toEqual({
          status: "grant-access",
          credential: "gh",
        });
        // Agents keep working without Projects access: the move lands on the repo status.
        yield* unauthorised.setState({ ...dispatchTarget, useProject: true, state: "In progress" });
        expect(denied.requests.at(-1)).toEqual([
          "SetIssueStatus",
          { issueId: "I_42", statusId: "IS_2" },
        ]);

        const absent = dispatchFixture((operation) => {
          switch (operation) {
            case "DispatchBoard":
              return {
                data: {
                  viewer: { login: "octocat" },
                  rateLimit: { cost: 1 },
                  repository: { viewerPermission: "WRITE", projectsV2: { nodes: [] } },
                },
              };
            case "IssueNodeId":
              return verifiedIssueReply;
            case "DispatchProjectTarget":
              return apiTarget([]);
            case "IssueStatuses":
              return {
                data: {
                  repository: {
                    planningStatuses: {
                      nodes: [
                        {
                          id: "IS_2",
                          name: "In progress",
                          category: { key: "started", state: "OPEN", stateReason: null },
                        },
                      ],
                    },
                    issue: { viewerCanSetStatus: true, status: null },
                  },
                },
              };
            case "SetIssueStatus":
              return { data: { setIssueStatus: { clientMutationId: null } } };
            default:
              throw new Error(`Unexpected GraphQL operation: ${operation}`);
          }
        });
        const api = yield* absent.tracker;
        expect(yield* api.projectBoard.get("acme/web")).toEqual({
          status: "missing",
          canCreate: true,
        });
        yield* api.setState({ ...dispatchTarget, useProject: true, state: "In progress" });
        expect(absent.requests.at(-1)).toEqual([
          "SetIssueStatus",
          { issueId: "I_42", statusId: "IS_2" },
        ]);
      }),
  );

  it.effect(
    "distinguishes an unlinked repository from missing App access to create a Project",
    () =>
      Effect.gen(function* () {
        const { tracker, requests } = dispatchFixture((operation) => {
          if (operation === "DispatchProjectTarget") return apiTarget([]);
          if (operation === "DispatchBoard")
            return {
              data: {
                viewer: { login: "octocat" },
                rateLimit: null,
                repository: { viewerPermission: "ADMIN", projectsV2: { nodes: [] } },
              },
            };
          throw new Error(`Unexpected request: ${operation}`);
        }, "app");
        const api = yield* tracker;
        const grant = { status: "grant-access", credential: "app" };
        expect(yield* api.projectBoard.get("acme/web")).toEqual({
          status: "missing",
          canCreate: true,
        });
        expect(yield* api.projectBoard.create("acme/web")).toEqual(grant);
        expect(requests.map(([operation]) => operation)).toEqual(["DispatchBoard"]);
      }),
  );

  it.effect("keeps a legacy setup-titled Project ready after an owner renames a status", () =>
    Effect.gen(function* () {
      const field = {
        ...dispatchStatus.field,
        name: "Status",
        dataType: "SINGLE_SELECT",
        options: [
          ...dispatchStatus.field.options,
          { id: "triage", name: "Triage", color: "GRAY", description: "" },
          { id: "ready", name: "Up next", color: "BLUE", description: "" },
          { id: "review", name: "In review", color: "PURPLE", description: "" },
          { id: "done", name: "Done", color: "ORANGE", description: "" },
        ],
      };
      const settings = {
        fieldId: field.id,
        roles: { ready: "ready" },
        limits: { ready: 2 },
      };
      const { tracker, requests } = dispatchFixture((operation, variables) => {
        switch (operation) {
          case "DispatchBoard":
            return dispatchBoardReply(legacySetupProject, [field], []);
          case "DispatchProjectTarget":
            return apiTarget([{ ...legacySetupProject, field }]);
          case "DispatchConfigureStatus":
            return configuredStatusReply(variables).reply;
          default:
            throw new Error(`Unexpected request: ${operation}`);
        }
      });
      const api = yield* tracker;
      const workflows = { "github.com/PV_1": settings };
      const before = yield* api.projectBoard.get("acme/web", workflows);
      const save = vi.fn(() => Effect.void);
      const retry = yield* Effect.result(api.projectBoard.create("acme/web", "dispatch", save));
      const after = yield* api.projectBoard.get("acme/web", workflows);
      expect(requests).toEqual([
        ["DispatchBoard", { owner: "acme", name: "web", cursor: null, metadata: true }],
        ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
        ["DispatchBoard", { owner: "acme", name: "web", cursor: null, metadata: true }],
      ]);
      expect(save).not.toHaveBeenCalled();
      expect(retry._tag).toBe("Failure");
      expect(before).toMatchObject({
        status: "ready",
        board: {
          title: legacySetupProject.title,
          fields: [{ id: field.id, options: field.options }],
          workflow: { settings },
        },
      });
      expect(after).toEqual(before);
    }),
  );

  it.effect.each(["configuring options", "saving workflow settings"] as const)(
    "reports interrupted setup when %s and refuses to retry it",
    (stage) =>
      Effect.gen(function* () {
        let linked: unknown;
        const { tracker, requests } = dispatchFixture((operation, variables) => {
          switch (operation) {
            case "DispatchProjectTarget":
              return apiTarget(linked ? [linked] : []);
            case "DispatchProjectOpenIssues":
              return openIssuesReply([
                { id: "I_42", url: "https://github.com/acme/web/issues/42" },
              ]);
            case "DispatchCreateProject": {
              linked = dispatchStatus;
              return { data: { createProjectV2: { projectV2: linked } } };
            }
            case "DispatchConfigureStatus": {
              if (stage === "configuring options") return { data: { updateProjectV2Field: null } };
              const { field, reply } = configuredStatusReply(variables);
              linked = { ...dispatchStatus, field };
              return reply;
            }
            default:
              throw new Error(`Unexpected request: ${operation}`);
          }
        });
        const api = yield* tracker;
        const save = vi.fn(() =>
          Effect.fail(
            new IssueTrackerError({
              tracker: IssueTrackerKind.make("github"),
              operation: "configureProject",
              reason: "failed",
              detail: "Could not save workflow settings.",
            }),
          ),
        );
        const setup = yield* Effect.result(api.projectBoard.create("acme/web", "dispatch", save));
        const retry = yield* Effect.result(api.projectBoard.create("acme/web", "dispatch", save));
        expect(requests).toEqual([
          ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
          ["DispatchProjectOpenIssues", { owner: "acme", name: "web", cursor: null }],
          ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
          [
            "DispatchCreateProject",
            { input: { ownerId: "U_1", repositoryId: "R_1", title: "web" } },
          ],
          [
            "DispatchConfigureStatus",
            { input: { fieldId: "FIELD_1", singleSelectOptions: expect.any(Array) } },
          ],
          ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
        ]);
        expect(retry).toMatchObject({
          _tag: "Failure",
          failure: { detail: expect.stringContaining("A GitHub Project is already linked.") },
        });
        expect(setup).toMatchObject({
          _tag: "Failure",
          failure: {
            detail: expect.stringContaining(
              `Setup of ${dispatchStatus.url} stopped. Reconfigure the board or delete it and try again.`,
            ),
          },
        });
        expect(save).toHaveBeenCalledTimes(stage === "configuring options" ? 0 : 1);
      }),
  );

  it.effect("refuses to create a board if one is linked during open-issue pagination", () =>
    Effect.gen(function* () {
      let ownerLinkedBoard = false;
      const { tracker, requests } = dispatchFixture((operation, variables) => {
        switch (operation) {
          case "DispatchProjectTarget":
            return apiTarget(ownerLinkedBoard ? [dispatchStatus] : []);
          case "DispatchProjectOpenIssues":
            if (!variables.cursor) return openIssuesReply([], "page-two");
            ownerLinkedBoard = true;
            return openIssuesReply([]);
          default:
            throw new Error(`Unexpected request: ${operation}`);
        }
      });
      const api = yield* tracker;
      const save = vi.fn(() => Effect.void);
      const result = yield* Effect.result(api.projectBoard.create("acme/web", "dispatch", save));
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { detail: expect.stringContaining("A GitHub Project is already linked.") },
      });
      expect(requests).toEqual([
        ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
        ["DispatchProjectOpenIssues", { owner: "acme", name: "web", cursor: null }],
        ["DispatchProjectOpenIssues", { owner: "acme", name: "web", cursor: "page-two" }],
        ["DispatchProjectTarget", { owner: "acme", name: "web", workflow: false }],
      ]);
      expect(save).not.toHaveBeenCalled();
    }),
  );

  it.effect("configures the exact Bug tracker template and preserves an owner's rename", () =>
    Effect.gen(function* () {
      let title = "";
      const { tracker, requests } = dispatchFixture((operation, variables) => {
        switch (operation) {
          case "DispatchProjectTarget":
            return apiTarget([]);
          case "DispatchCreateProject":
            title = (variables.input as { title: string }).title;
            return {
              data: {
                createProjectV2: {
                  projectV2: {
                    ...dispatchStatus,
                    title,
                    field: {
                      ...dispatchStatus.field,
                      options: ["Todo", "In Progress", "Done"].map((name) => ({
                        id: name.toLowerCase(),
                        name,
                        color: "GRAY",
                        description: "",
                      })),
                    },
                  },
                },
              },
            };
          case "DispatchConfigureStatus":
            title = "Owner's Project";
            return configuredStatusReply(variables).reply;
          case "DispatchProjectOpenIssues":
            return {
              data: {
                repository: {
                  issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            };
          default:
            throw new Error(`Unexpected request: ${operation}`);
        }
      });
      const api = yield* tracker;
      expect(yield* api.projectBoard.create("acme/web", "bugs")).toEqual({ status: "created" });
      expect(title).toBe("Owner's Project");
      expect(requests.find(([operation]) => operation === "DispatchConfigureStatus")).toMatchObject(
        [
          "DispatchConfigureStatus",
          {
            input: {
              singleSelectOptions: [
                { name: "New", color: "BLUE" },
                { name: "Triaged", color: "PURPLE" },
                { name: "Confirmed", color: "YELLOW" },
                { name: "Fixed", color: "ORANGE" },
                { name: "Verified", color: "GREEN" },
              ],
            },
          },
        ],
      );
    }),
  );

  it.effect(
    "configures and seeds a new Dispatch Project, then files a typed sub-issue in Backlog",
    () =>
      Effect.gen(function* () {
        let created = false;
        let configured: unknown = dispatchStatus;
        const { tracker, requests } = dispatchFixture((operation, variables) => {
          switch (operation) {
            case "DispatchProjectTarget":
              return apiTarget(created ? [configured] : []);
            case "DispatchCreateProject":
              created = true;
              return {
                data: {
                  createProjectV2: {
                    projectV2: dispatchStatus,
                  },
                },
              };
            case "DispatchConfigureStatus": {
              const { field, reply } = configuredStatusReply(variables);
              configured = { ...dispatchStatus, field };
              return reply;
            }
            case "DispatchProjectOpenIssues":
              return {
                data: {
                  repository: {
                    issues: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [{ id: "I_42", url: "https://github.com/acme/web/issues/42" }],
                    },
                  },
                },
              };
            case "DispatchIssueOptions":
              return {
                data: {
                  repository: {
                    id: "R_1",
                    issueType: { id: "TYPE_1" },
                    milestone: { id: "MI_1", state: "OPEN" },
                    issue: { id: "I_42" },
                  },
                },
              };
            case "DispatchCreateIssue":
              return {
                data: {
                  createIssue: {
                    issue: { id: "I_43", number: 43, url: "https://github.com/acme/web/issues/43" },
                  },
                },
              };
            case "DispatchAddIssue":
              return addProjectIssueReply;
            case "DispatchMoveIssue":
              return movedProjectIssueReply;
            default:
              throw new Error(`Unexpected GraphQL operation: ${operation}`);
          }
        });
        const api = yield* tracker;
        yield* api.projectBoard.create("acme/web");
        expect(requests[1]?.[0]).toBe("DispatchProjectOpenIssues");
        expect(requests[2]?.[0]).toBe("DispatchProjectTarget");
        expect(requests[3]).toEqual([
          "DispatchCreateProject",
          { input: { ownerId: "U_1", repositoryId: "R_1", title: "web" } },
        ]);
        expect(requests[4]?.[1]).toMatchObject({
          input: {
            singleSelectOptions: [
              { id: "backlog", name: "Backlog", color: "GREEN", description: "Waiting to start" },
              { name: "Ready", color: "BLUE" },
              {
                id: "progress",
                name: "In progress",
                color: "YELLOW",
                description: "Work has started",
              },
              { name: "Needs you", color: "RED" },
              { name: "In review", color: "PURPLE" },
              { name: "Done", color: "ORANGE" },
            ],
          },
        });
        expect(requests[5]).toEqual([
          "DispatchAddIssue",
          { input: { projectId: "PV_1", contentId: "I_42" } },
        ]);
        expect(requests[6]).toMatchObject([
          "DispatchMoveIssue",
          { input: { value: { singleSelectOptionId: "backlog" } } },
        ]);

        const issue = yield* api.create({
          ...dispatchTarget,
          useProject: true,
          title: "New work",
          body: "",
          labels: [],
          assignees: [],
          type: "Task",
          milestone: 2,
          parent: 42,
        });
        expect(issue).toEqual({
          key: "43",
          displayKey: "#43",
          url: "https://github.com/acme/web/issues/43",
        });
        expect(
          requests.find(([operation]) => operation === "DispatchCreateIssue")?.[1],
        ).toMatchObject({
          input: {
            issueTypeId: "TYPE_1",
            milestoneId: "MI_1",
            parentIssueId: "I_42",
            projectV2Ids: ["PV_1"],
          },
        });
        expect(requests.at(-1)?.[1]).toMatchObject({
          input: { value: { singleSelectOptionId: "backlog" } },
        });
      }),
  );

  it.effect(
    "resolves label and assignee node IDs from JSON REST responses when creating a Project issue",
    () =>
      Effect.gen(function* () {
        const restPaths: string[] = [];
        let createVariables: Record<string, unknown> | undefined;
        const http = HttpClient.make((request) => {
          const url = new URL(request.url);
          if (url.pathname === "/graphql") {
            if (request.body._tag !== "Uint8Array")
              return Effect.die("Expected a GraphQL JSON request.");
            const { query, variables } = decodeVariables(
              new TextDecoder().decode(request.body.body),
            );
            const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
            let body: unknown;
            switch (operation) {
              case "DispatchProjectTarget":
                body = apiTarget([dispatchStatus]);
                break;
              case "DispatchIssueOptions":
                body = { data: { repository: { id: "R_1" } } };
                break;
              case "DispatchCreateIssue":
                createVariables = variables;
                body = {
                  data: {
                    createIssue: {
                      issue: {
                        id: "I_43",
                        number: 43,
                        url: "https://github.com/acme/web/issues/43",
                      },
                    },
                  },
                };
                break;
              case "DispatchAddIssue":
                body = addProjectIssueReply;
                break;
              case "DispatchMoveIssue":
                body = movedProjectIssueReply;
                break;
              default:
                return Effect.die(`Unexpected GraphQL operation: ${operation}`);
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(body), {
                  headers: { "content-type": "application/json" },
                }),
              ),
            );
          }

          expect(request.method).toBe("GET");
          restPaths.push(url.pathname);
          const restBodies: Record<string, string> = {
            "/repos/acme/web/labels/bug": JSON.stringify({
              id: 1,
              node_id: "LA_bug",
              name: "bug",
            }),
            "/repos/acme/web/labels/needs%20triage": JSON.stringify({
              id: 2,
              node_id: "LA_triage",
              name: "needs triage",
            }),
            "/users/octocat": JSON.stringify({
              id: 10,
              node_id: "U_octocat",
              login: "octocat",
            }),
          };
          const rawJson = restBodies[url.pathname];
          if (rawJson === undefined) return Effect.die(`Unexpected REST path: ${url.pathname}`);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(rawJson, {
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        });

        const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
        const created = yield* api.create({
          ...dispatchTarget,
          useProject: true,
          title: "Bug with metadata",
          body: "Details",
          labels: ["bug", "needs triage"],
          assignees: ["octocat"],
        });

        expect(created).toEqual({
          key: "43",
          displayKey: "#43",
          url: "https://github.com/acme/web/issues/43",
        });
        expect(restPaths).toEqual([
          "/repos/acme/web/labels/bug",
          "/repos/acme/web/labels/needs%20triage",
          "/users/octocat",
        ]);
        expect(createVariables).toMatchObject({
          input: {
            repositoryId: "R_1",
            title: "Bug with metadata",
            body: "Details",
            labelIds: ["LA_bug", "LA_triage"],
            assigneeIds: ["U_octocat"],
            projectV2Ids: ["PV_1"],
          },
        });
      }),
  );
});
