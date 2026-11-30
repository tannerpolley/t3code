import { useAtomValue } from "@effect/atom-react";
import { REFRESH_TRAY_USAGE_ACTION, type DesktopTrayUsage } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

import { registerMenuAction } from "../../shortcuts/dispatcher";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const trayUsageAtom = Atom.make((get): DesktopTrayUsage | null => {
  const environmentId = get(localEnvironmentIdAtom);
  if (environmentId === null) return null;
  const presentation = get(environmentPresentations.presentationAtom(environmentId));
  if (presentation?.connection.phase !== "connected") return null;
  const config = get(serverEnvironment.configValueAtom(environmentId));
  if (!config) return null;

  const providers = config.providers.filter(
    (provider) =>
      provider.enabled && provider.installed && provider.auth.status !== "unauthenticated",
  );
  const reports = (driver: "codex" | "antigravity") =>
    providers.flatMap((provider) => {
      const usage = provider.usageLimits;
      if (provider.driver !== driver || !usage || usage.unavailable) return [];
      return [
        {
          label: provider.displayName ?? (driver === "codex" ? "Codex" : "Antigravity"),
          checkedAt: usage.checkedAt,
          windows: usage.windows,
          ...(usage.creditBalance ? { creditBalance: usage.creditBalance } : {}),
        },
      ];
    });

  const antigravityIds = new Set(
    config.providers
      .filter((provider) => provider.enabled && provider.driver === "antigravity")
      .map((provider) => provider.instanceId),
  );
  const externalAntigravity = (config.usageLimitSources ?? []).flatMap((source) =>
    source.error
      ? []
      : (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId && antigravityIds.has(account.providerInstanceId)
            ? [{ label: account.label, checkedAt: source.checkedAt, windows: account.windows }]
            : [],
        ),
  );

  return {
    codex: reports("codex"),
    antigravity: [...reports("antigravity"), ...externalAntigravity],
  };
}).pipe(Atom.withLabel("web-desktop-tray-usage"));

export function DesktopTrayUsageCoordinator() {
  const usage = useAtomValue(trayUsageAtom);
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish to the native tray when the server report or connection changes.
  useEffect(() => {
    void window.desktopBridge?.setTrayUsage?.(usage).catch(() => {});
  }, [usage]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Connect the native tray command to the local server.
  useEffect(
    () =>
      registerMenuAction(REFRESH_TRAY_USAGE_ACTION, () => {
        if (environmentId !== null) void refreshProviders({ environmentId, input: {} });
      }),
    [environmentId, refreshProviders],
  );

  return null;
}
