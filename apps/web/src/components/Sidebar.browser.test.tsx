import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import appCss from "../index.css?inline";
import { RegistryContext } from "@effect/atom-react";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Effect from "effect/Effect";
import {
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type EnvironmentServerConfig,
} from "@t3tools/client-runtime/connection";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import * as shelfHooks from "../state/olderSettledShelf";
import * as sidebarLayout from "../dispatch/state/sidebarLayout";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EMPTY_SIDEBAR_LAYOUT,
  type SidebarLayoutRecord,
  type SidebarLayoutMutation,
  EnvironmentId,
  IssueTrackerKind,
  type LocalApi,
  ProjectId,
  RunId,
  ProviderInstanceId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import {
  __setClientSettingsForTests,
  getClientSettings,
  persistClientSettingsPatch,
} from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import * as entities from "../state/entities";
import { useProjects, useServerConfigs, useQuietThreadShells } from "../state/entities";
import * as session from "../state/session";
import { serverEnvironment } from "../state/server";
import { environmentCatalog } from "../connection/catalog";
import { orchestrationEnvironment } from "../state/orchestration";
import { environmentPresentations } from "../state/presentation";
import { environmentShell } from "../state/shell";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { Sidebar as SidebarSurface, SidebarProvider, useSidebar } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../dispatch/state/sidebarLayout", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

it.each([false, true])(
  "marks the project of a blocked child (folder layout: %s)",
  async (boringSidebarEnabled) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled });
    const blockedProject = project("blocked-project");
    const otherProject = project("other-project");
    const { environmentId, id: projectId } = blockedProject;
    const parent = ThreadId.make("coordinator");
    const blocked = makeThreadFixture({
      environmentId,
      projectId,
      lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
      goal: { objective: "Ship the fix", status: "blocked" },
    });
    const other = makeThreadFixture({
      environmentId,
      projectId: otherProject.id,
      id: ThreadId.make("other"),
    });
    vi.mocked(useProjects).mockReturnValue([blockedProject, otherProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([blocked, other]);
    using _route = vi
      .spyOn(await import("../hooks/useThreadRouteTarget"), "useThreadRouteTarget")
      .mockReturnValue(null);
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
      generation: 1,
      snapshot: Option.some({
        schemaVersion: 1,
        snapshotSequence: 1,
        projects: [],
        archivedThreads: [],
        threads: [
          { ...blocked.source, goal: { objective: "Ship the fix", status: "blocked" } },
          other.source,
        ],
      }),
    };
    const delegatedSpy = vi.spyOn(orchestrationEnvironment, "delegatedShellSnapshot");
    stack.defer(() => delegatedSpy.mockRestore());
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
    const registry = stack.adopt(
      AtomRegistry.make({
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
          Atom.initialValue(serverEnvironment.hiddenThreadTagsAtom(environmentId), null),
          Atom.initialValue(
            environmentShell.stateAtom(environmentId),
            AsyncResult.success(shellState),
            { skipInitialRun: true },
          ),
        ],
      }),
      (value) => value.dispose(),
    );
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );
    expect(delegatedSpy).not.toHaveBeenCalled();
    if (boringSidebarEnabled) {
      const folder = screen
        .getByTestId("sidebar-project-folder")
        .filter({ hasText: "blocked-project" });
      await expect.element(folder.getByText("Waiting on you", { exact: true })).toBeInTheDocument();
      return;
    }
    await screen.getByRole("combobox", { name: "Projects", exact: true }).click();
    await expect
      .element(
        page
          .getByRole("option", { name: /blocked-project/ })
          .getByText("Waiting on you", { exact: true }),
      )
      .toBeInTheDocument();
    await expect
      .element(
        page
          .getByRole("option", { name: /other-project/ })
          .getByText("Waiting on you", { exact: true }),
      )
      .not.toBeInTheDocument();
  },
);

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };
    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);
    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

it("keeps a placed project row in keyboard order after sending, settling and remounting", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  using _operate = vi.spyOn(session, "useEnvironmentScope").mockReturnValue(false);
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

  const web = project("web");
  const { environmentId, id: projectId } = web;
  const atDay = (day: number) => `2026-11-0${day}T00:00:00.000Z`;
  const first = { ...threadShell(projectId, 1), createdAt: atDay(3) };
  const last = { ...threadShell(projectId, 2), createdAt: atDay(2) };
  const moved = { ...threadShell(projectId, 3), createdAt: atDay(1) };
  const ref = scopeThreadRef(environmentId, first.id);
  vi.mocked(useProjects).mockReturnValue([web]);
  vi.mocked(useQuietThreadShells).mockReturnValue([first, last, moved]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: ref });
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
  using _config = vi
    .spyOn(entities, "useServerConfigs")
    .mockReturnValue(
      new Map([
        [environmentId, { shellThreadFamilies: false } as unknown as EnvironmentServerConfig],
      ]),
    );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: first,
    defaultProjectRef: scopeProjectRef(environmentId, projectId),
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn(),
    routeDraftId: null,
    routeThreadRef: ref,
  });

  let record: SidebarLayoutRecord = {
    revision: 1,
    layout: {
      ...EMPTY_SIDEBAR_LAYOUT,
      sidebarProjectSections: [
        { id: "work", name: "Work", projectKeys: [projectId], collapsed: false },
      ],
    },
  };
  const change = vi.fn(async (_environmentId: EnvironmentId, mutation: SidebarLayoutMutation) => {
    if (mutation.type !== "placeThreads") throw new Error("Expected a thread placement");
    record = {
      revision: record.revision + 1,
      layout: { ...record.layout, threadRanks: mutation.ranks },
    };
    return true;
  });
  using _layout = vi.spyOn(sidebarLayout, "useSidebarLayout").mockImplementation(() => ({
    byEnvironment: new Map([[environmentId, { environmentId, record, writable: true }]]),
    change,
  }));
  const tree = () => (
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>
  );
  const expected = [first, moved, last].map((thread) =>
    scopedThreadKey(scopeThreadRef(environmentId, thread.id)),
  );
  const checkPlacement = async (screen: Awaited<ReturnType<typeof render>>) => {
    const rows = Array.from(
      screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-row-folder"]'),
    );
    expect(rows.map((row) => row.dataset.sidebarRow)).toEqual(expected);
    rows[0]!.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(rows[1]);
  };

  {
    await using screen = await render(tree());
    const row = (threadId: ThreadId) =>
      screen.container.querySelector<HTMLElement>(
        `[data-sidebar-row="${CSS.escape(scopedThreadKey(scopeThreadRef(environmentId, threadId)))}"]`,
      )!;
    const source = row(moved.id);
    const target = row(last.id);
    const sourceRect = source.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const x = sourceRect.x + sourceRect.width / 2;
    const sourceY = sourceRect.y + sourceRect.height / 2;
    const targetY = targetRect.y + targetRect.height / 2;
    const pointer = (type: string, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: x,
        clientY: y,
      });
    await act(() => source.dispatchEvent(pointer("pointerdown", sourceY)));
    await act(() => document.dispatchEvent(pointer("pointermove", sourceY - 10)));
    await act(() => document.dispatchEvent(pointer("pointermove", targetY)));
    await vi.waitFor(() =>
      expect(target.closest("li")?.style.transform).toMatch(/translate3d\(0px, [1-9]/),
    );
    await act(() => document.dispatchEvent(pointer("pointerup", targetY)));
    expect(change).toHaveBeenCalledExactlyOnceWith(environmentId, {
      type: "placeThreads",
      ranks: { [moved.id]: expect.any(String) },
    });
    await screen.rerender(tree());
    await checkPlacement(screen);
    const sent = {
      ...moved,
      latestUserAuthoredMessageAt: atDay(7),
      unsettledAt: atDay(7),
      activeOrderKey: "b",
    };
    vi.mocked(useQuietThreadShells).mockReturnValue([first, sent, last]);
    await screen.rerender(tree());
    await checkPlacement(screen);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      { ...sent, settledOverride: "settled", settledAt: atDay(8), activeOrderKey: null },
      first,
      last,
    ]);
    await screen.rerender(tree());
    await checkPlacement(screen);
  }
  record = JSON.parse(JSON.stringify(record));
  await using reloaded = await render(tree());
  await checkPlacement(reloaded);
});

