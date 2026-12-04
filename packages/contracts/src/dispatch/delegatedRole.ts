import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { TrimmedNonEmptyString } from "../baseSchemas.ts";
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
