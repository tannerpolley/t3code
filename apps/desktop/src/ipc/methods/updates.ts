import {
  DesktopChannelSwitchResultSchema,
  DesktopUpdateActionResultSchema,
  DesktopUpdateChannelSchema,
  DesktopUpdateCheckResultSchema,
  DesktopUpdateStateSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopUpdates from "../../updates/DesktopUpdates.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getUpdateState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.updates.getState")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.getState;
  }),
});

export const setUpdateChannel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_SET_CHANNEL_CHANNEL,
  payload: Schema.Struct({
    channel: DesktopUpdateChannelSchema,
    minimumVersion: Schema.optional(Schema.String),
  }),
  result: DesktopUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.updates.setChannel")(function* ({ channel, minimumVersion }) {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.setChannel(channel, { minimumVersion });
  }),
});

export const downloadUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_DOWNLOAD_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateActionResultSchema,
  handler: Effect.fn("desktop.ipc.updates.download")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.download;
  }),
});

export const installUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_INSTALL_CHANNEL,
  /** A version installs only that downloaded build, never one that replaced it. */
  payload: Schema.UndefinedOr(Schema.String),
  result: DesktopUpdateActionResultSchema,
  handler: Effect.fn("desktop.ipc.updates.install")(function* (expectedVersion) {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    if (expectedVersion === undefined) return yield* updates.install;
    const { accepted, completed, state } = yield* updates.installPrepared(expectedVersion);
    return { accepted, completed, state };
  }),
});

export const drainAndInstallUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_DRAIN_AND_INSTALL_CHANNEL,
  payload: Schema.UndefinedOr(Schema.String),
  result: DesktopUpdateActionResultSchema,
  handler: Effect.fn("desktop.ipc.updates.drainAndInstall")(function* (expectedVersion) {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.drainAndInstall(expectedVersion);
  }),
});

export const cancelUpdateDrain = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_CANCEL_DRAIN_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.updates.cancelDrain")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.cancelDrain;
  }),
});

export const checkForUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_CHECK_CHANNEL,
  payload: Schema.Void,
  result: DesktopUpdateCheckResultSchema,
  handler: Effect.fn("desktop.ipc.updates.check")(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    return yield* updates.check("web-ui");
  }),
});

export const switchToUpstreamChannel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UPDATE_SWITCH_TO_UPSTREAM_CHANNEL,
  payload: Schema.Void,
  result: DesktopChannelSwitchResultSchema,
  handler: Effect.fn("desktop.ipc.updates.switchToUpstreamChannel")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "linux") {
      return { ok: false, message: "Channel switching is only supported on Linux." };
    }
    const launcher = Option.getOrUndefined(environment.desktopLauncherPath);
    if (!launcher) {
      return { ok: false, message: "Desktop launcher path is not configured." };
    }
    const switcherPath = environment.path.join(environment.path.dirname(launcher), "t3-channel");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(switcherPath, ["upstream"], {
            stdin: "ignore",
            extendEnv: true,
            forceKillAfter: "2 seconds",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        const message = (exitCode === 0 ? stdout : stderr || stdout).trim();
        return {
          ok: exitCode === 0,
          message:
            message ||
            (exitCode === 0
              ? "Switched to vanilla upstream. Quit and reopen T3 Code to apply."
              : `Channel switch failed (exit ${exitCode}).`),
        };
      }),
    ).pipe(
      Effect.timeout("30 seconds"),
      Effect.catch((cause) =>
        Effect.succeed({
          ok: false,
          message:
            cause instanceof Error ? cause.message : "Could not run the channel switcher script.",
        }),
      ),
    );
  }),
});
