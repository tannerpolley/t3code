import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isProjectOverviewChild,
  projectOverviewChildNeedsYou,
} from "@t3tools/client-runtime/state/project-overview";
import { threadFamilyRowsMissingFromShell } from "@t3tools/client-runtime/state/threads";
import { isDispatchEnabled, type EnvironmentId, type ScopedProjectRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { orchestrationEnvironment } from "~/state/orchestration";
import { environmentPresentations } from "~/state/presentation";
import { useEnvironmentQuery } from "~/state/query";
import { environmentShell } from "~/state/shell";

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

export const waitingProjectsAtom = Atom.make((get) => {
  const projects = new Set<string>();
  for (const [environmentId, config] of get(environmentPresentations.serverConfigsAtom)) {
    if (!isDispatchEnabled(config)) continue;
    const state = get(environmentShell.stateValueAtom(environmentId));
    const shellThreads = Option.getOrNull(state.snapshot)?.threads ?? [];
    const query = get(delegatedQueryAtom(environmentId));
    const extra = query === null ? null : AsyncResult.getOrElse(get(query), () => null);
    const missing =
      extra === null
        ? []
        : threadFamilyRowsMissingFromShell({
            shellThreads,
            families: [extra],
            removedAt: state.removedAt,
          });
    for (const thread of [...shellThreads, ...missing]) {
      if (
        isProjectOverviewChild(thread) &&
        projectOverviewChildNeedsYou(scopeThreadShell(environmentId, thread))
      ) {
        projects.add(scopedProjectKey(scopeProjectRef(environmentId, thread.projectId)));
      }
    }
  }
  const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
  return previous !== null &&
    previous.size === projects.size &&
    [...projects].every((key) => previous.has(key))
    ? previous
    : projects;
}).pipe(Atom.withLabel("web-dispatch-waiting-projects"));

export function useProjectOverviewThreads({ environmentId, projectId }: ScopedProjectRef) {
  const state = useAtomValue(environmentShell.stateValueAtom(environmentId));
  const activeQuery = useEnvironmentQuery(useAtomValue(delegatedQueryAtom(environmentId)));
  const archiveQuery = useEnvironmentQuery(
    orchestrationEnvironment.archivedShellSnapshot({ environmentId, input: {} }),
  );
  const shellThreads = Option.getOrNull(state.snapshot)?.threads ?? [];
  const active =
    activeQuery.data === null
      ? shellThreads
      : [
          ...shellThreads,
          ...threadFamilyRowsMissingFromShell({
            shellThreads,
            families: [activeQuery.data],
            removedAt: state.removedAt,
          }),
        ];
  const archive = archiveQuery.data;
  const threads = [
    ...active,
    ...(archive === null
      ? []
      : threadFamilyRowsMissingFromShell({
          shellThreads: active,
          families: [archive],
          removedAt: state.removedAt,
        })),
  ]
    .filter((thread) => thread.projectId === projectId && isProjectOverviewChild(thread))
    .map((thread) => scopeThreadShell(environmentId, thread));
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
