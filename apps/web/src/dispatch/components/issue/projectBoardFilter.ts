import type { ProjectBoard, ProjectBoardItem } from "@t3tools/contracts/dispatch/projectBoard";

const nativeFieldKeys: Readonly<Record<string, string>> = {
  TITLE: "title",
  ASSIGNEES: "assignee",
  LABELS: "label",
  LINKED_PULL_REQUESTS: "linked-pull-requests",
  MILESTONE: "milestone",
  REPOSITORY: "repo",
  ISSUE_TYPE: "type",
  REVIEWERS: "reviewers",
  PARENT_ISSUE: "parent-issue",
  SUB_ISSUES_PROGRESS: "sub-issues-progress",
  CREATED: "created",
  UPDATED: "updated",
  CLOSED: "closed",
};

export const boardFieldKey = ({ id, type }: ProjectBoard["fields"][number]) =>
  nativeFieldKeys[type] ?? id;

export const linkedPullRequests = (item: ProjectBoardItem) =>
  item.linkedPullRequests ?? (item.kind === "issue" && item.pullRequest ? [item.pullRequest] : []);

const fieldKey = (value: string) => value.trim().toLowerCase().replace(/\s+/g, "-");

function indexFields(fields: ProjectBoard["fields"]) {
  const byId = new Map<string, ProjectBoard["fields"][number]>();
  const byKey = new Map<string, ProjectBoard["fields"][number]>();
  for (const field of fields) {
    if (!byId.has(field.id)) byId.set(field.id, field);
    if (!byKey.has(field.id)) byKey.set(field.id, field);
    const nameKey = fieldKey(field.name);
    if (!byKey.has(nameKey)) byKey.set(nameKey, field);
  }
  return { byId, byKey };
}

const fieldIndexes = new WeakMap<ProjectBoard["fields"], ReturnType<typeof indexFields>>();

export function boardFieldIndex(fields: ProjectBoard["fields"]) {
  const existing = fieldIndexes.get(fields);
  if (existing) return existing;
  const index = indexFields(fields);
  fieldIndexes.set(fields, index);
  return index;
}

export function fieldValues(
  item: ProjectBoardItem,
  key: string,
  board: ProjectBoard,
): readonly (number | string)[] {
  const field = boardFieldIndex(board.fields).byKey.get(key);
  switch (field && nativeFieldKeys[field.type] ? boardFieldKey(field) : key) {
    case "title":
      return [item.title];
    case "author":
      return item.author ? [item.author] : [];
    case "assignee":
    case "assignees":
      return item.assignees;
    case "label":
    case "labels":
      return item.labels.map(({ name }) => name);
    case "milestone":
      return item.milestone ? [item.milestone] : [];
    case "type":
    case "issue-type":
      return item.issueType ? [item.issueType] : [];
    case "repo":
    case "repository":
      return [item.repository];
    case "linked-pull-requests":
      return linkedPullRequests(item).map(({ number }) => number);
    case "reviewers":
      return item.reviewers ?? [];
    case "parent-issue":
      return item.parentIssue ? [item.parentIssue.number] : [];
    case "sub-issues-progress":
      return item.subIssues?.total ? [item.subIssues.completed / item.subIssues.total] : [];
    case "created":
      return [item.createdAt];
    case "updated":
      return [item.updatedAt];
    case "closed":
      return item.closedAt ? [item.closedAt] : [];
    case "is":
      return item.state === "merged" ? [item.kind, "merged", "closed"] : [item.kind, item.state];
    default: {
      return (
        item.fields
          .find((candidate) => candidate.fieldId === field?.id)
          ?.values.map(
            (value) => field?.options.find((option) => option.id === value)?.name ?? value,
          ) ?? []
      );
    }
  }
}

const unquote = (value: string) =>
  value.replace(/"((?:\\.|[^"\\])*)"/g, (_, text: string) => text.replace(/\\(.)/g, "$1"));
