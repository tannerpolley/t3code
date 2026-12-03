import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as BackgroundJobs from "../../../backgroundJobs/BackgroundJobs.ts";
import * as IssueService from "../../../issue/IssueService.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HandoffTestkit from "../../../peer/handoff/ThreadHandoff.testkit.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { OrchestratorToolkit } from "./tools.ts";

const threadId = ThreadId.make("jobs-thread");
const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("jobs-environment"),
  requestNamespace: "jobs-session",
  thread: {
    threadId,
    providerSessionId: "jobs-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  backgroundJobs: true,
};
const clientScope: McpInvocationContext.McpInvocationScope = {
  ...threadScope,
  thread: undefined,
  client: { sessionId: "outside", label: "Outside", access: "full-access", linked: false },
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "jobs", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "jobs", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const startJob = (
  scope: McpInvocationContext.McpInvocationScope,
  shell: OrchestrationV2ThreadShell,
  start: BackgroundJobs.BackgroundJobs["Service"]["start"],
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_job_start", arguments: { command: "make all" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const text = result.content[0];
    return result.isError === true && text?.type === "text"
      ? (JSON.parse(text.text) as unknown)
      : result.structuredContent;
  }).pipe(
    Effect.provide(
      McpHttpServer.layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(BackgroundJobs.BackgroundJobs)({ start }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(shell),
            }),
            Layer.mock(IssueService.IssueService)({}),
            Layer.mock(ThreadIssueService.ThreadIssueService)({}),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
          ),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(PeerForwarding.PeerForwarding)({}),
            Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
            Layer.mock(PeerLinks.PeerLinks)({}),
            HandoffTestkit.layerUnused,
            ServerSettings.layerTest(),
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  );

it.effect("t3_job_start runs the command as a job of the calling thread", () =>
  Effect.gen(function* () {
    const result = yield* startJob(threadScope, liveThreadShell(threadId), (input) =>
      Effect.succeed({
        jobId: "0123456789ab",
        status: "running",
        logPath: `/jobs/${input.threadId}/${input.command}`,
        startedAt: "2026-11-10T10:00:00.000Z",
      }),
    );
    expect(result).toMatchObject({ status: "running", logPath: "/jobs/jobs-thread/make all" });
  }),
);

it.effect.each([
  {
    caller: "a thread below Full access",
    shell: liveThreadShell(threadId, { runtimeMode: "auto" }),
    code: "capability_denied",
    message: "full-access thread",
  },
  {
    caller: "a thread in plan mode",
    shell: liveThreadShell(threadId, { interactionMode: "plan" }),
    code: "capability_denied",
    message: "outside plan mode",
  },
  {
    caller: "a thread a linked environment started",
    shell: {
      ...liveThreadShell(threadId),
      linkOrigin: { sessionId: "laptop", label: "Laptop", access: "auto" as const },
    },
    code: "capability_denied",
    message: "it cannot start background jobs",
  },
])("t3_job_start refuses $caller", ({ shell, code, message }) =>
  startJob(threadScope, shell, () => Effect.die("a refused call must not start a job")).pipe(
    Effect.map((result) =>
      expect(result).toMatchObject({ code, message: expect.stringContaining(message) }),
    ),
  ),
);

it.effect("a client outside a thread cannot call t3_job_start", () =>
  startJob(clientScope, liveThreadShell(threadId), () =>
    Effect.die("a refused call must not start a job"),
  ).pipe(
    Effect.exit,
    Effect.map((exit) =>
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
        "Tool 't3_job_start' not found",
      ),
    ),
  ),
);

it.effect("t3_job_start says why a host without a systemd user session cannot run jobs", () =>
  startJob(threadScope, liveThreadShell(threadId), () =>
    Effect.fail(new BackgroundJobs.BackgroundJobsUnavailableError()),
  ).pipe(
    Effect.map((result) =>
      expect(result).toEqual({
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
        message: "Background jobs need a systemd user session on this host.",
      }),
    ),
  ),
);

it.effect.each(["t3_job_start", "t3_job_status", "t3_job_stop"] as const)(
  "%s is listed only to a thread on a host that can run jobs",
  (name) =>
    Effect.gen(function* () {
      const enabled = Context.getOrUndefined(
        OrchestratorToolkit.tools[name].annotations,
        McpSchema.EnabledWhen,
      );
      const listedTo = (scope: McpInvocationContext.McpInvocationScope) =>
        Effect.sync(() => enabled?.(client.initializePayload)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );
      expect(yield* listedTo(threadScope)).toBe(true);
      expect(yield* listedTo({ ...threadScope, backgroundJobs: false })).toBe(false);
      expect(yield* listedTo(clientScope)).toBe(false);
    }),
);
