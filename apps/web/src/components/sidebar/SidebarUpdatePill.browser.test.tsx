import { EnvironmentId, type DesktopBridge, type DesktopUpdateState } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    runningCount: 0,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("../../state/threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/threads")>();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      environmentThreadsAtom: () =>
        Atom.make(() =>
          Array.from({ length: mocks.runningCount }, (_, index) => ({
            id: `thread-${index}`,
            status: "running",
          })),
        ),
    },
  };
});
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: [
          {
            environmentId: EnvironmentId.make(`env-local-${mocks.runningCount}`),
            hostedByThisApp: true,
          },
        ],

        restarts: [],
      };
    },
  };
});

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

function setup(
  update: DesktopUpdateState | null,
  {
    runningCount = 0,
    isElectron = true,
    hasUpdates = false,
    rows = [],
  }: {
    runningCount?: number;
    isElectron?: boolean;
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.runningCount = runningCount;
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
}

describe("SidebarUpdatePill update everything", () => {
  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...nightlyUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { isElectron: true, hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });
});

function publish(update: DesktopUpdateState) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

function downloadedUpdate(drain?: DesktopUpdateState["drain"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "downloaded",
    channel: "latest",
    currentVersion: "2.13.36",
    hostArch: "x64",
    appArch: "x64",
    runningUnderArm64Translation: false,
    availableVersion: "2.13.37",
    downloadedVersion: "2.13.37",
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: 100,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: true,
    ...(drain === undefined ? {} : { drain }),
  };
}

function withDesktopBridge(bridge: DesktopBridge): Disposable {
  const originalBridge = window.desktopBridge;
  window.desktopBridge = bridge;
  return {
    [Symbol.dispose]() {
      if (originalBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = originalBridge;
      }
      mocks.runningCount = 0;
    },
  };
}

describe("SidebarUpdatePill graceful drain and install", () => {
  it("offers Restart when idle, Restart now, and Cancel when agents are active and renders live drain state", async () => {
    const drainAndInstallUpdate = vi.fn(async () => ({
      accepted: true,
      completed: false,
      state: downloadedUpdate({ targetVersion: "2.13.37", activeCount: 2 }),
    }));
    const cancelUpdateDrain = vi.fn(async () => downloadedUpdate());
    const installUpdate = vi.fn(async () => ({
      accepted: true,
      completed: true,
      state: downloadedUpdate(),
    }));
    using _bridge = withDesktopBridge({
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
      drainAndInstallUpdate,
      cancelUpdateDrain,
      installUpdate,
      onUpdateState: () => () => {},
    } as unknown as DesktopBridge);

    setup(downloadedUpdate(), { runningCount: 2 });
    await using screen = await render(
      <div className="w-64">
        <SidebarUpdatePill />
      </div>,
    );

    const trigger = screen.getByRole("button", {
      name: "Update 2.13.37 downloaded. Click to restart and install.",
    });
    await userEvent.click(trigger);

    await expect.element(page.getByRole("button", { name: "Restart when idle" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Restart now" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Restart when idle" }));
    await vi.waitFor(() =>
      expect(drainAndInstallUpdate).toHaveBeenCalledExactlyOnceWith("2.13.37"),
    );

    await publish(downloadedUpdate({ targetVersion: "2.13.37", activeCount: 2 }));
    await expect.element(page.getByText("Waiting for 2 agents…")).toBeVisible();

    await publish(downloadedUpdate({ targetVersion: "2.13.37", activeCount: 1 }));
    await expect.element(page.getByText("Waiting for 1 agent…")).toBeVisible();

    // Open popover and verify Restart now escape hatch.
    await userEvent.click(screen.getByRole("button", { name: "Waiting for 1 agent…" }));
    await expect.element(page.getByRole("button", { name: "Restart now" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Restart now" }));
    await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledExactlyOnceWith("2.13.37"));

    // Inline Cancel exits drain cleanly.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }).first());
    await vi.waitFor(() => expect(cancelUpdateDrain).toHaveBeenCalledTimes(1));
  });

  // A custom frontend can run on a stock desktop, whose preload has no drain methods.
  it.each([
    { when: "no agents are running", runningCount: 0, forkDesktop: true },
    { when: "the desktop cannot drain", runningCount: 2, forkDesktop: false },
  ])("omits Restart when idle when $when", async ({ runningCount, forkDesktop }) => {
    const installUpdate = vi.fn(async () => ({
      accepted: true,
      completed: true,
      state: downloadedUpdate(),
    }));
    using _bridge = withDesktopBridge({
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
      ...(forkDesktop ? { drainAndInstallUpdate: vi.fn(), cancelUpdateDrain: vi.fn() } : {}),
      installUpdate,
      onUpdateState: () => () => {},
    } as unknown as DesktopBridge);

    setup(downloadedUpdate(), { runningCount });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(
      screen.getByRole("button", {
        name: "Update 2.13.37 downloaded. Click to restart and install.",
      }),
    );

    await expect.element(page.getByRole("button", { name: "Restart now" })).toBeVisible();
    expect(document.body.textContent).not.toContain("Restart when idle");
    await publish({ ...downloadedUpdate(), downloadedVersion: "2.13.38" });
    await userEvent.click(page.getByRole("button", { name: "Restart now" }));
    await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledExactlyOnceWith("2.13.37"));
  });
});