it("reorders project folders among their siblings without toggling or taking over thread drags", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  using _operate = vi.spyOn(session, "useEnvironmentScope").mockReturnValue(false);
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

  const projects = ["alpha", "beta", "gamma", "loose-a", "loose-b"].map(project);
  const [alpha, beta, gamma, looseA, looseB] = projects.map(({ id }) => id) as [
    ProjectId,
    ProjectId,
    ProjectId,
    ProjectId,
    ProjectId,
  ];
  const { environmentId } = projects[0]!;
  const threads = [
    { ...threadShell(alpha, 1), createdAt: "2026-11-03T00:00:00.000Z" },
    { ...threadShell(alpha, 2), createdAt: "2026-11-02T00:00:00.000Z" },
  ];
  const ref = scopeThreadRef(environmentId, threads[0]!.id);
  vi.mocked(useProjects).mockReturnValue(projects);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: ref });
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
  using _config = vi
    .spyOn(entities, "useServerConfigs")
    .mockReturnValue(
      new Map([
        [environmentId, { shellThreadFamilies: false } as unknown as EnvironmentServerConfig],
      ]),
    );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: threads[0]!,
    defaultProjectRef: scopeProjectRef(environmentId, alpha),
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn(),
    routeDraftId: null,
    routeThreadRef: ref,
  });

  let writable = true;
  let layout = {
    ...EMPTY_SIDEBAR_LAYOUT,
    sidebarProjectSections: [
      { id: "work", name: "Work", projectKeys: [alpha, beta, gamma], collapsed: false },
    ],
  };
  const change = vi.fn(async (_environmentId: EnvironmentId, _mutation: SidebarLayoutMutation) => {
    return true;
  });
  using _layout = vi.spyOn(sidebarLayout, "useSidebarLayout").mockImplementation(() => ({
    byEnvironment: new Map([
      [environmentId, { environmentId, record: { revision: 1, layout }, writable }],
    ]),
    change,
  }));
  const tree = () => (
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>
  );
  await using screen = await render(tree());
  const folders = () =>
    Array.from(
      screen.container.querySelectorAll<HTMLElement>(
        '[data-testid="sidebar-project-folder"] [data-sidebar-row]',
      ),
    );
  const names = () => folders().map((row) => row.textContent);
  const folder = (name: string) => folders().find((row) => row.textContent === name)!;
  const line = () => screen.container.querySelector('[data-testid="sidebar-folder-drop-line"]');
  const center = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  };
  const pointer = (type: string, { x, y }: { x: number; y: number }) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
    });
  const dragOver = async (source: HTMLElement, target: HTMLElement) => {
    const start = center(source);
    const end = { x: start.x, y: center(target).y };
    await act(() => source.dispatchEvent(pointer("pointerdown", start)));
    await act(() => document.dispatchEvent(pointer("pointermove", { ...start, y: start.y - 10 })));
    await act(() => document.dispatchEvent(pointer("pointermove", end)));
    return async () => {
      await act(() => document.dispatchEvent(pointer("pointerup", end)));
      // The browser sends this click after a real drag; it must not toggle the folder.
      await act(() => source.click());
    };
  };
  expect(names()).toEqual(["alpha", "beta", "gamma", "loose-a", "loose-b"]);

  let drop = await dragOver(folder("gamma"), folder("alpha"));
  await vi.waitFor(() => expect(line()?.nextElementSibling?.contains(folder("alpha"))).toBe(true));
  expect(folder("gamma").closest("li")?.style.transform).toMatch(/translate3d\(0px, -/);
  await drop();
  expect(line()).toBeNull();
  expect(change).toHaveBeenCalledExactlyOnceWith(environmentId, {
    type: "reorderProjects",
    sectionId: "work",
    projectIds: [gamma, alpha, beta],
  });
  layout = {
    ...layout,
    sidebarProjectSections: [
      { ...layout.sidebarProjectSections[0]!, projectKeys: [gamma, alpha, beta] },
    ],
  };
  await screen.rerender(tree());
  expect(names()).toEqual(["gamma", "alpha", "beta", "loose-a", "loose-b"]);

  // Over a folder from another list, the nearest sibling is the target.
  change.mockClear();
  drop = await dragOver(folder("loose-b"), folder("gamma"));
  await vi.waitFor(() =>
    expect(line()?.nextElementSibling?.contains(folder("loose-a"))).toBe(true),
  );
  await drop();
  expect(change).toHaveBeenCalledExactlyOnceWith(environmentId, {
    type: "reorderProjects",
    sectionId: null,
    projectIds: [looseB, looseA],
  });

  // Dropping after an open folder lands below its threads.
  change.mockClear();
  drop = await dragOver(folder("gamma"), folder("alpha"));
  await vi.waitFor(() => expect(line()?.nextElementSibling?.contains(folder("beta"))).toBe(true));
  await drop();
  expect(change).toHaveBeenCalledExactlyOnceWith(environmentId, {
    type: "reorderProjects",
    sectionId: "work",
    projectIds: [alpha, gamma, beta],
  });

  // A thread dragged up onto its folder's header still lands beside the first thread.
  change.mockClear();
  const rows = screen.container.querySelectorAll<HTMLElement>('[data-testid="sidebar-row-folder"]');
  drop = await dragOver(rows[1]!, folder("alpha"));
  await vi.waitFor(() =>
    expect(rows[0]!.closest("li")?.style.transform).toMatch(/translate3d\(0px, [1-9]/),
  );
  await drop();
  expect(change).toHaveBeenCalledExactlyOnceWith(environmentId, {
    type: "placeThreads",
    ranks: { [threads[1]!.id]: expect.any(String) },
  });

  change.mockClear();
  await userEvent.click(folder("alpha"));
  expect(change).toHaveBeenCalledExactlyOnceWith(environmentId, {
    type: "expandProjects",
    projectIds: [alpha],
    expanded: false,
  });

  change.mockClear();
  writable = false;
  await screen.rerender(tree());
  drop = await dragOver(folder("beta"), folder("gamma"));
  expect(folder("beta").closest("li")?.style.transform).toBe("");
  await act(() => document.dispatchEvent(pointer("pointerup", { x: 0, y: 0 })));
  expect(change).not.toHaveBeenCalled();
});

