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
  starts: Schema.optional(Schema.String),
  duration: Schema.optional(Schema.Number),
});

const FieldValue = Schema.Struct({
  fieldId: Schema.String,
  values: Schema.Array(Schema.Union([Schema.String, Schema.Number])),
});

const Label = Schema.Struct({ name: Schema.String, color: Schema.String });
const PullRequest = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  title: Schema.String,
  state: Schema.String,
  isDraft: Schema.optionalKey(Schema.Boolean),
  checks: Schema.NullOr(Schema.String),
});

const Item = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["issue", "pr", "draft"]),
  title: Schema.String,
  url: Schema.String,
  number: Schema.NullOr(Schema.Number),
  state: Schema.Literals(["open", "closed", "merged"]),
  closeReason: Schema.optionalKey(Schema.String),
  blocked: Schema.optionalKey(Schema.Boolean),
  repository: Schema.String,
  author: Schema.NullOr(Schema.String),
  labels: Schema.Array(Label),
  assignees: Schema.Array(Schema.String),
  milestone: Schema.NullOr(Schema.String),
  issueType: Schema.NullOr(Schema.String),
  subIssues: Schema.NullOr(Schema.Struct({ total: Schema.Number, completed: Schema.Number })),
  pullRequest: Schema.NullOr(PullRequest),
  linkedPullRequests: Schema.optionalKey(Schema.Array(PullRequest)),
  reviewers: Schema.optionalKey(Schema.Array(Schema.String)),
  parentIssue: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ number: Schema.Number, url: Schema.String })),
  ),
  closedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  fields: Schema.Array(FieldValue),
});

export const ProjectBoard = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  url: Schema.String,
  viewer: Schema.String,
  cost: Schema.Number,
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
  views: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      filter: Schema.NullOr(Schema.String),
      settings: Schema.optionalKey(
        Schema.Struct({
          fields: Schema.NullOr(Schema.Array(Schema.String)),
          columnBy: Schema.NullOr(Schema.String),
          swimlanes: Schema.NullOr(Schema.String),
          sortBy: Schema.Array(Schema.Struct({ field: Schema.String, descending: Schema.Boolean })),
        }),
      ),
    }),
  ),
  labels: Schema.Array(Label),
  assignees: Schema.Array(Schema.String),
  milestones: Schema.Array(Schema.String),
  types: Schema.Array(Schema.String),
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
    pendingTemplate: Schema.optionalKey(DispatchTemplate),
  }),
  ProjectBoardGrant,
  Schema.Struct({
    status: Schema.Literals(["rate-limited", "failed"]),
    detail: Schema.String,
    retryAt: Schema.optional(Schema.Number),
  }),
]);
export type ProjectBoardResult = typeof ProjectBoardResult.Type;
