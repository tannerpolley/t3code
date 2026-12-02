import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, type ProjectMemoryEntry } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import "~/index.css";
import { ProjectMemoryPanel } from "./ProjectMemoryPanel";

const { entries, save, remove } = vi.hoisted(() => ({
  entries: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("../../state/projectMemory", () => {
  const allowed = Atom.make(true);
  return {
    projectMemory: {
      entries,
      save: { permissionAtom: () => allowed, label: "save" },
      remove: { permissionAtom: () => allowed, label: "remove" },
    },
  };
});
vi.mock("~/state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: ({ label }: { label: string }) => (label === "save" ? save : remove),
}));

it("shows live entries and lets the owner add, edit, and delete an entry", async () => {
  using resources = new DisposableStack();
  const registry = resources.adopt(AtomRegistry.make(), (value) => value.dispose());
  const list = Atom.make(AsyncResult.success<readonly ProjectMemoryEntry[]>([]));
  const environmentId = EnvironmentId.make("memory-test");
  const projectId = ProjectId.make("memory-test");
  entries.mockReturnValue(list);
  save
    .mockReset()
    .mockImplementation(
      ({ input }: { input: Omit<ProjectMemoryEntry, "key"> & { key?: string } }) => {
        const next = { key: input.key ?? "memory-key", title: input.title, body: input.body };
        registry.set(list, AsyncResult.success([next]));
        return Promise.resolve({ _tag: "Success", value: next });
      },
    );
  remove.mockReset().mockImplementation(() => {
    registry.set(list, AsyncResult.success([]));
    return Promise.resolve({ _tag: "Success" });
  });
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <ProjectMemoryPanel environmentId={environmentId} projectId={projectId} />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText(/Project memory is empty/)).toBeVisible();
  await screen.getByRole("button", { name: "Add memory entry" }).click();
  const add = page.getByRole("dialog", { name: "Add memory entry" });
  await add.getByRole("textbox", { name: "Entry title" }).fill("Storage decision");
  await add.getByRole("textbox", { name: "Memory entry" }).fill("Use SQLite.");
  await add.getByRole("button", { name: "Save" }).click();
  await screen.getByText("Storage decision", { exact: true }).click();
  await expect.element(screen.getByText("Use SQLite.", { exact: true })).toBeVisible();
  expect(save).toHaveBeenCalledWith({
    environmentId,
    input: { projectId, title: "Storage decision", body: "Use SQLite." },
  });

  await screen.getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog", { name: "Edit memory entry" });
  await edit.getByRole("textbox", { name: "Memory entry" }).fill("Use the environment database.");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect.element(screen.getByText("Use the environment database.")).toBeVisible();
  expect(save).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      projectId,
      title: "Storage decision",
      key: "memory-key",
      body: "Use the environment database.",
    },
  });

  await screen.getByRole("button", { name: "Delete" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete memory entry?" });
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect.element(screen.getByText(/Project memory is empty/)).toBeVisible();
  expect(remove).toHaveBeenCalledWith({ environmentId, input: { projectId, key: "memory-key" } });
});