it("lists child agents in role sections under their orchestrator and keeps a closed section closed", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    sidebarAgentTextSize: 18,
  });
  using _retirementThreshold = vi
    .spyOn(serverEnvironment, "threadRetirementThresholdAtom")
    .mockReturnValue(Atom.make(() => 4));
  const ROLE_SECTIONS_KEY = "t3code:sidebar:role-sections-collapsed";
  const EXPANSION_KEY = "t3code:sidebar:agent-task-sections";
  const TASK_SECTIONS_KEY = "t3code:sidebar:task-sections-expanded";
  for (const key of [ROLE_SECTIONS_KEY, EXPANSION_KEY, TASK_SECTIONS_KEY]) {
    localStorage.removeItem(key);
    stack.defer(() => localStorage.removeItem(key));
  }

  const { environmentId, id: projectId, ...rest } = project("T3 Code");
  const parent = threadShell(projectId, 1);
  const root = {
    ...parent,
    title: "Compact sidebar threads with a long coordinator title",
    modelSelection: { ...parent.modelSelection, model: "gpt-6.2-astra" },
  };
  const time = root.createdAt;
  const run = {
    runId: RunId.make("task-run"),
    status: "completed" as const,
    requestedAt: time,
    startedAt: time,
    completedAt: time,
    assistantMessageId: null,
  };
  const child = {
    ...threadShell(projectId, 2),
    lineage: {
      rootThreadId: root.id,
      parentThreadId: root.id,
      relationshipToParent: "subagent" as const,
    },
    title: "Implement nested sidebar rows",
    delegatedRole: "implementation" as const,
    modelSelection: { ...root.modelSelection, model: "gpt-6.2-sol" },
    runtime: {
      status: "running" as const,
      activeRunId: run.runId,
      activityStartedAt: time,
      providerInstanceId: root.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: time,
    },
    pullRequests: [
      {
        host: "github.com",
        repository: "tannerpolley/t3code",
        number: 718,
        url: "https://github.com/tannerpolley/t3code/pull/718",
        source: "manual" as const,
        linkedAt: time,
        snapshot: {
          state: "open" as const,
          title: "Make sidebar rows compact",
          headBranch: "sidebar",
          baseBranch: "main",
          isDraft: false,
          updatedAt: time,
          syncedAt: time,
          checksState: "passing" as const,
        },
        stack: null,
      },
    ],
    issues: [
      {
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "tannerpolley/t3code",
        key: "709",
        displayKey: "#709",
        title: "Compact sidebar threads",
        url: "https://github.com/tannerpolley/t3code/issues/709",
        source: "manual" as const,
        linkedAt: time,
        projectId,
      },
    ],
  };
  const reviewer = {
    ...threadShell(projectId, 3),
    lineage: child.lineage,
    title: "Review compact sidebar",
    delegatedRole: "review" as const,
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    },
    latestRun: run,
    lastVisitedAt: "2025-12-31T23:59:00.000Z",
  };
  const archived = {
    ...threadShell(projectId, 4),
    lineage: child.lineage,
    delegatedRole: "design" as const,
    archivedAt: time,
  };
  const owner = {
    ...threadShell(projectId, 5),
    title: "Release checklist",
    pendingBackgroundTasks: [
      {
        taskId: "compile",
        kind: "command" as const,
        description: "Compile project",
      },
    ],
  };
  const orphan = {
    ...threadShell(projectId, 6),
    title: "Orphaned worker",
    delegatedRole: "test" as const,
    lineage: { ...child.lineage, parentThreadId: ThreadId.make("missing") },
  };
  const rootRef = scopeThreadRef(environmentId, root.id);
  vi.mocked(useProjects).mockReturnValue([{ ...rest, environmentId, id: projectId }]);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: rootRef });
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: root,
    defaultProjectRef: scopeProjectRef(environmentId, projectId),
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn(),
    routeDraftId: null,
    routeThreadRef: rootRef,
  });
  using _config = vi
    .spyOn(entities, "useServerConfigs")
    .mockReturnValue(
      new Map([
        [
          environmentId,
          { environment: { capabilities: {} } } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
  const openProjectLayout = {
    byEnvironment: new Map([
      [
        environmentId,
        {
          environmentId,
          writable: true,
          record: {
            revision: 1,
            layout: {
              ...EMPTY_SIDEBAR_LAYOUT,
              sidebarProjectSections: [
                { id: "work", name: "In progress", projectKeys: [projectId], collapsed: false },
              ],
            },
          },
        },
      ],
    ]),
    change: vi.fn(),
  } satisfies ReturnType<typeof sidebarLayout.useSidebarLayout>;
  using _layout = vi.spyOn(sidebarLayout, "useSidebarLayout").mockReturnValue(openProjectLayout);

  const container = document.createElement("div");
  container.className = "bg-sidebar text-sidebar-foreground";
  container.style.colorScheme = "light";
  container.style.width = "360px";
  container.style.height = "760px";
  container.style.marginInlineStart = "auto";
  const reveal = { observedKey: null, pendingKey: null };
  const tree = (key = "initial") => (
    <SidebarProvider key={key}>
      <SidebarSurface collapsible="none" className="h-[760px] w-full min-w-0">
        <Sidebar routeReveal={reveal} />
      </SidebarSurface>
    </SidebarProvider>
  );

  vi.mocked(useQuietThreadShells).mockReturnValue([child, reviewer, root, owner, archived, orphan]);
  await using screen = await render(tree(), { container });
  const parentRow = screen.getByRole("button", {
    name: /^Compact sidebar threads with a long coordinator title,/,
  });
  const implementor = screen.getByRole("button", {
    name: /^Implement nested sidebar rows, Working,/,
  });
  const doneReviewer = screen.getByRole("button", { name: /^Review compact sidebar, Done,/ });
  const implementors = screen.getByRole("button", { name: /^Software \d+/ });
  const reviewers = screen.getByRole("button", { name: /^Software Reviewers/ });
  await expect.element(screen.getByText("In progress", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Release checklist", { exact: true })).toBeVisible();
  await expect.element(implementor).toBeVisible();
  await expect.element(doneReviewer).toBeVisible();
  const agents = parentRow.element().closest("li")!.nextElementSibling!;
  const orchestratorAgents = screen.getByTestId("sidebar-agents-section").first();
  const projectAgents = screen.getByTestId("sidebar-agents-section").nth(1);
  const orphanWorker = screen.getByRole("button", { name: /^Orphaned worker,/ });
  const tasks = screen.getByRole("button", { name: /^Tasks/ });
  expect(agents).toBe(orchestratorAgents.element().closest("li"));
  expect(orchestratorAgents.element().querySelector(".lucide-loader-circle")).toBeNull();
  await expect.element(tasks).toHaveAccessibleName("Tasks 1 running");
  expect(tasks.getByText("1 running", { exact: true }).element()).toHaveClass("sr-only");
  expect(tasks.element().querySelector(".lucide-loader-circle")).toHaveClass(
    "text-sidebar-muted-foreground",
  );
  expect(implementors.element().querySelector(".lucide-loader-circle")).toBeNull();
  await expect.element(implementor.getByRole("img", { name: "Working" })).toBeVisible();
  await expect.element(screen.getByText("1 running agent", { exact: true })).toBeInTheDocument();
  await expect.element(orphanWorker).toBeVisible();
  expect(projectAgents.element().getAttribute("data-sidebar-parent")).toBe(
    tasks.element().getAttribute("data-sidebar-parent"),
  );
  await expect.element(reviewers).toHaveTextContent("Software Reviewers1");
  // Archived children and empty roles stay out.
  await expect.element(screen.getByText("Architects", { exact: true })).not.toBeInTheDocument();
  const item = (locator: { element: () => Element }) => locator.element().closest("li");
  expect(item(implementors)?.nextElementSibling).toBe(item(implementor));
  expect(item(implementor)?.nextElementSibling).toBe(item(reviewers));
  expect(item(reviewers)?.nextElementSibling).toBe(item(doneReviewer));
  expect(item(orchestratorAgents)?.nextElementSibling).toBe(item(implementors));
  expect(implementors.element().getAttribute("data-sidebar-parent")).toBe(
    orchestratorAgents.element().getAttribute("data-sidebar-row"),
  );
  expect(orchestratorAgents.element().getAttribute("data-sidebar-parent")).toBe(
    parentRow.element().getAttribute("data-sidebar-row"),
  );
  expect(implementor.element().getAttribute("data-sidebar-parent")).toBe(
    implementors.element().getAttribute("data-sidebar-row"),
  );
  const familyToggle = parentRow.getByRole("button", { name: "2 child agents" });
  await expect.element(familyToggle).toHaveTextContent("");
  expect(getComputedStyle(familyToggle.element()).cursor).toBe("pointer");
  expect(familyToggle.element()).toHaveClass(
    "cursor-pointer",
    "hover:bg-foreground/10",
    "hover:text-foreground",
    "active:scale-95",
    "active:bg-foreground/15",
  );
  expect(parentRow.element().getBoundingClientRect().height).toBe(
    orphanWorker.element().getBoundingClientRect().height,
  );
  const caretBox = familyToggle.element().getBoundingClientRect();
  expect(
    parentRow.getByTestId("sidebar-life-ring").element().getBoundingClientRect().right,
  ).toBeLessThan(caretBox.left);
  expect(
    parentRow.getByText(root.title, { exact: true }).element().getBoundingClientRect().left,
  ).toBeGreaterThan(caretBox.right);
  const firstChildItem = implementor.element().firstElementChild!.firstElementChild!;
  expect(firstChildItem.getBoundingClientRect().left).toBeGreaterThanOrEqual(caretBox.left);
  const folder = screen.getByRole("button", { name: /^T3 Code/ });
  await familyToggle.click();
  await expect.element(implementors).not.toBeInTheDocument();
  await expect.element(tasks).not.toBeInTheDocument();
  await expect.element(parentRow.getByText("1 working", { exact: true })).not.toBeInTheDocument();
  expect(parentRow.element().querySelector(".lucide-loader-circle")).toBeNull();
  await expect.element(folder.getByText("1 working", { exact: true })).toBeInTheDocument();
  expect(folder.element().querySelector(".lucide-loader-circle")).toHaveClass(
    "text-info-foreground",
  );
  await folder.hover();
  expect(
    folder.getByText("1", { exact: true }).element().getBoundingClientRect().right,
  ).toBeLessThan(
    screen.getByRole("button", { name: "New thread in T3 Code" }).element().getBoundingClientRect()
      .left,
  );
  await folder.unhover();
  await familyToggle.click();
  await expect.element(implementors).toBeVisible();
  await expect.element(tasks).toBeVisible();
  await expect.element(folder.getByText("1 working", { exact: true })).not.toBeInTheDocument();
  expect(folder.element().querySelector(".lucide-loader-circle")).toBeNull();

  const altClick = (locator: { element: () => Element }) =>
    act(() =>
      locator
        .element()
        .querySelector("svg")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, altKey: true })),
    );
  await altClick(implementors);
  await expect.element(orchestratorAgents).toHaveAttribute("aria-expanded", "false");
  await expect.element(projectAgents).toHaveAttribute("aria-expanded", "false");
  await expect.element(implementors).not.toBeInTheDocument();
  await expect.element(orphanWorker).not.toBeInTheDocument();
  await expect
    .element(orchestratorAgents.getByText("1 working", { exact: true }))
    .toBeInTheDocument();
  await expect.element(folder.getByText("1 working", { exact: true })).not.toBeInTheDocument();
  expect(folder.element().querySelector(".lucide-loader-circle")).toBeNull();
  await altClick(tasks);
  await expect.element(tasks).toHaveAttribute("aria-expanded", "true");
  const commands = screen.getByRole("button", { name: "Commands 1 running" });
  await expect.element(commands).toBeVisible();
  expect(commands.getByText("1 running", { exact: true }).element()).toHaveClass("sr-only");
  expect(commands.element().querySelector(".lucide-loader-circle")).toHaveClass(
    "text-sidebar-muted-foreground",
  );
  await expect.element(screen.getByText("Compile project")).toBeVisible();
  await expect.element(implementor).toBeVisible();
  await expect.element(orphanWorker).toBeVisible();

  const show = vi.fn();
  vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
  const rightClickSidebar = (choice: string) => {
    show.mockResolvedValueOnce(choice);
    const group = orchestratorAgents.element().closest('[data-slot="sidebar-group"]')!;
    return act(async () => {
      group.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
  };
  await rightClickSidebar("collapse-all");
  await screen.rerender(tree("collapsed"));
  await expect.element(orchestratorAgents).toHaveAttribute("aria-expanded", "false");
  await expect.element(tasks).toHaveAttribute("aria-expanded", "false");
  await rightClickSidebar("expand-all");
  await expect.element(implementor).toBeVisible();
  await expect.element(screen.getByText("Compile project")).toBeVisible();

  await implementors.click();
  await expect.element(implementors).toHaveAttribute("aria-expanded", "false");
  await expect.element(implementor).not.toBeInTheDocument();
  await expect.element(implementors.getByText("1 working", { exact: true })).toBeInTheDocument();
  expect(orchestratorAgents.element().querySelector(".lucide-loader-circle")).toBeNull();
  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(environmentId, child.id),
  });
  await screen.rerender(tree("active-child"));
  await expect.element(implementors).toHaveAttribute("aria-expanded", "false");
  await expect.element(implementor).toHaveAttribute("aria-current", "page");
  expect(implementors.element().querySelector(".lucide-loader-circle")).toBeNull();
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: rootRef });
  await screen.rerender(tree("remount"));
  await expect.element(implementors).toHaveAttribute("aria-expanded", "false");
  await expect.element(implementor).not.toBeInTheDocument();
  {
    using _timers = fakeTimers({ now: new Date(time) });
    await act(() => (implementors.element() as HTMLButtonElement).click());
    expect(implementor.getByText("0s", { exact: true }).element()).toBeVisible();
    vi.advanceTimersByTime(1000);
    expect(implementor.getByText("1s", { exact: true }).element()).toBeVisible();
  }
  const paddingLeft = (element: Element) =>
    Number.parseFloat(getComputedStyle(element).paddingInlineStart);
  const contentLeft = (element: Element) =>
    element.getBoundingClientRect().left + paddingLeft(element);
  const projectTitle = screen.getByText("T3 Code", { exact: true }).element();
  // Rows start left of the project title, and nested sections/children step right at every level.
  expect(contentLeft(parentRow.element())).toBeLessThan(projectTitle.getBoundingClientRect().left);
  expect(paddingLeft(orchestratorAgents.element())).toBeGreaterThan(
    paddingLeft(parentRow.element()),
  );
  expect(paddingLeft(implementors.element())).toBeGreaterThan(
    paddingLeft(orchestratorAgents.element()),
  );
  expect(paddingLeft(implementor.element())).toBeGreaterThan(paddingLeft(implementors.element()));
  const testers = screen.getByRole("button", { name: /^Testers/ });
  expect(paddingLeft(testers.element())).toBeGreaterThan(paddingLeft(projectAgents.element()));
  expect(paddingLeft(orphanWorker.element())).toBeGreaterThan(paddingLeft(testers.element()));
  // Idle Dispatch folder rows end with a muted gray circle after the time label.
  const idleCircle = orphanWorker.element().querySelector(".lucide-circle")!;
  expect(idleCircle).toBeVisible();
  expect(idleCircle).toHaveAttribute("aria-hidden", "true");
  expect(idleCircle.previousElementSibling).not.toBeNull();
  expect(idleCircle.getBoundingClientRect().left).toBeGreaterThanOrEqual(
    idleCircle.previousElementSibling!.getBoundingClientRect().right,
  );
  const titleLabel = implementor.getByText(child.title, { exact: true }).element();
  const row = implementor.element();
  const spinner = row.querySelector(".lucide-loader-circle")!;
  const model = implementor.getByText("Sol", { exact: true }).element();
  expect(model.previousElementSibling?.querySelector("svg")).toBeVisible();
  const version = implementor.getByText("6.2", { exact: true }).element();
  const issue = implementor.getByText("709", { exact: true }).element();
  const titleBox = titleLabel.getBoundingClientRect();
  expect(getComputedStyle(titleLabel).fontSize).toBe("18px");
  const boxes = [model, version, titleLabel, issue, spinner].map((element) =>
    element.getBoundingClientRect(),
  );
  for (const [index, box] of boxes.entries()) {
    expect(Math.abs(box.top + box.height / 2 - titleBox.top - titleBox.height / 2)).toBeLessThan(2);
    if (index > 0) expect(box.left).toBeGreaterThan(boxes[index - 1]!.left);
  }
  expect(getComputedStyle(spinner).animationTimingFunction).toBe("steps(8)");
  await vi.waitFor(() => expect(getComputedStyle(spinner).animationPlayState).toBe("running"));
  const rowItem = row.closest("li")!;
  rowItem.style.marginBlockStart = "200vh";
  await vi.waitFor(() => expect(getComputedStyle(spinner).animationPlayState).toBe("paused"));
  rowItem.style.removeProperty("margin-block-start");
  await expect.element(implementor.getByText("718", { exact: true })).not.toBeInTheDocument();
  const workingIcon = implementor.getByRole("img", { name: "Working" });
  await expect.element(workingIcon).toBeVisible();
  await expect.element(implementor.getByText("Working", { exact: true })).not.toBeInTheDocument();
  expect(getComputedStyle(workingIcon.element()).color).toBe("rgb(154, 103, 0)");
  const doneIcon = doneReviewer.getByRole("img", { name: "Done" });
  expect(getComputedStyle(doneIcon.element().firstElementChild!).backgroundColor).toBe(
    "rgb(26, 127, 55)",
  );

  container.style.width = "280px";
  expect(titleLabel.scrollWidth).toBeGreaterThan(titleLabel.clientWidth);
  expect(model.scrollWidth).toBe(model.clientWidth);
  expect(titleLabel.nextElementSibling).toBeVisible();
  expect(workingIcon.element().getBoundingClientRect().right).toBeLessThan(
    row.getBoundingClientRect().right,
  );
  container.style.width = "360px";

  const runningReviewer = {
    ...reviewer,
    runtime: { ...child.runtime, providerInstanceId: reviewer.modelSelection.instanceId },
  };
  vi.mocked(useQuietThreadShells).mockReturnValue([
    { ...child, runtime: { ...child.runtime, status: "idle" } },
    runningReviewer,
    root,
    owner,
    archived,
    orphan,
  ]);
  await screen.rerender(tree());
  const waiting = screen.getByRole("button", { name: /^Implement nested sidebar rows, Waiting,/ });
  await expect.element(waiting.getByRole("img", { name: "Waiting" })).toBeVisible();
  await expect.element(waiting.getByText("Waiting", { exact: true })).not.toBeInTheDocument();
  const reviewIcon = screen
    .getByRole("button", { name: /^Review compact sidebar, Working,/ })
    .getByRole("img", { name: "Working" });
  await expect.element(reviewIcon).toBeVisible();
  expect(getComputedStyle(reviewIcon.element()).color).toBe("rgb(130, 80, 223)");

  vi.mocked(useQuietThreadShells).mockReturnValue([child, reviewer, root, owner, archived, orphan]);
  await screen.rerender(tree());

  await act(() => persistClientSettingsPatch({ sidebarHideThreadTitles: true }, async () => {}));
  await expect.element(parentRow).toBeVisible();
  await expect.element(parentRow.getByText(root.title, { exact: true })).not.toBeInTheDocument();
  await expect.element(implementor.getByText(child.title, { exact: true })).not.toBeInTheDocument();
  await expect.element(implementor.getByText("Sol", { exact: true })).toBeVisible();
  await parentRow.hover();
  await expect.element(page.getByText(root.title, { exact: true })).toBeVisible();
  await parentRow.unhover();
  await act(() => persistClientSettingsPatch({ sidebarHideThreadTitles: false }, async () => {}));
  await expect.element(parentRow.getByText(root.title, { exact: true })).toBeVisible();

  // A closed section still shows the open thread.
  await reviewers.click();
  await expect.element(doneReviewer).not.toBeInTheDocument();
  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(environmentId, reviewer.id),
  });
  await screen.rerender(tree("remount"));
  const openedReviewer = screen.getByRole("button", { name: /^Review compact sidebar,/ });
  await expect.element(openedReviewer).toHaveAttribute("aria-current", "page");
  await expect.element(openedReviewer.getByRole("img", { name: "Done" })).not.toBeInTheDocument();
  expect(openedReviewer.element().querySelector(".lucide-circle")).toBeVisible();
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: rootRef });
  await screen.rerender(tree("remount"));
  await expect.element(openedReviewer).not.toBeInTheDocument();

  const finished = { ...child, runtime: null, latestRun: run };
  vi.mocked(useQuietThreadShells).mockReturnValue([
    { ...finished, hasPendingUserInput: true },
    reviewer,
    root,
    { ...owner, pendingBackgroundTasks: [] },
    { ...archived, archivedAt: null },
  ]);
  await screen.rerender(tree("remount"));
  await expect.element(screen.getByText("Architects", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /^Implement nested sidebar rows, Input,/ }))
    .toBeVisible();
  await expect.element(implementors).toHaveTextContent("Software11 waiting on you");

  const section = screen.getByRole("button", { name: "In progress" });
  expect(section.element().querySelector(".lucide-folder-open")).toBeVisible();
  expect(folder.element().querySelector(".lucide-folder-open")).toBeVisible();

  // Multiple collapsed threads in an expanded project folder sum their running children on the folder header.
  const ownerChild = {
    ...threadShell(projectId, 7),
    lineage: { ...child.lineage, parentThreadId: owner.id },
    title: "Verify release checklist",
    delegatedRole: "implementation" as const,
    runtime: child.runtime,
  };
  vi.mocked(useQuietThreadShells).mockReturnValue([root, child, owner, ownerChild]);
  await screen.rerender(tree("multi-collapsed-threads"));
  const ownerRow = screen.getByRole("button", { name: /^Release checklist,/ });
  await parentRow.getByRole("button", { name: "1 child agent" }).click();
  await ownerRow.getByRole("button", { name: "1 child agent" }).click();
  await expect.element(folder.getByText("2 working", { exact: true })).toBeInTheDocument();
  expect(parentRow.element().querySelector(".lucide-loader-circle")).toBeNull();
  expect(ownerRow.element().querySelector(".lucide-loader-circle")).toBeNull();
  await expect.element(screen.getByText("2 running agents", { exact: true })).toBeInTheDocument();
  await parentRow.getByRole("button", { name: "1 child agent" }).click();
  await ownerRow.getByRole("button", { name: "1 child agent" }).click();
  await expect.element(folder.getByText("2 working", { exact: true })).not.toBeInTheDocument();

  vi.mocked(useQuietThreadShells).mockReturnValue([
    { ...finished, hasPendingUserInput: true },
    reviewer,
    root,
    { ...owner, pendingBackgroundTasks: [] },
    { ...archived, archivedAt: null },
  ]);
  await screen.rerender(tree("before-closed-project"));

  // A closed project sums up its threads and agents on one line.
  _layout.mockReturnValue({
    byEnvironment: new Map([
      [
        environmentId,
        {
          environmentId,
          writable: true,
          record: {
            revision: 2,
            layout: {
              ...EMPTY_SIDEBAR_LAYOUT,
              projectExpandedById: { [projectId]: false },
              sidebarProjectSections: [
                { id: "work", name: "In progress", projectKeys: [projectId], collapsed: false },
              ],
            },
          },
        },
      ],
    ]),
    change: vi.fn(),
  });
  await screen.rerender(tree("remount"));
  await expect.element(implementors).not.toBeInTheDocument();
  await expect.element(folder).toHaveAttribute("aria-expanded", "false");
  expect(folder.element().querySelector(".lucide-folder")).toBeVisible();
  await expect.element(folder.getByText("1 waiting", { exact: true })).toBeVisible();

  vi.mocked(useQuietThreadShells).mockReturnValue([{ ...root, runtime: child.runtime }, child]);
  await screen.rerender(tree("closed-project"));
  await expect.element(screen.getByText("2 running agents", { exact: true })).toBeInTheDocument();
  await expect.element(parentRow.getByRole("img", { name: "Working" })).toBeVisible();
  await expect.element(folder.getByText("1 working", { exact: true })).toBeInTheDocument();
  await expect.element(implementor).not.toBeInTheDocument();

  const settledWorktree = {
    ...owner,
    settledOverride: "settled" as const,
    settledAt: time,
    worktreePath: "/workspace/t3code-wt",
    branch: "feat/sidebar-wt",
  };
  vi.mocked(useQuietThreadShells).mockReturnValue([
    { ...root, runtime: child.runtime },
    child,
    settledWorktree,
  ]);
  const onConfig = _config.getMockImplementation()!();
  _config.mockReturnValue(
    new Map([
      [
        environmentId,
        {
          ...onConfig.get(environmentId)!,
          settings: { ...DEFAULT_SERVER_SETTINGS, dispatchEnabled: false },
        },
      ],
    ]),
  );
  await screen.rerender(tree("dispatch-off"));
  await expect.element(section).not.toBeInTheDocument();
  await expect.element(orchestratorAgents).not.toBeInTheDocument();
  await expect
    .element(screen.getByText("0 running agents", { exact: true }))
    .not.toBeInTheDocument();
  await expect.element(parentRow).toBeVisible();
  const settledShelf = screen.getByRole("button", { name: /Settled/ });
  await settledShelf.click();
  const settledRow = screen.getByRole("button", { name: /^Release checklist,/ });
  await expect.element(settledRow).toBeVisible();
  const slimWorktree = settledRow.getByTestId(`thread-worktree-${settledWorktree.id}`);
  await expect.element(slimWorktree).toBeVisible();
  expect(slimWorktree.element().querySelector(".lucide-folder-git-2")).toBeVisible();

  // Hide thread titles applies even when Dispatch is off (card and slim rows).
  await act(() => persistClientSettingsPatch({ sidebarHideThreadTitles: true }, async () => {}));
  await expect.element(parentRow.getByText(root.title, { exact: true })).not.toBeInTheDocument();
  await expect
    .element(settledRow.getByText(settledWorktree.title, { exact: true }))
    .not.toBeInTheDocument();
  await expect.element(slimWorktree).toBeVisible();
  await parentRow.hover();
  await expect.element(page.getByText(root.title, { exact: true })).toBeVisible();
  await parentRow.unhover();
  await act(() => persistClientSettingsPatch({ sidebarHideThreadTitles: false }, async () => {}));
  await expect.element(parentRow.getByText(root.title, { exact: true })).toBeVisible();

  _config.mockReturnValue(onConfig);
  await screen.rerender(tree("dispatch-on"));
  await expect.element(section).toBeVisible();
  await expect.element(folder).toHaveAttribute("aria-expanded", "false");

  const folderWorktreeOwner = {
    ...owner,
    worktreePath: "/workspace/t3code-wt",
    branch: "feat/sidebar-wt",
  };
  const inputWithoutRun = {
    ...threadShell(projectId, 7),
    title: "Needs input without run",
    hasPendingUserInput: true,
    latestRun: null,
  };
  _layout.mockReturnValue(openProjectLayout);
  vi.mocked(useQuietThreadShells).mockReturnValue([folderWorktreeOwner, inputWithoutRun]);
  await screen.rerender(tree("agentless"));
  await expect.element(tasks).toBeVisible();
  const folderOwnerRow = screen.getByRole("button", { name: /^Release checklist,/ });
  await expect
    .element(folderOwnerRow.getByTestId(`thread-worktree-${folderWorktreeOwner.id}`))
    .toBeVisible();
  // Time renders before the trailing dispatch status icon when there is no elapsed run duration.
  const inputRow = screen.getByRole("button", { name: /^Needs input without run, Input,/ });
  const inputStatusIcon = inputRow.getByRole("img", { name: "Input" }).element();
  expect(inputStatusIcon.previousElementSibling).not.toBeNull();
  expect(inputStatusIcon.getBoundingClientRect().left).toBeGreaterThanOrEqual(
    inputStatusIcon.previousElementSibling!.getBoundingClientRect().right,
  );
  // Multiline folder rows avoid duplicating the worktree icon when branch is visible.
  await act(() =>
    persistClientSettingsPatch(
      {
        boringSidebarMultilineRows: true,
        sidebarRowLayout: {
          top: ["projectIcon", "projectName", "spacer", "time"],
          middle: ["title"],
          bottom: ["branch:wide", "spacer", "agents"],
          hidden: ["environment:wide", "terminals", "subagents", "pullRequest", "issues"],
        },
      },
      async () => {},
    ),
  );
  expect(
    folderOwnerRow.element().querySelectorAll(`[data-testid="thread-worktree-${owner.id}"]`),
  ).toHaveLength(1);
  // When branch is hidden in multiline mode, the row still keeps one worktree icon.
  await act(() =>
    persistClientSettingsPatch(
      {
        sidebarRowLayout: {
          top: ["projectIcon", "projectName", "spacer", "time"],
          middle: ["title"],
          bottom: [
            "environment:wide",
            "spacer",
            "terminals",
            "subagents",
            "pullRequest",
            "issues",
            "agents",
          ],
          hidden: ["branch:wide"],
        },
      },
      async () => {},
    ),
  );
  expect(
    folderOwnerRow.element().querySelectorAll(`[data-testid="thread-worktree-${owner.id}"]`),
  ).toHaveLength(1);
  await act(() =>
    persistClientSettingsPatch({ boringSidebarMultilineRows: false }, async () => {}),
  );

  const expandedProject = project("Expanded project");
  const hiddenProject = project("Hidden project");
  const hiddenSectionProject = project("Project in hidden section");
  vi.mocked(useProjects).mockReturnValue([
    { ...rest, environmentId, id: projectId },
    expandedProject,
    hiddenProject,
    hiddenSectionProject,
  ]);
  const runningThreads = [expandedProject, hiddenProject, hiddenSectionProject].map(
    (entry, index) => ({
      ...threadShell(entry.id, 10 + index),
      runtime: child.runtime,
    }),
  );
  vi.mocked(useQuietThreadShells).mockReturnValue([
    root,
    child,
    { ...archived, runtime: child.runtime },
    ...runningThreads,
  ]);
  _layout.mockReturnValue({
    byEnvironment: new Map([
      [
        environmentId,
        {
          environmentId,
          writable: true,
          record: {
            revision: 3,
            layout: {
              ...EMPTY_SIDEBAR_LAYOUT,
              hiddenProjectIds: [hiddenProject.id],
              sidebarProjectSections: [
                { id: "work", name: "In progress", projectKeys: [projectId], collapsed: true },
                {
                  id: "current",
                  name: "Current",
                  projectKeys: [expandedProject.id],
                  collapsed: false,
                },
                {
                  id: "hidden",
                  name: "Hidden section",
                  projectKeys: [hiddenSectionProject.id],
                  collapsed: true,
                  hidden: true,
                },
              ],
            },
          },
        },
      ],
    ]),
    change: vi.fn(),
  });
  await screen.rerender(tree("running-total"));
  const runningTotal = screen.getByRole("status").filter({ hasText: "2 running agents" });
  const runningCount = runningTotal.getByText("2", { exact: true });
  await expect.element(runningCount).toBeVisible();
  const sectionCount = screen
    .getByRole("button", { name: "In progress 1 working" })
    .getByText("1", { exact: true });
  expect(runningCount.element().getBoundingClientRect().right).toBeCloseTo(
    sectionCount.element().getBoundingClientRect().right,
  );

  vi.mocked(useQuietThreadShells).mockReturnValue([root, finished]);
  await screen.rerender(tree("running-total"));
  const idleTotal = screen.getByRole("status").filter({ hasText: "0 running agents" });
  await expect.element(idleTotal.getByText("0", { exact: true })).toBeVisible();
  expect(idleTotal.element().querySelector(".lucide-loader-circle")).toBeNull();
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar project labels for older records", () => {
  it.each(["repository", "repository_path", "separate"] as const)(
    "keeps names on pinned and unpinned threads when grouping by %s",
    async (mode) => {
      using stack = new DisposableStack();
      const previousSettings = getClientSettings();
      stack.defer(() => __setClientSettingsForTests(previousSettings));
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        sidebarProjectGroupingMode: mode,
        boringSidebarEnabled: false,
      });
      const older = { ...project("older"), title: "Desktop", workspaceRoot: "/projects/Desktop" };
      const newer = {
        ...older,
        id: ProjectId.make("newer"),
        updatedAt: "2026-01-02T00:00:00.000Z",
      };
      const pinned = {
        ...threadShell(older.id, 0),
        pinnedAt: "2026-01-03T00:00:00.000Z",
      };
      const unpinned = threadShell(older.id, 1);
      const current = threadShell(newer.id, 2);
      const threadRef = scopeThreadRef(older.environmentId, unpinned.id);
      vi.mocked(useProjects).mockReturnValue([older, newer]);
      vi.mocked(useQuietThreadShells).mockReturnValue([pinned, unpinned, current]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: scopeProjectRef(newer.environmentId, newer.id),
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn(),
        routeDraftId: null,
        routeThreadRef: threadRef,
      });

      await using screen = await render(
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>,
      );
      for (const thread of [pinned, unpinned, current]) {
        const row = screen.getByRole("button", { name: new RegExp(thread.title) });
        await expect.element(row.getByText("Desktop", { exact: true })).toBeInTheDocument();
      }
    },
  );
});

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

