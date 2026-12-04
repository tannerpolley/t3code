import {
  DelegationComplexity,
  DelegationModelRole,
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
  type OrchestratorMcpTarget,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type RoleModel,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { isModelHidden } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";

export function availableRoleModels(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider>,
) {
  const { coordinator: _coordinator, ...roleModels } = settings.roleModels;
  for (const role of DelegationModelRole.literals) {
    if (roleModels[role] === undefined) continue;
    const levels = { ...roleModels[role] };
    for (const level of DelegationComplexity.literals) {
      const pick = levels[level];
      if (!pick) continue;
      const provider = providers.find((entry) => entry.instanceId === pick.instanceId);
      const builtIn = provider?.models.some(
        (model) => model.slug === pick.model && !model.isCustom,
      );
      const config = settings.providerInstances[pick.instanceId]?.config as
        | { customModels?: unknown }
        | undefined;
      const isCustom =
        !builtIn &&
        provider?.driver !== "antigravity" &&
        readCustomModelEntries(config?.customModels).some((model) => model.slug === pick.model);
      if (
        isModelHidden(
          { slug: pick.model, isCustom },
          settings.providerModelPreferences?.[pick.instanceId]?.hiddenModels,
        )
      ) {
        delete levels[level];
      }
    }
    if (levels.light || levels.routine || levels.complex) {
      roleModels[role] = levels;
    } else {
      delete roleModels[role];
    }
  }
  return roleModels;
}

export function resolveRoleModelPick(
  levels: ServerSettings["roleModels"][DelegationModelRole],
  complexity: DelegationComplexity = "routine",
) {
  return complexity === "light" ? (levels?.light ?? levels?.routine) : levels?.[complexity];
}

export function roleModelTarget(
  pick: RoleModel,
  requestedOptions: OrchestratorMcpTarget["options"],
): OrchestratorMcpTarget {
  return {
    providerInstanceId: pick.instanceId,
    model: pick.model,
    options:
      pick.effort === "orchestrator" ? (requestedOptions ?? []) : pick.effort ? [pick.effort] : [],
  };
}

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than its parent's.
 * An inherited mode the target provider does not offer steps down to the
 * broadest one it does; an explicitly requested one is refused instead.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
  target?: {
    readonly modelSelection: ModelSelection;
    readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  },
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const resolved = inherited ? parentMode : requested;
  if (runtimeModeRank(resolved) > runtimeModeRank(parentMode)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "runtime_mode_escalation_denied",
        message: `Child runtime mode ${resolved} is broader than parent mode ${parentMode}.`,
      }),
    );
  }
  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return Effect.succeed(resolved);
  }
  if (!inherited) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Provider ${target?.modelSelection.instanceId} does not offer runtime mode ${resolved}, so it would run as approval-required. Use one of: ${supported.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed(
    supported
      .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
      .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0] ??
      "approval-required",
  );
}

/** The same, for interaction modes. */
export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        }),
      )
    : Effect.succeed(resolved);
}

/** True for the option that sets an agent's own session mode. */
const isAgentModePick = (
  selection: ProviderOptionSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) =>
  // The adapter applies the synthetic mode id whether or not the probe advertised it.
  selection.id === ACP_SESSION_MODE_OPTION_ID ||
  descriptors.some((descriptor) => descriptor.id === selection.id && descriptor.role === "mode");

/**
 * An agent's own session mode can skip the approvals a runtime mode asks for, and T3 cannot rank
 * it against one. So only a full-access caller may pick one. `held` is the selection the caller
 * already runs with or the thread already has; repeating it grants nothing new.
 */
export function refuseAgentModePick(input: {
  readonly callerRuntimeMode: RuntimeMode;
  readonly picked: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly held: ReadonlyArray<ProviderOptionSelection> | undefined;
}): Effect.Effect<void, OrchestratorMcpFailure> {
  if (input.callerRuntimeMode === "full-access") return Effect.void;
  const pick = input.picked?.find(
    (selection) =>
      isAgentModePick(selection, input.descriptors) &&
      !input.held?.some((held) => held.id === selection.id && held.value === selection.value),
  );
  return pick === undefined
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: `Option ${pick.id} sets the agent's own mode, which T3 cannot hold to ${input.callerRuntimeMode}. Only a full-access caller may set it; leave it out.`,
        }),
      );
}

/** `options` without the agent's own mode, for work that starts where only full access may pick one. */
export const withoutAgentModePicks = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionSelection> | undefined =>
  options?.filter((selection) => !isAgentModePick(selection, descriptors));

/** Every option a provider instance advertises, across its models. */
export const providerOptionDescriptors = (
  provider:
    | {
        readonly models: ReadonlyArray<{
          readonly capabilities?:
            | { readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined }
            | null
            | undefined;
        }>;
      }
    | undefined,
): ReadonlyArray<ProviderOptionDescriptor> =>
  provider?.models.flatMap((model) => model.capabilities?.optionDescriptors ?? []) ?? [];

export function delegatedTaskRole(
  input: OrchestratorMcpDelegateTaskInput,
): OrchestratorMcpDelegateTaskInput["role"] {
  if (input.role !== undefined && input.role !== "general") return input.role;
  const openingLine = input.task.trimStart().split(/\r?\n/, 1)[0];
  switch (
    /^Use the role-(software|implementor|scientific|scientific-researcher|reviewer|architect|designer|writer|researcher|tester) skill\b/i
      .exec(openingLine ?? "")?.[1]
      ?.toLowerCase()
  ) {
    case "software":
    case "implementor":
      return "implementation";
    case "scientific":
      return "scientific";
    case "reviewer":
      return "review";
    case "architect":
    case "designer":
      return "design";
    case "writer":
      return "writer";
    case "researcher":
      return "research";
    case "scientific-researcher":
      return "scientific_research";
    case "tester":
      return "test";
    default:
      return input.role;
  }
}

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(input: OrchestratorMcpDelegateTaskInput): string {
  const { role, task } = input;
  if (role === undefined || role === "general") return task;
  const labels: Partial<Record<typeof role, string>> = {
    implementation: "software",
    design: "architect",
    research: "software researcher",
    scientific_research: "scientific researcher",
    review: "software reviewer",
    scientific_review: "scientific reviewer",
  };
  const label = labels[role] ?? role;
  return `Act as the ${label} sub-agent for this task.\n\n${task}`;
}
