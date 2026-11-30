import type {
  EnvironmentId,
  ProjectId,
  SidebarLayout,
  SidebarLayoutMutation,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type { OlderSettledScope } from "../../state/olderSettledThreads.ts";
import type { createServerEnvironmentAtoms } from "../../state/server.ts";

export function createSidebarLayoutStates(server: ReturnType<typeof createServerEnvironmentAtoms>) {
  const state = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => ({
      environmentId,
      record: AsyncResult.getOrElse(
        get(server.sidebarLayout({ environmentId, input: {} })),
        () => null,
      ),
      writable: get(server.updateSidebarLayout.permissionAtom(environmentId)),
    })),
  );
  return Atom.family((key: string) =>
    Atom.make((get) =>
      key === "" ? [] : (key.split("\n") as EnvironmentId[]).map((id) => get(state(id))),
    ),
  );
}

interface SidebarProjectRef {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

interface SidebarProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title: string;
}

type VisibilityTarget = {
  readonly id: string;
  readonly label: string;
  readonly environmentId: EnvironmentId;
  readonly hidden: boolean;
} & (
  | { readonly kind: "project"; readonly projectId: ProjectId }
  | { readonly kind: "section"; readonly sectionId: string }
);

export function sidebarVisibility<Project extends SidebarProject>(
  layouts: ReadonlyMap<EnvironmentId, SidebarLayout>,
  projects: readonly Project[],
) {
  const hiddenProjects = new Map<EnvironmentId, Set<string>>();
  const hiddenSections = new Map<EnvironmentId, Set<string>>();
  const visibleTargets: VisibilityTarget[] = [];
  const hiddenItems: VisibilityTarget[] = [];

  for (const [environmentId, layout] of layouts) {
    const projectIds = new Set<string>(layout.hiddenProjectIds);
    const sectionIds = new Set<string>();
    const sections = new Map(layout.sidebarProjectSections.map((section) => [section.id, section]));
    for (const section of sections.values()) {
      const seen = new Set<string>();
      for (
        let ancestor: typeof section | undefined = section;
        ancestor && !seen.has(ancestor.id);
      ) {
        if (ancestor.hidden) {
          sectionIds.add(section.id);
          for (const id of section.projectKeys) projectIds.add(id);
          break;
        }
        seen.add(ancestor.id);
        ancestor = ancestor.parentId ? sections.get(ancestor.parentId) : undefined;
      }
      const hidden = section.hidden === true;
      const list = hidden ? hiddenItems : sectionIds.has(section.id) ? null : visibleTargets;
      list?.push({
        id: JSON.stringify(["section", environmentId, section.id]),
        kind: "section",
        environmentId,
        sectionId: section.id,
        label: section.name,
        hidden,
      });
    }
    if (projectIds.size > 0) hiddenProjects.set(environmentId, projectIds);
    if (sectionIds.size > 0) hiddenSections.set(environmentId, sectionIds);
  }
  for (const { id: projectId, environmentId, title: label } of projects) {
    const layout = layouts.get(environmentId);
    if (!layout) continue;
    const hidden = layout.hiddenProjectIds?.includes(projectId) === true;
    const list = hidden
      ? hiddenItems
      : hiddenProjects.get(environmentId)?.has(projectId)
        ? null
        : visibleTargets;
    list?.push({
      id: JSON.stringify(["project", environmentId, projectId]),
      kind: "project",
      environmentId,
      projectId,
      label,
      hidden,
    });
  }

  const isProjectHidden = ({ environmentId, projectId }: SidebarProjectRef) =>
    hiddenProjects.get(environmentId)?.has(projectId) === true;

  return {
    isProjectHidden,
    isSectionHidden: (environmentId: EnvironmentId, sectionId: string) =>
      hiddenSections.get(environmentId)?.has(sectionId) === true,
    visibleTargets,
    hiddenItems,
    visibleProjects:
      hiddenProjects.size === 0
        ? projects
        : projects.filter(
            ({ environmentId, id }) => !isProjectHidden({ environmentId, projectId: id }),
          ),
    visibleSettledScopes: (scopes: readonly OlderSettledScope[]) =>
      scopes.flatMap((scope) => {
        const hidden = hiddenProjects.get(scope.environmentId);
        if (!hidden) return [scope];
        const projectIds = (
          scope.projectIds ??
          projects
            .filter((project) => project.environmentId === scope.environmentId)
            .map((project) => project.id)
        ).filter((id) => !hidden.has(id));
        return projectIds.length > 0 ? [{ ...scope, projectIds }] : [];
      }),
  };
}

export function sidebarVisibilityMutation(target: VisibilityTarget): SidebarLayoutMutation {
  return target.kind === "project"
    ? { type: "hideProjects", projectIds: [target.projectId], hidden: !target.hidden }
    : { type: "hideSection", sectionId: target.sectionId, hidden: !target.hidden };
}

export function keepSidebarThreadVisible(
  thread: {
    readonly hasPendingApprovals: boolean;
    readonly hasPendingUserInput: boolean;
    readonly pendingSubagentRequest?: string | null;
  },
  selected: boolean,
): boolean {
  return (
    selected ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest === "approval" ||
    thread.pendingSubagentRequest === "user_input"
  );
}
