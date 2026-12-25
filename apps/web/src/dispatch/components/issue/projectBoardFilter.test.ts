import type { ProjectBoard, ProjectBoardItem } from "@t3tools/contracts/dispatch/projectBoard";
import { CircleCheckIcon, CircleDashedIcon, CircleDotIcon, CircleSlashIcon } from "lucide-react";
import { describe, expect, it } from "vite-plus/test";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";

import {
  appendBoardFilter,
  filterBoardItems,
  groupBoardItems,
  sortBoardItems,
} from "./projectBoardFilter";
import {
  cardFieldAbsoluteDate,
  cardFieldRelativeDate,
  projectBoardColor,
  projectBoardItemPresentation,
  projectBoardPullRequestPresentation,
} from "./projectBoardPresentation";
import { cardFieldValues, resolveBoardView } from "./projectBoardView";

const issue = {
  id: "a",
  kind: "issue",
  title: "Fix persistence",
  url: "https://github.com/acme/web/issues/1",
  number: 1,
  state: "open",
  repository: "acme/web",
  author: "octocat",
  labels: [{ name: "bug", color: "ff0000" }],
  assignees: ["octocat", "vader"],
  milestone: "Next release",
  issueType: "Bug",
  subIssues: null,
  pullRequest: null,
  createdAt: "2026-10-23",
  updatedAt: "2026-11-20",
  fields: [
    { fieldId: "status", values: ["ready"] },
    { fieldId: "iteration", values: ["nov"] },
    { fieldId: "estimate", values: [12] },
    { fieldId: "target", values: ["2026-11-30"] },
  ],
} satisfies ProjectBoardItem;
const board = {
  id: "project",
  title: "Web",
  url: "https://github.com/users/acme/projects/1",
  cost: 2,
  viewer: "octocat",
  views: [],
  labels: [],
  assignees: [],
  milestones: [],
  types: [],
  fields: [
    {
      id: "status",
      name: "Status",
      type: "SINGLE_SELECT",
      options: [
        { id: "progress", name: "In progress", color: "ORANGE", description: "Work has started" },
        { id: "ready", name: "Ready", color: "BLUE" },
      ],
    },
    {
      id: "iteration",
      name: "Iteration",
      type: "ITERATION",
      options: [
        { id: "nov", name: "November sprint", color: null, starts: "2026-11-15", duration: 20 },
        { id: "dec", name: "December sprint", color: null, starts: "2026-12-05", duration: 20 },
      ],
    },
    { id: "estimate", name: "Effort estimate", type: "NUMBER", options: [] },
    { id: "target", name: "Target", type: "DATE", options: [] },
  ],
  items: [
    issue,
    {
      ...issue,
      id: "b",
      kind: "pr",
      title: "Update readme",
      state: "merged",
      labels: [{ name: "docs, external", color: "00ffff" }],
      assignees: [],
      milestone: null,
      fields: [
        { fieldId: "status", values: ["progress"] },
        { fieldId: "estimate", values: [2] },
      ],
    },
  ],
} satisfies ProjectBoard;

describe("Project board filters", () => {
  it("combines qualifiers with OR within comma lists and AND across terms", () => {
    expect(
      filterBoardItems(
        board,
        'assignee:@me author:octocat milestone:"Next release" type:Bug status:ready label:bug,docs -no:milestone is:issue is:open repo:acme/web',
      ),
    ).toEqual([issue]);
    expect(
      filterBoardItems(board, 'no:assignee is:pr is:closed -label:bug label:"docs, external"').map(
        ({ id }) => id,
      ),
    ).toEqual(["b"]);
    expect(filterBoardItems(board, "status:blocked")).toEqual([]);
  });

  it("filters named custom fields, numeric comparisons, dates and relative iterations", () => {
    expect(
      filterBoardItems(
        board,
        'iteration:@current..@next "Effort estimate":>=10 target:@today..@today+7d',
        "2026-11-24",
      ),
    ).toEqual([issue]);
    expect(filterBoardItems(board, 'iteration:<"December sprint"', "2026-11-24")).toEqual([issue]);
    expect(filterBoardItems(board, "effort-estimate:1..3").map(({ id }) => id)).toEqual(["b"]);
  });

  it("sorts numeric values and keeps the Project option order and colors when grouped", () => {
    expect(
      sortBoardItems(board, board.items, [{ field: "estimate", descending: false }]).map(
        ({ id }) => id,
      ),
    ).toEqual(["b", "a"]);
    expect(
      groupBoardItems(board, board.items, "status").map(({ name, color }) => [name, color]),
    ).toEqual([
      ["In progress", "ORANGE"],
      ["Ready", "BLUE"],
    ]);
    expect(groupBoardItems(board, [issue], "assignee").map(({ name }) => name)).toEqual([
      "octocat",
      "vader",
    ]);
    expect(groupBoardItems(board, [issue], "status", true)).toMatchObject([
      { name: "In progress", items: [], color: "ORANGE", description: "Work has started" },
      { name: "Ready", items: [issue], color: "BLUE", description: null },
    ]);
    expect(groupBoardItems(board, [issue], "status").map(({ name }) => name)).toEqual(["Ready"]);
  });

  it("adds a quoted chip qualifier and removes the same chip when clicked again", () => {
    const filter = appendBoardFilter("is:pr", "label", "docs, external");
    expect(filter).toBe('is:pr label:"docs, external"');
    expect(filterBoardItems(board, filter).map(({ id }) => id)).toEqual(["b"]);
    expect(appendBoardFilter(filter, "label", "docs, external")).toBe("is:pr");
  });
});

