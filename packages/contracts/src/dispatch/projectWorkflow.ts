import * as Schema from "effect/Schema";
import {
  projectBoardStatusField,
  type ProjectBoard,
  type ProjectBoardItem,
} from "./projectBoard.ts";

export const DISPATCH_ROLES = ["intake", "ready", "active", "waiting", "review", "done"] as const;
export const DispatchRole = Schema.Literals(DISPATCH_ROLES);
export type DispatchRole = typeof DispatchRole.Type;

export const DispatchRoleMove = Schema.Struct({
  role: DispatchRole,
  fromRole: Schema.optionalKey(DispatchRole),
  boardId: Schema.String,
  fieldId: Schema.String,
  optionId: Schema.String,
});
export type DispatchRoleMove = typeof DispatchRoleMove.Type;

export const uniqueStatusOption = <A extends { readonly name: string }>(
  options: readonly A[] | undefined,
  name: string,
) => {
  const matches = options?.filter((option) => option.name.toLowerCase() === name.toLowerCase());
  return matches?.length === 1 ? matches[0] : undefined;
};

export function projectStatusValue(item: ProjectBoardItem | undefined, fieldId: string | null) {
  return item?.fields.find((field) => field.fieldId === fieldId)?.values[0];
}

/** Each Dispatch role's option on the board's Status field, matched by its standard name. */
export function projectWorkflow(board: Pick<ProjectBoard, "fields">) {
  const field = projectBoardStatusField(board);
  const option = (name: string) => uniqueStatusOption(field?.options, name)?.id ?? null;
  const triage = field?.options.some(({ name }) => name.toLowerCase() === "triage");
  const roles: Record<DispatchRole, string | null> = {
    intake: option(triage ? "Triage" : "Backlog"),
    ready: option("Ready"),
    active: option("In progress"),
    waiting: option("Needs you"),
    review: option("In review"),
    done: option("Done"),
  };
  return { fieldId: field?.id ?? null, roles };
}

export function dispatchRoleMove(board: ProjectBoard, role: DispatchRole): DispatchRoleMove | null {
  const { fieldId, roles } = projectWorkflow(board);
  const optionId = roles[role];
  return fieldId !== null && optionId !== null
    ? { boardId: board.id, fieldId, optionId, role }
    : null;
}
