import { isDispatchEnabled } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { ScopedSwitch } from "../../../components/settings/ScopedSwitch";
import { useSettingsScope } from "../../../components/settings/SettingsScopeContext";
import { SettingsRow, SettingsSection } from "../../../components/settings/settingsLayout";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../../components/settings/useScopedSettings";
import { Button } from "../../../components/ui/button";
import { stackedThreadToast, toastManager } from "../../../components/ui/toast";

/** Dispatch's machine-wide switches; a project's overrides live in `CoordinatorReadySetting`. */
export function DispatchSettings() {
  const gt = useGT();
  const { scope } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (scope.kind === "project" || scope.kind === "checkout") return null;
  return (
    <SettingsSection id="dispatch" title={gt("Dispatch")}>
      <SettingsRow
        title={gt("Dispatch")}
        serverScoped
        settingKeys={["dispatchEnabled"]}
        description={gt(
          "Show Dispatch features and run its automations. Saved layouts and links are kept when disabled.",
        )}
        control={
          <ScopedSwitch
            settingKeys={["dispatchEnabled"]}
            checked={settings.dispatchEnabled}
            onCheckedChange={(dispatchEnabled) => updateSettings({ dispatchEnabled })}
            aria-label={gt("Dispatch")}
          />
        }
      />
      {isDispatchEnabled({ settings }) ? <CoordinatorRows /> : null}
      <VanillaUpstreamRow />
    </SettingsSection>
  );
}

function VanillaUpstreamRow() {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const switchToUpstream =
    typeof window === "undefined" ? undefined : window.desktopBridge?.switchToUpstreamChannel;
  if (!switchToUpstream) return null;

  const handleSwitch = () => {
    if (pending) return;
    setPending(true);
    void switchToUpstream()
      .then((result) => {
        toastManager.add(
          stackedThreadToast({
            type: result.ok ? "success" : "error",
            title: result.ok
              ? gt("Switched to vanilla upstream")
              : gt("Could not switch to vanilla upstream"),
            description: result.message,
          }),
        );
      })
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Could not switch to vanilla upstream"),
            description: error instanceof Error ? error.message : String(error),
          }),
        );
      })
      .finally(() => setPending(false));
  };

  return (
    <SettingsRow
      title={gt("Vanilla upstream")}
      description={gt(
        "Switch the next launch to vanilla upstream T3 Code and back up fork settings. Use T3 Code Switcher or t3-channel fork to return.",
      )}
      control={
        <Button variant="outline" size="sm" disabled={pending} onClick={handleSwitch}>
          {pending ? gt("Switching...") : gt("Switch to upstream")}
        </Button>
      }
    />
  );
}

export function CoordinatorReadySetting() {
  const gt = useGT();
  const { scope, targets } = useSettingsScope();
  const settings = useScopedSettings();
  if (
    (scope.kind !== "project" && scope.kind !== "checkout") ||
    scope.members.length !== 1 ||
    targets.length !== 1 ||
    !isDispatchEnabled({ settings })
  )
    return null;
  return (
    <SettingsSection title={gt("Dispatch")}>
      <CoordinatorRows />
    </SettingsSection>
  );
}

function CoordinatorRows() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <>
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
    </>
  );
}
