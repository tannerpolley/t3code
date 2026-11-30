import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type SidebarLayoutMutation,
} from "@t3tools/contracts";
import { createSidebarLayoutStates } from "@t3tools/client-runtime/state/sidebar-visibility";
import { useGT } from "gt-react";

import { toastManager } from "../../components/ui/toast";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const layoutStates = createSidebarLayoutStates(serverEnvironment);

export function useSidebarLayout(environments: readonly EnvironmentId[]) {
  const readable = useEnvironmentsWithScope(
    environments.map((environmentId) => ({ environmentId })),
    AuthOrchestrationReadScope,
  );
  const states = useAtomValue(
    layoutStates(environmentIdsKey(environments.filter((id) => readable.has(id)))),
  );
  const byEnvironment = new Map(states.map((state) => [state.environmentId, state]));
  const update = useAtomCommand(serverEnvironment.updateSidebarLayout, { reportFailure: false });
  const gt = useGT();
  const change = async (environmentId: EnvironmentId, mutation: SidebarLayoutMutation) => {
    const state = byEnvironment.get(environmentId);
    if (!state?.record || !state.writable) return false;
    const result = await update({
      environmentId,
      input: { revision: state.record.revision, mutation },
    });
    if (result._tag === "Success") return true;
    toastManager.add({ type: "error", title: gt("Could not save sidebar layout. Try again.") });
    return false;
  };
  return { byEnvironment, change };
}
