import type { ReactNode } from "react";
import { RegistryContext } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  dispatchEnabled: undefined as Atom.Writable<boolean> | undefined,
  Passthrough: ({ children }: { children?: unknown }) => children,
}));

vi.mock("react-native", () => ({ View: harness.Passthrough }));
vi.mock("expo-image", () => ({
  Image: (props: { source: { uri: string } }) => <img alt="" src={props.source.uri} />,
}));
vi.mock("./ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span>{name}</span>,
}));
vi.mock("./ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("../state/assets", async () => {
  const { Atom } = await import("effect/reactivity");
  const url = Atom.make<string | null>("https://example.test/favicon.png");
  const missing = Atom.make<string | null>(null);
  return {
    projectFaviconUrlAtom: (target: { readonly cwd: string }) =>
      target.cwd === "/repo-without-icon" ? missing : url,
  };
});

vi.mock("../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const enabled = Atom.make(true);
  harness.dispatchEnabled = enabled;
  const config = Atom.make((get) => ({ settings: { dispatchEnabled: get(enabled) } }));
  return { serverEnvironment: { configValueAtom: () => config } };
});

import { EnvironmentId } from "@t3tools/contracts";

import { ProjectFavicon } from "./ProjectFavicon";

it("mounts the favicon image in the first commit", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const commits: string[] = [];
  try {
    await act(async () =>
      root.render(
        <Profiler id="favicon" onRender={(_id, phase) => commits.push(phase)}>
          <ProjectFavicon
            environmentId={EnvironmentId.make("env-1")}
            projectTitle="Project"
            workspaceRoot="/repo"
          />
        </Profiler>,
      ),
    );
    expect(container.querySelector("img")).not.toBeNull();
    expect(commits).toEqual(["mount"]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows the next project's icon when a group's own project has none", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const environmentId = EnvironmentId.make("env-1");
  try {
    await act(async () =>
      root.render(
        <ProjectFavicon
          environmentId={environmentId}
          projectTitle="Project"
          workspaceRoot="/repo-without-icon"
          fallbackProjects={[
            {
              environmentId,
              workspaceRoot: "/repo/apps/web",
              faviconPath: null,
              projectIcon: null,
            },
          ]}
        />,
      ),
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "https://example.test/favicon.png",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("swaps the fallback folder symbol with the open state", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const view = (open: boolean) => (
    <ProjectFavicon
      environmentId={EnvironmentId.make("env-1")}
      projectTitle="Project"
      open={open}
    />
  );
  try {
    await act(async () => root.render(view(false)));
    expect(container.textContent).toBe("folder.fill");
    await act(async () => root.render(view(true)));
    expect(container.textContent).toBe("folder.open");
  } finally {
    await act(async () => root.unmount());
  }
});

it("hides a saved project icon while Dispatch is off and restores it when enabled", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const registry = AtomRegistry.make();
  try {
    await act(async () =>
      root.render(
        <RegistryContext value={registry}>
          <ProjectFavicon
            environmentId={EnvironmentId.make("env-1")}
            projectTitle="Project"
            projectIcon={{ kind: "emoji", emoji: "🪴" }}
          />
        </RegistryContext>,
      ),
    );
    expect(container.textContent).toBe("🪴");
    await act(async () => registry.set(harness.dispatchEnabled!, false));
    expect(container.textContent).toBe("folder.fill");
    await act(async () => registry.set(harness.dispatchEnabled!, true));
    expect(container.textContent).toBe("🪴");
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
  }
});
