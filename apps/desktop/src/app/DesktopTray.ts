import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  REFRESH_TRAY_USAGE_ACTION,
  type DesktopTrayUsage,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";

import * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopState from "./DesktopState.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-tray");

const STATUS_NOTIFIER_WATCHER = "org.kde.StatusNotifierWatcher";
const MAX_USAGE_AGE_MS = 2 * Duration.toMillis(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL);
const creditNumberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const checkTimeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

export function trayUsageLabels(usage: DesktopTrayUsage | null, now: number): readonly string[] {
  const isFresh = (timestamp: string) => {
    const age = now - Date.parse(timestamp);
    return age >= 0 && age < MAX_USAGE_AGE_MS;
  };
  const checkedTime = (timestamp: string) => checkTimeFormat.format(Date.parse(timestamp));
  const unavailable = (label: string) => m(msg("{label} · Unavailable"), { label });
  const credits = (label: string) => m(msg("{label} credits"), { label });
  const windows = (account: DesktopTrayUsage["codex"][number]) =>
    isFresh(account.checkedAt)
      ? account.windows
          .filter((window) => !window.resetsAt || Date.parse(window.resetsAt) > now)
          .map((window) =>
            m(msg("{provider} · {window} · {remaining}% left (checked {time})"), {
              provider: account.label,
              window: window.label,
              remaining: String(Math.round(100 - window.usedPercent)),
              time: checkedTime(account.checkedAt),
            }),
          )
      : [];
  const codex = (usage?.codex ?? []).flatMap((account) => {
    const balance = account.creditBalance;
    const label = credits(account.label);
    const balanceLabel =
      balance && isFresh(balance.checkedAt)
        ? m(msg("{label} · {balance} (checked {time})"), {
            label,
            balance:
              balance.balance === "unlimited"
                ? m(msg("Unlimited"))
                : creditNumberFormat.format(Number(balance.balance)),
            time: checkedTime(balance.checkedAt),
          })
        : unavailable(label);
    return [balanceLabel, ...windows(account)];
  });
  const antigravity = (usage?.antigravity ?? []).flatMap((account) => {
    const labels = windows(account);
    return labels.length > 0 ? labels : [unavailable(account.label)];
  });
  return [
    ...(codex.length > 0 ? codex : [unavailable(credits("Codex"))]),
    ...(antigravity.length > 0 ? antigravity : [unavailable("Antigravity")]),
  ];
}

/**
 * Whether a session bus address names a plain socket. dbus-next runs the program
 * named by a `unixexec:` address and never reaps it, so anything else counts as
 * no bus, and closing the window quits.
 */
export function isSocketBusAddress(address: string | undefined): address is string {
  return address !== undefined && /^unix:(?:[^;,]*,)*(?:path|abstract)=[^;]*$/.test(address);
}

// Electron's Linux tray is a StatusNotifierItem. With no host to show it (GNOME
// without the AppIndicator extension, for one) the icon silently never appears,
// so ask over a fresh connection, closed again whatever the answer.
export async function isStatusNotifierHostRegistered(
  address: string,
  signal: AbortSignal,
): Promise<boolean> {
  const { Message, sessionBus } = await import("dbus-next");
  // A timeout during the import aborts before any connection exists; the listener below would never fire.
  if (signal.aborted) return false;
  const bus = sessionBus({ busAddress: address });
  const disconnect = () => bus.disconnect();
  signal.addEventListener("abort", disconnect, { once: true });
  try {
    const reply = await Promise.race([
      bus.call(
        new Message({
          destination: STATUS_NOTIFIER_WATCHER,
          path: "/StatusNotifierWatcher",
          interface: "org.freedesktop.DBus.Properties",
          member: "Get",
          signature: "ss",
          body: [STATUS_NOTIFIER_WATCHER, "IsStatusNotifierHostRegistered"],
        }),
      ),
      new Promise<never>((_, reject) => bus.on("error", reject)),
    ]);
    return reply?.body[0]?.value === true;
  } finally {
    signal.removeEventListener("abort", disconnect);
    if (!signal.aborted) disconnect();
  }
}

/** False on no host, an error, or no answer within `timeout`. */
const statusNotifierHostPresent = (address: string, timeout: Duration.Input) =>
  Effect.promise((signal) =>
    isStatusNotifierHostRegistered(address, signal).catch(() => false),
  ).pipe(Effect.timeoutOption(timeout), Effect.map(Option.getOrElse(() => false)));

