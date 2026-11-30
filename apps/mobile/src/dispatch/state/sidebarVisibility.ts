import { isDispatchEnabled } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  createSidebarLayoutStates,
  sidebarVisibility,
  sidebarVisibilityMutation,
} from "@t3tools/client-runtime/state/sidebar-visibility";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type SidebarLayoutMutation,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Alert } from "react-native";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments } from "../../state/workspace";

const layoutStates = createSidebarLayoutStates(serverEnvironment);

export function useSidebarVisibility(projects: readonly EnvironmentProject[]) {
  const gt = useGT();
  const configs = useServerConfigs();
  const environments = useWorkspaceEnvironments();
  const readable = useEnvironmentsWithScope(environments, AuthOrchestrationReadScope);
  const states = useAtomValue(
    layoutStates(
      environments
        .filter(
          ({ environmentId }) =>
            readable.has(environmentId) &&
            isDispatchEnabled(configs.get(environmentId)) &&
            configs.get(environmentId)?.sidebarVisibility,
        )
        .map(({ environmentId }) => environmentId)
        .join("\n"),
    ),
  );
  const connected = new Set(
    environments
      .filter((environment) => environment.connectionState === "connected")
      .map((environment) => environment.environmentId),
  );
  const writable = new Map(
    states.flatMap((state) =>
      state.record && state.writable && connected.has(state.environmentId)
        ? [[state.environmentId, state.record] as const]
        : [],
    ),
  );
  const layouts = new Map(
    states.flatMap((state) =>
      state.record ? [[state.environmentId, state.record.layout] as const] : [],
    ),
  );
  const visibility = sidebarVisibility(layouts, projects);
  const update = useAtomCommand(serverEnvironment.updateSidebarLayout, { reportFailure: false });
  const change = async (environmentId: EnvironmentId, mutation: SidebarLayoutMutation) => {
    const record = writable.get(environmentId);
    if (!record) return;
    const result = await update({ environmentId, input: { revision: record.revision, mutation } });
    if (result._tag === "Failure") Alert.alert(gt("Could not save sidebar layout. Try again."));
  };
  const environmentLabel = (id: EnvironmentId) =>
    layouts.size > 1
      ? environments.find((environment) => environment.environmentId === id)?.environmentLabel
      : undefined;
  const hiddenItems = visibility.hiddenItems.map((target) => ({
    ...target,
    environmentLabel: environmentLabel(target.environmentId),
    writable: writable.has(target.environmentId),
    run: () => void change(target.environmentId, sidebarVisibilityMutation(target)),
  }));
  const hideableItems = visibility.visibleTargets
    .filter((target) => writable.has(target.environmentId))
    .map((target) => ({
      ...target,
      environmentLabel: environmentLabel(target.environmentId),
      run: () => void change(target.environmentId, sidebarVisibilityMutation(target)),
    }));
  const showHidden = () => {
    const ids = new Set(
      hiddenItems.filter((item) => item.writable).map((item) => item.environmentId),
    );
    for (const id of ids) void change(id, { type: "showHidden" });
  };
  return { visibility, hiddenItems, hideableItems, showHidden };
}
