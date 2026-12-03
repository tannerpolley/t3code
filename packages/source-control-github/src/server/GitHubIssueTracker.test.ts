import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import { IssueTemplateList, IssueTrackerKind, type DispatchWorkflows } from "@t3tools/contracts";
import { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as GitHubIssueTracker from "./GitHubIssueTracker.ts";
import {
  decodeVariables,
  dispatchBoardReply,
  dispatchFixture as makeDispatchFixture,
  dispatchIssueCard,
  transport,
} from "./GitHubIssueTracker.testkit.ts";

const DETAIL_RESPONSE = JSON.stringify({
  data: {
    viewer: { login: "julius" },
    repository: {
      viewerPermission: "TRIAGE",
      planningStatuses: null,
      issue: {
        __typename: "Issue",
        viewerCanSetStatus: true,
        status: null,
        number: 42,
        title: "Composer loses focus",
        url: "https://github.com/acme/web/issues/42",
        author: {
          __typename: "User",
          login: "octocat",
          avatarUrl: "https://avatars/octocat",
          name: "Octo Cat",
        },
        state: "CLOSED",
        stateReason: "DUPLICATE",
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-07-03T00:00:00Z",
        closedAt: "2026-07-03T00:00:00Z",
        comments: {
          totalCount: 3,
          pageInfo: { hasPreviousPage: true, startCursor: "Y3Vyc29y" },
          nodes: [
            {
              __typename: "IssueComment",
              id: "IC_1",
              author: { __typename: "User", login: "julius", avatarUrl: "https://avatars/julius" },
              body: "Repro attached.",
              createdAt: "2026-07-02T00:00:00Z",
              url: "https://github.com/acme/web/issues/42#issuecomment-1",
              reactionGroups: [
                {
                  content: "THUMBS_UP",
                  viewerHasReacted: true,
                  reactors: {
                    totalCount: 2,
                    nodes: [
                      { __typename: "User", login: "julius" },
                      { __typename: "User", login: "theo" },
                    ],
                  },
                },
                {
                  content: "EYES",
                  viewerHasReacted: false,
                  reactors: { totalCount: 0, nodes: [] },
                },
              ],
            },
          ],
        },
        assignees: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ login: "theo", name: null, avatarUrl: "https://avatars/julius" }],
        },
        labels: {
          pageInfo: { hasNextPage: true, endCursor: "labels-next" },
          nodes: [{ name: "bug", color: "d73a4a" }, null],
        },
        body: "Typing in the composer drops focus after a paste.",
        viewerCanUpdate: false,
        viewerCanClose: false,
        viewerCanReopen: true,
        reactionGroups: [],
        closedByPullRequestsReferences: {
          pageInfo: { hasNextPage: true, endCursor: "links-next" },
          nodes: [
            {
              number: 50,
              title: "fix(web): keep composer focus",
              url: "https://github.com/acme/web/pull/50",
              state: "MERGED",
              isDraft: false,
              repository: { nameWithOwner: "acme/web" },
            },
          ],
        },
        timelineItems: {
          nodes: [
            {
              __typename: "LabeledEvent",
              id: "LE_1",
              createdAt: "2026-07-01T01:00:00Z",
              actor: { __typename: "User", login: "theo", avatarUrl: "https://avatars/theo" },
              label: { name: "bug" },
            },
            {
              __typename: "CrossReferencedEvent",
              id: "CRE_1",
              createdAt: "2026-07-02T01:00:00Z",
              actor: { __typename: "User", login: "julius", avatarUrl: "https://avatars/julius" },
              source: {
                __typename: "PullRequest",
                number: 50,
                title: "fix(web): keep composer focus",
                url: "https://github.com/acme/web/pull/50",
                state: "MERGED",
                isDraft: false,
                repository: { nameWithOwner: "acme/web" },
              },
            },
            { __typename: "MentionedEvent", id: "ME_1", createdAt: "2026-07-02T02:00:00Z" },
            {
              __typename: "ClosedEvent",
              id: "CE_1",
              createdAt: "2026-07-03T00:00:00Z",
              actor: null,
            },
          ],
        },
      },
    },
  },
});

/** A repository GitHub has not given issue statuses yet. */
const NO_STATUSES = {
  data: {
    repository: { planningStatuses: null, issue: { viewerCanSetStatus: true, status: null } },
  },
};

