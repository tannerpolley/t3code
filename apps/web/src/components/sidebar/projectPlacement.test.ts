import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HiddenSidebarItems } from "./SidebarVisibilityMenu";
import { projectSectionRows } from "@t3tools/client-runtime/state/sidebar-families";
import { sidebarVisibility } from "@t3tools/client-runtime/state/sidebar-visibility";
import {
  EMPTY_SIDEBAR_LAYOUT,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type SidebarLayout,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { projectThreadPlacement, sortProjectThreads, type Layouts } from "./projectPlacement";

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => (text: string, values: Record<string, string | number>) =>
    text.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match)),
}));

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

it("keeps a manually moved thread between its neighbors through a send, settlement and reload", () => {
  const makeThread = (id: string, day: number) => ({
    id: ThreadId.make(id),
    environmentId: local,
    createdAt: `2026-11-0${day}T00:00:00.000Z`,
    latestUserAuthoredMessageAt: null as string | null,
    unsettledAt: null as string | null,
    activeOrderKey: null as string | null,
    settledOverride: null as "settled" | null,
  });
  const first = makeThread("first", 3);
  const second = makeThread("second", 2);
  const moved = makeThread("moved", 1);
  const threads = [first, second, moved];
  const ranks = projectThreadPlacement(threads, moved, second, new Map());
  expect(Object.keys(ranks ?? {})).toEqual(["moved"]);

  const layouts: Layouts = new Map([[local, { ...EMPTY_SIDEBAR_LAYOUT, threadRanks: ranks! }]]);
  const expectPlacement = (row: typeof moved, state: Layouts) => {
    expect(sortProjectThreads([second, row, first], state).map((thread) => thread.id)).toEqual([
      "first",
      "moved",
      "second",
    ]);
  };
  expectPlacement(moved, layouts);
  const sent = {
    ...moved,
    latestUserAuthoredMessageAt: "2026-11-25T00:00:00.000Z",
    unsettledAt: "2026-11-25T00:00:00.000Z",
    activeOrderKey: "b",
  };
  expectPlacement(sent, layouts);
  const settled = { ...sent, settledOverride: "settled" as const, activeOrderKey: null };
  expectPlacement(settled, layouts);
  const reloaded: Layouts = new Map(JSON.parse(JSON.stringify([...layouts])));
  expectPlacement({ ...settled }, reloaded);
  expectPlacement(
    moved,
    new Map([
      [...layouts][0]!,
      [remote, { ...EMPTY_SIDEBAR_LAYOUT, threadRanks: { [moved.id]: "z" } }],
    ]),
  );
});

it("preserves saved nested membership, order, and collapse without duplicating grouped folders", () => {
  const member = (projectId: string, environmentId = local) => ({
    projectId: ProjectId.make(projectId),
    environmentId,
  });
  const group = (projectId: string, refs = [member(projectId)]) => ({
    group: { projectKey: projectId, memberProjectRefs: refs },
  });
  const folders = [
    group("other"),
    group("inner"),
    group("grouped", [member("grouped"), member("worktree"), member("copy", remote)]),
  ];
  const layouts: Layouts = new Map([
    [
      local,
      {
        ...EMPTY_SIDEBAR_LAYOUT,
        sidebarProjectSections: [
          {
            id: "root",
            name: "Work",
            collapsed: false,
            projectKeys: ["worktree", "grouped"],
            childOrder: ["worktree", "section:inner"],
          },
          { id: "inner", name: "Work", collapsed: true, projectKeys: ["inner"], parentId: "root" },
          { id: "empty", name: "Empty", collapsed: false, projectKeys: [] },
        ],
      },
    ],
    [
      remote,
      {
        ...EMPTY_SIDEBAR_LAYOUT,
        sidebarProjectSections: [
          { id: "root", name: "Remote work", collapsed: false, projectKeys: ["copy"] },
        ],
      },
    ],
  ]);
  const read = (overrides: ReadonlyMap<string, boolean>) =>
    projectSectionRows(folders, layouts, overrides).map((row) =>
      row.kind === "section" ? row.id : row.folder.group.projectKey,
    );
  expect(read(new Map())).toEqual([
    "project-section:local:root",
    "grouped",
    "project-section:local:inner",
    "project-section:local:empty",
    "project-section:remote:root",
    "other",
  ]);
  expect(read(new Map([["project-section:local:inner", false]]))).toEqual([
    "project-section:local:root",
    "grouped",
    "project-section:local:inner",
    "inner",
    "project-section:local:empty",
    "project-section:remote:root",
    "other",
  ]);
  expect(read(new Map([["project-section:local:root", true]]))).toEqual([
    "project-section:local:root",
    "project-section:local:empty",
    "project-section:remote:root",
    "other",
  ]);
  // A closed section still knows every folder beneath it, nested ones included.
  const closedRoot = projectSectionRows(
    folders,
    layouts,
    new Map([["project-section:local:root", true]]),
  ).find((row) => row.kind === "section" && row.id === "project-section:local:root");
  expect(
    closedRoot?.kind === "section"
      ? closedRoot.folders.map((folder) => folder.group.projectKey)
      : null,
  ).toEqual(["grouped", "inner"]);
});

