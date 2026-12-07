import {
  indexSidebarChildren,
  sidebarOrphanAgents,
  type SidebarFamilyBranch,
} from "@t3tools/client-runtime/dispatch/sidebar-families";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon, SquareIcon } from "lucide-react";
import { Fragment, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

export function useSidebarLineage(
  enabled: boolean,
  threads: readonly EnvironmentThreadShell[],
  routeKey: string | null,
  upstreamRouteKey: string | null,
) {
  const [expansion, setExpansion] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const index = enabled ? indexSidebarChildren(threads) : null;
  const orphans = index === null ? null : sidebarOrphanAgents(threads, index.parentByChild);
  const orphanKeys =
    orphans === null
      ? undefined
      : new Set(
          orphans.map((thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
        );

  let routeRootKey = upstreamRouteKey;
  let routeRowKey = upstreamRouteKey;
  if (routeKey !== null && (index?.parentByChild.has(routeKey) || orphanKeys?.has(routeKey))) {
    routeRootKey = routeKey;
    routeRowKey = routeKey;
    for (
      let parent = index?.parentByChild.get(routeKey);
      parent !== undefined;
      parent = index?.parentByChild.get(parent)
    ) {
      routeRootKey = parent;
      if (expansion.get(parent) === false) routeRowKey = parent;
    }
  }

  const setExpanded = useStableCallback((key: string, expanded: boolean) =>
    setExpansion((current) => new Map(current).set(key, expanded)),
  );
  return {
    childrenByParent: index?.childrenByParent,
    orphanKeys,
    expansion,
    routeRootKey,
    routeRowKey,
    setExpanded,
  };
}

const BRANCH_WIDTH = 12;
export function sidebarLineageInset(branches: readonly SidebarFamilyBranch[] | undefined) {
  return branches?.length ? branches.length * BRANCH_WIDTH : undefined;
}

export function SidebarLineageBranches({ branches }: { branches: readonly SidebarFamilyBranch[] }) {
  return branches.map(({ continues, parentKey }, index) => {
    const deepest = index === branches.length - 1;
    const insetInlineStart = index * BRANCH_WIDTH + 3;
    return (
      <Fragment key={parentKey}>
        {continues || deepest ? (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute -top-px border-s border-sidebar-border",
              continues ? "-bottom-px" : "bottom-1/2",
            )}
            style={{ insetInlineStart }}
          />
        ) : null}
        {deepest ? (
          <span
            aria-hidden
            className="pointer-events-none absolute top-1/2 w-2 border-t border-sidebar-border"
            style={{ insetInlineStart }}
          />
        ) : null}
      </Fragment>
    );
  });
}

export function SidebarLineageToggle(props: {
  childCount: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      aria-label={props.expanded ? gt`Collapse child threads` : gt`Expand child threads`}
      aria-expanded={props.expanded}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        props.onToggle();
      }}
      className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-0.5 rounded-md bg-sidebar-border/50 px-1 text-2xs text-secondary-label tabular-nums hover:bg-sidebar-border hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {props.childCount}
      <ChevronRightIcon
        aria-hidden
        className={cn("size-3 rtl:rotate-180", props.expanded && "rotate-90 rtl:rotate-90")}
      />
    </button>
  );
}

export function SidebarLineageAgentPills(props: {
  delegated: boolean;
  status: { label: string; className: string } | null;
}) {
  const gt = useGT();
  return (
    <span className="flex shrink-0 items-center gap-1 text-2xs">
      <span className="rounded-full bg-sidebar-border/50 px-1.5 text-secondary-label">
        {props.delegated ? gt`Delegated` : gt`Subagent`}
      </span>
      <span
        className={cn(
          "rounded-full bg-sidebar-border/50 px-1.5",
          props.status?.className ?? "text-secondary-label",
        )}
      >
        {props.status?.label ?? gt({ context: "thread status" })`Idle`}
      </span>
    </span>
  );
}

export function SidebarLineageStop({ thread }: { thread: ScopedThreadRef }) {
  const gt = useGT();
  const interrupt = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const [pending, setPending] = useState(false);
  return (
    <button
      type="button"
      aria-label={gt`Stop child thread`}
      disabled={pending}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={async (event) => {
        event.stopPropagation();
        setPending(true);
        try {
          await interrupt({
            environmentId: thread.environmentId,
            input: { threadId: thread.threadId },
          });
        } finally {
          setPending(false);
        }
      }}
      className="rounded-md p-1 text-secondary-label hover:bg-sidebar-border hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(any-hover:hover)]:pointer-events-none [@media(any-hover:hover)]:opacity-0 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
    >
      <SquareIcon aria-hidden className="size-3 fill-current" />
    </button>
  );
}
