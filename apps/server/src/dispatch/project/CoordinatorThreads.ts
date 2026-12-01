import {
  isDelegatedAppThread,
  isDispatchEnabled,
  isListedThreadLineage,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";

export const isCoordinatorReadyPickupEnabled = (settings: ServerSettings, projectId: ProjectId) =>
  isDispatchEnabled({ settings }) &&
  resolveProjectSettings(settings, projectId).settings.coordinatorReadyPickup;

export const coordinatorTag = "Coordinator";

export const findCoordinator = Effect.fn("CoordinatorThreads.findCoordinator")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "getShellSnapshot">,
  projectId: ProjectId,
) {
  const { threads: candidates } = yield* threads.getShellSnapshot({
    location: "active",
    projectId,
  });
  return candidates
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        thread.successorThreadId === undefined &&
        isListedThreadLineage(thread.lineage) &&
        !isDelegatedAppThread(thread) &&
        thread.tags?.includes(coordinatorTag),
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
        left.id.localeCompare(right.id),
    )[0];
});
