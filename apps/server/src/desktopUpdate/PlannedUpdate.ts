import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { pendingUpdateHandoffExists } from "../cloud/updateHandoff.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopUpdateMarker from "./DesktopUpdateMarker.ts";

/**
 * Whether an app or boot-service update is replacing this server process. The markers outlive the
 * old process, so the new one reads the same answer even when the old one was killed mid-shutdown.
 */
export class PlannedUpdate extends Context.Reference<{
  readonly inProgress: Effect.Effect<boolean>;
}>("t3/desktopUpdate/PlannedUpdate", {
  defaultValue: () => ({ inProgress: Effect.succeed(false) }),
}) {}

export const layer = Layer.effect(
  PlannedUpdate,
  Effect.gen(function* () {
    const marker = yield* DesktopUpdateMarker.DesktopUpdateMarker;
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const markerFile = path.join(config.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE);
    const handoff = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    return {
      inProgress: marker.remainingWait(markerFile).pipe(
        Effect.flatMap((wait) =>
          Option.isSome(wait)
            ? Effect.succeed(true)
            : pendingUpdateHandoffExists.pipe(
                Effect.provideService(ServerConfig.ServerConfig, config),
                Effect.provide(handoff),
              ),
        ),
        Effect.withSpan("PlannedUpdate.inProgress"),
      ),
    };
  }),
).pipe(Layer.provide(DesktopUpdateMarker.layer));
