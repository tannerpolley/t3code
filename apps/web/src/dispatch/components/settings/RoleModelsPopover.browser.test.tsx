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
const piId = ProviderInstanceId.make("pi");
const astra = { slug: "gpt-6.2-astra", name: "GPT-6.2-Astra", isCustom: false, capabilities: null };
const opus = {
  slug: "claude-opus-5-5",
  name: "Claude Opus 5.5",
  isCustom: false,
  capabilities: null,
};
const piDefault = { slug: "default", name: "Pi default", isCustom: false, capabilities: null };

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

it("groups the role models in sections and saves or clears a Light pick", async () => {
  await page.viewport(1280, 800);
  const environmentId = EnvironmentId.make("role-models");
  const codex = { instanceId: codexId, model: astra.slug, effort: "orchestrator" } as const;
  const claude = { instanceId: claudeId, model: opus.slug };
  const pi = { instanceId: piId, model: piDefault.slug };
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    roleModels: {
      implementation: { routine: codex, complex: claude },
      scientific: { routine: claude },
      research: { routine: pi, complex: codex },
      design: { routine: claude },
    },
  };
  const initialValues = [
    [serverEnvironment.configValueAtom(environmentId), null, { skipInitialRun: true }],
    [settingsAtom, settings, { skipInitialRun: true }],
    [
      providersIgnoringCheckedAtAtom(environmentId),
      [
        provider(codexId, "codex", astra),
        provider(claudeId, "claudeAgent", opus),
        provider(piId, "pi", piDefault),
      ],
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
    const heading = dialog.getByText(header, { exact: true });
    await expect.element(heading).toBeVisible();
    expect(getComputedStyle(heading.element()).textAlign).toBe("center");
  }
  await expect
    .element(dialog.getByRole("combobox", { name: "Coordinator provider: Use thread model" }))
    .toBeVisible();
  const group = (name: string) => dialog.getByRole("group", { name, exact: true });
  const section = (name: string) => dialog.getByRole("button", { name, exact: true });
  await expect.element(section("Software")).toHaveAttribute("aria-expanded", "true");
  for (const [name, roles] of [
    ["Science", ["Scientific", "Scientific Reviewer", "Scientific Research"]],
    ["Shared", ["Architect", "Tester", "Writer"]],
  ] as const) {
    await expect.element(section(name)).toHaveAttribute("aria-expanded", "false");
    for (const role of roles) await expect.element(group(role)).not.toBeInTheDocument();
    section(name).element().focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(section(name)).toHaveAttribute("aria-expanded", "true");
    for (const role of roles) await expect.element(group(role)).toBeInTheDocument();
  }
  await expect
    .element(dialog.getByRole("combobox", { name: "Architect (Routine) provider: Claude" }))
    .toBeInTheDocument();
  const scientificReviewer = group("Scientific Reviewer");
  await expect.element(scientificReviewer.getByText("Reviewer", { exact: true })).toBeVisible();
  for (const level of ["Light", "Routine", "Complex"]) {
    await expect
      .element(
        scientificReviewer.getByRole("combobox", {
          name: `Scientific Reviewer (${level}) provider: Coordinator decides`,
        }),
      )
      .toBeInTheDocument();
  }
  await scientificReviewer
    .getByRole("combobox", { name: "Scientific Reviewer (Routine) provider: Coordinator decides" })
    .click();
  await page.getByRole("option", { name: "Claude", exact: true }).click();
  expect(updateSettings.mock.calls[0]?.[0]).toEqual({
    roleModels: { scientific_review: { routine: { ...claude, effort: "orchestrator" } } },
  });
  flushSettingsUpdates();
  await section("Science").click();
  await expect.element(scientificReviewer).not.toBeInTheDocument();
  updateSettings.mockClear();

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
  for (const name of ["Coordinator decides", "Codex", "Claude"]) {
    const option = page.getByRole("option", { name, exact: true });
    await expect.element(option).toBeVisible();
    expect(option.element().querySelector("svg, img")).not.toBeNull();
  }
  await userEvent.keyboard("{Escape}");

  const software = group("Software");
  // The provider's own name is dropped; a model brand that differs from it stays.
  for (const [scope, roleName, level, model] of [
    [software, "Software", "Routine", "GPT-6.2-Astra"],
    [software, "Software", "Complex", "Opus 5.5"],
    [group("Software Research"), "Software Research", "Routine", "default"],
  ] as const) {
    const modelTrigger = scope.getByRole("combobox", { name: `${roleName} (${level}) model` });
    await expect.element(modelTrigger).toBeVisible();
    expect(modelTrigger.element().textContent).toBe(model);
    await modelTrigger.click();
    await expect.element(page.getByRole("option", { name: model, exact: true })).toBeVisible();
    await userEvent.keyboard("{Escape}");
  }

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
  await expect.element(emptyLightTrigger).toBeVisible();
  await expect.element(codexTrigger).toBeVisible();
});
