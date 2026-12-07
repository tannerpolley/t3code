// Fork: see apps/server/src/relay/DesktopIdleNotifications.ts.
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";

import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const MINUTE_CHOICES = [0, 1, 5, 10, 15, 30];

export function DesktopIdleNotificationsRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const minutes = useScopedSettings().mobileNotifyAfterDesktopIdleMinutes;
  const updateSettings = useUpdateScopedSettings();
  const label = (value: number) => {
    if (value === 0) return gt`Off`;
    if (value === 1) return gt`After 1 minute`;
    return gt`After ${{ value }} minutes`;
  };

  return (
    <SettingsRow
      {...setting("mobile-notify-desktop-idle")}
      description={
        <T>
          Hold phone alerts until this computer has been idle. Needs the desktop app running the
          server; otherwise alerts arrive right away.
        </T>
      }
      resetAction={
        minutes !== DEFAULT_UNIFIED_SETTINGS.mobileNotifyAfterDesktopIdleMinutes ? (
          <SettingResetButton
            ariaLabel={gt`Reset phone alerts when away to default`}
            onClick={() =>
              updateSettings({
                mobileNotifyAfterDesktopIdleMinutes:
                  DEFAULT_UNIFIED_SETTINGS.mobileNotifyAfterDesktopIdleMinutes,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={String(minutes)}
          onValueChange={(value) =>
            updateSettings({ mobileNotifyAfterDesktopIdleMinutes: Number(value) })
          }
        >
          <SelectTrigger
            size="sm"
            className="w-full sm:w-44"
            aria-label={gt`Phone alerts when away`}
          >
            <SelectValue>{label(minutes)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {MINUTE_CHOICES.map((value) => (
              <SelectItem hideIndicator key={value} value={String(value)}>
                {label(value)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
