import { isDispatchEnabled } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { ScopedSwitch } from "../../../components/settings/ScopedSwitch";
import { useSettingsScope } from "../../../components/settings/SettingsScopeContext";
import { SettingsRow, SettingsSection } from "../../../components/settings/settingsLayout";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../../components/settings/useScopedSettings";

export function CoordinatorReadySetting() {
  const gt = useGT();
  const { scope, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (
    (scope.kind !== "project" && scope.kind !== "checkout") ||
    scope.members.length !== 1 ||
    targets.length !== 1 ||
    !isDispatchEnabled({ settings })
  )
    return null;
  return (
    <SettingsSection title={gt("Dispatch")}>
      <SettingsRow
        title={gt("Coordinator Ready pickup")}
        description={gt(
          "Offer issues in the mapped Ready status to the project's main idle thread (pinned first, otherwise oldest) when the active column has capacity.",
        )}
        serverScoped
        settingKeys={["coordinatorReadyPickup"]}
        control={
          <ScopedSwitch
            settingKeys={["coordinatorReadyPickup"]}
            checked={settings.coordinatorReadyPickup}
            onCheckedChange={(coordinatorReadyPickup) => updateSettings({ coordinatorReadyPickup })}
            aria-label={gt("Coordinator Ready pickup")}
          />
        }
      />
      <SettingsRow
        title={gt("Verify delegated tasks")}
        description={gt(
          "Review each worktree task's committed result against its prompt before waking the coordinator, with up to 2 fix rounds.",
        )}
        serverScoped
        settingKeys={["verifyDelegatedTasks"]}
        control={
          <ScopedSwitch
            settingKeys={["verifyDelegatedTasks"]}
            checked={settings.verifyDelegatedTasks}
            onCheckedChange={(verifyDelegatedTasks) => updateSettings({ verifyDelegatedTasks })}
            aria-label={gt("Verify delegated tasks")}
          />
        }
      />
    </SettingsSection>
  );
}
