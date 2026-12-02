import { RegistryContext } from "@effect/atom-react";
import {
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type EnvironmentServerConfig,
} from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ArchivedShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "~/connection/catalog";
import { orchestrationEnvironment } from "~/state/orchestration";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { environmentShell } from "~/state/shell";
import { makeThreadFixture } from "~/test-fixtures";
import { fakeTimers, render } from "../../../test/render";
import { ProjectOverview } from "../components/issue/ProjectOverview";
import { useProjectOverviewThreads, waitingProjectsAtom } from "./projectOverview";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("project-alpha");
const otherProjectId = ProjectId.make("project-beta");

function wireThread(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  const base = makeThreadFixture({ environmentId, id: threadId, projectId }).source;
  return {
    ...base,
    id: threadId,
    projectId,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    ...overrides,
  };
}

function subagentLineage(parentId: ThreadId, rootId: ThreadId = parentId) {
  return {
    rootThreadId: rootId,
    parentThreadId: parentId,
    relationshipToParent: "subagent" as const,
  };
}

function makeRegistry(input: {
  readonly shellThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly removedAt?: ReadonlyMap<ThreadId, number>;
  readonly hiddenTags?: ReadonlyArray<string> | null;
  readonly delegated?: {
    readonly snapshotSequence: number;
    readonly threads: Array<OrchestrationV2ThreadShell>;
  };
  readonly archived?: OrchestrationV2ArchivedShellSnapshot;
  readonly generation?: number;
}) {
  const generation = input.generation ?? 1;
  const configs = new Map<EnvironmentId, EnvironmentServerConfig>([
    [
      environmentId,
      {
        environment: { capabilities: {} },
        settings: DEFAULT_SERVER_SETTINGS,
        shellThreadFamilies: true,
      } as EnvironmentServerConfig,
    ],
  ]);
  const shellState: EnvironmentShellState = {
    ...EMPTY_SHELL_STATE,
    generation,
    removedAt: input.removedAt ?? new Map(),
    snapshot: Option.some({
      schemaVersion: 1,
      snapshotSequence: 10,
      projects: [],
      archivedThreads: [],
      threads: [...input.shellThreads],
    }),
  };
  const catalogEntry: ConnectionCatalogEntry = {
    target: new PrimaryConnectionTarget({
      environmentId,
      label: environmentId,
      httpBaseUrl: "https://local.example.test",
      wsBaseUrl: "wss://local.example.test",
    }),
    profile: Option.none(),
    enabled: true,
  };
  return AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        environmentCatalog.catalogAtom,
        AsyncResult.success({
          isReady: true,
          entries: new Map([[environmentId, catalogEntry]]),
        }),
        { skipInitialRun: true },
      ),
      Atom.initialValue(environmentPresentations.serverConfigsAtom, configs),
      Atom.initialValue(environmentPresentations.connectionPhaseAtom(environmentId), "live"),
      Atom.initialValue(
        serverEnvironment.hiddenThreadTagsAtom(environmentId),
        input.hiddenTags ?? null,
      ),
      Atom.initialValue(
        environmentShell.stateAtom(environmentId),
        AsyncResult.success(shellState),
        { skipInitialRun: true },
      ),
      ...(input.delegated === undefined
        ? []
        : [
            Atom.initialValue(
              orchestrationEnvironment.delegatedShellSnapshot({
                environmentId,
                input: { generation },
              }),
              AsyncResult.success(input.delegated),
              { skipInitialRun: true },
            ),
          ]),
      ...(input.archived === undefined
        ? []
        : [
            Atom.initialValue(
              orchestrationEnvironment.archivedShellSnapshot({ environmentId, input: {} }),
              AsyncResult.success(input.archived),
              { skipInitialRun: true },
            ),
          ]),
    ],
  });
}

