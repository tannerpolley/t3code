import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { IssueTrackerKind, type DispatchWorkflows } from "@t3tools/contracts";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import {
  dispatchBoardReply,
  dispatchFixture,
  dispatchIssueCard,
} from "../GitHubIssueTracker.testkit.ts";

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

const apiTarget = (projects: ReadonlyArray<{ readonly field: unknown }>) => ({
  data: {
    viewer: { id: "U_1" },
    repository: {
      id: "R_1",
      viewerPermission: "ADMIN",
      projectsV2: {
        nodes: projects.map((project) => ({ fields: { nodes: [project.field] }, ...project })),
      },
    },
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
        data: { repository: { viewerPermission: "WRITE", projectsV2: { nodes: [] } } },
      }));
      expect(yield* (yield* absent.tracker).projectBoard.get("acme/web")).toEqual({
        status: "missing",
        canCreate: true,
      });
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
        ["DispatchProjectTarget", { owner: "acme", name: "web" }],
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
        let linked: { readonly field: unknown } | undefined;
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
          ["DispatchProjectTarget", { owner: "acme", name: "web" }],
          ["DispatchProjectOpenIssues", { owner: "acme", name: "web", cursor: null }],
          ["DispatchProjectTarget", { owner: "acme", name: "web" }],
          [
            "DispatchCreateProject",
            { input: { ownerId: "U_1", repositoryId: "R_1", title: "web" } },
          ],
          [
            "DispatchConfigureStatus",
            { input: { fieldId: "FIELD_1", singleSelectOptions: expect.any(Array) } },
          ],
          ["DispatchProjectTarget", { owner: "acme", name: "web" }],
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
        ["DispatchProjectTarget", { owner: "acme", name: "web" }],
        ["DispatchProjectOpenIssues", { owner: "acme", name: "web", cursor: null }],
        ["DispatchProjectOpenIssues", { owner: "acme", name: "web", cursor: "page-two" }],
        ["DispatchProjectTarget", { owner: "acme", name: "web" }],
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

  it.effect("configures and seeds a new Dispatch Project in Backlog", () =>
    Effect.gen(function* () {
      let created = false;
      let configured: { readonly field: unknown } = dispatchStatus;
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
