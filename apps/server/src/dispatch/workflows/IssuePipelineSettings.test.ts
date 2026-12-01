import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ISSUE_PIPELINE_POLL } from "../../../../../workflows/dispatch/lib/issue-pipeline.ts";
import { watchIssuePipelineSettings } from "./IssuePipelineSettings.ts";

it.effect("wakes a pipeline poll on a workflow edit without a GitHub refresh", () =>
  Effect.gen(function* () {
    const initial = DEFAULT_SERVER_SETTINGS;
    const unrelated = { ...initial, coordinatorReadyPickup: true };
    const mapped = {
      ...unrelated,
      dispatchProjectWorkflows: {
        [ProjectId.make("project")]: {
          "github.com/board": { fieldId: "status", roles: { ready: "todo" }, limits: {} },
        },
      },
    };
    const woken: string[] = [];
    yield* watchIssuePipelineSettings(
      {
        getSettings: Effect.succeed(initial),
        subscribeChanges: Effect.succeed(Stream.make(unrelated, mapped, mapped)),
      },
      (workflow) => Effect.sync(() => void woken.push(workflow)),
    );
    assert.deepEqual(woken, [ISSUE_PIPELINE_POLL]);
  }),
);
