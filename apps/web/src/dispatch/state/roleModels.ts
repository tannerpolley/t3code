import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime";

/** The role-models.json that governs a project, or the global one without a project. */
export const roleModelsTable = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:role-models",
  tag: WS_METHODS.serverGetRoleModels,
  staleTimeMs: 5_000,
  idleTtlMs: 60_000,
});
