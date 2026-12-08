import type { ProjectBoardItem } from "@t3tools/contracts";
import { CircleCheckIcon, CircleDashedIcon, CircleDotIcon, CircleSlashIcon } from "lucide-react";
import { describe, expect, it } from "vite-plus/test";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";

import {
  projectBoardColor,
  projectBoardItemPresentation,
  projectBoardPullRequestPresentation,
} from "./projectBoardPresentation";

const issue = {
  kind: "issue",
  state: "open",
  pullRequests: [],
} satisfies Pick<ProjectBoardItem, "kind" | "state" | "pullRequests">;

describe("Project board presentation", () => {
  it("distinguishes Primer option colors from literal GitHub label colors", () => {
    expect(projectBoardColor("ORANGE")).toBe("light-dark(#bc4c00, #db6d28)");
    expect(projectBoardColor("YELLOW")).toBe("light-dark(#9a6700, #d29922)");
    expect(projectBoardColor("ff0000")).toBe("#ff0000");
    expect(projectBoardColor(null)).toBeUndefined();
  });

  it("uses shared issue and pull-request glyphs for card and linked PR states", () => {
    expect(projectBoardItemPresentation(issue).Icon).toBe(CircleDotIcon);
    expect(
      projectBoardItemPresentation({ ...issue, state: "closed", closeReason: "completed" }).Icon,
    ).toBe(CircleCheckIcon);
    expect(
      projectBoardItemPresentation({ ...issue, state: "closed", closeReason: "not-planned" }).Icon,
    ).toBe(CircleSlashIcon);
    expect(projectBoardItemPresentation({ ...issue, kind: "draft" }).Icon).toBe(CircleDashedIcon);
    expect(projectBoardItemPresentation({ ...issue, kind: "pr", state: "merged" }).Icon).toBe(
      PullRequestGlyph.merged,
    );
    expect(projectBoardPullRequestPresentation("OPEN").Icon).toBe(PullRequestGlyph.pullRequest);
    expect(projectBoardPullRequestPresentation("OPEN", true).Icon).toBe(PullRequestGlyph.draft);
    expect(projectBoardPullRequestPresentation("CLOSED").Icon).toBe(PullRequestGlyph.closed);
    expect(projectBoardPullRequestPresentation("MERGED", true).Icon).toBe(PullRequestGlyph.merged);
  });
});