it("starts project actions in the selected subsection and offers folder scanning on supporting servers", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const previousSettings = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previousSettings));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });

  const existing = project("existing");
  const { environmentId, id: projectId } = existing;
  vi.mocked(useProjects).mockReturnValue([existing]);
  vi.mocked(useQuietThreadShells).mockReturnValue([]);
  vi.mocked(useConnectedEnvironmentIds).mockReturnValue([environmentId]);
  const serverConfig = {
    sidebarProjectPlacement: true,
    settings: { ...DEFAULT_SERVER_SETTINGS, addProjectBaseDirectory: "/workspace/" },
  } as EnvironmentServerConfig;
  using config = vi
    .spyOn(entities, "useServerConfigs")
    .mockReturnValue(new Map([[environmentId, serverConfig]]));
  using _permission = vi
    .spyOn(serverEnvironment.addSidebarFolderProjects, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _layout = vi.spyOn(sidebarLayout, "useSidebarLayout").mockReturnValue({
    byEnvironment: new Map([
      [
        environmentId,
        {
          environmentId,
          writable: true,
          record: {
            revision: 1,
            layout: {
              ...EMPTY_SIDEBAR_LAYOUT,
              sidebarProjectSections: [
                { id: "work", name: "Work", projectKeys: [], collapsed: false },
                {
                  id: "research",
                  name: "Research",
                  parentId: "work",
                  projectKeys: [projectId],
                  collapsed: false,
                },
              ],
            },
          },
        },
      ],
    ]),
    change: vi.fn(),
  });
  const show = vi.fn<LocalApi["contextMenu"]["show"]>();
  using _localApi = vi.spyOn(await import("../localApi"), "readLocalApi").mockReturnValue({
    contextMenu: { show },
  } as unknown as LocalApi);
  vi.mocked(openCommandPalette).mockClear();

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );

  const section = screen.getByRole("button", { name: "Research" });
  await expect.element(section).toBeVisible();
  for (const action of ["add-project", "new-project"] as const) {
    show.mockResolvedValueOnce(action);
    await act(() => {
      section.element().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });
    expect(show.mock.lastCall?.[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "add-project", label: "Add project" }),
        expect.objectContaining({ id: "new-project", label: "New project…" }),
      ]),
    );
    expect(show.mock.lastCall?.[0]).not.toContainEqual(
      expect.objectContaining({ id: "add-folder-projects" }),
    );
    expect(openCommandPalette).toHaveBeenLastCalledWith({
      open: "section-project",
      action,
      section: { environmentId, sectionId: "research", folder: "/workspace/Work/Research" },
    });
  }

  const folder = "/workspace/Work/Research";
  config.mockReturnValue(
    new Map([[environmentId, { ...serverConfig, sidebarFolderProjects: true }]]),
  );
  await screen.rerender(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  using scan = vi.spyOn(serverEnvironment.scanSidebarFolderProjects, "run").mockReturnValue(
    Effect.succeed([
      { path: `${folder}/existing`, name: "existing", alreadyAdded: true },
      { path: `${folder}/new`, name: "new", alreadyAdded: false },
      { path: `${folder}/unselected`, name: "unselected", alreadyAdded: false },
    ]),
  );
  using add = vi
    .spyOn(serverEnvironment.addSidebarFolderProjects, "run")
    .mockReturnValue(Effect.succeed({ added: 1, skipped: 0 }));
  show.mockResolvedValueOnce("add-folder-projects");
  await act(() => {
    section.element().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
  });
  expect(show.mock.lastCall?.[0]).toContainEqual({
    id: "add-folder-projects",
    label: "Add projects from folder…",
    disabled: false,
  });
  expect(scan).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: { workspaceRoot: folder },
  });
  const dialog = page.getByRole("dialog", { name: "Add projects from folder" });
  const existingCheckbox = dialog.getByRole("checkbox", { name: /existing/ });
  await expect.element(existingCheckbox).toBeChecked();
  await expect.element(existingCheckbox).toBeDisabled();
  await userEvent.click(dialog.getByRole("checkbox", { name: "new", exact: true }));
  await userEvent.click(dialog.getByRole("button", { name: "Add projects", exact: true }));
  await expect.element(dialog).not.toBeInTheDocument();
  expect(add).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId,
    input: { sectionId: "research", folderPath: folder, paths: [`${folder}/new`] },
  });
  expect(scan).toHaveBeenCalledTimes(1);
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