describe("Project board views", () => {
  it("uses GitHub field IDs, explicit ungrouping, and ordered sort terms with per-setting overrides", () => {
    const configured = {
      ...board,
      fields: [...board.fields, { id: "gh-labels", name: "Labels", type: "LABELS", options: [] }],
      views: [
        {
          id: "test",
          name: "By sprint",
          filter: null,
          settings: {
            fields: ["gh-labels", "status"],
            columnBy: null,
            swimlanes: "iteration",
            sortBy: [
              { field: "estimate", descending: true },
              { field: "title", descending: true },
            ],
          },
        },
      ],
    } satisfies ProjectBoard;
    const view = resolveBoardView(configured, "test", { swimlanes: null, fieldSum: ["estimate"] });
    expect(view).toMatchObject({
      fields: ["label", "status"],
      columnBy: null,
      swimlanes: null,
      fieldSum: ["estimate"],
    });
    const sameEstimate = { ...issue, id: "c", title: "Zebra" };
    expect(
      sortBoardItems(configured, [issue, sameEstimate, board.items[1]!], view.sortBy).map(
        ({ id }) => id,
      ),
    ).toEqual(["c", "a", "b"]);
    expect(resolveBoardView(configured, "test", null)).toMatchObject({
      swimlanes: "iteration",
      fieldSum: [],
      sliceBy: null,
    });
  });

  it("omits values shown in group headings and formats selected dates for compact cards", () => {
    const headings = [
      { field: "status", value: "Ready" },
      { field: "assignee", value: "octocat" },
    ];
    const fields = cardFieldValues(
      board,
      {
        ...issue,
        createdAt: "2026-11-27T12:00:00Z",
        updatedAt: "2026-11-30T10:00:00Z",
        closedAt: "2026-11-29T12:00:00Z",
        fields: issue.fields.map((field) =>
          field.fieldId === "target"
            ? { ...field, values: ["2026-11-30T11:53:00Z", "2026-12-03"] }
            : field,
        ),
      },
      ["title", "status", "assignee", "estimate", "created", "updated", "closed", "target"],
      headings,
    );
    expect(fields).toEqual([
      { field: "assignee", values: ["vader"], isDate: false },
      { field: "estimate", values: [12], isDate: false },
      { field: "created", values: ["2026-11-27T12:00:00Z"], isDate: true },
      { field: "updated", values: ["2026-11-30T10:00:00Z"], isDate: true },
      { field: "closed", values: ["2026-11-29T12:00:00Z"], isDate: true },
      { field: "target", values: ["2026-11-30T11:53:00Z", "2026-12-03"], isDate: true },
    ]);
    const now = Date.parse("2026-11-30T12:00:00Z");
    const dateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
    const datePills = fields
      .filter(({ isDate }) => isDate)
      .flatMap(({ values }) =>
        values.map((value) => {
          const timestamp = String(value);
          return cardFieldRelativeDate(
            timestamp,
            cardFieldAbsoluteDate(timestamp, dateFormat, "locale"),
            now,
          );
        }),
      );
    expect(datePills).toEqual(["3d", "2h", "1d", "7m", "Dec 3, 2026"]);
    expect(cardFieldValues(board, issue, ["label"], headings)).toEqual([
      { field: "label", values: ["bug"], isDate: false },
    ]);
  });
});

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