const splitValues = (value: string) =>
  value.match(/(?:[^,"]|"(?:\\.|[^"\\])*")+/g)?.map(unquote) ?? [];

export function appendBoardFilter(filter: string, key: string, value: string) {
  const qualifier = `${/[:"]/.test(key) ? JSON.stringify(key) : fieldKey(key)}:${/^[^\s",\\]+$/.test(value) ? value : JSON.stringify(value)}`;
  const terms = parseTerms(filter);
  return terms.includes(qualifier)
    ? terms.filter((term) => term !== qualifier).join(" ")
    : [filter.trim(), qualifier].filter(Boolean).join(" ");
}

function parseTerms(filter: string): string[] {
  return filter.match(/(?:[^\s"]|"(?:\\.|[^"\\])*")+/g) ?? [];
}

function comparable(
  value: string,
  field: ProjectBoard["fields"][number] | undefined,
  today: string,
) {
  const iterations = field?.type === "ITERATION" ? field.options : undefined;
  if (iterations) {
    const current = iterations.findIndex(
      ({ starts, duration }) =>
        starts !== undefined &&
        duration !== undefined &&
        starts <= today &&
        Date.parse(today) - Date.parse(starts) < duration * 86_400_000,
    );
    const relative = /^@(previous|current|next)([+-]\d+)?$/.exec(value);
    if (relative && current >= 0) {
      const offset = relative[1] === "previous" ? -1 : relative[1] === "next" ? 1 : 0;
      return iterations[current + offset + Number(relative[2] ?? 0)]?.starts ?? value;
    }
    return iterations.find((option) => option.name.toLowerCase() === value)?.starts ?? value;
  }
  const date = /^@today(?:([+-]\d+)([dw])?)?$/.exec(value);
  if (date) {
    const days = Number(date[1] ?? 0) * (date[2] === "w" ? 7 : 1);
    return new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 10);
  }
  return /^\d{4}-\d\d-\d\dT/.test(value) ? value.slice(0, 10) : value;
}

function matchValue(
  value: string | number,
  wanted: string,
  field: ProjectBoard["fields"][number] | undefined,
  today: string,
) {
  const normalized = String(value).toLowerCase();
  const actual = comparable(normalized, field, today);
  const compare = (target: string) => {
    const right = comparable(target, field, today);
    return (typeof value === "number" || field?.type === "NUMBER") && right.trim() !== ""
      ? Number(actual) - Number(right)
      : actual.localeCompare(right);
  };
  const range = wanted.split("..");
  if (range.length === 2 && range[0] !== undefined && range[1] !== undefined)
    return (
      (range[0] === "*" || compare(range[0]) >= 0) && (range[1] === "*" || compare(range[1]) <= 0)
    );
  const comparison = /^(>=|<=|>|<)(.+)$/.exec(wanted);
  if (comparison?.[2]) {
    const order = compare(comparison[2]);
    switch (comparison[1]) {
      case ">":
        return order > 0;
      case ">=":
        return order >= 0;
      case "<":
        return order < 0;
      case "<=":
        return order <= 0;
    }
  }
  if (wanted === "*") return true;
  if (field?.type === "TEXT") return normalized.includes(wanted);
  return compare(wanted) === 0;
}

export function filterBoardItems(
  board: ProjectBoard,
  filter: string,
  today = new Date().toISOString().slice(0, 10),
) {
  const tests = parseTerms(filter).map((term) => {
    const negate = term.startsWith("-");
    const expression = negate ? term.slice(1) : term;
    const qualified = /^("(?:\\.|[^"\\])*"|[^:"]+):(.*)$/.exec(expression);
    if (!qualified?.[1] || !qualified[2]) {
      const text = unquote(expression).toLowerCase();
      return (item: ProjectBoardItem) =>
        negate !==
        [
          item.title,
          item.number === null ? "" : `#${item.number}`,
          ...item.fields.flatMap(({ fieldId }) => fieldValues(item, fieldId, board)),
        ].some((value) => String(value).toLowerCase().includes(text));
    }
    const key = fieldKey(unquote(qualified[1]));
    const values = splitValues(qualified[2]).map((value) => value.toLowerCase());
    const field = board.fields.find((candidate) => fieldKey(candidate.name) === key);
    return (item: ProjectBoardItem) => {
      const matched =
        key === "no"
          ? values.some((value) => fieldValues(item, fieldKey(value), board).length === 0)
          : fieldValues(item, key, board).some((value) =>
              values.some((wanted) =>
                matchValue(
                  value,
                  wanted === "@me" ? board.viewer.toLowerCase() : wanted,
                  field,
                  today,
                ),
              ),
            );
      return negate !== matched;
    };
  });
  return board.items.filter((item) => tests.every((test) => test(item)));
}

export function sortBoardItems(
  board: ProjectBoard,
  items: readonly ProjectBoardItem[],
  sortBy: readonly { field: string; descending: boolean }[],
) {
  if (sortBy.length === 0) return items;
  const sorts = sortBy.map(({ field, descending }) => {
    const options = boardFieldIndex(board.fields).byId.get(field)?.options ?? [];
    const order = new Map(options.map(({ name }, index) => [name, index]));
    return {
      descending,
      values: new Map(
        items.map((item) => {
          const value = fieldValues(item, field, board)[0];
          return [item, typeof value === "string" ? (order.get(value) ?? value) : value];
        }),
      ),
    };
  });
  return items.toSorted((a, b) => {
    for (const { descending, values } of sorts) {
      const left = values.get(a);
      const right = values.get(b);
      if (left === undefined && right === undefined) continue;
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      const result =
        typeof left === "number" && typeof right === "number"
          ? left - right
          : String(left).localeCompare(String(right), undefined, { numeric: true });
      if (result !== 0) return descending ? -result : result;
    }
    return 0;
  });
}

export function groupBoardItems(
  board: ProjectBoard,
  items: readonly ProjectBoardItem[],
  key: string | null,
  includeEmptyOptions = false,
) {
  if (key === null)
    return items.length
      ? [{ name: null, optionId: null, items, color: null, description: null }]
      : [];
  const field = boardFieldIndex(board.fields).byId.get(key);
  const options = field?.options ?? [];
  const groups = new Map<string | null, ProjectBoardItem[]>();
  const singleSelect = field?.type === "SINGLE_SELECT";
  if (includeEmptyOptions && singleSelect) {
    for (const { id } of options) groups.set(id, []);
  }
  for (const item of items) {
    const values = singleSelect
      ? (item.fields.find(({ fieldId }) => fieldId === field.id)?.values ?? [])
      : fieldValues(item, key, board);
    for (const value of values.length > 0 ? new Set(values.map(String)) : [null]) {
      const group = groups.get(value);
      if (group) group.push(item);
      else groups.set(value, [item]);
    }
  }
  const optionsByGroup = new Map(
    options.map((option, index) => [singleSelect ? option.id : option.name, { option, index }]),
  );
  return [...groups]
    .toSorted(([a], [b]) => {
      if (a === null) return 1;
      if (b === null) return -1;
      const ai = optionsByGroup.get(a)?.index ?? Infinity;
      const bi = optionsByGroup.get(b)?.index ?? Infinity;
      return ai === bi ? a.localeCompare(b, undefined, { numeric: true }) : ai - bi;
    })
    .map(([value, items]) => {
      const option = value === null ? undefined : optionsByGroup.get(value)?.option;
      return {
        name: option?.name ?? value,
        optionId: singleSelect ? (option?.id ?? null) : null,
        items,
        color:
          option?.color ??
          (key === "label"
            ? items[0]?.labels.find((label) => label.name === value)?.color
            : undefined) ??
          null,
        description: option?.description ?? null,
      };
    });
}
