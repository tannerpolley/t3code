import * as Schema from "effect/Schema";
import {
  DISPATCH_ROLES,
  uniqueStatusOption,
  type DispatchRole,
  type DispatchWorkflowSettings,
} from "./projectWorkflow.ts";

export const DispatchTemplate = Schema.Literals(["dispatch", "simple", "linear", "bugs"]);
export type DispatchTemplate = typeof DispatchTemplate.Type;

const optionColors = {
  Triage: "GRAY",
  Backlog: "GREEN",
  Ready: "BLUE",
  Todo: "BLUE",
  "In progress": "YELLOW",
  "Needs you": "RED",
  "In review": "PURPLE",
  Done: "ORANGE",
  Canceled: "GRAY",
  New: "BLUE",
  Triaged: "PURPLE",
  Confirmed: "YELLOW",
  Fixed: "ORANGE",
  Verified: "GREEN",
} as const;
type StatusName = keyof typeof optionColors;
type NamedOption = { readonly id: string; readonly name: string };
type Option = NamedOption & { readonly description: string };

export const dispatchTemplates = {
  dispatch: {
    statuses: ["Backlog", "Ready", "In progress", "Needs you", "In review", "Done"],
    roles: {
      intake: "Backlog",
      ready: "Ready",
      active: "In progress",
      waiting: "Needs you",
      review: "In review",
      done: "Done",
    },
  },
  simple: {
    statuses: ["Todo", "In progress", "Done"],
    roles: {
      intake: "Todo",
      ready: "Todo",
      active: "In progress",
      waiting: null,
      review: null,
      done: "Done",
    },
  },
  linear: {
    statuses: ["Triage", "Backlog", "Todo", "In progress", "In review", "Done", "Canceled"],
    roles: {
      intake: "Backlog",
      ready: "Todo",
      active: "In progress",
      waiting: null,
      review: "In review",
      done: "Done",
    },
  },
  bugs: {
    statuses: ["New", "Triaged", "Confirmed", "Fixed", "Verified"],
    roles: {
      intake: "New",
      ready: "Confirmed",
      active: null,
      waiting: null,
      review: "Fixed",
      done: "Verified",
    },
  },
} as const satisfies Record<
  DispatchTemplate,
  { statuses: readonly StatusName[]; roles: Record<DispatchRole, StatusName | null> }
>;

function statusOption(name: StatusName, existing?: Option) {
  return {
    name,
    color: optionColors[name],
    description: existing?.description ?? "",
    ...(existing ? { id: existing.id } : {}),
  };
}

export function templateStatusOptions(template: DispatchTemplate, existing: readonly Option[]) {
  return dispatchTemplates[template].statuses.map((name) =>
    statusOption(name, uniqueStatusOption(existing, name)),
  );
}

export function templateWorkflow(
  template: DispatchTemplate,
  field: { readonly id: string; readonly options: readonly NamedOption[] },
): DispatchWorkflowSettings | null {
  const roles: Partial<Record<DispatchRole, string | null>> = {};
  for (const role of DISPATCH_ROLES) {
    const name = dispatchTemplates[template].roles[role];
    if (name === null) {
      roles[role] = null;
    } else {
      const option = uniqueStatusOption(field.options, name);
      if (!option) return null;
      roles[role] = option.id;
    }
  }
  return { fieldId: field.id, roles, limits: {} };
}

function missingTemplateStatuses(
  template: DispatchTemplate,
  existing: readonly Pick<NamedOption, "name">[],
) {
  const names = new Set(existing.map(({ name }) => name.toLowerCase()));
  return dispatchTemplates[template].statuses.filter((name) => !names.has(name.toLowerCase()));
}

export function missingDispatchStatuses(existing: readonly Pick<NamedOption, "name">[]) {
  return missingTemplateStatuses("dispatch", existing);
}

export function addMissingTemplateStatuses<A extends NamedOption>(
  template: DispatchTemplate,
  existing: readonly A[],
) {
  const statuses: readonly StatusName[] = dispatchTemplates[template].statuses;
  const options: Array<A | ReturnType<typeof statusOption>> = [...existing];
  for (const name of missingTemplateStatuses(template, existing)) {
    const previous = statuses[statuses.indexOf(name) - 1]?.toLowerCase();
    const index = options.findIndex((option) => option.name.toLowerCase() === previous);
    options.splice(
      index === -1 && previous !== undefined ? options.length : index + 1,
      0,
      statusOption(name),
    );
  }
  return options;
}
