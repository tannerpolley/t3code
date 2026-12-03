import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { Button } from "~/components/ui/button";
import { SharedTooltipProvider } from "~/components/ui/shared-tooltip";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { render } from "../../../../test/render";
import { RoleModelsPopover } from "./RoleModelsPopover";

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

const updateSettings = vi.hoisted(() => vi.fn());
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useUpdateEnvironmentSettings: () => updateSettings,
}));

const settingsAtom = Atom.make<ServerSettings | null>(null);
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => settingsAtom,
    },
  };
});

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const astra = { slug: "gpt-6.2-astra", name: "GPT-6.2-Astra", isCustom: false, capabilities: null };
const opus = {
  slug: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  isCustom: false,
  capabilities: null,
};

function provider(
  instanceId: ProviderInstanceId,
  driver: string,
  model: ServerProvider["models"][number],
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00Z",
    models: [model],
    slashCommands: [],
    skills: [],
  };
}

it("labels the role models and saves or clears an optional Light pick", async () => {
  await page.viewport(1280, 800);
  const environmentId = EnvironmentId.make("role-models");
  const codex = { instanceId: codexId, model: astra.slug, effort: "orchestrator" } as const;
  const claude = { instanceId: claudeId, model: opus.slug };
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    roleModels: {
      implementation: { routine: codex, complex: claude },
      scientific: { routine: claude },
      research: { complex: codex },
      design: { routine: claude },
    },
  };
  const initialValues = [
    [serverEnvironment.configValueAtom(environmentId), null, { skipInitialRun: true }],
    [settingsAtom, settings, { skipInitialRun: true }],
    [
      providersIgnoringCheckedAtAtom(environmentId),
      [provider(codexId, "codex", astra), provider(claudeId, "claudeAgent", opus)],
      { skipInitialRun: true },
    ],
  ] as const;
  using resources = new DisposableStack();
  const registry = resources.adopt(AtomRegistry.make({ initialValues }), (registry) =>
    registry.dispose(),
  );
  for (const [atom] of initialValues) resources.defer(registry.mount<unknown>(atom));
  const pendingSettingsUpdates: Array<() => void> = [];
  const flushSettingsUpdates = () => {
    for (const apply of pendingSettingsUpdates.splice(0)) apply();
  };
  updateSettings
    .mockReset()
    .mockImplementation((patch: ServerSettingsPatch, { onSaved }: { onSaved: () => void }) => {
      pendingSettingsUpdates.push(() =>
        registry.set(settingsAtom, applyServerSettingsPatch(registry.get(settingsAtom)!, patch)),
      );
      onSaved();
    });
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SharedTooltipProvider>
        <RoleModelsPopover environmentId={environmentId} trigger={<Button>Configure</Button>} />
      </SharedTooltipProvider>
    </RegistryContext.Provider>,
  );
  await screen.getByRole("button", { name: "Role models" }).click();
  const dialog = page.getByRole("dialog", { name: "Role models" });
  for (const header of ["Provider", "Model", "Effort"]) {
    await expect.element(dialog.getByText(header, { exact: true })).toBeVisible();
  }
  await expect
    .element(dialog.getByRole("combobox", { name: "Coordinator provider: Use thread model" }))
    .toBeVisible();
  await expect
    .element(dialog.getByRole("combobox", { name: "Architect (Routine) provider: Claude" }))
    .toBeVisible();
  await expect
    .element(dialog.getByRole("combobox", { name: "Scientific (Routine) provider: Claude" }))
    .toBeVisible();

  const codexTrigger = dialog.getByRole("combobox", {
    name: "Software (Routine) provider: Codex",
  });
  await expect.element(codexTrigger).toBeVisible();
  expect(codexTrigger.element().textContent).toBe("");
  expect(codexTrigger.element().querySelector("svg, img")).not.toBeNull();
  await codexTrigger.hover();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')).toHaveTextContent(
      "Codex",
    ),
  );

  await codexTrigger.click();
  await expect.element(page.getByRole("option", { name: "Coordinator decides" })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  for (const role of ["Software Research", "Scientific Research"]) {
    const group = dialog.getByRole("group", { name: role, exact: true });
    await expect.element(group.getByRole("button", { name: "+ Light" })).toBeVisible();
    await expect.element(group.getByText("Light", { exact: true })).not.toBeInTheDocument();
  }

  const software = dialog.getByRole("group", { name: "Software", exact: true });
  await software.getByRole("button", { name: "+ Light" }).click();
  const emptyLightTrigger = software.getByRole("combobox", {
    name: "Software (Light) provider: Same as Routine",
  });
  const emptyLightElement = emptyLightTrigger.element();
  await emptyLightTrigger.click();
  await page.getByRole("option", { name: "Claude", exact: true }).click();
  expect(updateSettings.mock.calls[0]?.[0]).toEqual({
    roleModels: { implementation: { light: { ...claude, effort: "orchestrator" } } },
  });
  await expect.element(emptyLightTrigger).toBeVisible();
  expect(emptyLightTrigger.element()).toBe(emptyLightElement);
  flushSettingsUpdates();
  const light = software.getByRole("combobox", { name: "Software (Light) provider: Claude" });
  await expect.element(light).toBeVisible();
  expect(light.element()).toBe(emptyLightElement);
  expect(
    light.element().compareDocumentPosition(codexTrigger.element()) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();

  await light.click();
  await page.getByRole("option", { name: "Same as Routine" }).click();
  expect(updateSettings.mock.calls[1]?.[0]).toEqual({
    roleModels: { implementation: { light: null } },
  });
  flushSettingsUpdates();
  await expect.element(software.getByRole("button", { name: "+ Light" })).toBeVisible();
  await expect.element(light).not.toBeInTheDocument();
  await expect.element(codexTrigger).toBeVisible();
});
