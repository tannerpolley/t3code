import {
  indexSidebarChildren,
  sidebarOrphanAgents,
  type SidebarFamilyBranch,
} from "@t3tools/client-runtime/dispatch/sidebar-families";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { BotIcon, ChevronRightIcon, SquareIcon } from "lucide-react";
import { Fragment, useState, type CSSProperties, type ReactNode } from "react";
import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import type { ProviderInstanceEntry } from "~/providerInstances";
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
  const orphans =
    index === null
      ? null
      : sidebarOrphanAgents(threads, index.parentByChild, index.childrenByParent);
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

// Each depth steps by 1rem (the w-4 outer caret width); a child's li padding adds
// 0.5rem past its parent's caret center so its own outer caret sits before the pill.
const BRANCH_WIDTH_REM = 1;
const CARET_HALF_REM = 0.5;
const CHILD_BASE_INSET_REM = 1.5;

export function sidebarLineageInset(branches: readonly SidebarFamilyBranch[] | undefined) {
  return branches && branches.length > 0
    ? `${CHILD_BASE_INSET_REM + (branches.length - 1) * BRANCH_WIDTH_REM}rem`
    : undefined;
}

export function sidebarLineageCaretInset(branches: readonly SidebarFamilyBranch[] | undefined) {
  return branches && branches.length > 0
    ? `${(branches.length - 1) * BRANCH_WIDTH_REM + CARET_HALF_REM}rem`
    : undefined;
}

export function SidebarLineageBranches({
  branches,
  hasCaret,
}: {
  branches: readonly SidebarFamilyBranch[];
  hasCaret: boolean;
}) {
  return (
    // One opacity group: rails and elbows share pixels, and two translucent lines add up there.
    <span
      aria-hidden
      className="pointer-events-none absolute inset-0 text-sidebar-foreground opacity-20"
    >
      {branches.map(({ continues, parentKey }, index) => {
        const insetInlineStart = `${index * BRANCH_WIDTH_REM}rem`;
        return (
          <Fragment key={parentKey}>
            {continues ? (
              <span
                className="absolute -top-px -bottom-px w-px bg-current"
                style={{ insetInlineStart }}
              />
            ) : null}
            {index === branches.length - 1 ? (
              // Meets the middle of the h-7 child row at any interface font size; stops before
              // a nested caret when present, otherwise reaches flush to the child row pill.
              <span
                className={cn(
                  "absolute -top-px h-[calc(--spacing(3.5)+1px)] rounded-es border-s border-b border-current",
                  hasCaret ? "w-2" : "w-6",
                )}
                style={{ insetInlineStart }}
              />
            ) : null}
          </Fragment>
        );
      })}
    </span>
  );
}

export function SidebarLineageCaret(props: {
  expanded: boolean;
  onToggle: () => void;
  className: string;
  style?: CSSProperties | undefined;
  actionFor?: string | undefined;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      data-sidebar-action-for={props.actionFor}
      aria-label={props.expanded ? gt`Collapse child threads` : gt`Expand child threads`}
      aria-expanded={props.expanded}
      style={props.style}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        props.onToggle();
      }}
      className={cn(
        "inline-flex cursor-pointer items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        props.className,
      )}
    >
      <ChevronRightIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 rtl:rotate-180",
          props.expanded && "rotate-90 rtl:rotate-90",
        )}
      />
    </button>
  );
}

export function SidebarLineageAgentIcon(props: {
  provider: Pick<
    ProviderInstanceEntry,
    "driverKind" | "displayName" | "accentColor" | "acpRegistryAgentId" | "acpRegistryIconUrl"
  > | null;
  status: { label: string; className: string } | null;
  hasInstanceBadge: boolean;
}) {
  const gt = useGT();
  return (
    <span className="relative inline-flex size-3.5 shrink-0 items-center justify-center">
      {props.provider ? (
        <ProviderInstanceIcon
          driverKind={props.provider.driverKind}
          displayName={props.provider.displayName}
          accentColor={props.provider.accentColor}
          acpRegistryAgentId={props.provider.acpRegistryAgentId}
          acpRegistryIconUrl={props.provider.acpRegistryIconUrl}
          showBadge={props.hasInstanceBadge}
          size="compact"
          iconClassName="text-muted-foreground"
          className="z-auto"
        />
      ) : (
        <BotIcon aria-hidden className="size-3.5 text-muted-foreground" />
      )}
      <span
        role="img"
        aria-label={props.status?.label ?? gt({ context: "thread status" })`Idle`}
        className={cn(
          "absolute -right-0.5 size-1.5 rounded-full border border-card bg-current",
          props.hasInstanceBadge ? "-top-0.5" : "-bottom-0.5",
          props.status?.className ?? "text-muted-foreground/45",
        )}
      />
    </span>
  );
}

export function SidebarLineageTime(props: {
  time: ReactNode;
  interruptibleThread: ScopedThreadRef | null;
}) {
  return (
    <span className="relative ml-auto inline-flex min-w-5 shrink-0 items-center justify-end text-xs tabular-nums text-secondary-label">
      <span
        className={
          props.interruptibleThread
            ? "group-any-hover/sidebar-row:invisible [@media(any-hover:hover)]:group-focus-within/sidebar-row:invisible"
            : undefined
        }
      >
        {props.time}
      </span>
      {props.interruptibleThread ? <SidebarLineageStop thread={props.interruptibleThread} /> : null}
    </span>
  );
}

function SidebarLineageStop({ thread }: { thread: ScopedThreadRef }) {
  const gt = useGT();
  const interrupt = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const [pending, setPending] = useState(false);
  return (
    <button
      type="button"
      aria-label={gt`Stop child thread`}
      disabled={pending}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        setPending(true);
        void interrupt({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        }).finally(() => setPending(false));
      }}
      className="rounded-md p-1 text-secondary-label hover:bg-sidebar-border hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(any-hover:hover)]:absolute [@media(any-hover:hover)]:end-0 [@media(any-hover:hover)]:pointer-events-none [@media(any-hover:hover)]:opacity-0 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100 group-focus-within/sidebar-row:pointer-events-auto group-focus-within/sidebar-row:opacity-100"
    >
      <SquareIcon aria-hidden className="size-3 fill-current" />
    </button>
  );
}
