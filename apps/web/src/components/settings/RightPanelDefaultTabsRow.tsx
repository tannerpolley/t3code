import { RightPanelDefaultSurface } from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const TAB_LABELS = {
  files: msg("Files"),
  diff: msg("Changes"),
  issues: msg("Issues"),
  "project-issues": msg("Project"),
} satisfies Record<RightPanelDefaultSurface, string>;

export function RightPanelDefaultTabsRow() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const selected = useClientSettings((settings) => settings.rightPanelDefaultSurfaces);
  const enabled = selected.length;
  return (
    <SettingsRow
      {...searchableSetting("right-panel-default-tabs")}
      description={gt`Tabs added to the side panel of every thread. They don't open the panel.`}
      resetAction={
        enabled > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Reset default side panel tabs`}
            onClick={() => updateClientSettings({ rightPanelDefaultSurfaces: [] })}
          />
        ) : null
      }
      control={
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between sm:w-40"
                aria-label={gt`Default side panel tabs: ${{ enabled }} of ${{ total: RightPanelDefaultSurface.literals.length }} on`}
              />
            }
          >
            <T>
              <Var>{enabled}</Var> of <Var>{RightPanelDefaultSurface.literals.length}</Var> on
            </T>
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>
                <T>Default side panel tabs</T>
              </MenuGroupLabel>
              {RightPanelDefaultSurface.literals.map((kind) => (
                <MenuCheckboxItem
                  key={kind}
                  checked={selected.includes(kind)}
                  onCheckedChange={(checked) =>
                    updateClientSettings({
                      rightPanelDefaultSurfaces: checked
                        ? [...selected, kind]
                        : selected.filter((entry) => entry !== kind),
                    })
                  }
                >
                  {m(TAB_LABELS[kind])}
                </MenuCheckboxItem>
              ))}
            </MenuGroup>
          </MenuPopup>
        </Menu>
      }
    />
  );
}
