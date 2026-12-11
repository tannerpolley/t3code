import {
  folderCardSidebarRowLayout,
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { value: unknown }, select?: (value: unknown) => unknown) =>
    select ? select(atom.value) : atom.value,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: vi.fn() },
  useNavigation: () => ({ dispatch: vi.fn(), navigate: vi.fn() }),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: ({
    accessibilityLabel,
    children,
    onPress,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode;
    onPress?: () => void;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  View: ({
    accessibilityLabel,
    children,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode;
  }) => <div aria-label={accessibilityLabel}>{children}</div>,
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: ({ kind }: { kind: string }) => <span data-machine={kind} />,
}));
vi.mock("../../components/ProjectFavicon", () => ({
  ProjectFavicon: ({ projectTitle }: { projectTitle: string }) => (
    <span data-project-favicon={projectTitle} />
  ),
}));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: ({ provider }: { provider: string }) => <span data-provider={provider} />,
  ProviderInstanceIcon: ({ provider }: { provider: string }) => (
    <span data-provider-instance={provider} />
  ),
  providerInstanceNameLabel: () => null,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    accessibilityLabel,
    children,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode;
  }) => <span aria-label={accessibilityLabel}>{children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: ({
    accessibilityLabel,
    children,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode;
  }) => (
    <div data-row="" aria-label={accessibilityLabel}>
      {children}
    </div>
  ),
}));
vi.mock("../../lib/clock", () => ({ useNowAfter: () => 0 }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/copyThreadReference", () => ({ copyThreadReference: vi.fn() }));
vi.mock("../../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({
    "--color-drawer": "#000000",
    "--color-screen": "#000000",
    "--color-thread-hover": "#222222",
    "--color-thread-selected": "#111111",
  }),
}));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/queries", () => ({ useBranches: () => ({ data: undefined }) }));
vi.mock("../../state/thread-order", () => ({ threadArrangementOpenAtom: {} }));
const pendingSyncThreadIds = new Set<string>();
vi.mock("../../state/threads", () => ({
  staleThreadRowEnvironmentIdsAtom: { value: new Set() },
  threadEnvironment: {
    markUnread: {},
    pendingSyncAtom: () => ({ value: pendingSyncThreadIds }),
    visit: {},
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/use-thread-pr", () => ({ useThreadPr: () => null }));
vi.mock("../home/swipe-row-activation", () => ({ useSwipeRowDormant: () => false }));
vi.mock("../home/thread-swipe-actions", () => ({
  ThreadSwipeable: ({ children }: { children: (close: () => void) => ReactNode }) => (
    <>{children(() => {})}</>
  ),
}));
vi.mock("../settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({ fontSize: 16, lineHeight: 22 }),
}));
vi.mock("./CustomSnoozeSheet", () => ({ CustomSnoozeSheet: () => null }));
vi.mock("./ThreadHostPressureIcon", () => ({
  ThreadHostPressureIcon: () => null,
  showThreadHostPressureNote: vi.fn(),
  useThreadHostPressureNote: () => null,
}));
vi.mock("./turnThreadIntoProject", () => ({
  canTurnThreadIntoProject: () => false,
  turnThreadIntoProject: vi.fn(),
}));
vi.mock("./use-new-task-project-defaults", () => ({
  useNewTaskProjectDefaults: () => ({
    defaultWorkspaceMode: "project",
    defaultWorkspaceModeSettled: true,
    isScratch: false,
  }),
}));
vi.mock("./use-visible-second-clock", () => ({
  useVisibleSecondClock: (_active: boolean, compute: (now: number) => number) =>
    compute(Date.parse("2026-01-01T00:01:05.000Z")),
}));
vi.mock("./useThreadWorkspace", () => ({ useCanMoveThreadWorkspace: () => false }));

import { makeThreadShellFixture } from "../../test-fixtures";
import { ThreadListV2Row } from "./thread-list-v2-items";

const noop = () => {};
const noopAsync = async () => false;
const ENV_ID = EnvironmentId.make("env-mobile-test");
const PROJECT: EnvironmentProject = {
  id: ProjectId.make("project-1"),
  environmentId: ENV_ID,
  title: "t3code",
  workspaceRoot: "/workspace/t3code",
  faviconPath: null,
  projectIcon: { kind: "monogram", text: "T3", color: "blue" },
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  pinnedAt: null,
  archivedAt: null,
};

const PROVIDER = {
  driverKind: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  showBadge: false,
};

describe("ThreadListV2Row Boring folder layout and icon-only status", () => {
  it("renders custom card rows inside Boring folders without project icon/name, and falls back to 1-line slim rows when off", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const thread = makeThreadShellFixture({
      environmentId: ENV_ID,
      title: "Port Boring custom rows",
      branch: "fork/ui/mobile-boring",
    });
    const baseLayout = resolveSidebarRowLayout(
      {
        top: ["projectIcon", "projectName", "title:wrap", "time:wide"],
        middle: [],
        bottom: ["environment:wide", "branch:wide", "spacer", "agents"],
        hidden: ["terminals", "subagents", "pullRequest", "issues"],
      },
      MOBILE_DEFAULT_STORED_LAYOUT,
    );
    const folderCardLayout = folderCardSidebarRowLayout(baseLayout);

    act(() =>
      root.render(
        <ThreadListV2Row
          preview
          thread={thread}
          variant="folder"
          customFolderRowLayout
          rowLayout={folderCardLayout}
          wokeAt={null}
          timeLabel="5m ago"
          snoozePresetMinute={undefined}
          resolvedSnoozePresets={undefined}
          project={PROJECT}
          projectIconFallbacks={undefined}
          providers={undefined}
          providerInstance={PROVIDER}
          environmentLabel="Studio Mac"
          environmentMachine="laptop"
          onSelectThread={noop}
          onOpenThreadPullRequests={noop}
          onDeleteThread={noop}
          onNewThreadOnBranch={noop}
          onRenameThread={noop}
          onRegenerateThreadTitle={noop}
          onSettleThread={noopAsync}
          onSnoozeThread={noop}
          onUnsnoozeThread={noop}
          onUnsettleThread={noop}
          onArchiveThread={noop}
          onPinThread={noop}
          onUnpinThread={noop}
          onSetThreadAutoSettle={noop}
          settlementSupported={false}
          snoozeSupported={false}
          snoozePresets={undefined}
          pinningSupported={false}
          autoSettleOptOutSupported={false}
          titleRegenerationSupported={false}
          canOperateThread={false}
          triageOnly={false}
          canShareWithGuest={false}
          canMoveThreads={false}
          onSwipeableWillOpen={noop}
          onSwipeableClose={noop}
        />,
      ),
    );

    expect(container.textContent).toContain("Port Boring custom rows");
    expect(container.textContent).toContain("Studio Mac");
    expect(container.textContent).toContain("fork/ui/mobile-boring");
    expect(container.textContent).not.toContain("t3code");
    expect(container.querySelector("[data-project-favicon]")).toBeNull();
    expect(container.querySelector("[data-provider-instance='codex']")).not.toBeNull();

    act(() =>
      root.render(
        <ThreadListV2Row
          preview
          thread={thread}
          variant="folder"
          customFolderRowLayout={false}
          rowLayout={baseLayout}
          wokeAt={null}
          timeLabel="5m ago"
          snoozePresetMinute={undefined}
          resolvedSnoozePresets={undefined}
          project={PROJECT}
          projectIconFallbacks={undefined}
          providers={undefined}
          providerInstance={PROVIDER}
          environmentLabel="Studio Mac"
          environmentMachine="laptop"
          onSelectThread={noop}
          onOpenThreadPullRequests={noop}
          onDeleteThread={noop}
          onNewThreadOnBranch={noop}
          onRenameThread={noop}
          onRegenerateThreadTitle={noop}
          onSettleThread={noopAsync}
          onSnoozeThread={noop}
          onUnsnoozeThread={noop}
          onUnsettleThread={noop}
          onArchiveThread={noop}
          onPinThread={noop}
          onUnpinThread={noop}
          onSetThreadAutoSettle={noop}
          settlementSupported={false}
          snoozeSupported={false}
          snoozePresets={undefined}
          pinningSupported={false}
          autoSettleOptOutSupported={false}
          titleRegenerationSupported={false}
          canOperateThread={false}
          triageOnly={false}
          canShareWithGuest={false}
          canMoveThreads={false}
          onSwipeableWillOpen={noop}
          onSwipeableClose={noop}
        />,
      ),
    );

    expect(container.textContent).toContain("Port Boring custom rows");
    expect(container.textContent).toContain("5m ago");
    expect(container.textContent).not.toContain("Studio Mac");
    expect(container.textContent).not.toContain("fork/ui/mobile-boring");
    expect(container.querySelector("[data-project-favicon]")).toBeNull();
  });

  it("renders icon-only active status for time:compact while keeping accessible labels and idle timestamps", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
    const container = document.createElement("div");
    const root = createRoot(container);
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    const compactLayout = resolveSidebarRowLayout(
      {
        top: ["projectIcon", "title:wrap", "time:compact"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "branch:wide", "terminals", "subagents", "issues"],
      },
      MOBILE_DEFAULT_STORED_LAYOUT,
    );
    const workingThread = makeThreadShellFixture({
      environmentId: ENV_ID,
      title: "Running build",
      runtime: {
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        status: "running",
        activityStartedAt: "2026-01-01T00:00:00.000Z",
        lastError: null,
        lastErrorClass: null,
        lastErrorCode: null,
        usageLimitResetAt: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const wideLayout = resolveSidebarRowLayout(
      {
        top: ["projectIcon", "title:wrap", "time:wide"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "branch:wide", "terminals", "subagents", "issues"],
      },
      MOBILE_DEFAULT_STORED_LAYOUT,
    );
    const idleThread = makeThreadShellFixture({
      environmentId: ENV_ID,
      title: "Idle thread",
    });

    act(() =>
      root.render(
        <ThreadListV2Row
          preview
          thread={workingThread}
          variant="card"
          rowLayout={compactLayout}
          wokeAt={null}
          timeLabel="3m ago"
          snoozePresetMinute={undefined}
          resolvedSnoozePresets={undefined}
          project={PROJECT}
          projectIconFallbacks={undefined}
          providers={undefined}
          providerInstance={PROVIDER}
          environmentLabel={null}
          onSelectThread={noop}
          onOpenThreadPullRequests={noop}
          onDeleteThread={noop}
          onNewThreadOnBranch={noop}
          onRenameThread={noop}
          onRegenerateThreadTitle={noop}
          onSettleThread={noopAsync}
          onSnoozeThread={noop}
          onUnsnoozeThread={noop}
          onUnsettleThread={noop}
          onArchiveThread={noop}
          onPinThread={noop}
          onUnpinThread={noop}
          onSetThreadAutoSettle={noop}
          settlementSupported={false}
          snoozeSupported={false}
          snoozePresets={undefined}
          pinningSupported={false}
          autoSettleOptOutSupported={false}
          titleRegenerationSupported={false}
          canOperateThread={false}
          triageOnly={false}
          canShareWithGuest={false}
          canMoveThreads={false}
          onSwipeableWillOpen={noop}
          onSwipeableClose={noop}
        />,
      ),
    );

    expect(container.querySelector("[data-symbol='circle.dashed']")).not.toBeNull();
    expect(container.textContent).not.toContain("Working");
    expect(container.textContent).not.toContain("1m");
    expect(container.querySelector("[aria-label='Working']")).not.toBeNull();
    expect(container.querySelector("[data-row]")?.getAttribute("aria-label")).toContain("Working");

    act(() =>
      root.render(
        <ThreadListV2Row
          preview
          thread={workingThread}
          variant="card"
          rowLayout={wideLayout}
          wokeAt={null}
          timeLabel="3m ago"
          snoozePresetMinute={undefined}
          resolvedSnoozePresets={undefined}
          project={PROJECT}
          projectIconFallbacks={undefined}
          providers={undefined}
          providerInstance={PROVIDER}
          environmentLabel={null}
          onSelectThread={noop}
          onOpenThreadPullRequests={noop}
          onDeleteThread={noop}
          onNewThreadOnBranch={noop}
          onRenameThread={noop}
          onRegenerateThreadTitle={noop}
          onSettleThread={noopAsync}
          onSnoozeThread={noop}
          onUnsnoozeThread={noop}
          onUnsettleThread={noop}
          onArchiveThread={noop}
          onPinThread={noop}
          onUnpinThread={noop}
          onSetThreadAutoSettle={noop}
          settlementSupported={false}
          snoozeSupported={false}
          snoozePresets={undefined}
          pinningSupported={false}
          autoSettleOptOutSupported={false}
          titleRegenerationSupported={false}
          canOperateThread={false}
          triageOnly={false}
          canShareWithGuest={false}
          canMoveThreads={false}
          onSwipeableWillOpen={noop}
          onSwipeableClose={noop}
        />,
      ),
    );

    expect(container.textContent).toContain("Working");
    expect(container.textContent).toContain("1m");

    act(() =>
      root.render(
        <ThreadListV2Row
          preview
          thread={idleThread}
          variant="card"
          rowLayout={compactLayout}
          wokeAt="2026-01-01T00:05:00.000Z"
          timeLabel="3m ago"
          snoozePresetMinute={undefined}
          resolvedSnoozePresets={undefined}
          project={PROJECT}
          projectIconFallbacks={undefined}
          providers={undefined}
          providerInstance={PROVIDER}
          environmentLabel={null}
          onSelectThread={noop}
          onOpenThreadPullRequests={noop}
          onDeleteThread={noop}
          onNewThreadOnBranch={noop}
          onRenameThread={noop}
          onRegenerateThreadTitle={noop}
          onSettleThread={noopAsync}
          onSnoozeThread={noop}
          onUnsnoozeThread={noop}
          onUnsettleThread={noop}
          onArchiveThread={noop}
          onPinThread={noop}
          onUnpinThread={noop}
          onSetThreadAutoSettle={noop}
          settlementSupported={false}
          snoozeSupported={false}
          snoozePresets={undefined}
          pinningSupported={false}
          autoSettleOptOutSupported={false}
          titleRegenerationSupported={false}
          canOperateThread={false}
          triageOnly={false}
          canShareWithGuest={false}
          canMoveThreads={false}
          onSwipeableWillOpen={noop}
          onSwipeableClose={noop}
        />,
      ),
    );

    expect(container.querySelector("[data-symbol='alarm']")).not.toBeNull();
    expect(container.textContent).not.toContain("Woke");
    expect(
      container.querySelector("button[aria-label='Dismiss Woke notification']"),
    ).not.toBeNull();

    act(() =>
      root.render(
        <ThreadListV2Row
          preview
          thread={idleThread}
          variant="card"
          rowLayout={compactLayout}
          wokeAt={null}
          timeLabel="12m ago"
          snoozePresetMinute={undefined}
          resolvedSnoozePresets={undefined}
          project={PROJECT}
          projectIconFallbacks={undefined}
          providers={undefined}
          providerInstance={PROVIDER}
          environmentLabel={null}
          onSelectThread={noop}
          onOpenThreadPullRequests={noop}
          onDeleteThread={noop}
          onNewThreadOnBranch={noop}
          onRenameThread={noop}
          onRegenerateThreadTitle={noop}
          onSettleThread={noopAsync}
          onSnoozeThread={noop}
          onUnsnoozeThread={noop}
          onUnsettleThread={noop}
          onArchiveThread={noop}
          onPinThread={noop}
          onUnpinThread={noop}
          onSetThreadAutoSettle={noop}
          settlementSupported={false}
          snoozeSupported={false}
          snoozePresets={undefined}
          pinningSupported={false}
          autoSettleOptOutSupported={false}
          titleRegenerationSupported={false}
          canOperateThread={false}
          triageOnly={false}
          canShareWithGuest={false}
          canMoveThreads={false}
          onSwipeableWillOpen={noop}
          onSwipeableClose={noop}
        />,
      ),
    );

    expect(container.textContent).toContain("12m ago");

    pendingSyncThreadIds.add(idleThread.id);
    using _pendingSync = { [Symbol.dispose]: () => pendingSyncThreadIds.delete(idleThread.id) };
    act(() =>
      root.render(
        <ThreadListV2Row
          thread={idleThread}
          variant="card"
          rowLayout={compactLayout}
          wokeAt={null}
          timeLabel="12m ago"
          snoozePresetMinute={undefined}
          resolvedSnoozePresets={undefined}
          project={PROJECT}
          projectIconFallbacks={undefined}
          providers={undefined}
          providerInstance={PROVIDER}
          environmentLabel={null}
          onSelectThread={noop}
          onOpenThreadPullRequests={noop}
          onDeleteThread={noop}
          onNewThreadOnBranch={noop}
          onRenameThread={noop}
          onRegenerateThreadTitle={noop}
          onSettleThread={noopAsync}
          onSnoozeThread={noop}
          onUnsnoozeThread={noop}
          onUnsettleThread={noop}
          onArchiveThread={noop}
          onPinThread={noop}
          onUnpinThread={noop}
          onSetThreadAutoSettle={noop}
          settlementSupported={false}
          snoozeSupported={false}
          snoozePresets={undefined}
          pinningSupported={false}
          autoSettleOptOutSupported={false}
          titleRegenerationSupported={false}
          canOperateThread={false}
          triageOnly={false}
          canShareWithGuest={false}
          canMoveThreads={false}
          onSwipeableWillOpen={noop}
          onSwipeableClose={noop}
        />,
      ),
    );

    expect(container.querySelector("[data-symbol='clock']")).not.toBeNull();
    expect(container.textContent).not.toContain("Pending");
    expect(container.querySelector("[aria-label='Pending']")).not.toBeNull();

    act(() =>
      root.render(
        <ThreadListV2Row
          thread={idleThread}
          variant="card"
          rowLayout={wideLayout}
          wokeAt={null}
          timeLabel="12m ago"
          snoozePresetMinute={undefined}
          resolvedSnoozePresets={undefined}
          project={PROJECT}
          projectIconFallbacks={undefined}
          providers={undefined}
          providerInstance={PROVIDER}
          environmentLabel={null}
          onSelectThread={noop}
          onOpenThreadPullRequests={noop}
          onDeleteThread={noop}
          onNewThreadOnBranch={noop}
          onRenameThread={noop}
          onRegenerateThreadTitle={noop}
          onSettleThread={noopAsync}
          onSnoozeThread={noop}
          onUnsnoozeThread={noop}
          onUnsettleThread={noop}
          onArchiveThread={noop}
          onPinThread={noop}
          onUnpinThread={noop}
          onSetThreadAutoSettle={noop}
          settlementSupported={false}
          snoozeSupported={false}
          snoozePresets={undefined}
          pinningSupported={false}
          autoSettleOptOutSupported={false}
          titleRegenerationSupported={false}
          canOperateThread={false}
          triageOnly={false}
          canShareWithGuest={false}
          canMoveThreads={false}
          onSwipeableWillOpen={noop}
          onSwipeableClose={noop}
        />,
      ),
    );

    expect(container.textContent).toContain("Pending");
    expect(container.querySelector("[data-symbol='clock']")).toBeNull();
  });
});
