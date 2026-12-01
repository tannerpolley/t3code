import { LoaderCircleIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";

export function SidebarWorkingSpinner({ className }: { className: string }) {
  return (
    <LoaderCircleIcon
      aria-hidden
      ref={observeVisibleAnimation}
      className={cn(
        "motion-safe:visible-animate-spin shrink-0 [--animate-spin:spin_1s_steps(8)_infinite]",
        className,
      )}
    />
  );
}

export function SidebarRunningCount(props: {
  count: number;
  kind: "agent" | "task";
  label?: string;
  className?: string;
}) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1 tabular-nums", props.className)}>
      {props.label && <span className="sr-only">{props.label}</span>}
      {props.count > 0 && (
        <SidebarWorkingSpinner
          className={cn(
            "size-3.5",
            props.kind === "agent" ? "text-info-foreground" : "text-sidebar-muted-foreground",
          )}
        />
      )}
      <span aria-hidden>{props.count}</span>
    </span>
  );
}
