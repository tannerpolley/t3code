import { IssueTrackerKind } from "@t3tools/contracts/issue";
import {
  projectBoardStatusField,
  type ProjectBoard,
  type ProjectBoardItem,
} from "@t3tools/contracts/dispatch/projectBoard";
import { type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { boardFieldIndex, boardFieldKey, fieldValues } from "./projectBoardFilter";

const customFieldTypes = ["SINGLE_SELECT", "MULTI_SELECT", "ITERATION", "DATE", "NUMBER", "TEXT"];

export const projectFields = (board: ProjectBoard) =>
  board.fields.filter(({ type }) => customFieldTypes.includes(type));

export const viewOverrides = Schema.NullOr(
  Schema.Struct({
    layout: Schema.optionalKey(Schema.Literals(["vertical", "horizontal"])),
    showThreadIndicators: Schema.optionalKey(Schema.Boolean),
    fields: Schema.optionalKey(Schema.Array(Schema.String)),
    columnBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
    swimlanes: Schema.optionalKey(Schema.NullOr(Schema.String)),
    sortBy: Schema.optionalKey(
      Schema.Array(Schema.Struct({ field: Schema.String, descending: Schema.Boolean })),
    ),
    showCount: Schema.optionalKey(Schema.Boolean),
    fieldSum: Schema.optionalKey(Schema.Array(Schema.String)),
    sliceBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

export type ViewOverrides = NonNullable<typeof viewOverrides.Type>;
export type BoardView = Required<ViewOverrides>;

export function resolveBoardView(
  board: ProjectBoard,
  viewId: string | null,
  overrides: ViewOverrides | null,
): BoardView {
  const native = board.views.find(({ id }) => id === viewId)?.settings;
  const keys = new Map(board.fields.map((field) => [field.id, boardFieldKey(field)]));
  const keyOf = (id: string) => keys.get(id) ?? id;
  const fields = projectFields(board);
  const defaults = {
    layout: "vertical" as const,
    showThreadIndicators: false,
    fields: native?.fields?.map(keyOf) ?? [
      "assignee",
      "label",
      "milestone",
      "type",
      "linked-pull-requests",
      "sub-issues-progress",
      ...fields.map(({ id }) => id),
    ],
    columnBy: native
      ? native.columnBy && keyOf(native.columnBy)
      : (projectBoardStatusField(board)?.id ?? null),
    swimlanes: native?.swimlanes ? keyOf(native.swimlanes) : null,
    sortBy:
      native?.sortBy.map(({ field, descending }) => ({ field: keyOf(field), descending })) ?? [],
    showCount: true,
    fieldSum: [],
    sliceBy: null,
  };
  const view = { ...defaults, ...overrides };
  const validKeys = new Set(keys.values());
  const exists = (key: string | null) => key !== null && validKeys.has(key);
  // Older board responses can omit built-in field metadata while still carrying the values.
  const nativeGroups = [
    "assignee",
    "label",
    "milestone",
    "type",
    "repo",
    "reviewers",
    "parent-issue",
  ];
  const groupingExists = (key: string | null) =>
    exists(key) || (key !== null && nativeGroups.includes(key));
  const columnBy = groupingExists(view.columnBy) ? view.columnBy : null;
  return {
    ...view,
    columnBy,
    swimlanes:
      groupingExists(view.swimlanes) && view.swimlanes !== columnBy ? view.swimlanes : null,
    sliceBy: groupingExists(view.sliceBy) ? view.sliceBy : null,
    fieldSum: view.fieldSum.filter((key) =>
      fields.some((field) => field.id === key && field.type === "NUMBER"),
    ),
  };
}

export function cardFieldValues(
  board: ProjectBoard,
  item: ProjectBoardItem,
  fields: readonly string[],
  headings: readonly { field: string | null; value: string | null }[],
) {
  const { byId } = boardFieldIndex(board.fields);
  return fields.flatMap((field) => {
    if (field === "title") return [];
    const values = fieldValues(item, field, board).filter(
      (value) =>
        !headings.some((heading) => heading.field === field && heading.value === String(value)),
    );
    if (values.length === 0) return [];
    const isDate =
      field === "created" ||
      field === "updated" ||
      field === "closed" ||
      byId.get(field)?.type === "DATE";
    return [{ field, values, isDate }];
  });
}

export function boardIssueTarget(
  item: Pick<ProjectBoardItem, "kind" | "number" | "url" | "repository">,
  environmentId: EnvironmentId,
  projectId: ProjectId,
) {
  if (item.kind !== "issue" || item.number === null) return null;
  return {
    environmentId,
    projectId,
    host: "github.com",
    tracker: IssueTrackerKind.make("github"),
    scope: item.repository,
    key: String(item.number),
    url: item.url,
  };
}
