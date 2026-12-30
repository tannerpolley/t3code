import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { SettingResetButton, SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";
import { Switch } from "../../components/ui/switch";

/** Nested under the Boring sidebar row in Settings → General. */
export function ForkBoringSidebarSettingsRows() {
  return (
    <>
      <BoringSidebarCustomRowLayoutRow />
      <BoringSidebarSectionsRow />
      <BoringSidebarDynamicFolderIconsRow />
    </>
  );
}

function BoringSidebarCustomRowLayoutRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar-custom-row-layout")}
      devicePreference
      className="px-0 py-2 sm:px-0"
      description={gt`Render folder threads with your full Sidebar thread rows layout from Appearance (omitting project icon and name).`}
      control={
        <Switch
          checked={settings.boringSidebarCustomRowLayout}
          onCheckedChange={(checked) =>
            updateSettings({ boringSidebarCustomRowLayout: Boolean(checked) })
          }
          aria-label={gt`Use custom thread row layout`}
        />
      }
    />
  );
}

function BoringSidebarSectionsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar-sections")}
      devicePreference
      className="px-0 py-2 sm:px-0"
      description={gt`Group project folders into named sections you can reorder. Right-click a project folder to add it to one.`}
      control={
        <Switch
          checked={settings.boringSidebarSectionsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ boringSidebarSectionsEnabled: Boolean(checked) })
          }
          aria-label={gt`Project sections`}
        />
      }
    />
  );
}

function BoringSidebarDynamicFolderIconsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar-dynamic-folder-icons")}
      devicePreference
      className="px-0 py-2 sm:px-0"
      description={gt`Projects using the folder icon show an open folder while expanded and a closed folder while collapsed. Custom colors and other icons stay unchanged.`}
      control={
        <Switch
          checked={settings.boringSidebarDynamicFolderIcons}
          onCheckedChange={(checked) =>
            updateSettings({ boringSidebarDynamicFolderIcons: Boolean(checked) })
          }
          aria-label={gt`Dynamic folder icons`}
        />
      }
    />
  );
}

/**
 * The fork visuals row in Settings → Appearance. The panel lists its id as an Advanced target,
 * which is also where the nested child agent auto-expand search result lands.
 */
export function ForkAppearanceVisualSettingsRows() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("fork-visuals")}
      description={gt`Show child agents in the sidebar, questions as pop-ups, and inline math on the text baseline.`}
      resetAction={
        settings.forkVisualsEnabled !== DEFAULT_UNIFIED_SETTINGS.forkVisualsEnabled ? (
          <SettingResetButton
            ariaLabel={gt`Reset fork visuals to default`}
            onClick={() =>
              updateSettings({
                forkVisualsEnabled: DEFAULT_UNIFIED_SETTINGS.forkVisualsEnabled,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.forkVisualsEnabled}
          onCheckedChange={(checked) => updateSettings({ forkVisualsEnabled: Boolean(checked) })}
          aria-label={gt`Enable fork visuals`}
        />
      }
    >
      {settings.forkVisualsEnabled ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <SettingsRow
            {...searchableSetting("sidebar-lineage-auto-expand")}
            devicePreference
            className="px-0 py-2 sm:px-0"
            description={gt`Automatically expand parent threads in the sidebar when subagents or child agents are running.`}
            resetAction={
              settings.sidebarLineageAutoExpand !==
              DEFAULT_UNIFIED_SETTINGS.sidebarLineageAutoExpand ? (
                <SettingResetButton
                  ariaLabel={gt`Reset child agent auto-expand to default`}
                  onClick={() =>
                    updateSettings({
                      sidebarLineageAutoExpand: DEFAULT_UNIFIED_SETTINGS.sidebarLineageAutoExpand,
                    })
                  }
                />
              ) : null
            }
            control={
              <Switch
                checked={settings.sidebarLineageAutoExpand}
                onCheckedChange={(checked) =>
                  updateSettings({ sidebarLineageAutoExpand: Boolean(checked) })
                }
                aria-label={gt`Auto-expand child agents in sidebar`}
              />
            }
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}
