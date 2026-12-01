import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "~/connection/runtime";

export const projectBoard = {
  watch: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:project-board",
    tag: WS_METHODS.projectBoardSubscribe,
  }),
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "project-board:create",
    tag: WS_METHODS.projectBoardCreate,
  }),
  move: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "project-board:move",
    tag: WS_METHODS.projectBoardMove,
  }),
};
