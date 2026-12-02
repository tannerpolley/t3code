import { EnvironmentId, type DesktopBridge, type DesktopUpdateState } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    runningCount: 0,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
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
// The pill only renders in the desktop app.
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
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
vi.mock("./useUpdateEverything", () => ({
  useUpdateEverything: () => ({
    hasUpdates: mocks.hasUpdates,
    summary: "Update everything",
    version: null,
    providerCount: 0,
    rows: mocks.rows,
    restarts: [],
    machines: [
      {
        environmentId: EnvironmentId.make(`env-local-${mocks.runningCount}`),
        hostedByThisApp: true,
      },
    ],
  }),
}));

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

const RELEASE_NOTES: DesktopUpdateState["releaseNotes"] = [
  { version: "0.0.50-nightly.2", items: ["Faster sidebar."], totalItems: 1 },
];

function setup(
  update: DesktopUpdateState | null,
  {
    hasUpdates = false,
    rows = [],
    runningCount = 0,
  }: {
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
    runningCount?: number;
  } = {},
) {
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
  mocks.runningCount = runningCount;
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

const releaseNotes = () => document.querySelector('[aria-label="Update release notes"]');

describe("SidebarUpdatePill release notes", () => {
  it("closes when the release notes stop applying", async () => {
    setup(nightlyUpdate(RELEASE_NOTES));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());

    await publish(nightlyUpdate([]));
    await vi.waitFor(() => expect(releaseNotes()).toBeNull());
  });

  it("opens when release notes arrive while the trigger has keyboard focus", async () => {
    setup(nightlyUpdate([]));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    expect(releaseNotes()).toBeNull();

    await publish(
      nightlyUpdate([
        {
          version: "0.0.50-nightly.2",
          items: ["**One-time tasks.** Pick a date."],
          totalItems: 1,
          stats: "3 changes from 2 contributors",
          footer: "Plus 2 more bug fixes.",
        },
      ]),
    );
    await expect.element(page.getByText("One-time tasks.", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Plus 2 more bug fixes.")).toBeVisible();
  });
});

describe("SidebarUpdatePill update everything", () => {
  it("does not refocus the update button after a pointer cancel", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    const cancel = page.getByRole("button", { name: "Cancel" });
    await expect.element(cancel).toBeVisible();

    await userEvent.click(cancel);
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(document.activeElement).not.toBe(button.element());
  });

  it("returns focus to the update button after Escape", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(button.element()));
  });

  it("exposes the machines as a table with each value in its column", async () => {
    const label = "DESKTOP-WORKSTATION-UPSTAIRS";
    setup(null, {
      hasUpdates: true,
      rows: [{ environmentId: null, label, app: "this-app", skipped: null, providers: ["Claude"] }],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    const table = page.getByRole("table");
    await expect.element(table.getByRole("columnheader", { name: "Machine" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "T3 Code" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "Providers" })).toBeVisible();
    const row = table.getByRole("row", { name: new RegExp(label) });
    await expect.element(row.getByRole("cell", { name: label, exact: true })).toBeVisible();
    await expect.element(row.getByRole("cell", { name: "Claude", exact: true })).toBeVisible();
  });
});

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
    await vi.waitFor(() => expect(drainAndInstallUpdate).toHaveBeenCalledTimes(1));

    await publish(downloadedUpdate({ targetVersion: "2.13.37", activeCount: 2 }));
    await expect.element(page.getByText("Waiting for 2 agents…")).toBeVisible();

    await publish(downloadedUpdate({ targetVersion: "2.13.37", activeCount: 1 }));
    await expect.element(page.getByText("Waiting for 1 agent…")).toBeVisible();

    // Open popover and verify Restart now escape hatch.
    await userEvent.click(screen.getByRole("button", { name: "Waiting for 1 agent…" }));
    await expect.element(page.getByRole("button", { name: "Restart now" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Restart now" }));
    await vi.waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(1));

    // Inline Cancel exits drain cleanly.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }).first());
    await vi.waitFor(() => expect(cancelUpdateDrain).toHaveBeenCalledTimes(1));
  });

  it("omits Restart when idle when no agents are running", async () => {
    const installUpdate = vi.fn(async () => ({
      accepted: true,
      completed: true,
      state: downloadedUpdate(),
    }));
    using _bridge = withDesktopBridge({
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
      drainAndInstallUpdate: vi.fn(),
      cancelUpdateDrain: vi.fn(),
      installUpdate,
      onUpdateState: () => () => {},
    } as unknown as DesktopBridge);

    setup(downloadedUpdate(), { runningCount: 0 });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(
      screen.getByRole("button", {
        name: "Update 2.13.37 downloaded. Click to restart and install.",
      }),
    );

    await expect.element(page.getByRole("button", { name: "Restart now" })).toBeVisible();
    expect(document.body.textContent).not.toContain("Restart when idle");
  });
});
