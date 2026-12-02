import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime";

export const projectMemory = {
  entries: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:project-memory",
    tag: WS_METHODS.projectMemorySubscribe,
  }),
  save: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "project-memory:save",
    tag: WS_METHODS.projectMemorySave,
  }),
  remove: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "project-memory:delete",
    tag: WS_METHODS.projectMemoryDelete,
  }),
};
