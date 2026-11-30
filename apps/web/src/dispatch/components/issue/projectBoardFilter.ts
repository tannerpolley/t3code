import type { ProjectBoard, ProjectBoardItem } from "@t3tools/contracts";

export const statusField = (board: ProjectBoard) =>
  board.fields.find(
    (field) => field.name.toLowerCase() === "status" && field.type === "SINGLE_SELECT",
  );

export const baseFields = [
  "title",
  "author",
  "assignee",
  "label",
  "milestone",
  "type",
  "repo",
  "created",
  "updated",
] as const;
export const groupFields = ["assignee", "label", "milestone", "type"] as const;

export const fieldKey = (value: string) => value.trim().toLowerCase().replace(/\s+/g, "-");

export function fieldValues(
  item: ProjectBoardItem,
  key: string,
  board: ProjectBoard,
): readonly (number | string)[] {
  const field = board.fields.find(
    (candidate) => candidate.id === key || fieldKey(candidate.name) === key,
  );
  const native =
    field &&
    !["TEXT", "DATE", "NUMBER", "SINGLE_SELECT", "MULTI_SELECT", "ITERATION"].includes(field.type)
      ? fieldKey(field.name)
      : key;
  switch (native) {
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
      return item.pullRequest ? [item.pullRequest.number] : [];
    case "sub-issues-progress":
      return item.subIssues?.total ? [item.subIssues.completed / item.subIssues.total] : [];
    case "created":
      return [item.createdAt];
    case "updated":
      return [item.updatedAt];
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
  const qualifier = `${fieldKey(key)}:${/^[^\s",\\]+$/.test(value) ? value : JSON.stringify(value)}`;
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
  key: string,
  descending: boolean,
) {
  if (!key) return items;
  const field = board.fields.find(({ id }) => id === key);
  const valueOf = (item: ProjectBoardItem) => {
    const value = fieldValues(item, key, board)[0];
    const option = field?.options.findIndex(({ name }) => name === value) ?? -1;
    return option < 0 ? value : option;
  };
  return items.toSorted((a, b) => {
    const left = valueOf(a);
    const right = valueOf(b);
    if (left === undefined) return right === undefined ? 0 : 1;
    if (right === undefined) return -1;
    const result =
      typeof left === "number" && typeof right === "number"
        ? left - right
        : String(left).localeCompare(String(right), undefined, { numeric: true });
    return descending ? -result : result;
  });
}

export function groupBoardItems(
  board: ProjectBoard,
  items: readonly ProjectBoardItem[],
  key: string,
) {
  const groups = new Map<string | null, ProjectBoardItem[]>();
  for (const item of items) {
    const values = fieldValues(item, key, board);
    for (const value of values.length > 0 ? new Set(values.map(String)) : [null]) {
      const group = groups.get(value);
      if (group) group.push(item);
      else groups.set(value, [item]);
    }
  }
  const options = board.fields.find(({ id }) => id === key)?.options ?? [];
  const ordered = options.map(({ name }) => name);
  return [...groups]
    .toSorted(([a], [b]) => {
      if (a === null) return 1;
      if (b === null) return -1;
      const ai = ordered.indexOf(a);
      const bi = ordered.indexOf(b);
      return ai >= 0 && bi >= 0 ? ai - bi : a.localeCompare(b);
    })
    .map(([name, items]) => ({
      name,
      items,
      color:
        options.find((option) => option.name === name)?.color ??
        (key === "label"
          ? items[0]?.labels.find((label) => label.name === name)?.color
          : undefined) ??
        null,
    }));
}
