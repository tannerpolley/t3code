import type { SidebarProjectSection } from "@t3tools/contracts";
import {
  getAddProjectInitialQuery,
  getCloneDestinationPath,
} from "@t3tools/client-runtime/operations/projects";

export function isProjectFolderName(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && !/[/\\\0]/.test(name);
}

export function sectionProjectFolder(
  baseDirectory: string | undefined,
  section: SidebarProjectSection,
  sections: readonly SidebarProjectSection[],
): string | null {
  const names: string[] = [];
  const visited = new Set<string>();
  for (
    let current: SidebarProjectSection | undefined = section;
    current;
    current = sections.find(({ id }) => id === current?.parentId)
  ) {
    if (visited.has(current.id) || !isProjectFolderName(current.name)) return null;
    visited.add(current.id);
    names.unshift(current.name);
  }
  return getCloneDestinationPath(getAddProjectInitialQuery(baseDirectory), names.join("/"));
}
