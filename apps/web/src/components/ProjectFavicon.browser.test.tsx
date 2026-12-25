import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import "../index.css";

const state = vi.hoisted(() => ({
  favicon: undefined as Atom.Atom<string | null> | undefined,
  faviconByCwd: new Map<string, Atom.Atom<string | null>>(),
  refresh: (() => {}) as () => void,
}));
vi.mock(import("../state/assets"), () => ({
  projectFaviconUrlAtom: Object.assign(
    (target: { readonly cwd: string }) => {
      const byCwd = state.faviconByCwd.get(target.cwd);
      if (byCwd) return byCwd;
      if (!state.favicon) throw new Error("Favicon resource not configured");
      return state.favicon;
    },
    { refresh: { label: "project-favicon-url:refresh", run: () => Effect.void } },
  ),
  refreshProjectFaviconUrl: () => state.refresh(),
}));

it("asks for a new URL when a remote icon's URL stops loading", async () => {
  const registry = AtomRegistry.make();
  const favicon = Atom.make<string | null>("http://127.0.0.1:9/api/assets/expired/favicon.svg");
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';
  const freshUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  state.favicon = favicon;
  state.refresh = () => registry.set(favicon, freshUrl);
  const project: ProjectFaviconProject = {
    environmentId: EnvironmentId.make("test"),
    workspaceRoot: "/project",
    title: "Project",
    faviconPath: null,
    projectIcon: null,
  };
  try {
    await using screen = await render(
      <RegistryContext value={registry}>
        <ProjectFavicon project={project} />
      </RegistryContext>,
    );
    await expect
      .poll(() => screen.container.querySelector("img:not(.hidden)")?.getAttribute("src"))
      .toBe(freshUrl);
  } finally {
    URL.revokeObjectURL(freshUrl);
    registry.dispose();
  }
});

it("renders folder-open for lucide folder icons only when open and preserves color", async () => {
  const folderProject: ProjectFaviconProject = {
    environmentId: EnvironmentId.make("test"),
    workspaceRoot: "/folder-project",
    title: "Folder Project",
    faviconPath: null,
    projectIcon: { kind: "lucide", name: "folder", color: "amber" },
  };
  const rocketProject: ProjectFaviconProject = {
    environmentId: EnvironmentId.make("test"),
    workspaceRoot: "/rocket-project",
    title: "Rocket Project",
    faviconPath: null,
    projectIcon: { kind: "lucide", name: "rocket", color: "emerald" },
  };

  {
    await using closedScreen = await render(
      <ProjectFavicon project={folderProject} open={false} />,
    );
    await expect
      .poll(() => closedScreen.container.querySelector("svg.lucide-folder"))
      .not.toBeNull();
    expect(closedScreen.container.querySelector("svg.lucide-folder-open")).toBeNull();
    expect(closedScreen.container.querySelector("svg")?.getAttribute("class")).toContain("amber");
  }

  {
    await using openScreen = await render(<ProjectFavicon project={folderProject} open />);
    await expect
      .poll(() => openScreen.container.querySelector("svg.lucide-folder-open"))
      .not.toBeNull();
    expect(openScreen.container.querySelector("svg")?.getAttribute("class")).toContain("amber");
  }

  {
    await using rocketScreen = await render(<ProjectFavicon project={rocketProject} open />);
    await expect
      .poll(() => rocketScreen.container.querySelector("svg.lucide-rocket"))
      .not.toBeNull();
    expect(rocketScreen.container.querySelector("svg.lucide-folder-open")).toBeNull();
  }
});
