import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubIssueTracker from "./GitHubIssueTracker.ts";

export const decodeVariables = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      query: Schema.String,
      variables: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);

export function transport(httpClient: HttpClient.HttpClient, source: "gh" | "app" = "gh") {
  return GitHubRest.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        GitHubQuota.layer,
        SourceControlRateLimit.layer,
        Layer.mock(GitHubCredentials.GitHubCredentials)({
          saved: () => Effect.succeedNone,
          get: (host) =>
            Effect.succeed({
              host,
              token: Redacted.make("test-token"),
              source,
              fingerprint: "test",
            }),
        }),
        Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
          enabled: false,
          token: () => Effect.succeedNone,
          invalidate: () => Effect.void,
        }),
        Layer.succeed(HttpClient.HttpClient, httpClient),
      ),
    ),
  );
}

type FixtureReply = Readonly<Record<string, unknown>>;

export function dispatchFixture(
  respond: (operation: string, variables: Record<string, unknown>) => FixtureReply,
  source: "gh" | "app" = "gh",
) {
  const requests: Array<readonly [string, Record<string, unknown>]> = [];
  const http = HttpClient.make((request) => {
    if (request.body._tag !== "Uint8Array") return Effect.die("Expected a GraphQL request.");
    const body = new TextDecoder().decode(request.body.body);
    const { operation, variables } = new URL(request.url).pathname.endsWith("/graphql")
      ? (() => {
          const { query, variables } = decodeVariables(body);
          return { operation: /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "", variables };
        })()
      : { operation: request.method, variables: JSON.parse(body) as Record<string, unknown> };
    requests.push([operation, variables]);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(respond(operation, variables)), {
          headers: { "content-type": "application/json" },
        }),
      ),
    );
  });
  return {
    requests,
    tracker: GitHubIssueTracker.make.pipe(Effect.provide(transport(http, source))),
  };
}

export function dispatchBoardReply(
  project: { readonly id: string; readonly title: string; readonly url: string },
  fields: ReadonlyArray<unknown> | undefined,
  nodes: ReadonlyArray<unknown>,
  endCursor: string | null = null,
) {
  return {
    data: {
      repository: {
        viewerPermission: "ADMIN",
        projectsV2: {
          nodes: [
            {
              id: project.id,
              title: project.title,
              url: project.url,
              ...(fields ? { fields: { nodes: fields } } : {}),
              items: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
            },
          ],
        },
      },
    },
  };
}

export function dispatchIssueCard(url: string, fieldId: string, optionId: string | null) {
  const number = Number(url.split("/").at(-1));
  const date = "2026-11-26T00:00:00Z";
  return {
    id: `CARD_${number}`,
    updatedAt: date,
    fieldValues: {
      nodes: [
        {
          __typename: "ProjectV2ItemFieldSingleSelectValue",
          field: { __typename: "ProjectV2SingleSelectField", id: fieldId },
          optionId,
        },
      ],
    },
    content: {
      __typename: "Issue",
      number,
      state: "OPEN",
      stateReason: null,
      title: `Issue ${number}`,
      updatedAt: date,
      url,
      repository: { nameWithOwner: new URL(url).pathname.split("/").slice(1, 3).join("/") },
      labels: null,
      closedByPullRequestsReferences: { nodes: [] },
    },
  };
}
