import {
  withoutSidebarRowItem,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "../threadRowLayout.ts";

/** Adapts the card layout for a Boring sidebar folder: omits project icon/name and avoids an empty top line. */
export function folderCardSidebarRowLayout(layout: SidebarRowLayout): SidebarRowLayout {
  const clean = withoutSidebarRowItem(withoutSidebarRowItem(layout, "projectIcon"), "projectName");
  const trimSpacers = (tokens: ReadonlyArray<SidebarRowToken>) => {
    const out: SidebarRowToken[] = [];
    for (const token of tokens) {
      if (token.id === "spacer" && (out.length === 0 || out.at(-1)?.id === "spacer")) continue;
      out.push(token);
    }
    if (out.at(-1)?.id === "spacer") out.pop();
    return out;
  };
  const top = trimSpacers(clean.top);
  const middle = trimSpacers(clean.middle);
  const bottom = trimSpacers(clean.bottom);
  if (top.some((token) => token.id !== "time" && token.id !== "spacer")) {
    return { ...clean, top, middle, bottom };
  }
  const slotTime = top.find((token) => token.id === "time");
  if (middle.length > 0) {
    return {
      ...clean,
      top: slotTime ? [...middle, slotTime] : middle,
      middle: [],
      bottom,
      keepLines: clean.keepLines.filter((line) => line !== "middle"),
    };
  }
  if (bottom.length > 0) {
    return {
      ...clean,
      top: slotTime ? [...bottom, slotTime] : bottom,
      middle: [],
      bottom: [],
      keepLines: [],
    };
  }
  return { ...clean, top, middle, bottom };
}
