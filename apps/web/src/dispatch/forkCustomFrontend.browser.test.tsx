// A custom frontend may run on a desktop with or without this fork's bridge methods. These fork
// surfaces have no other rendered coverage; the rest set the same bridge in their own tests.
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { PINNED_FILES_STORAGE_KEY } from "~/components/files/pinnedFiles";
import { PinnedFilesSection } from "~/components/files/PinnedFilesSection";
import { DesktopIdleNotificationsRow } from "~/components/settings/DesktopIdleNotificationsRow";
import { render, stubGlobal } from "../../test/render";

vi.mock("~/state/projects", () => {
  const listing = Atom.make(AsyncResult.initial());
  return { projectEnvironment: { listEntries: () => listing } };
});
vi.mock(import("~/components/settings/useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => DEFAULT_UNIFIED_SETTINGS) as never,
  useUpdateScopedSettings: () => () => {},
}));

it.each([
  { methods: "without", bridge: {} },
  { methods: "with", bridge: { drainAndInstallUpdate: vi.fn(), cancelUpdateDrain: vi.fn() } },
])("opens pins and shows phone alerts $methods fork bridge methods", async ({ bridge }) => {
  using _bridge = stubGlobal("desktopBridge", { isCustomFrontend: () => true, ...bridge });
  localStorage.setItem(PINNED_FILES_STORAGE_KEY, JSON.stringify({ project: ["docs/plan.md"] }));
  using _storage = { [Symbol.dispose]: () => localStorage.removeItem(PINNED_FILES_STORAGE_KEY) };
  const onOpenFile = vi.fn();
  await using screen = await render(
    <>
      <PinnedFilesSection
        environmentId={EnvironmentId.make("env")}
        cwd="/repo"
        projectKey="project"
        selectedPath={null}
        onOpenFile={onOpenFile}
      />
      <DesktopIdleNotificationsRow />
    </>,
  );

  await screen.getByRole("button", { name: /^plan\.md/ }).click();
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("docs/plan.md");
  await expect
    .element(screen.getByRole("combobox", { name: "Phone alerts when away" }))
    .toHaveTextContent("After 5 minutes");
});
