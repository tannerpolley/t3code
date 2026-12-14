import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RoleModelsContext from "../src/fork/RoleModelsContext.ts";
import * as ThreadOrientation from "../src/fork/ThreadOrientation.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const orientation = { key: "t3_thread_orientation", text: "orientation" };
const roleModels = { key: "t3_role_models", text: "role models" };

// Fixed entries isolate RunExecutionService's merge; the services have their own tests.
const layerForkContext = Layer.mergeAll(
  Layer.succeed(
    ThreadOrientation.ThreadOrientation,
    ThreadOrientation.ThreadOrientation.of({
      forThread: Effect.fn("ThreadOrientation.forThread")(function () {
        return Effect.succeed([orientation]);
      }),
    }),
  ),
  Layer.succeed(
    RoleModelsContext.RoleModelsContext,
    RoleModelsContext.RoleModelsContext.of({
      forTurn: Effect.fn("RoleModelsContext.forTurn")(function () {
        return Effect.succeed([roleModels]);
      }),
      forSteer: Effect.fn("RoleModelsContext.forSteer")(function () {
        return Effect.succeed([]);
      }),
    }),
  ),
);

describe("Regressions: fork turn appContext", () => {
  const story = Story.make({ name: "fork-app-context" });

  it.effect(
    "sends orientation, MCP app notes and role models until the native thread has turns",
    () => {
      const t1 = Thread.ref("fork-app-context");
      const note = { key: /^mcp_app_/, text: "app note" };
      return story(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        Story.call(Provider.startTurn, { threadId: t1, appContext: [orientation, roleModels] }),
        // The prompt never reaches the native thread, so the next run orients it again.
        Story.fail(Provider.startTurn, Provider.startError("provider rejected the prompt")),
        Story.runs(t1, ["failed"]),
        Story.appModelContext(t1, note.text),

        Story.when(Thread.send(t1, "second")),
        Story.call(Provider.startTurn, {
          threadId: t1,
          text: /second$/,
          appContext: [orientation, note, roleModels],
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "third")),
        Story.call(Provider.startTurn, {
          threadId: t1,
          text: /third$/,
          appContext: [note, roleModels],
        }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "completed"]),
      ).pipe(Effect.provide(layerForkContext));
    },
  );
});
