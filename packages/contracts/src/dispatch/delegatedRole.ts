import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { ProjectId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProviderOptionSelection } from "../model.ts";
import { ProviderInstanceId } from "../providerInstance.ts";

export const DelegationModelRole = Schema.Literals([
  "implementation",
  "scientific",
  "research",
  "scientific_research",
  "review",
  "scientific_review",
  "design",
  "test",
  "writer",
]);
export type DelegationModelRole = typeof DelegationModelRole.Type;
export const isDelegationModelRole = Schema.is(DelegationModelRole);

export const OrchestratorMcpTaskRole = Schema.Literals([
  ...DelegationModelRole.literals,
  "general",
  "orchestrator",
]);
export type OrchestratorMcpTaskRole = typeof OrchestratorMcpTaskRole.Type;

export function delegatedLeafSkill(role: OrchestratorMcpTaskRole | undefined) {
  switch (role) {
    case "review":
    case "scientific_review":
      return "role-reviewer";
    case "implementation":
      return "role-software";
    case "scientific":
      return "role-scientific";
    case "design":
      return "role-architect";
    case "writer":
      return "role-writer";
    case "research":
      return "role-researcher";
    case "scientific_research":
      return "role-scientific-researcher";
    case "test":
      return "role-tester";
    default:
      return undefined;
  }
}

export const DelegationComplexity = Schema.Literals(["light", "routine", "complex"]);
export type DelegationComplexity = typeof DelegationComplexity.Type;

export const RoleModel = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  effort: Schema.optionalKey(
    Schema.Union([ProviderOptionSelection, Schema.Literal("orchestrator")]),
  ),
});
export type RoleModel = typeof RoleModel.Type;

const RoleModelLevels = Schema.Record(DelegationComplexity, Schema.optionalKey(RoleModel));
const CompatibleRoleModelLevels = Schema.Union([RoleModel, RoleModelLevels]).pipe(
  Schema.decodeTo(
    Schema.toType(RoleModelLevels),
    SchemaTransformation.transform({
      decode: (value) => ("instanceId" in value ? { routine: value, complex: value } : value),
      encode: (value) => value,
    }),
  ),
);

export const RoleModels = Schema.Record(
  DelegationModelRole,
  Schema.optionalKey(CompatibleRoleModelLevels),
);

/** The worker roles of the owner's `role-models.json`, each with a routine and a complex slot. */
export const WorkerRole = Schema.Literals([
  "scout",
  "operator",
  "designer",
  "tester",
  "builder",
  "reviewer",
  "researcher",
  "architect",
  "writer",
]);
export type WorkerRole = typeof WorkerRole.Type;

export const WorkerComplexity = Schema.Literals(["routine", "complex"]);
export type WorkerComplexity = typeof WorkerComplexity.Type;

export const WorkerRoleModels = Schema.Record(
  WorkerRole,
  Schema.optionalKey(Schema.Record(WorkerComplexity, Schema.optionalKey(RoleModel))),
);
export type WorkerRoleModels = typeof WorkerRoleModels.Type;

/** The resolved `role-models.json`: the repo's own table, else the global one. */
export const RoleModelsTable = Schema.Struct({
  source: Schema.Literals(["repo", "global", "none"]),
  path: Schema.NullOr(Schema.String),
  coordinator: Schema.NullOr(RoleModel),
  roles: WorkerRoleModels,
});
export type RoleModelsTable = typeof RoleModelsTable.Type;

export const RoleModelsTableInput = Schema.Struct({ projectId: Schema.optionalKey(ProjectId) });
export type RoleModelsTableInput = typeof RoleModelsTableInput.Type;

const WORKER_ROLE_FOR: Record<DelegationModelRole, WorkerRole> = {
  implementation: "builder",
  scientific: "builder",
  research: "researcher",
  scientific_research: "researcher",
  review: "reviewer",
  scientific_review: "reviewer",
  design: "architect",
  test: "tester",
  writer: "writer",
};

/** The table slot a `delegate_task` role and complexity route to; `light` is routine. */
export function workerRoleModel(
  roles: WorkerRoleModels | undefined,
  role: DelegationModelRole,
  complexity: DelegationComplexity = "routine",
): RoleModel | undefined {
  return roles?.[WORKER_ROLE_FOR[role]]?.[complexity === "complex" ? "complex" : "routine"];
}
