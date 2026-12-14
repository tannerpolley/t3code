import { sidebarFamilyRows } from "@t3tools/client-runtime/dispatch/sidebar-families";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { useSidebarLineage } from "~/dispatch/components/SidebarLineage";
import { useClientSettings } from "~/hooks/useSettings";

export function useSidebarLineageController(
  threads: readonly EnvironmentThreadShell[],
  routeKey: string | null,
  upstreamRouteKey: string | null,
) {
  const enabled = useClientSettings((settings) => settings.forkVisualsEnabled);
  const autoExpandLiveChildren = useClientSettings((settings) => settings.sidebarLineageAutoExpand);
  const lineage = useSidebarLineage(enabled, threads, routeKey, upstreamRouteKey);
  return {
    ...lineage,
    enabled,
    autoExpandLiveChildren,
  };
}

export type SidebarLineageController = ReturnType<typeof useSidebarLineageController>;

export function expandSidebarFamilies(
  lineage: SidebarLineageController,
  orderedRoots: readonly EnvironmentThreadShell[],
) {
  const families = lineage.childrenByParent
    ? sidebarFamilyRows(
        orderedRoots,
        lineage.childrenByParent,
        lineage.expansion,
        lineage.routeRowKey,
        lineage.autoExpandLiveChildren,
      )
    : undefined;
  const orderedThreads = families
    ? orderedRoots.flatMap(
        (root) =>
          families
            .get(scopedThreadKey(scopeThreadRef(root.environmentId, root.id)))
            ?.map((row) => row.thread) ?? [root],
      )
    : orderedRoots;
  return { families, orderedThreads };
}

export function resolveSidebarRowVariant(input: {
  isChild: boolean;
  hasOutline: boolean;
  useFolderCard: boolean;
  hasFolderRow: boolean;
  folderRowsMultiline: boolean;
  isCard: boolean;
}) {
  if (input.isChild) return "folder" as const;
  if (input.hasOutline) return "outline" as const;
  if (input.useFolderCard) return "card" as const;
  if (input.hasFolderRow)
    return input.folderRowsMultiline ? ("folder-multiline" as const) : ("folder" as const);
  return input.isCard ? ("card" as const) : ("slim" as const);
}
