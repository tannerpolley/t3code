import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ProjectBoard, ProjectBoardItem } from "./projectBoard.ts";

export const DISPATCH_ROLES = ["intake", "ready", "active", "waiting", "review", "done"] as const;
export const DispatchRole = Schema.Literals(DISPATCH_ROLES);
export type DispatchRole = typeof DispatchRole.Type;

const Choice = Schema.optionalKey(Schema.NullOr(Schema.String));
export const DispatchWorkflowSettings = Schema.Struct({
  fieldId: Schema.String,
  roles: Schema.Struct({
    intake: Choice,
    ready: Choice,
    active: Choice,
    waiting: Choice,
    review: Choice,
    done: Choice,
  }),
  limits: Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThan(0))),
});
export type DispatchWorkflowSettings = typeof DispatchWorkflowSettings.Type;
export type DispatchWorkflows = Readonly<Record<string, DispatchWorkflowSettings>>;

export const dispatchWorkflowKey = (host: string, boardId: string) =>
  `${host.toLowerCase()}/${boardId}`;

const RoleResolution = Schema.Struct({
  optionId: Schema.NullOr(Schema.String),
  problem: Schema.optionalKey(Schema.Literals(["missing-field", "missing-option", "conflict"])),
});
export const DispatchWorkflow = Schema.Struct({
  fieldId: Schema.NullOr(Schema.String),
  roles: Schema.Struct({
    intake: RoleResolution,
    ready: RoleResolution,
    active: RoleResolution,
    waiting: RoleResolution.pipe(Schema.withDecodingDefault(Effect.succeed({ optionId: null }))),
    review: RoleResolution,
    done: RoleResolution,
  }),
  settings: Schema.optionalKey(DispatchWorkflowSettings),
  counts: Schema.Record(Schema.String, Schema.Number),
});
export type DispatchWorkflow = typeof DispatchWorkflow.Type;

export const DispatchRoleMove = Schema.Struct({
  role: DispatchRole,
  fromRole: Schema.optionalKey(DispatchRole),
  boardId: Schema.String,
  fieldId: Schema.String,
  optionId: Schema.String,
});
export type DispatchRoleMove = typeof DispatchRoleMove.Type;

export const defaultStatusField = (board: Pick<ProjectBoard, "fields">) =>
  board.fields.find(
    ({ name, type }) => name.toLowerCase() === "status" && type === "SINGLE_SELECT",
  );

export const uniqueStatusOption = <A extends { readonly name: string }>(
  options: readonly A[] | undefined,
  name: string,
) => {
  const matches = options?.filter((option) => option.name.toLowerCase() === name.toLowerCase());
  return matches?.length === 1 ? matches[0] : undefined;
};

const automaticNames = {
  intake: "Backlog",
  ready: "Ready",
  active: "In progress",
  waiting: "Needs you",
  review: "In review",
  done: "Done",
};

export function projectStatusValue(item: ProjectBoardItem | undefined, fieldId: string | null) {
  return item?.fields.find((field) => field.fieldId === fieldId)?.values[0];
}

export function countProjectStatus(items: readonly ProjectBoardItem[], fieldId: string | null) {
  const counts = new Map<string, number>();
  if (fieldId !== null) {
    for (const item of items) {
      const id = projectStatusValue(item, fieldId);
      if (typeof id === "string") counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return Object.fromEntries(counts);
}

export function resolveDispatchWorkflow(
  board: Pick<ProjectBoard, "fields">,
  settings?: DispatchWorkflowSettings,
): Omit<DispatchWorkflow, "counts"> {
  const field = settings
    ? board.fields.find(({ id, type }) => id === settings.fieldId && type === "SINGLE_SELECT")
    : defaultStatusField(board);
  const resolve = (role: DispatchRole): typeof RoleResolution.Type => {
    const choice = settings?.roles[role];
    if (choice === null) return { optionId: null };
    if (!field) return { optionId: null, problem: "missing-field" };
    const name =
      role === "intake" && field.options.some(({ name }) => name.toLowerCase() === "triage")
        ? "Triage"
        : automaticNames[role];
    const option =
      choice === undefined
        ? uniqueStatusOption(field.options, name)
        : field.options.find(({ id }) => id === choice);
    if (option) return { optionId: option.id };
    return role === "waiting" && choice === undefined
      ? { optionId: null }
      : { optionId: null, problem: "missing-option" };
  };
  const roles = {
    intake: resolve("intake"),
    ready: resolve("ready"),
    active: resolve("active"),
    waiting: resolve("waiting"),
    review: resolve("review"),
    done: resolve("done"),
  };
  // An automatic waiting status must not break a board that already uses that option for a role.
  if (
    settings?.roles.waiting === undefined &&
    DISPATCH_ROLES.some(
      (role) => role !== "waiting" && roles[role].optionId === roles.waiting.optionId,
    )
  )
    roles.waiting = { optionId: null };
  const shareIntake =
    typeof settings?.roles.intake === "string" && settings.roles.intake === settings.roles.ready;
  const conflicted = DISPATCH_ROLES.filter((role) => {
    const { optionId } = roles[role];
    return (
      optionId !== null &&
      DISPATCH_ROLES.some(
        (other) =>
          other !== role &&
          roles[other].optionId === optionId &&
          !(
            shareIntake &&
            (role === "ready" || role === "intake") &&
            (other === "ready" || other === "intake")
          ),
      )
    );
  });
  for (const role of conflicted) roles[role] = { optionId: null, problem: "conflict" };
  return { fieldId: field?.id ?? null, roles, ...(settings ? { settings } : {}) };
}

export const projectWorkflow = (board: ProjectBoard): DispatchWorkflow =>
  board.workflow ?? {
    ...resolveDispatchWorkflow(board),
    counts: countProjectStatus(board.items, defaultStatusField(board)?.id ?? null),
  };

export function dispatchRoleMove(board: ProjectBoard, role: DispatchRole): DispatchRoleMove | null {
  const { fieldId, roles } = projectWorkflow(board);
  const { optionId } = roles[role];
  return fieldId !== null && optionId !== null
    ? { boardId: board.id, fieldId, optionId, role }
    : null;
}
