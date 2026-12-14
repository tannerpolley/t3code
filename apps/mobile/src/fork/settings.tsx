import { useGT } from "gt-react-native";

import { AppText as Text } from "../components/ui/AppText";
import { SettingsSwitchRow } from "../features/settings/components/SettingsSwitchRow";
import { useForkBoringSidebarPreferences } from "../features/threads/fork-boring-sidebar";
import { saveMobilePreferences } from "../state/preferences";
import { useAtomCommand } from "../state/use-atom-command";

/** The fork's Labs switches, listed under the Boring sidebar switch while it is on. */
export function ForkBoringSidebarSettingsRows() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const { customRowLayout, sectionsEnabled, dynamicFolderIcons } =
    useForkBoringSidebarPreferences();
  return (
    <>
      <SettingsSwitchRow
        icon="text.alignleft"
        label={gt`Use custom thread row layout`}
        subtitle={gt`Render folder threads with your Thread rows layout (omitting project icon and name).`}
        value={customRowLayout}
        onValueChange={(value) => {
          void savePreferences({ boringSidebarCustomRowLayout: value });
        }}
      />
      <SettingsSwitchRow
        icon="folder"
        label={gt`Project sections`}
        value={sectionsEnabled}
        onValueChange={(value) => {
          void savePreferences({ boringSidebarSectionsEnabled: value });
        }}
      />
      <SettingsSwitchRow
        icon="folder.open"
        label={gt`Dynamic folder icons`}
        subtitle={gt`Projects using the folder icon show an open folder while expanded and a closed folder while collapsed. Custom colors and other icons stay unchanged.`}
        value={dynamicFolderIcons}
        onValueChange={(value) => {
          void savePreferences({ boringSidebarDynamicFolderIcons: value });
        }}
      />
    </>
  );
}

export function ForkBoringSidebarSettingsNote() {
  const gt = useGT();
  return (
    <Text className="px-2 text-sm text-foreground-muted">
      {gt`Project sections shows the sections you create in the desktop or web app.`}
    </Text>
  );
}
