import { describe, expect, it } from "vite-plus/test";

import {
  findSidebarRowToken,
  folderCardSidebarRowLayout,
  insertSidebarRowSpacer,
  MOBILE_DEFAULT_STORED_LAYOUT,
  moveSidebarRowToken,
  resolveSidebarRowLayout,
  setSidebarRowLineKept,
  setSidebarRowTokenForm,
  SIDEBAR_ROW_ITEMS,
  storedSidebarRowLayout,
  withoutSidebarRowItem,
  type SidebarRowLayout,
} from "./threadRowLayout.ts";

const ids = (tokens: ReadonlyArray<{ id: string }> | null) => tokens?.map((token) => token.id);
const LINES = ["top", "middle", "bottom", "hidden"] as const;
const VISIBLE_LINES = ["top", "middle", "bottom"] as const;

describe("stored thread row layouts", () => {
  it.each([
    {
      name: "unknown ids, junk, and bad forms",
      stored: { top: ["", ":", "bogus", "branch:bogus"] },
    },
  ])("tolerates $name and fills in what it never mentions", ({ stored }) => {
    const layout = resolveSidebarRowLayout(stored);
    const placed = LINES.flatMap((line) => layout[line]).filter((token) => token.id !== "spacer");
    expect(placed.map((token) => token.id).toSorted()).toEqual(
      SIDEBAR_ROW_ITEMS.map((item) => item.id)
        .filter((id) => id !== "spacer")
        .toSorted(),
    );
    expect(layout.hidden.map((token) => token.id)).not.toContain("title");
    expect(layout.keepLines).toEqual([]);
    expect(resolveSidebarRowLayout(storedSidebarRowLayout(layout))).toEqual(layout);
  });

  it("preserves time:compact with MOBILE_DEFAULT_STORED_LAYOUT across decode, encode, and folder adaptation", () => {
    const defaultMobile = resolveSidebarRowLayout({}, MOBILE_DEFAULT_STORED_LAYOUT);
    expect(findSidebarRowToken(defaultMobile, "time")?.token.form).toBe("wide");
    expect(storedSidebarRowLayout(defaultMobile, MOBILE_DEFAULT_STORED_LAYOUT)).toEqual({});

    const compactMobile = resolveSidebarRowLayout(
      {
        top: ["projectIcon", "title:wrap", "time:compact"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "branch:wide", "terminals", "subagents", "issues"],
        keep: ["middle", "bottom"],
      },
      MOBILE_DEFAULT_STORED_LAYOUT,
    );
    expect(findSidebarRowToken(compactMobile, "time")?.token.form).toBe("compact");
    const saved = storedSidebarRowLayout(compactMobile, MOBILE_DEFAULT_STORED_LAYOUT);
    expect(saved.top).toContain("time:compact");
    const reloaded = resolveSidebarRowLayout(saved, MOBILE_DEFAULT_STORED_LAYOUT);
    expect(findSidebarRowToken(reloaded, "time")?.token.form).toBe("compact");
    const adapted = folderCardSidebarRowLayout(reloaded);
    expect(ids(adapted.top)).toEqual(["title", "time"]);
    expect(findSidebarRowToken(adapted, "time")?.token.form).toBe("compact");
  });
});

// Mulberry32: seeded, so a failure reproduces from its iteration.
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe.each([
  { name: "web", defaults: undefined },
  { name: "mobile", defaults: MOBILE_DEFAULT_STORED_LAYOUT },
])("$name layout edits", ({ defaults }) => {
  it("keep every item once, the title visible, and survive a save after any edit sequence", () => {
    const next = random(42);
    const pick = <T>(values: ReadonlyArray<T>) => values[Math.floor(next() * values.length)]!;
    for (let run = 0; run < 60; run++) {
      let layout: SidebarRowLayout = resolveSidebarRowLayout({}, defaults);
      for (let step = 0; step < 20; step++) {
        const keys = LINES.flatMap((line) => layout[line].map((token) => token.key));
        const index = pick([0, 1, 3, Number.POSITIVE_INFINITY]);
        layout = pick([
          () => moveSidebarRowToken(layout, pick(keys), pick(LINES), index),
          () => setSidebarRowTokenForm(layout, pick(keys), pick(["wide", "compact"] as const)),
          () => {
            // Both settings screens toggle both lines together.
            const kept = next() < 0.5;
            return setSidebarRowLineKept(
              setSidebarRowLineKept(layout, "middle", kept),
              "bottom",
              kept,
            );
          },
          () => insertSidebarRowSpacer(layout, pick(VISIBLE_LINES), index).layout,
          () => withoutSidebarRowItem(layout, pick(SIDEBAR_ROW_ITEMS).id),
        ])();
        const tokens = LINES.flatMap((line) => layout[line]);
        const keysAfter = tokens.map((token) => token.key);
        expect(new Set(keysAfter).size, `run ${run} step ${step}`).toBe(keysAfter.length);
        expect(tokens.filter((token) => token.id !== "spacer")).toHaveLength(
          SIDEBAR_ROW_ITEMS.length - 1,
        );
        expect(ids(layout.hidden)).not.toContain("title");
        expect(ids(layout.hidden)).not.toContain("spacer");
        const saved = storedSidebarRowLayout(layout, defaults);
        const reloaded = resolveSidebarRowLayout(saved, defaults);
        expect(storedSidebarRowLayout(reloaded, defaults), `run ${run} step ${step}`).toEqual(
          saved,
        );
      }
    }
  });
});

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
});