it("removes hidden folders and whole sections and restores their original positions", () => {
  const projects = ["inside", "outside", "visible"].map((title) => ({
    title,
    id: ProjectId.make(title),
    environmentId: local,
  }));
  const [inside, outside] = projects;
  const folders = projects.map(({ id, environmentId }) => ({
    group: { projectKey: id, memberProjectRefs: [{ environmentId, projectId: id }] },
  }));
  const sections = [
    { id: "parent", name: "Research", collapsed: false, projectKeys: [] },
    { id: "child", name: "Notes", collapsed: false, parentId: "parent", projectKeys: [inside!.id] },
  ];
  const read = (layout: SidebarLayout) => {
    const layouts: Layouts = new Map([[local, layout]]);
    const visibility = sidebarVisibility(layouts, projects);
    const rows = projectSectionRows(folders, layouts, new Map(), false, visibility).map((row) =>
      row.kind === "section" ? row.section.name : row.folder.group.projectKey,
    );
    const recovery = renderToStaticMarkup(
      createElement(HiddenSidebarItems, {
        items: visibility.hiddenItems.map((item) => ({
          ...item,
          disabled: false,
          unhide: () => {},
        })),
      }),
    );
    return { rows, hidden: visibility.hiddenItems.map((item) => item.label), recovery };
  };
  const base = { ...EMPTY_SIDEBAR_LAYOUT, sidebarProjectSections: sections };
  const hidden = {
    ...base,
    hiddenProjectIds: [outside!.id],
    sidebarProjectSections: [{ ...sections[0]!, hidden: true as const }, sections[1]!],
  };
  const both = read(hidden);
  expect(both.rows).toEqual(["visible"]);
  expect(both.hidden).toEqual(["Research", "outside"]);
  expect(both.recovery).toContain("Hidden (2)");

  const one = read({ ...base, hiddenProjectIds: hidden.hiddenProjectIds });
  expect(one.rows).toEqual(["Research", "Notes", "inside", "visible"]);
  expect(one.hidden).toEqual(["outside"]);
  expect(one.recovery).toContain("Hidden (1)");

  const none = read(base);
  expect(none.rows).toEqual(["Research", "Notes", "inside", "outside", "visible"]);
  expect(none.hidden).toEqual([]);
  expect(none.recovery).toBe("");
});

it("writes the moved thread's rank when its displayed neighbor is on another environment", () => {
  const before = {
    id: ThreadId.make("before"),
    environmentId: local,
    createdAt: "2026-11-03T00:00:00Z",
  };
  const neighbor = {
    id: ThreadId.make("neighbor"),
    environmentId: remote,
    createdAt: "2026-11-02T00:00:00Z",
  };
  const moved = {
    id: ThreadId.make("moved"),
    environmentId: local,
    createdAt: "2026-11-01T00:00:00Z",
  };
  const threads = [before, neighbor, moved];
  const ranks = projectThreadPlacement(threads, moved, neighbor, new Map());
  expect(Object.keys(ranks ?? {})).toEqual([moved.id]);
  const placed: Layouts = new Map([[local, { ...EMPTY_SIDEBAR_LAYOUT, threadRanks: ranks! }]]);
  expect(sortProjectThreads(threads, placed)).toEqual([before, moved, neighbor]);
});

it("repairs tied ranks inside the moved thread's environment only", () => {
  const createdAt = "2026-11-03T00:00:00Z";
  const before = { id: ThreadId.make("a"), environmentId: local, createdAt };
  const neighbor = { id: ThreadId.make("b"), environmentId: remote, createdAt };
  const moved = { id: ThreadId.make("c"), environmentId: local, createdAt: "2026-11-01T00:00:00Z" };
  const threads = [before, neighbor, moved];
  const ranks = projectThreadPlacement(threads, moved, neighbor, new Map());
  expect(Object.keys(ranks ?? {}).toSorted()).toEqual([before.id, moved.id]);
  const placed: Layouts = new Map([[local, { ...EMPTY_SIDEBAR_LAYOUT, threadRanks: ranks! }]]);
  expect(sortProjectThreads(threads, placed)).toEqual([before, moved, neighbor]);
});

it("keeps upstream folder order when no saved layout assigns positions", () => {
  const folders = ["Z", "A"].map((name) => ({
    group: {
      projectKey: name,
      memberProjectRefs: [{ environmentId: local, projectId: ProjectId.make(name) }],
    },
  }));
  expect(
    projectSectionRows(folders, new Map(), new Map()).map(
      (row) => row.kind === "folder" && row.folder,
    ),
  ).toEqual(folders);
});
