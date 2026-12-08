import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RoleModelsTable,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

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

const queried = vi.hoisted(() => ({ inputs: [] as Array<unknown>, atom: null as unknown }));
vi.mock(import("../../state/roleModels"), () => ({
  roleModelsTable: ((target: { input: unknown }) => {
    queried.inputs.push(target.input);
    return queried.atom;
  }) as never,
}));

const claudeId = ProviderInstanceId.make("claudeAgent");
const codexId = ProviderInstanceId.make("codex");

function provider(instanceId: ProviderInstanceId, driver: string): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

const table: RoleModelsTable = {
  source: "repo",
  path: "/work/app/.agents/role-models.json",
  coordinator: { instanceId: claudeId, model: "claude-opus-5-5", effort: "orchestrator" },
  roles: {
    builder: {
      routine: {
        instanceId: claudeId,
        model: "claude-sonnet-5-5",
        effort: { id: "effort", value: "high" },
      },
      complex: { instanceId: codexId, model: "gpt-6.2-sol" },
    },
  },
};

it("shows the active role-models.json read-only, with its source and every role", async () => {
  await page.viewport(1280, 800);
  const environmentId = EnvironmentId.make("role-models");
  const projectId = ProjectId.make("project:app");
  queried.atom = Atom.make(AsyncResult.success(table)).pipe(Atom.keepAlive);
  const initialValues = [
    [serverEnvironment.configValueAtom(environmentId), null, { skipInitialRun: true }],
    [
      providersIgnoringCheckedAtAtom(environmentId),
      [provider(claudeId, "claudeAgent"), provider(codexId, "codex")],
      { skipInitialRun: true },
    ],
  ] as const;
  using resources = new DisposableStack();
  const registry = resources.adopt(AtomRegistry.make({ initialValues }), (registry) =>
    registry.dispose(),
  );
  for (const [atom] of initialValues) resources.defer(registry.mount<unknown>(atom));
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SharedTooltipProvider>
        <RoleModelsPopover
          environmentId={environmentId}
          projectId={projectId}
          trigger={<Button>View</Button>}
        />
      </SharedTooltipProvider>
    </RegistryContext.Provider>,
  );
  await screen.getByRole("button", { name: "Role models" }).click();
  const dialog = page.getByRole("dialog", { name: "Role models" });

  await expect.element(dialog.getByText("Repo", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText(table.path!, { exact: true })).toBeVisible();
  expect(queried.inputs).toContainEqual({ projectId });

  await expect.element(dialog.getByText("claude-opus-5-5")).toBeVisible();
  await expect.element(dialog.getByText("Coordinator decides")).toBeVisible();
  const builder = dialog.getByRole("group", { name: "Builder", exact: true });
  await expect.element(builder.getByText("claude-sonnet-5-5")).toBeVisible();
  await expect.element(builder.getByText("high", { exact: true })).toBeVisible();
  await expect.element(builder.getByText("gpt-6.2-sol")).toBeVisible();
  await expect.element(builder.getByText("Model default")).toBeVisible();
  for (const role of ["Scout", "Reviewer", "Writer"]) {
    await expect.element(dialog.getByRole("group", { name: role, exact: true })).toBeVisible();
  }

  // Read-only: no pickers, and the note says where to edit.
  expect(dialog.element().querySelector('[role="combobox"]')).toBeNull();
  await expect.element(dialog.getByText(/~\/\.agents\/role-models\.json/)).toBeVisible();
});

it("says when no role-models.json is active", async () => {
  const environmentId = EnvironmentId.make("role-models-none");
  queried.atom = Atom.make(
    AsyncResult.success({ source: "none", path: null, coordinator: null, roles: {} }),
  ).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make({
    initialValues: [
      [serverEnvironment.configValueAtom(environmentId), null, { skipInitialRun: true }],
      [providersIgnoringCheckedAtAtom(environmentId), [], { skipInitialRun: true }],
    ],
  });
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <SharedTooltipProvider>
        <RoleModelsPopover environmentId={environmentId} trigger={<Button>View</Button>} />
      </SharedTooltipProvider>
    </RegistryContext.Provider>,
  );
  await screen.getByRole("button", { name: "Role models" }).click();
  await expect
    .element(
      page.getByRole("dialog", { name: "Role models" }).getByText("No role-models.json was found."),
    )
    .toBeVisible();
  expect(queried.inputs.at(-1)).toEqual({});
  registry.dispose();
});