function MobileSheetProbe() {
  const { openMobile, setOpenMobile } = useSidebar();
  return (
    <button type="button" onClick={() => setOpenMobile(true)}>
      {openMobile ? "Sheet open" : "Sheet closed"}
    </button>
  );
}

async function usePhoneViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(390, 844);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

describe("sidebar thread menu on a phone", () => {
  it("closes the sheet when New thread on branch starts the thread", async () => {
    await using _viewport = await usePhoneViewport();
    const activeProject = project("active");
    const thread = makeThreadFixture({
      environmentId: EnvironmentId.make("local"),
      id: ThreadId.make("thread-branch"),
      projectId: activeProject.id,
      title: "Branch thread",
      branch: "feature/login",
    });
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue("new-thread-on-branch");
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await expect.element(screen.getByRole("button", { name: "Sheet open" })).toBeInTheDocument();
    await userEvent.click(screen.getByText("Branch thread").first(), { button: "right" });
    await vi.waitFor(() => expect(startThread).toHaveBeenCalledTimes(1));
    expect(startThread.mock.lastCall?.[1]).toMatchObject({ branch: "feature/login" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });

  it("closes the sheet when Add project opens the picker, as New thread does", async () => {
    await using _viewport = await usePhoneViewport();
    vi.mocked(useProjects).mockReturnValue([]);
    vi.mocked(useQuietThreadShells).mockReturnValue([]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <MobileSheetProbe />
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Sheet closed" }));
    await userEvent.click(screen.getByRole("button", { name: "Add project" }));
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "add-project" });
    await expect.element(screen.getByRole("button", { name: "Sheet closed" })).toBeInTheDocument();
  });
});

describe("sidebar selection menu", () => {
  it("counts only the selected threads Settle will settle", async () => {
    const activeProject = project("active");
    const activeThread = threadShell(activeProject.id, 0);
    const settledThread = makeThreadFixture({
      environmentId: activeProject.environmentId,
      projectId: activeProject.id,
      id: ThreadId.make("thread-1"),
      title: "Thread 1",
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    const settledRef = { environmentId: activeProject.environmentId, threadId: settledThread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([activeThread, settledThread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: settledRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: settledRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    selection.toggleThread(
      scopedThreadKey(scopeThreadRef(activeProject.environmentId, activeThread.id)),
    );
    selection.toggleThread(scopedThreadKey(settledRef));
    await userEvent.click(screen.getByText("Thread 0").first(), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const settleItem = show.mock.lastCall?.[0].find((item: { id: string }) => item.id === "settle");
    expect(settleItem?.label).toBe("Settle (1)");
    selection.clearSelection();
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: false });
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

/** Elements that poke out of the card, which would paint over the card next to it. */
function overflowingParts(card: HTMLElement) {
  const box = card.getBoundingClientRect();
  return [...card.querySelectorAll<HTMLElement>("*")].flatMap((node) => {
    const rect = node.getBoundingClientRect();
    const past = Math.max(
      rect.right - box.right,
      box.left - rect.left,
      rect.bottom - box.bottom,
      box.top - rect.top,
    );
    return rect.width > 0 && rect.height > 0 && past > 0.5
      ? [`${Math.round(past)}px ${node.outerHTML.slice(0, 60)}`]
      : [];
  });
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [82, 82, 82, 82, 82] },
    // Heights are measured back at the 16px default, so the card must scale with its contents.
    {
      name: "default, 20px interface font",
      layout: {},
      fontSize: 20,
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "title beside the project icon",
      layout: {
        top: ["projectIcon", "title", "spacer", "time"],
        middle: ["projectName"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 40],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 58],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 64],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"] },
      heights: [82, 102, 82, 82, 82],
      reserved: [82, 82, 82, 82, 82],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 102],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [78, 78, 78, 78, 78],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
        hidden: ["time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 58],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 64],
    },
    {
      name: "spacers in odd places",
      layout: {
        top: ["spacer", "spacer", "projectIcon", "time", "spacer"],
        middle: ["spacer", "title", "spacer", "agents"],
        bottom: ["spacer", "projectName", "spacer", "branch", "spacer"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 62],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, default layout",
      layout: {},
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 58],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout, heights } = row;
    const environments = "environments" in row ? row.environments : 1;
    const scale = ("fontSize" in row ? row.fontSize : 16) / 16;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    root.style.fontSize = `${16 * scale}px`;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: false,
      sidebarRowLayout: layout,
    });
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";
    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };
    const environmentId = shortProject.environmentId;
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch:
          state === "long"
            ? "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too"
            : state === "plain"
              ? null
              : "fix/login",
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("github"),
              host: "github.com",
              scope: "pingdotgg/t3code",
              key: "123",
              projectId: shortProject.id,
              url: "https://github.com/pingdotgg/t3code/issues/123",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "#123",
              title: "Login redirect loops",
            },
          ],
        }),
      });
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    const serverConfig = {
      environment: { capabilities: {} },
    } as unknown as EnvironmentServerConfig;
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [environmentId, serverConfig],
        [remoteId, serverConfig],
      ]),
    );
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const working = screen.getByTestId("sidebar-working-shelf-toggle");
    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);
    for (const state of states) {
      await expect
        .element(screen.getByRole("button", { name: new RegExp(`^${thread(state).title},`) }))
        .toBeVisible();
    }
    if (!("hidden" in layout && layout.hidden.includes("pullRequest"))) {
      await expect.element(screen.getByRole("link", { name: /PR #4242/ })).toBeInTheDocument();
    }
    for (const [index, state] of states.entries()) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;
      const card = item.querySelector<HTMLElement>("[data-testid=sidebar-row-card] > div")!;
      const reserved =
        Number.parseFloat(getComputedStyle(item).containIntrinsicSize.replace("auto ", "")) / scale;
      expect(Math.round(item.getBoundingClientRect().height / scale), state).toBe(heights[index]);
      expect(reserved + 4, `${state} reserved`).toBe(
        ("reserved" in row ? row.reserved : heights)[index],
      );
      expect(overflowingParts(card), state).toEqual([]);
      if ("top" in layout && layout.top.at(-1) === "time") {
        const inlineTime = card.querySelector(":scope > div:first-child > .tabular-nums");
        expect(inlineTime, `${state}: time outside the status slot`).toBeNull();
      }
      if (state === "working") {
        // The status takes the time's place: on its line, or the top line when the time is hidden.
        const timeLine =
          (["middle", "bottom"] as const).find(
            (line) =>
              line in layout && (layout as Record<string, string[]>)[line]!.includes("time"),
          ) ?? "top";
        const working = card.querySelector('[role="img"][aria-label="Working"]');
        const lines = [...card.children];
        const statusLine = lines.findIndex((line) => line.contains(working));
        expect(statusLine, "working: line holding the status").toBe(
          timeLine === "top" ? 0 : timeLine === "bottom" ? lines.length - 1 : 1,
        );
      }
      // The environment shows wherever the layout places it, as on main, even with one machine.
      const resolved = resolveSidebarRowLayout(layout);
      const placesEnvironment = (["top", "middle", "bottom"] as const).some((line) =>
        resolved[line].some((token) => token.id === "environment"),
      );
      const environmentLabel = state === "long" && environments === 2 ? remoteLabel : "This Mac";
      const showsEnvironment =
        card.querySelector(`[aria-label="${environmentLabel}"]`) !== null ||
        card.textContent?.includes(environmentLabel) === true;
      expect(showsEnvironment, `${state}: environment shown`).toBe(placesEnvironment);
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      expect(card.contains(title), state).toBe(true);
      await userEvent.hover(card);
      expect(overflowingParts(card), `${state} hovered`).toEqual([]);
    }
  });
});
