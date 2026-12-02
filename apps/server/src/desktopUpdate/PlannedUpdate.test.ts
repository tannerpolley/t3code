import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as DesktopUpdateMarker from "./DesktopUpdateMarker.ts";
import * as PlannedUpdate from "./PlannedUpdate.ts";

it.effect("reports an update only while its marker is present and unexpired", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { inProgress } = yield* PlannedUpdate.PlannedUpdate;
    const markerFile = path.join(config.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE);
    yield* fileSystem.makeDirectory(path.dirname(markerFile), { recursive: true });
    assert.isFalse(yield* inProgress);

    yield* DesktopUpdateMarker.publish(markerFile);
    assert.isTrue(yield* inProgress);
    yield* TestClock.adjust("1 minute");
    assert.isFalse(yield* inProgress);

    yield* DesktopUpdateMarker.publish(markerFile);
    yield* fileSystem.remove(markerFile);
    assert.isFalse(yield* inProgress);
  }).pipe(
    Effect.provide(
      PlannedUpdate.layer.pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "planned-update-test-" }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
