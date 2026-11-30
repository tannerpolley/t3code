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
          "Send Ready issues to the oldest active thread tagged Coordinator when it is idle.",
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
    </SettingsSection>
  );
}