describe("waitingProjectsAtom", () => {
  it("respects hidden tags, preserves pendingSubagentRequest roll-ups, and skips delegatedShellSnapshot", () => {
    using stack = new DisposableStack();
    const delegatedSpy = vi.spyOn(orchestrationEnvironment, "delegatedShellSnapshot");
    stack.defer(() => delegatedSpy.mockRestore());

    const visibleParent = wireThread("visible-parent");
    const hiddenParent = wireThread("hidden-parent", {
      projectId: otherProjectId,
      tags: ["private"],
    });
    // Child itself has no direct approval/question, but its live grandchild needs command approval.
    const childWithGrandchildApproval = wireThread("child-rollup", {
      lineage: subagentLineage(visibleParent.id),
      status: "running",
      activeRunId: RunId.make("run-child"),
      latestRunId: RunId.make("run-child"),
    });
    const grandchildNeedsApproval = wireThread("grandchild-approval", {
      // Grandchild is in another project so only the roll-up onto child-rollup can light up projectId.
      projectId: ProjectId.make("project-gamma"),
      lineage: subagentLineage(childWithGrandchildApproval.id, visibleParent.id),
      status: "waiting",
      activityRunStatus: "waiting",
      activeRunId: RunId.make("run-grandchild"),
      latestRunId: RunId.make("run-grandchild"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-approval"),
        kind: "command",
        blocking: true,
        createdAt: DateTime.makeUnsafe("2026-12-02T00:00:00.000Z"),
      },
    });
    const hiddenBlockedChild = wireThread("hidden-blocked", {
      projectId: otherProjectId,
      lineage: subagentLineage(hiddenParent.id),
      goal: { objective: "Secret", status: "blocked" },
    });

    const registry = stack.adopt(
      makeRegistry({
        shellThreads: [
          visibleParent,
          hiddenParent,
          childWithGrandchildApproval,
          grandchildNeedsApproval,
          hiddenBlockedChild,
        ],
        hiddenTags: ["private"],
      }),
      (value) => value.dispose(),
    );

    const waiting = registry.get(waitingProjectsAtom);
    expect(delegatedSpy).not.toHaveBeenCalled();
    expect(waiting.has(scopedProjectKey(scopeProjectRef(environmentId, projectId)))).toBe(true);
    expect(waiting.has(scopedProjectKey(scopeProjectRef(environmentId, otherProjectId)))).toBe(
      false,
    );
  });

  it("keeps snoozed blocked and question children out of waitingProjectsAtom until their snooze expires", () => {
    using stack = new DisposableStack();
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-12-02T00:00:00.000Z"));

    const parent = wireThread("parent");
    const snoozedBlocked = wireThread("snoozed-blocked", {
      lineage: subagentLineage(parent.id),
      goal: { objective: "Wait for later", status: "blocked" },
      snoozedAt: DateTime.makeUnsafe("2026-12-01T23:55:00.000Z"),
      snoozedUntil: DateTime.makeUnsafe("2026-12-02T00:05:00.000Z"),
    });
    const snoozedQuestion = wireThread("snoozed-question", {
      projectId: otherProjectId,
      lineage: subagentLineage(parent.id),
      status: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-question"),
        kind: "user_input",
        blocking: true,
        userOnly: true,
        createdAt: DateTime.makeUnsafe("2026-12-01T23:50:00.000Z"),
      },
      snoozedAt: DateTime.makeUnsafe("2026-12-01T23:55:00.000Z"),
      snoozedUntil: DateTime.makeUnsafe("2026-12-02T00:10:00.000Z"),
    });

    const registry = stack.adopt(
      makeRegistry({ shellThreads: [parent, snoozedBlocked, snoozedQuestion] }),
      (value) => value.dispose(),
    );
    let current: ReadonlySet<string> = new Set();
    const unsubscribe = registry.subscribe(
      waitingProjectsAtom,
      (value) => {
        current = value;
      },
      { immediate: true },
    );
    stack.defer(unsubscribe);

    const alphaKey = scopedProjectKey(scopeProjectRef(environmentId, projectId));
    const betaKey = scopedProjectKey(scopeProjectRef(environmentId, otherProjectId));
    expect(current.has(alphaKey)).toBe(false);
    expect(current.has(betaKey)).toBe(false);

    vi.advanceTimersByTime(5 * 60_000);
    expect(current.has(alphaKey)).toBe(true);
    expect(current.has(betaKey)).toBe(false);

    vi.advanceTimersByTime(5 * 60_000);
    expect(current.has(alphaKey)).toBe(true);
    expect(current.has(betaKey)).toBe(true);
  });
});

