import { msg } from "gt-react";

import type { SettingsSearchItem } from "../../components/settings/settingsSearch";

/** Fork settings search entries, grouped by the spot each group takes in the upstream list. */
export const FORK_SETTINGS_SEARCH_ITEMS = {
  appearance: [
    {
      id: "right-panel-default-tabs",
      title: msg("Default side panel tabs"),
      to: "/settings/appearance",
      searchTerms: [msg("right panel side panel default tabs files changes diff issues project")],
    },
    {
      id: "fork-visuals",
      title: msg("Fork visuals"),
      to: "/settings/appearance",
      searchTerms: [msg("child agents lineage question popup inline math upstream stock")],
    },
    {
      id: "sidebar-lineage-auto-expand",
      title: msg("Auto-expand child agents in sidebar"),
      to: "/settings/appearance",
      // Shown inside the fork visuals row only while it is on, so search lands on the parent.
      targetId: "fork-visuals",
      searchTerms: [msg("lineage child agents subagents auto-expand sidebar tree collapse")],
    },
  ],
  labs: [
    {
      id: "boring-sidebar-custom-row-layout",
      title: msg("Use custom thread row layout"),
      to: "/settings/labs",
      targetId: "boring-sidebar",
      searchTerms: [msg("beta boring sidebar folder rows custom layout card appearance editor")],
    },
    {
      id: "boring-sidebar-sections",
      title: msg("Project sections"),
      to: "/settings/labs",
      // Nested like the row above.
      targetId: "boring-sidebar",
      searchTerms: [msg("beta boring sidebar group folders projects sections")],
    },
    {
      id: "boring-sidebar-dynamic-folder-icons",
      title: msg("Dynamic folder icons"),
      to: "/settings/labs",
      targetId: "boring-sidebar",
      searchTerms: [msg("beta boring sidebar project folder open closed icon")],
    },
  ],
  general: [
    {
      id: "mobile-notify-desktop-idle",
      title: msg("Phone alerts when away"),
      to: "/settings/general",
      searchTerms: [msg("notification mobile push phone desktop idle away computer")],
    },
  ],
  providers: [
    {
      id: "auto-use-expiring-reset-credits",
      title: msg("Automatically use expiring reset credits"),
      to: "/settings/providers",
      providerSettingsOnly: true,
    },
  ],
} as const satisfies Record<string, ReadonlyArray<SettingsSearchItem>>;
