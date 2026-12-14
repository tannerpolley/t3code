import type { ComponentType, ReactNode } from "react";
import { findSidebarRowToken, type SidebarRowLayout } from "~/components/sidebar/sidebarRowLayout";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export interface CompactStatusPresentation<IconName extends string = string> {
  readonly label: string;
  readonly icon: IconName;
  readonly className: string;
}

export function renderCompactStatusIcon<IconName extends string>(
  layout: SidebarRowLayout,
  topStatus: CompactStatusPresentation<IconName> | null,
  variant: string,
  Icon: ComponentType<{ icon: IconName; className: string }>,
): ReactNode {
  if (!topStatus || findSidebarRowToken(layout, "time")?.token.form !== "compact") return null;
  return (
    <SharedTooltipTrigger
      label={topStatus.label}
      render={<span role="img" aria-label={topStatus.label} className={topStatus.className} />}
    >
      <Icon icon={topStatus.icon} className={variant === "card" ? "size-4" : "size-3"} />
    </SharedTooltipTrigger>
  );
}
