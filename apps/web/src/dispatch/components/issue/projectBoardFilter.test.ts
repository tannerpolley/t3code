import type { ProjectBoard, ProjectBoardItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  appendBoardFilter,
  filterBoardItems,
  groupBoardItems,
  sortBoardItems,
} from "./projectBoardFilter";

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
        { id: "progress", name: "In progress", color: "YELLOW" },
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
    expect(sortBoardItems(board, board.items, "estimate", false).map(({ id }) => id)).toEqual([
      "b",
      "a",
    ]);
    expect(
      groupBoardItems(board, board.items, "status").map(({ name, color }) => [name, color]),
    ).toEqual([
      ["In progress", "YELLOW"],
      ["Ready", "BLUE"],
    ]);
    expect(groupBoardItems(board, [issue], "assignee").map(({ name }) => name)).toEqual([
      "octocat",
      "vader",
    ]);
  });

  it("adds a quoted chip qualifier and removes the same chip when clicked again", () => {
    const filter = appendBoardFilter("is:pr", "label", "docs, external");
    expect(filter).toBe('is:pr label:"docs, external"');
    expect(filterBoardItems(board, filter).map(({ id }) => id)).toEqual(["b"]);
    expect(appendBoardFilter(filter, "label", "docs, external")).toBe("is:pr");
  });
});
