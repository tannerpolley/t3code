import * as Schema from "effect/Schema";
import { ProjectId } from "../baseSchemas.ts";
import {
  defaultStatusField,
  DispatchWorkflow,
  DispatchWorkflowSettings,
} from "./projectWorkflow.ts";
import { DispatchTemplate } from "./projectWorkflowTemplates.ts";

const Option = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
  description: Schema.optionalKey(Schema.String),
});

const Label = Schema.Struct({ name: Schema.String, color: Schema.String });
const PullRequest = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  state: Schema.String,
  isDraft: Schema.optionalKey(Schema.Boolean),
});

const Item = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["issue", "pr", "draft"]),
  title: Schema.String,
  url: Schema.String,
  number: Schema.NullOr(Schema.Number),
  state: Schema.Literals(["open", "closed", "merged"]),
  closeReason: Schema.optionalKey(Schema.String),
  repository: Schema.String,
  labels: Schema.Array(Label),
  /** The item itself for a pull request; the pull requests that close it for an issue. */
  pullRequests: Schema.Array(PullRequest),
  updatedAt: Schema.String,
  /** Single-select values by field. */
  fields: Schema.Array(
    Schema.Struct({ fieldId: Schema.String, values: Schema.Array(Schema.String) }),
  ),
});

export const ProjectBoard = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  url: Schema.String,
  workflow: Schema.optionalKey(DispatchWorkflow),
  partial: Schema.optionalKey(Schema.Boolean),
  fields: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      type: Schema.String,
      options: Schema.Array(Option),
    }),
  ),
  items: Schema.Array(Item),
});

export type ProjectBoard = typeof ProjectBoard.Type;
export type ProjectBoardItem = typeof Item.Type;

export const projectBoardStatusField = (board: ProjectBoard) =>
  board.workflow
    ? board.fields.find(({ id }) => id === board.workflow?.fieldId)
    : defaultStatusField(board);

export const ProjectBoardInput = Schema.Struct({ projectId: ProjectId });
export type ProjectBoardInput = typeof ProjectBoardInput.Type;

export const ProjectBoardGrant = Schema.Struct({
  status: Schema.Literal("grant-access"),
  credential: Schema.NullOr(Schema.Literals(["settings", "app", "env", "gh"])),
});
export type ProjectBoardGrant = typeof ProjectBoardGrant.Type;

export const ProjectBoardCreateInput = Schema.Struct({
  ...ProjectBoardInput.fields,
  template: Schema.optionalKey(DispatchTemplate),
});
export type ProjectBoardCreateInput = typeof ProjectBoardCreateInput.Type;

export const ProjectBoardWorkflowInput = Schema.Struct({
  ...ProjectBoardInput.fields,
  boardId: Schema.String,
  settings: DispatchWorkflowSettings,
});
export type ProjectBoardWorkflowInput = typeof ProjectBoardWorkflowInput.Type;

export const ProjectBoardAddStatusesInput = Schema.Struct({
  ...ProjectBoardInput.fields,
  boardId: Schema.String,
});
export type ProjectBoardAddStatusesInput = typeof ProjectBoardAddStatusesInput.Type;

export const ProjectBoardMoveInput = Schema.Struct({
  ...ProjectBoardInput.fields,
  boardId: Schema.String,
  fieldId: Schema.optionalKey(Schema.String),
  itemId: Schema.String,
  optionId: Schema.String,
});
export type ProjectBoardMoveInput = typeof ProjectBoardMoveInput.Type;

export const ProjectBoardMoveResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("moved") }),
  ProjectBoardGrant,
]);
export type ProjectBoardMoveResult = typeof ProjectBoardMoveResult.Type;

export const ProjectBoardCreateResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("created") }),
  ProjectBoardGrant,
]);
export type ProjectBoardCreateResult = typeof ProjectBoardCreateResult.Type;

export const ProjectBoardResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ready"), board: ProjectBoard }),
  Schema.Struct({
    status: Schema.Literal("missing"),
    canCreate: Schema.Boolean,
  }),
  ProjectBoardGrant,
  Schema.Struct({
    status: Schema.Literals(["rate-limited", "failed"]),
    detail: Schema.String,
    retryAt: Schema.optional(Schema.Number),
  }),
]);
export type ProjectBoardResult = typeof ProjectBoardResult.Type;