describe("useProjectOverviewThreads", () => {
  it("merges active, delegated, and archived rows while preserving roll-ups and excluding removed and tag-hidden threads", async () => {
    using stack = new DisposableStack();
    const visibleParent = wireThread("visible-parent");
    const hiddenParent = wireThread("hidden-parent", { tags: ["private"] });
    const activeChild = wireThread("active-child", {
      title: "Active child",
      lineage: subagentLineage(visibleParent.id),
    });
    const grandchildApproval = wireThread("grandchild-approval", {
      title: "Grandchild approval",
      lineage: subagentLineage(activeChild.id, visibleParent.id),
      status: "waiting",
      activityRunStatus: "waiting",
      activeRunId: RunId.make("run-grandchild"),
      latestRunId: RunId.make("run-grandchild"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-approval"),
        kind: "command",
        blocking: true,
        createdAt: DateTime.makeUnsafe("2026-12-02T00:00:00.000Z"),
      },
    });
    const hiddenLiveChild = wireThread("hidden-live-child", {
      title: "Hidden live child",
      lineage: subagentLineage(hiddenParent.id),
    });

    const omittedVisibleChild = wireThread("omitted-visible-child", {
      title: "Omitted visible child",
      lineage: subagentLineage(visibleParent.id),
    });
    const omittedHiddenChild = wireThread("omitted-hidden-child", {
      title: "Omitted hidden child",
      lineage: subagentLineage(hiddenParent.id),
    });
    const removedStaleChild = wireThread("removed-stale-child", {
      title: "Removed stale child",
      lineage: subagentLineage(visibleParent.id),
    });
    const otherProjectChild = wireThread("other-project-child", {
      projectId: otherProjectId,
      title: "Other project child",
      lineage: subagentLineage(visibleParent.id),
    });

    const archivedHiddenParent = wireThread("archived-hidden-parent", {
      tags: ["private"],
      archivedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
    });
    const archivedHiddenChild = wireThread("archived-hidden-child", {
      title: "Archived hidden child",
      lineage: subagentLineage(archivedHiddenParent.id),
      archivedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
    });
    const archivedVisibleChild = wireThread("archived-visible-child", {
      title: "Archived visible child",
      lineage: subagentLineage(visibleParent.id),
      archivedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
    });

    const registry = stack.adopt(
      makeRegistry({
        shellThreads: [
          visibleParent,
          hiddenParent,
          activeChild,
          grandchildApproval,
          hiddenLiveChild,
        ],
        removedAt: new Map([[removedStaleChild.id, 12]]),
        hiddenTags: ["private"],
        delegated: {
          snapshotSequence: 10,
          threads: [
            // Duplicate of activeChild from the delegated snapshot must not overwrite its roll-up.
            activeChild,
            omittedVisibleChild,
            omittedHiddenChild,
            removedStaleChild,
            otherProjectChild,
          ],
        },
        archived: {
          schemaVersion: 1,
          snapshotSequence: 15,
          projects: [],
          threads: [archivedHiddenParent, archivedHiddenChild, archivedVisibleChild],
        },
      }),
      (value) => value.dispose(),
    );

    let observed: ReadonlyArray<EnvironmentThreadShell> = [];
    function Probe() {
      const { threads } = useProjectOverviewThreads({ environmentId, projectId });
      observed = threads;
      return <output>{threads.map((thread) => thread.id).join(",")}</output>;
    }

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <Probe />
      </RegistryContext.Provider>,
      { router: false },
    );

    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent(
        "active-child,grandchild-approval,omitted-visible-child,archived-visible-child",
      );

    const activeRow = observed.find((thread) => thread.id === activeChild.id);
    expect(activeRow?.pendingSubagentRequest).toBe("approval");
    expect(observed.map((thread) => thread.id)).not.toContain(hiddenLiveChild.id);
    expect(observed.map((thread) => thread.id)).not.toContain(omittedHiddenChild.id);
    expect(observed.map((thread) => thread.id)).not.toContain(archivedHiddenChild.id);
    expect(observed.map((thread) => thread.id)).not.toContain(removedStaleChild.id);
    expect(observed.map((thread) => thread.id)).not.toContain(otherProjectChild.id);
  });

  it("keeps omitted and archived children of older-settled visible parents and drops children moved to another project", async () => {
    using stack = new DisposableStack();
    const olderSettledParent = wireThread("older-settled-parent");
    const omittedOlderChild = wireThread("omitted-older-child", {
      title: "Omitted older child",
      lineage: subagentLineage(olderSettledParent.id),
    });
    const archivedOlderChild = wireThread("archived-older-child", {
      title: "Archived older child",
      lineage: subagentLineage(olderSettledParent.id),
      archivedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
    });
    const movedLiveChild = wireThread("moved-child", {
      projectId: otherProjectId,
      title: "Moved child",
      lineage: subagentLineage(olderSettledParent.id),
    });
    const movedStaleDelegatedChild = wireThread("moved-child", {
      projectId,
      title: "Moved child stale",
      lineage: subagentLineage(olderSettledParent.id),
    });

    const registry = stack.adopt(
      makeRegistry({
        shellThreads: [movedLiveChild],
        hiddenTags: ["private"],
        delegated: {
          snapshotSequence: 10,
          threads: [olderSettledParent, omittedOlderChild, movedStaleDelegatedChild],
        },
        archived: {
          schemaVersion: 1,
          snapshotSequence: 15,
          projects: [],
          threads: [archivedOlderChild],
        },
      }),
      (value) => value.dispose(),
    );

    function Probe() {
      const { threads } = useProjectOverviewThreads({ environmentId, projectId });
      return <output>{threads.map((thread) => thread.id).join(",")}</output>;
    }

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <Probe />
      </RegistryContext.Provider>,
      { router: false },
    );

    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("omitted-older-child,archived-older-child");
  });

  it("moves a snoozed blocked child from Idle to Waiting on you at mid-minute wake", async () => {
    using stack = new DisposableStack();
    using _timers = fakeTimers();
    vi.setSystemTime(new Date("2026-12-02T10:15:00.000Z"));

    const parent = wireThread("wake-parent");
    const snoozedBlocked = wireThread("mid-minute-wake", {
      title: "Mid-minute wake child",
      lineage: subagentLineage(parent.id),
      goal: { objective: "Finish migration", status: "blocked" },
      snoozedAt: DateTime.makeUnsafe("2026-12-02T10:00:15.000Z"),
      snoozedUntil: DateTime.makeUnsafe("2026-12-02T10:15:15.000Z"),
    });

    const registry = stack.adopt(
      makeRegistry({ shellThreads: [parent, snoozedBlocked] }),
      (value) => value.dispose(),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectOverview
          project={{ environmentId, projectId }}
          showOlder={false}
          onToggleOlder={() => {}}
        />
      </RegistryContext.Provider>,
    );

    await expect
      .element(screen.getByRole("region", { name: "Idle" }).getByText("Mid-minute wake child"))
      .toBeVisible();

    await vi.advanceTimersByTimeAsync(15_000);

    await expect
      .element(
        screen.getByRole("region", { name: "Waiting on you" }).getByText("Mid-minute wake child"),
      )
      .toBeVisible();
  });
});