function tracker(onRequest: (variables: unknown) => void, templateRepository?: unknown) {
  return GitHubIssueTracker.make.pipe(
    Effect.provide(
      transport(
        HttpClient.make((request) => {
          if (request.body._tag !== "Uint8Array")
            return Effect.die("Expected a GraphQL JSON request.");
          const { query, variables } = decodeVariables(new TextDecoder().decode(request.body.body));
          const statusRead = query.includes("query IssueStatuses");
          if (!statusRead) onRequest(variables);
          const body = statusRead
            ? JSON.stringify(NO_STATUSES)
            : templateRepository !== undefined
              ? JSON.stringify({ data: { repository: templateRepository } })
              : "labelsCursor" in variables
                ? JSON.stringify({
                    data: {
                      repository: {
                        issue: {
                          labels: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: [{ name: "needs repro", color: "ffffff" }],
                          },
                          closedByPullRequestsReferences: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: [
                              {
                                number: 61,
                                title: "fix(web): restore focus after paste",
                                url: "https://github.com/acme/web/pull/61",
                                state: "OPEN",
                                isDraft: true,
                                repository: { nameWithOwner: "acme/web" },
                              },
                            ],
                          },
                        },
                      },
                    },
                  })
                : DETAIL_RESPONSE;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(body, {
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        }),
      ),
    ),
  );
}

const encodeTemplateList = Schema.encodeSync(IssueTemplateList);

const decodeBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