export const start = Effect.fn("desktop.tray.start")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.platform !== "linux" && environment.platform !== "win32") return;

  const busAddress =
    environment.platform === "linux"
      ? (yield* HostProcess.Environment).DBUS_SESSION_BUS_ADDRESS
      : undefined;
  if (environment.platform === "linux" && !isSocketBusAddress(busAddress)) {
    return yield* logInfo("no usable session bus for a tray icon; closing the window quits");
  }

  const assets = yield* DesktopAssets.DesktopAssets;
  const iconPath = (yield* assets.iconPaths)[environment.platform === "win32" ? "ico" : "png"];
  if (Option.isNone(iconPath)) {
    return yield* logWarning("no tray icon available; closing the window quits");
  }

  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const state = yield* DesktopState.DesktopState;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const context = yield* Effect.context();
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);

  let tray: Electron.Tray | undefined;
  const destroyTray = Ref.set(state.trayActive, false).pipe(
    Effect.andThen(
      Effect.sync(() => {
        tray?.destroy();
        tray = undefined;
      }),
    ),
  );
  yield* Effect.addFinalizer(() => destroyTray);

  const closeToTray = Effect.fn("desktop.tray.closeToTray")(
    function* (window: Electron.BrowserWindow) {
      const hide =
        busAddress === undefined || (yield* statusNotifierHostPresent(busAddress, "1 second"));
      // A quit that started during the check owns the window from here.
      if (window.isDestroyed() || (yield* Ref.get(state.quitting))) return;
      if (hide) return window.hide();
      yield* destroyTray;
      yield* electronApp.quit;
    },
    Effect.catchCause((cause) => logWarning("failed to handle the window close", { cause })),
  );

  // Electron needs the close cancelled synchronously while we recheck the host.
  yield* electronApp.on(
    "browser-window-created",
    (_event: unknown, window: Electron.BrowserWindow) => {
      window.on("close", (event) => {
        if (tray === undefined || tray.isDestroyed() || runSync(Ref.get(state.quitting))) return;
        const main = runSync(electronWindow.main);
        if (Option.isNone(main) || main.value !== window) return;
        event.preventDefault();
        return runPromise(closeToTray(window));
      });
    },
  );

  const open = () =>
    void runPromise(
      desktopWindow.activate.pipe(
        Effect.catchCause((cause) =>
          logWarning("failed to open the window from the tray", { cause }),
        ),
      ),
    );
  const quit = () => void runPromise(electronApp.quit);
  const refreshUsage = () =>
    void runPromise(
      desktopWindow
        .dispatchMenuAction(REFRESH_TRAY_USAGE_ACTION, { reveal: false })
        .pipe(
          Effect.catchCause((cause) =>
            logWarning("failed to refresh usage from the tray", { cause }),
          ),
        ),
    );
  const showTray = Effect.gen(function* () {
    if (busAddress !== undefined && !(yield* statusNotifierHostPresent(busAddress, "3 seconds"))) {
      return yield* logInfo("no system tray host found; closing the window quits");
    }
    if (yield* Ref.get(state.quitting)) return;
    let image = Electron.nativeImage.createFromPath(iconPath.value);
    // The Linux icon is the 1024px app icon; panels draw it at about 24px.
    if (environment.platform === "linux") image = image.resize({ width: 64, height: 64 });
    const created = new Electron.Tray(image);
    tray = created;
    created.setToolTip(environment.displayName);
    const setMenu = (usageLabels: readonly string[]) =>
      created.setContextMenu(
        Electron.Menu.buildFromTemplate([
          { label: `Open ${environment.displayName}`, click: open },
          { type: "separator" },
          ...usageLabels.map((label) => ({ label, enabled: false })),
          { label: m(msg("Refresh usage")), click: refreshUsage },
          { type: "separator" },
          { label: `Quit ${environment.displayName}`, click: quit },
        ]),
      );
    setMenu(trayUsageLabels(null, 0));
    created.on("click", open);
    yield* Ref.set(state.trayActive, true);
    yield* logInfo("tray icon shown; closing the window keeps the app running");
    yield* Stream.merge(SubscriptionRef.changes(state.trayUsage), Stream.tick("30 seconds")).pipe(
      Stream.mapEffect(() =>
        Effect.zipWith(
          SubscriptionRef.get(state.trayUsage),
          Clock.currentTimeMillis,
          trayUsageLabels,
        ),
      ),
      Stream.changesWith(
        (previous, next) =>
          previous.length === next.length &&
          previous.every((label, index) => label === next[index]),
      ),
      Stream.runForEach((labels) =>
        Effect.sync(() => {
          if (!created.isDestroyed()) setMenu(labels);
        }),
      ),
    );
  });
  // The host check can take a moment; startup does not wait for it.
  yield* Effect.forkScoped(
    showTray.pipe(
      Effect.catchCause((cause) =>
        destroyTray.pipe(
          Effect.andThen(
            logWarning("could not show the tray icon; closing the window quits", { cause }),
          ),
        ),
      ),
    ),
  );
});
