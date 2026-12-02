import { useAtomValue } from "@effect/atom-react";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  scopeThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  isProjectOverviewChild,
  projectOverviewChildNeedsYou,
} from "@t3tools/client-runtime/state/project-overview";
import { isIndefiniteSnooze } from "@t3tools/client-runtime/state/thread-settled";
import {
  hiddenThreadKeys,
  NO_HIDDEN_THREADS,
  threadFamilyRowsMissingFromShell,
} from "@t3tools/client-runtime/state/threads";
import { isDispatchEnabled, type EnvironmentId, type ScopedProjectRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { orchestrationEnvironment } from "~/state/orchestration";
import { environmentPresentations } from "~/state/presentation";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { environmentShell } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";

const delegatedQueryAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    if (!isDispatchEnabled(config) || config?.shellThreadFamilies !== true) return null;
    const { generation } = get(environmentShell.stateValueAtom(environmentId));
    return generation === 0
      ? null
      : orchestrationEnvironment.delegatedShellSnapshot({ environmentId, input: { generation } });
  }),
);

const removedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(environmentShell.stateValueAtom(environmentId)).removedAt).pipe(
    Atom.withLabel(`web-dispatch-project-overview-removed-at:${environmentId}`),
  ),
);

export const waitingProjectsAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  const nowMs = Date.now();
  const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  const projects = new Set<string>();
  let nextWakeAtMs: number | null = null;
  for (const thread of get(environmentThreadShells.quietThreadShellsAtom)) {
    if (!isDispatchEnabled(configs.get(thread.environmentId))) continue;
    if (!isProjectOverviewChild(thread)) continue;
    if (projectOverviewChildNeedsYou(thread, now)) {
      projects.add(scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)));
      continue;
    }
    if (
      thread.snoozedUntil !== null &&
      !isIndefiniteSnooze(thread.snoozedUntil) &&
      projectOverviewChildNeedsYou(thread, thread.snoozedUntil)
    ) {
      const wakeAtMs = Date.parse(thread.snoozedUntil);
      if (wakeAtMs > nowMs && (nextWakeAtMs === null || wakeAtMs < nextWakeAtMs)) {
        nextWakeAtMs = wakeAtMs;
      }
    }
  }
  if (nextWakeAtMs !== null) {
    get.addFinalizer(deadlineStore(nextWakeAtMs).subscribe(() => get.refreshSelf()));
  }
  const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
  return previous !== null &&
    previous.size === projects.size &&
    [...projects].every((key) => previous.has(key))
    ? previous
    : projects;
}).pipe(Atom.withLabel("web-dispatch-waiting-projects"));

export function useProjectOverviewThreads({ environmentId, projectId }: ScopedProjectRef) {
  const quietShells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const removedAt = useAtomValue(removedAtAtom(environmentId));
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
  const liveThreadRefs = useAtomValue(environmentThreadShells.threadRefsAtom);
  const hiddenTags = useAtomValue(serverEnvironment.hiddenThreadTagsAtom(environmentId));
  const activeQuery = useEnvironmentQuery(useAtomValue(delegatedQueryAtom(environmentId)));
  const archiveQuery = useEnvironmentQuery(
    orchestrationEnvironment.archivedShellSnapshot({ environmentId, input: {} }),
  );
  const activeShells = quietShells.filter(
    (thread) => thread.environmentId === environmentId && thread.projectId === projectId,
  );
  const families = [
    ...(activeQuery.data === null ? [] : [activeQuery.data]),
    ...(archiveQuery.data === null ? [] : [archiveQuery.data]),
  ];
  const extraRaw =
    families.length === 0
      ? []
      : threadFamilyRowsMissingFromShell({
          shellThreads: liveThreadRefs
            .filter((ref) => ref.environmentId === environmentId)
            .map((ref) => ({ id: ref.threadId })),
          families,
          removedAt,
        });
  const extraHiddenKeys =
    extraRaw.length === 0 || (!hidingAnywhere && hiddenKeys.size === 0)
      ? NO_HIDDEN_THREADS
      : hiddenThreadKeys(
          [
            {
              environmentId,
              threads: families.flatMap((family) => family.threads),
              hiddenTags,
            },
          ],
          hiddenKeys,
          hidingAnywhere ? new Set(liveThreadRefs.map(threadKey)) : NO_HIDDEN_THREADS,
          hidingAnywhere,
        );
  const threads: ReadonlyArray<EnvironmentThreadShell> = [
    ...activeShells.filter(isProjectOverviewChild),
    ...extraRaw
      .filter(
        (thread) =>
          thread.projectId === projectId &&
          isProjectOverviewChild(thread) &&
          !extraHiddenKeys.has(threadKey({ environmentId, threadId: thread.id })),
      )
      .map((thread) => scopeThreadShell(environmentId, thread)),
  ];
  return {
    threads,
    pending: activeQuery.isPending || archiveQuery.isPending,
    error: activeQuery.error ?? archiveQuery.error,
    refresh: () => {
      if (activeQuery.error) activeQuery.refresh();
      if (archiveQuery.error) archiveQuery.refresh();
    },
  };
}