describe("GitHubIssueTracker", () => {
  it.effect("reads only the fields needed to link a GitHub issue and rejects missing issues", () =>
    Effect.gen(function* () {
      const requests: unknown[] = [];
      const target = { cwd: "/w", host: "github.com", scope: "acme/web", key: "42" };
      const url = "https://github.com/acme/web/issues/42";
      const found = yield* tracker((input) => requests.push(input), {
        issue: { number: 42, title: "Fixture issue", url },
      });
      expect(yield* found.getIssueLink(target)).toEqual({
        displayKey: "#42",
        title: "Fixture issue",
        url,
      });

      const missing = yield* tracker((input) => requests.push(input), { issue: null });
      expect(yield* Effect.flip(missing.getIssueLink(target))).toMatchObject({
        reason: "not-found",
      });
      expect(requests).toEqual([
        { owner: "acme", name: "web", number: 42 },
        { owner: "acme", name: "web", number: 42 },
      ]);
    }),
  );

  it.effect("writes an issue lifecycle without mutating pull requests or foreign comments", () =>
    Effect.gen(function* () {
      const writes: unknown[] = [];
      let issueState: { state: string; stateReason: string | null } = {
        state: "OPEN",
        stateReason: null,
      };
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "Uint8Array") return Effect.die("Expected a JSON request.");
        const text = new TextDecoder().decode(request.body.body);
        let response: unknown = {};
        if (request.url === "https://api.github.com/graphql") {
          const { query, variables } = decodeVariables(text);
          expect(request.method).toBe("POST");
          const operation = query.match(/(?:query|mutation)\s+(\w+)/)?.[1];
          if (operation === "IssueStatuses") {
            response = NO_STATUSES;
          } else if (operation === "IssueNodeId" || operation === "IssueCommentScope") {
            expect(variables).toMatchObject({ owner: "acme", name: "web" });
            response = {
              data: {
                repository: {
                  issue: variables["number"] === 42 ? { id: "I_42", ...issueState } : null,
                },
                ...(operation === "IssueCommentScope"
                  ? { node: { __typename: "IssueComment", issue: { id: "I_other" } } }
                  : {}),
              },
            };
          } else {
            expect(["AddReaction", "RemoveReaction"]).toContain(operation);
            expect(variables).toEqual({ subjectId: "I_42", content: "THUMBS_UP" });
            writes.push(operation);
            response = {
              data: {
                [operation === "AddReaction" ? "addReaction" : "removeReaction"]: {
                  reaction: { content: "THUMBS_UP" },
                },
              },
            };
          }
        } else {
          const body = decodeBody(text);
          writes.push([request.method, request.url, body]);
          if (typeof body["state"] === "string") {
            issueState = {
              state: body["state"].toUpperCase(),
              stateReason:
                typeof body["state_reason"] === "string"
                  ? body["state_reason"].toUpperCase()
                  : null,
            };
          }
          if (request.url.endsWith("/issues")) {
            response = { number: 42, html_url: "https://github.com/acme/web/issues/42" };
          } else if (request.method === "PATCH" && body["title"] === "Dropped") {
            // What GitHub answers a caller without triage access: success, metadata untouched.
            response = { labels: [{ name: "Bug" }], assignees: [] };
          } else if (request.method === "PATCH") {
            response = { labels: [], assignees: [] };
          }
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(response), {
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
      const target = { cwd: "/w", host: "github.com", scope: "acme/web", key: "42" };
      expect(
        yield* api.create({
          ...target,
          title: "Fixture",
          body: "Body",
          labels: ["bug"],
          assignees: ["octocat"],
        }),
      ).toEqual({
        key: "42",
        displayKey: "#42",
        url: "https://github.com/acme/web/issues/42",
      });
      yield* api.comment({ ...target, body: "Comment" });
      yield* api.update({ ...target, title: "Updated", body: "Edited", labels: [], assignees: [] });
      expect(
        yield* Effect.flip(api.update({ ...target, title: "Dropped", labels: ["bug", "p1"] })),
      ).toMatchObject({ operation: "update", reason: "failed" });
      yield* api.update({ ...target, title: "Dropped", labels: ["bug"], assignees: [] });
      expect(yield* Effect.flip(api.setState({ ...target, state: "closed" }))).toMatchObject({
        operation: "setState",
        reason: "failed",
      });
      yield* api.setState({ ...target, state: "Not planned" });
      // GitHub ignores a new reason on a closed issue, so it is refused instead of sent.
      expect(
        yield* api.setState({ ...target, state: "Completed" }).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { operation: "setState", reason: "failed" } });
      yield* api.setState({ ...target, state: "Open" });
      yield* api.setState({ ...target, state: "Duplicate" });
      yield* api.setState({ ...target, state: "Open" });
      yield* api.setReaction({ ...target, content: "thumbs-up", reacted: true });
      yield* api.setReaction({ ...target, content: "thumbs-up", reacted: false });

      const pullRequest = { ...target, key: "50" };
      expect(
        yield* api.update({ ...pullRequest, title: "Do not edit" }).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { operation: "update", reason: "not-found" } });
      expect(
        yield* api.setState({ ...pullRequest, state: "Completed" }).pipe(Effect.result),
      ).toMatchObject({
        _tag: "Failure",
        failure: { operation: "setState", reason: "not-found" },
      });
      expect(
        yield* api.comment({ ...pullRequest, body: "Do not comment" }).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure", failure: { operation: "comment", reason: "not-found" } });
      expect(
        yield* Effect.flip(
          api.setReaction({
            ...target,
            subjectId: "IC_other",
            content: "thumbs-up",
            reacted: true,
          }),
        ),
      ).toMatchObject({ operation: "setReaction", reason: "failed" });

      expect(writes).toEqual([
        [
          "POST",
          "https://api.github.com/repos/acme/web/issues",
          { title: "Fixture", body: "Body", labels: ["bug"], assignees: ["octocat"] },
        ],
        ["POST", "https://api.github.com/repos/acme/web/issues/42/comments", { body: "Comment" }],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { title: "Updated", body: "Edited", labels: [], assignees: [] },
        ],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { title: "Dropped", labels: ["bug", "p1"] },
        ],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { title: "Dropped", labels: ["bug"], assignees: [] },
        ],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { state: "closed", state_reason: "not_planned" },
        ],
        ["PATCH", "https://api.github.com/repos/acme/web/issues/42", { state: "open" }],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { state: "closed", state_reason: "duplicate" },
        ],
        ["PATCH", "https://api.github.com/repos/acme/web/issues/42", { state: "open" }],
        "AddReaction",
        "RemoveReaction",
      ]);
    }),
  );

  it.effect("moves an issue between the repository's issue statuses", () =>
    Effect.gen(function* () {
      const status = (id: string, name: string, key: string, stateReason: string | null) => ({
        id,
        name,
        category: { key, state: stateReason === null ? "OPEN" : "CLOSED", stateReason },
      });
      const planningStatuses = {
        nodes: [
          status("IS_1", "Backlog", "backlog", null),
          status("IS_2", "In review", "started", null),
          status("IS_3", "Done", "completed", "COMPLETED"),
          status("IS_4", "Duplicate", "duplicate", "DUPLICATE"),
        ],
      };
      const fixture = JSON.parse(DETAIL_RESPONSE);
      const page = { hasNextPage: false, endCursor: null };
      Object.assign(fixture.data.repository.issue, {
        state: "OPEN",
        stateReason: null,
        labels: { pageInfo: page, nodes: [] },
        closedByPullRequestsReferences: { pageInfo: page, nodes: [] },
      });
      const writes: unknown[] = [];
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "Uint8Array") return Effect.die("Expected a JSON request.");
        const text = new TextDecoder().decode(request.body.body);
        let response: unknown = {};
        if (request.url === "https://api.github.com/graphql") {
          const { query, variables } = decodeVariables(text);
          const operation = query.match(/(?:query|mutation)\s+(\w+)/)?.[1];
          if (operation === "IssueDetailWithStatus") {
            fixture.data.repository.planningStatuses = planningStatuses;
            Object.assign(fixture.data.repository.issue, {
              viewerCanSetStatus: false,
              status: planningStatuses.nodes[1],
            });
            response = fixture;
          } else if (operation === "IssueStatuses") {
            response = {
              data: {
                repository: {
                  planningStatuses,
                  issue: { viewerCanSetStatus: false, status: planningStatuses.nodes[1] },
                },
              },
            };
          } else if (operation === "IssueNodeId") {
            response = {
              data: {
                repository: { issue: { id: "I_42", state: "OPEN", stateReason: null } },
              },
            };
          } else {
            writes.push([operation, variables]);
            response = { data: { setIssueStatus: { clientMutationId: null } } };
          }
        } else {
          writes.push([request.method, request.url, decodeBody(text)]);
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(response), {
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
      const target = { cwd: "/w", host: "github.com", scope: "acme/web", key: "42" };

      const issue = yield* api.getIssue(target);
      expect(issue.state).toEqual({ category: "open", name: "In review" });
      expect(issue.states).toEqual([
        { category: "open", name: "Backlog" },
        { category: "open", name: "In review" },
        { category: "closed", name: "Done", closeReason: "completed" },
        { category: "closed", name: "Duplicate", closeReason: "duplicate" },
      ]);
      expect(issue.viewerPermissions.setState).toBe(false);

      yield* api.setState({ ...target, state: "Backlog" });
      // Closing as a duplicate through a status needs the original issue, so it closes over REST.
      yield* api.setState({ ...target, state: "Duplicate" });
      expect(yield* Effect.flip(api.setState({ ...target, state: "Open" }))).toMatchObject({
        operation: "setState",
        reason: "failed",
      });
      expect(writes).toEqual([
        ["SetIssueStatus", { issueId: "I_42", statusId: "IS_1" }],
        [
          "PATCH",
          "https://api.github.com/repos/acme/web/issues/42",
          { state: "closed", state_reason: "duplicate" },
        ],
      ]);
    }),
  );

  it.effect("never names issue statuses to an Enterprise server", () =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "Uint8Array") return Effect.die("Expected a JSON request.");
        const { query } = decodeVariables(new TextDecoder().decode(request.body.body));
        queries.push(query);
        const page = { hasNextPage: false, endCursor: null };
        const detail = JSON.parse(DETAIL_RESPONSE);
        Object.assign(detail.data.repository.issue, {
          labels: { pageInfo: page, nodes: [] },
          closedByPullRequestsReferences: { pageInfo: page, nodes: [] },
        });
        const body = query.includes("query IssueSearch")
          ? { data: { search: { pageInfo: page, nodes: [] } } }
          : detail;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
      const target = { cwd: "/w", host: "ghe.example.com", scope: "acme/web" };
      yield* api.listIssues({
        ...target,
        state: "open",
        involvement: "all",
        sort: "updated",
        limit: 10,
      });
      yield* api.getIssue({ ...target, key: "42" });
      expect(queries).toHaveLength(2);
      for (const query of queries) expect(query).not.toMatch(/status|planningStatuses/i);
    }),
  );

  it.effect("reads an issue on github.com in one GraphQL query", () =>
    Effect.gen(function* () {
      const operations: string[] = [];
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "Uint8Array") return Effect.die("Expected a JSON request.");
        const { query } = decodeVariables(new TextDecoder().decode(request.body.body));
        const operation = query.match(/(?:query|mutation)\s+(\w+)/)?.[1] ?? "";
        operations.push(operation);
        const page = { hasNextPage: false, endCursor: null };
        const detail = JSON.parse(DETAIL_RESPONSE);
        Object.assign(detail.data.repository.issue, {
          labels: { pageInfo: page, nodes: [] },
          closedByPullRequestsReferences: { pageInfo: page, nodes: [] },
        });
        const body = operation === "IssueStatuses" ? NO_STATUSES : detail;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
      yield* api.getIssue({ cwd: "/w", host: "github.com", scope: "acme/web", key: "42" });
      // Each query spends the viewer's shared GraphQL allowance; the sidebar reads every linked issue.
      expect(operations).toHaveLength(1);
    }),
  );

  it.effect("reads and lists issues without statuses when GitHub refuses the status fields", () =>
    Effect.gen(function* () {
      const operations: string[] = [];
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "Uint8Array") return Effect.die("Expected a JSON request.");
        const { query } = decodeVariables(new TextDecoder().decode(request.body.body));
        const operation = query.match(/query\s+(\w+)/)?.[1] ?? "";
        operations.push(operation);
        const page = { hasNextPage: false, endCursor: null };
        const detail = JSON.parse(DETAIL_RESPONSE);
        Object.assign(detail.data.repository.issue, {
          labels: { pageInfo: page, nodes: [] },
          closedByPullRequestsReferences: { pageInfo: page, nodes: [] },
        });
        const body =
          operation === "IssueSearchWithStatus" || operation === "IssueDetailWithStatus"
            ? {
                data: null,
                errors: [{ message: "Field 'status' doesn't exist on type 'Issue'" }],
              }
            : operation === "IssueDetail"
              ? detail
              : { data: { search: { pageInfo: page, nodes: [] } } };
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const api = yield* GitHubIssueTracker.make.pipe(Effect.provide(transport(http)));
      const listing = yield* api.listIssues({
        cwd: "/w",
        host: "github.com",
        scope: "acme/web",
        state: "open",
        involvement: "all",
        sort: "updated",
        limit: 10,
      });
      expect(listing.items).toEqual([]);
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "github.com",
        scope: "acme/web",
        key: "42",
      });
      expect(issue.key).toBe("42");
      expect(operations).toEqual([
        "IssueSearchWithStatus",
        "IssueSearch",
        "IssueDetailWithStatus",
        "IssueDetail",
      ]);
    }),
  );

  it.effect("asks search for the labels, assignee and order a listing names", () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const api = yield* tracker((variables) => seen.push(variables));
      // The canned answer is not a search result; only the query sent matters here.
      yield* api
        .listIssues({
          cwd: "/w",
          host: "github.com",
          scope: "acme/web",
          state: "open",
          involvement: "all",
          labels: ['needs "repro"'],
          assignee: "theo",
          sort: "created",
          limit: 10,
        })
        .pipe(Effect.exit);
      expect(seen[0]).toMatchObject({
        q: 'is:issue repo:acme/web is:open label:"needs \\"repro\\"" assignee:"theo" sort:created-desc',
      });
    }),
  );

  it.effect("offers YAML issue forms when blank issues are disabled", () =>
    Effect.gen(function* () {
      const form = {
        __typename: "Blob",
        isTruncated: false,
        text: `name: Bug report
description: Report broken behavior.
title: "[Bug]: "
labels: [bug, needs-triage]
assignees: "octocat, theo"
body:
  - type: markdown
    attributes:
      value: Search existing issues first.
  - type: checkboxes
    attributes:
      label: Before submitting
      options:
        - label: I searched existing issues.
          required: true
  - type: dropdown
    attributes:
      label: Area
      description: Which part is affected?
      options: [Web, Server]
      default: 1
    validations:
      required: true
  - type: textarea
    attributes:
      label: Steps to reproduce
      placeholder: Start the app.
  - type: input
    attributes:
      label: Version
      value: main
  - type: upload
    attributes:
      label: Supporting files
      description: Redact secrets before uploading.
`,
      };
      const config = {
        __typename: "Blob",
        isTruncated: false,
        text: '"blank_issues_enabled": false # use a template',
      };
      const repository = {
        issueTemplates: [],
        templateDirectory: {
          __typename: "Tree",
          entries: [
            { name: "config.yml", object: config },
            { name: "bug_report.yml", object: form },
            {
              name: "empty_name.yml",
              object: { ...form, text: 'name: ""\ndescription: Empty name\nbody: []' },
            },
            {
              name: "blank_name.yml",
              object: { ...form, text: 'name: "   "\ndescription: Blank name\nbody: []' },
            },
            {
              name: "invalid.yml",
              object: { ...form, text: "name: Missing required metadata\nbody: []" },
            },
          ],
        },
      };
      const api = yield* tracker(() => {}, repository);
      const input = { cwd: "/w", host: "github.com", scope: "acme/web" };
      const result = yield* api.listTemplates!(input);
      expect(encodeTemplateList(result)).toEqual(result);
      expect(result.blankIssuesEnabled).toBe(false);
      expect(result.templates).toHaveLength(1);
      expect(result.templates[0]).toMatchObject({
        key: "bug_report.yml",
        name: "Bug report",
        about: "Report broken behavior.",
        title: "[Bug]: ",
        labels: ["bug", "needs-triage"],
        assignees: ["octocat", "theo"],
      });
      expect(result.templates[0]?.body).toBe(`Search existing issues first.

### Before submitting

- [ ] I searched existing issues. (required)

### Area

Which part is affected?

Required.

Choose one:

- Web
- Server (default)

### Steps to reproduce

Example:
> Start the app.

### Version

main

### Supporting files

Redact secrets before uploading.`);
      config.isTruncated = true;
      expect(yield* Effect.flip(api.listTemplates!(input))).toMatchObject({
        reason: "failed",
        detail: "GitHub returned incomplete issue template contents.",
      });
    }),
  );

  it.effect("maps a detail read to the neutral issue shape", () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const api = yield* tracker((variables) => {
        seen.push(variables);
      });
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "github.com",
        scope: "acme/web",
        key: "42",
      });
      expect(seen).toEqual([
        { owner: "acme", name: "web", number: 42 },
        {
          owner: "acme",
          name: "web",
          number: 42,
          labelsCursor: "labels-next",
          assigneesCursor: null,
          closingPullRequestsCursor: "links-next",
          withLabels: true,
          withAssignees: false,
          withClosingPullRequests: true,
        },
      ]);
      expect(issue).toMatchObject({
        key: "42",
        displayKey: "#42",
        title: "Composer loses focus",
        body: "Typing in the composer drops focus after a paste.",
        state: { category: "closed", name: "Duplicate", closeReason: "duplicate" },
        states: [
          { category: "open", name: "Open" },
          { category: "closed", name: "Completed", closeReason: "completed" },
          { category: "closed", name: "Not planned", closeReason: "not-planned" },
          { category: "closed", name: "Duplicate", closeReason: "duplicate" },
        ],
        author: {
          login: "octocat",
          name: "Octo Cat",
          avatarUrl: "https://avatars/octocat",
        },
        assignees: [{ login: "theo" }],
        labels: [
          { name: "bug", color: "d73a4a" },
          { name: "needs repro", color: "ffffff" },
        ],
        commentCount: 3,
        viewer: "julius",
        // Triage may label, assign, close and reopen; `viewerCanUpdate: false` withholds edits.
        viewerPermissions: {
          setState: true,
          edit: false,
          labels: true,
          assignees: true,
          comment: true,
        },
        commentsCursor: "Y3Vyc29y",
      });
      // The viewer is left out of `actors` and shown as "You"; an empty group is dropped.
      expect(issue.comments[0]?.reactions).toEqual([
        { content: "thumbs-up", count: 2, actors: ["theo"], viewerHasReacted: true },
      ]);
      // The closing reference wins over the cross-reference sighting of the same pull request.
      expect(issue.linkedPullRequests).toEqual([
        {
          repository: "acme/web",
          number: 50,
          title: "fix(web): keep composer focus",
          url: "https://github.com/acme/web/pull/50",
          state: "merged",
          isDraft: false,
          closesIssue: true,
        },
        // A closing reference past the first page, with no timeline sighting, still shows.
        {
          repository: "acme/web",
          number: 61,
          title: "fix(web): restore focus after paste",
          url: "https://github.com/acme/web/pull/61",
          state: "open",
          isDraft: true,
          closesIssue: true,
        },
      ]);
      // An event kind this page has no vocabulary for is dropped rather than guessed at.
      expect(issue.events.map((event) => [event.kind, event.detail])).toEqual([
        ["labeled", "bug"],
        ["referenced", "acme/web#50"],
        ["closed", null],
      ]);
      // A cross-reference keeps what a surface needs to open its source, not only a label.
      expect(issue.events.find((event) => event.kind === "referenced")).toMatchObject({
        reference: {
          repository: "acme/web",
          number: 50,
          kind: "pull-request",
          url: "https://github.com/acme/web/pull/50",
        },
      });
    }),
  );
});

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
                      dataType: "SINGLE_SELECT",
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
      const field = { ...dispatchStatus.field, name: "Status", dataType: "SINGLE_SELECT" };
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
        const field = { ...dispatchStatus.field, name: "Status", dataType: "SINGLE_SELECT" };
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
                createdAt: "2026-11-26T00:00:00Z",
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
                  issueDependenciesSummary: { blockedBy: 1 },
                  createdAt: "2026-11-24T00:00:00Z",
                  updatedAt: "2026-11-25T00:00:00Z",
                  closedAt: null,
                  parent: { number: 40, url: "https://github.com/acme/web/issues/40" },
                  title: "Move this card",
                  url: "https://github.com/acme/web/issues/42",
                  repository: { nameWithOwner: "acme/web" },
                  author: { __typename: "User", login: "octocat" },
                  assignees: { nodes: [{ login: "octocat" }] },
                  milestone: { title: "Next milestone" },
                  issueType: { name: "Task" },
                  labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
                  subIssuesSummary: { total: 4, completed: 1 },
                  closedByPullRequestsReferences: {
                    nodes: [
                      {
                        title: "Fix",
                        number: 5,
                        pullRequestState: "OPEN",
                        isDraft: true,
                        url: "https://github.com/acme/web/pull/5",
                        statusCheckRollup: { state: "SUCCESS" },
                      },
                    ],
                  },
                },
              };
              return {
                data: {
                  viewer: { login: "octocat" },
                  rateLimit: { cost: 2 },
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
                                      dataType: "SINGLE_SELECT",
                                    },
                                  ],
                                },
                                views: {
                                  nodes: [
                                    {
                                      id: "view",
                                      name: "Priority board",
                                      filter: "assignee:@me",
                                      layout: "BOARD_LAYOUT",
                                      fields: { nodes: [null, dispatchStatus.field] },
                                      groupByFields: {
                                        nodes: [
                                          {
                                            __typename: "ProjectV2SingleSelectField",
                                            id: "PRIORITY",
                                          },
                                        ],
                                      },
                                      verticalGroupByFields: { nodes: [dispatchStatus.field] },
                                      sortByFields: {
                                        nodes: [
                                          {
                                            direction: "DESC",
                                            field: { __typename: "ProjectV2Field", id: "PRIORITY" },
                                          },
                                          { direction: "ASC", field: dispatchStatus.field },
                                        ],
                                      },
                                    },
                                    {
                                      id: "table",
                                      name: "Priority table",
                                      filter: null,
                                      layout: "TABLE_LAYOUT",
                                      fields: null,
                                      groupByFields: {
                                        nodes: [
                                          {
                                            __typename: "ProjectV2SingleSelectField",
                                            id: "PRIORITY",
                                          },
                                        ],
                                      },
                                      verticalGroupByFields: null,
                                      sortByFields: null,
                                    },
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
            cost: 4,
            viewer: "octocat",
            workflow: { counts: { backlog: 3 } },
            fields: [
              {
                id: "FIELD_1",
                options: [{ color: "GREEN", description: "Waiting to start" }, { color: "ORANGE" }],
              },
            ],
            views: [
              {
                name: "Priority board",
                filter: "assignee:@me",
                settings: {
                  fields: ["FIELD_1"],
                  columnBy: "FIELD_1",
                  swimlanes: "PRIORITY",
                  sortBy: [
                    { field: "PRIORITY", descending: true },
                    { field: "FIELD_1", descending: false },
                  ],
                },
              },
              {
                name: "Priority table",
                settings: { columnBy: "PRIORITY", swimlanes: null },
              },
            ],
            items: [
              {
                id: "CARD_42",
                blocked: true,
                issueType: "Task",
                createdAt: "2026-11-24T00:00:00Z",
                parentIssue: { number: 40 },
                subIssues: { total: 4, completed: 1 },
                pullRequest: { checks: "SUCCESS", isDraft: true },
                fields: [{ fieldId: "FIELD_1", values: ["backlog"] }],
              },
              { id: "CARD_43", state: "closed", closeReason: "not-planned" },
            ],
          },
        });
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
