import { describe, expect, it } from "vite-plus/test";

import {
  findSidebarRowToken,
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  type SidebarRowToken,
} from "../threadRowLayout.ts";
import { folderCardSidebarRowLayout } from "./folderCardLayout.ts";

const ids = (tokens: ReadonlyArray<SidebarRowToken>) => tokens.map((token) => token.id);

describe("folderCardSidebarRowLayout", () => {
  it("adapts custom card layouts for boring sidebar folders without an empty top line", () => {
    const defaultAdapted = folderCardSidebarRowLayout(resolveSidebarRowLayout({}));
    expect(ids(defaultAdapted.top)).toEqual(["title", "time"]);
    expect(ids(defaultAdapted.middle)).toEqual([]);
    expect(ids(defaultAdapted.bottom)).toContain("agents");
    expect(ids(defaultAdapted.hidden)).toEqual(
      expect.arrayContaining(["projectIcon", "projectName"]),
    );

    const customOneLine = folderCardSidebarRowLayout(
      resolveSidebarRowLayout({
        top: ["agents", "title", "branch:compact", "time:compact"],
        middle: [],
        bottom: [],
        hidden: ["environment", "terminals", "subagents", "pullRequest", "issues"],
      }),
    );
    expect(ids(customOneLine.top)).toEqual(["agents", "title", "branch", "time"]);
    expect(ids(customOneLine.middle)).toEqual([]);
    expect(ids(customOneLine.bottom)).toEqual([]);
  });

  it("preserves compact time forms when adapting the mobile 1-row default layout", () => {
    const defaultMobile = resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT);
    const adapted = folderCardSidebarRowLayout(defaultMobile);
    expect(ids(adapted.top)).toEqual([
      "branch",
      "agents",
      "title",
      "subagents",
      "spacer",
      "issues",
      "pullRequest",
      "time",
    ]);
    expect(ids(adapted.middle)).toEqual([]);
    expect(ids(adapted.bottom)).toEqual([]);
    expect(adapted.keepLines).toEqual([]);
    expect(findSidebarRowToken(adapted, "time")?.token.form).toBe("compact");
  });
});
