import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

import { ISSUE_PIPELINE_POLL } from "../../../../../workflows/dispatch/lib/issue-pipeline.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import type { WorkflowDefinition } from "../../workflows/workflow.ts";

export function hasIssuePipelinePoll(definitions: readonly WorkflowDefinition[]) {
  return definitions.some(
    (definition) =>
      definition.name === ISSUE_PIPELINE_POLL &&
      definition.triggers.some(({ kind }) => kind === "schedule"),
  );
}

export const watchIssuePipelineSettings = Effect.fn("Dispatch.watchIssuePipelineSettings")(
  function* (
    settings: Pick<
      ServerSettings.ServerSettingsService["Service"],
      "subscribeChanges" | "getSettings"
    >,
    wake: (workflow: string, scheduledAt: string) => Effect.Effect<void>,
  ) {
    const changes = yield* settings.subscribeChanges;
    const current = yield* settings.getSettings;
    yield* Stream.concat(Stream.make(current), changes).pipe(
      Stream.map(({ dispatchProjectWorkflows, dispatchEnabled }) =>
        dispatchEnabled ? dispatchProjectWorkflows : null,
      ),
      Stream.changesWith(Equal.equals),
      Stream.drop(1),
      Stream.filter((workflows) => workflows !== null),
      Stream.runForEach(() =>
        DateTime.now.pipe(
          Effect.flatMap((now) => wake(ISSUE_PIPELINE_POLL, DateTime.formatIso(now))),
        ),
      ),
    );
  },
);
