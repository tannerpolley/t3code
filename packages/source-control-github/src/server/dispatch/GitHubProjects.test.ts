import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { dispatchFixture, dispatchIssueCard } from "../GitHubIssueTracker.testkit.ts";

const dispatchStatus = {
  id: "PV_1",
  title: "Team planning",
  url: "https://github.com/users/octocat/projects/1",
  field: {
    __typename: "ProjectV2SingleSelectField",
    id: "FIELD_1",
    name: "Status",
    options: [
      { id: "backlog", name: "Backlog", color: "GREEN", description: "Waiting to start" },
      { id: "progress", name: "In progress", color: "ORANGE", description: "Work has started" },
    ],
  },
};

const dispatchTarget = { cwd: "/w", host: "github.com", scope: "acme/web", key: "42" };
const issueUrl = "https://github.com/acme/web/issues/42";

const verifiedIssueReply = {
  data: { repository: { issue: { id: "I_42", state: "OPEN", stateReason: null } } },
};
const addProjectIssueReply = { data: { addProjectV2ItemById: { item: { id: "CARD_42" } } } };
const movedProjectIssueReply = {
  data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "CARD_42" } } },
};
describe("Dispatch Projects", () => {
  it.effect("adds, moves and guards an issue's card on the linked board", () =>
    Effect.gen(function* () {
      const { tracker, requests } = dispatchFixture((operation, { cursor }) => {
        switch (operation) {
          case "IssueNodeId":
            return verifiedIssueReply;
          case "DispatchIssueProjectItems":
            return {
              data: {
                node: {
                  __typename: "Issue",
                  projectItems:
                    cursor === "linked-project"
                      ? {
                          nodes: [
                            {
                              ...dispatchIssueCard(issueUrl, "FIELD_1", "progress"),
                              project: { id: "PV_1" },
                            },
                          ],
                          pageInfo: { hasNextPage: false, endCursor: null },
                        }
                      : {
                          nodes: [
                            {
                              id: "OTHER_CARD",
                              project: { id: "PV_2" },
                              fieldValues: { nodes: [] },
                            },
                          ],
                          pageInfo: { hasNextPage: true, endCursor: "linked-project" },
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
      const move = (move: Partial<Parameters<typeof api.projectBoard.moveIssue>[0]["move"]>) =>
        api.projectBoard.moveIssue({
          ...dispatchTarget,
          move: { boardId: "PV_1", fieldId: "FIELD_1", optionId: "backlog", ...move },
        });
      const writes = () =>
        requests
          .filter(([operation]) => operation !== "IssueNodeId")
          .map(([operation]) => operation);
      // A card a person moved elsewhere keeps their choice.
      expect(yield* move({ fromOptionId: "backlog" })).toBe(false);
      expect(yield* move({ fromOptionId: "progress" })).toBe(true);
      expect(requests.at(-1)).toEqual([
        "DispatchMoveIssue",
        {
          input: {
            fieldId: "FIELD_1",
            projectId: "PV_1",
            itemId: "CARD_42",
            value: { singleSelectOptionId: "backlog" },
          },
        },
      ]);
      requests.length = 0;
      expect(yield* move({ add: true })).toBe(true);
      expect(yield* move({ add: true, fieldId: null, optionId: null })).toBe(true);
      expect(writes()).toEqual(["DispatchAddIssue", "DispatchMoveIssue", "DispatchAddIssue"]);
      expect(requests[1]).toEqual([
        "DispatchAddIssue",
        { input: { projectId: "PV_1", contentId: "I_42" } },
      ]);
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
            case "DispatchIssueProjectItems":
              return {
                data: {
                  node: {
                    __typename: "Issue",
                    projectItems: {
                      nodes: [
                        {
                          id: "CARD_42",
                          project: { id: dispatchStatus.id },
                          fieldValues: { nodes: [] },
                        },
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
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
          yield* api.projectBoard.moveIssue({
            ...dispatchTarget,
            move: { boardId: "PV_1", fieldId: "FIELD_1", optionId: "progress" },
          }),
        ).toBe(true);
        expect(requests.slice(2)).toEqual([
          ["IssueNodeId", { owner: "acme", name: "web", number: 42 }],
          ["DispatchIssueProjectItems", { nodeId: "I_42", cursor: null }],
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
        const move = {
          boardId: "PV_1",
          fieldId: "FIELD_1",
          itemId: "CARD_42",
          optionId: "backlog",
        };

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
        const cached = requests.length;
        expect(
          yield* api.projectBoard.subscribe("acme/web").pipe(Stream.take(1), Stream.runCollect),
        ).toEqual([yield* api.projectBoard.get("acme/web")]);
        expect(requests).toHaveLength(cached);
      }),
  );

  it.effect("distinguishes missing Projects scopes from a missing Project", () =>
    Effect.gen(function* () {
      const denied = dispatchFixture(() => ({
        errors: [
          {
            type: "INSUFFICIENT_SCOPES",
            message:
              "The 'projectsV2' field requires one of the following scopes: ['read:project'].",
          },
        ],
      }));
      expect(yield* (yield* denied.tracker).projectBoard.get("acme/web")).toEqual({
        status: "grant-access",
        credential: "gh",
      });
      const absent = dispatchFixture(() => ({
        data: { repository: { projectsV2: { nodes: [] } } },
      }));
      expect(yield* (yield* absent.tracker).projectBoard.get("acme/web")).toEqual({
        status: "missing",
      });
    }),
  );

  it.effect("files a typed issue over REST and links it under its parent", () =>
    Effect.gen(function* () {
      const url = "https://github.com/acme/web/issues/43";
      const { tracker, requests } = dispatchFixture((operation) => {
        switch (operation) {
          case "POST":
            return { number: 43, html_url: url };
          case "IssueNodeId":
            return verifiedIssueReply;
          case "DispatchAddSubIssue":
            return { data: { addSubIssue: { issue: { id: "I_42" } } } };
          default:
            throw new Error(`Unexpected request: ${operation}`);
        }
      });
      const api = yield* tracker;
      expect(
        yield* api.create({
          ...dispatchTarget,
          title: "New work",
          body: "",
          labels: ["bug"],
          assignees: [],
          type: "Task",
          milestone: 2,
        }),
      ).toEqual({ key: "43", displayKey: "#43", url });
      yield* api.projectBoard.addSubIssue({ ...dispatchTarget, url });
      expect(requests).toEqual([
        [
          "POST",
          {
            title: "New work",
            body: "",
            labels: ["bug"],
            assignees: [],
            type: "Task",
            milestone: 2,
          },
        ],
        ["IssueNodeId", { owner: "acme", name: "web", number: 42 }],
        ["DispatchAddSubIssue", { input: { issueId: "I_42", subIssueUrl: url } }],
      ]);
    }),
  );
});
