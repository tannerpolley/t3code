import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type SidebarProjectSection } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  addSection,
  buildProjectSectionRows,
  deleteSection,
  moveProjectsToSection,
  reorderProjectsInSection,
  reorderSections,
  setSectionColor,
  toggleSectionCollapsed,
  type ProjectSectionRow,
  type SidebarProjectLayout,
} from "./sidebarProjectSections.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => ProjectId.make(id)) as [
  ProjectId,
  ProjectId,
  ProjectId,
  ProjectId,
];

const folder = (name: string, ...refs: ReadonlyArray<readonly [EnvironmentId, ProjectId]>) => ({
  name,
  memberProjectRefs: refs.map(([environmentId, projectId]) => ({ environmentId, projectId })),
});
const folders = [
  folder("a", [local, a]),
  folder("b", [local, b]),
  folder("c", [local, c]),
  folder("d", [local, d], [remote, d]),
];
const section = (
  id: string,
  projectIds: ProjectId[],
  collapsed = false,
): SidebarProjectSection => ({ id, name: id, projectIds, collapsed });
const describeRows = (rows: ProjectSectionRow<{ readonly name: string }>[]) =>
  rows.map((row) =>
    row.kind === "section"
      ? `[${row.environmentId}:${row.section.id}${row.collapsed ? " closed" : ""}]`
      : `${row.sectionId ?? "-"}/${row.folder.name}`,
  );

describe("buildProjectSectionRows", () => {
  it("lists sections first, then unsectioned folders ranked ahead of unranked ones", () => {
    const rows = buildProjectSectionRows(
      folders,
      new Map([
        [remote, [section("far", [d])]],
        [local, [section("work", [b, a])]],
      ]),
      new Map([[local, [c]]]),
      new Map(),
      false,
    );
    expect(describeRows(rows)).toEqual([
      "[local:work]",
      "work/b",
      "work/a",
      "[remote:far]",
      "far/d",
      "-/c",
    ]);
  });

  it("hides a closed section's folders, honors overrides, and drops empty ones when scoped", () => {
    const sections = new Map([
      [local, [section("shut", [a], true), section("open", [b]), section("empty", [])]],
    ]);
    const build = (scoped: boolean) =>
      describeRows(
        buildProjectSectionRows(
          folders.slice(0, 2),
          sections,
          new Map(),
          new Map([["project-section:local:open", true]]),
          scoped,
        ),
      );
    expect(build(false)).toEqual(["[local:shut closed]", "[local:open closed]", "[local:empty]"]);
    expect(build(true)).toEqual(["[local:shut closed]", "[local:open closed]"]);
  });
});

describe("section edits", () => {
  const layout: SidebarProjectLayout = {
    sidebarProjectSections: [section("work", [a, b]), section("play", [c])],
    sidebarProjectOrder: [d],
  };
  const projectsBySection = (next: SidebarProjectLayout) =>
    Object.fromEntries([
      ...next.sidebarProjectSections.map((entry) => [entry.id, entry.projectIds]),
      ["-", next.sidebarProjectOrder],
    ]);

  it("moves a project to a position in another list in one step", () => {
    expect(projectsBySection(moveProjectsToSection(layout, [a], "play", [a, c]))).toEqual({
      work: [b],
      play: [a, c],
      "-": [d],
    });
    expect(projectsBySection(moveProjectsToSection(layout, [b], null, [b, d]))).toEqual({
      work: [a],
      play: [c],
      "-": [b, d],
    });
    // A section deleted on another device must not swallow the project.
    expect(moveProjectsToSection(layout, [a], "gone")).toBe(layout);
  });

  it("keeps unlisted projects and sections in their slots when reordering", () => {
    const wide = { ...layout, sidebarProjectSections: [section("work", [a, b, c])] };
    expect(projectsBySection(reorderProjectsInSection(wide, "work", [c, a])).work).toEqual([
      c,
      b,
      a,
    ]);
    expect(
      reorderSections(layout, ["play", "work"]).sidebarProjectSections.map((entry) => entry.id),
    ).toEqual(["play", "work"]);
  });

  it("adds, recolors, toggles and deletes sections", () => {
    const added = addSection(layout, { id: "new", name: "New", projectIds: [a, d] });
    expect(projectsBySection(added)).toEqual({ work: [b], play: [c], new: [a, d], "-": [] });
    const colored = setSectionColor(layout, "work", "red");
    expect(colored.sidebarProjectSections[0]?.color).toBe("red");
    expect(setSectionColor(colored, "work", null)).toEqual(layout);
    expect(toggleSectionCollapsed(layout, "work").sidebarProjectSections[0]?.collapsed).toBe(true);
    expect(deleteSection(layout, "work").sidebarProjectSections).toEqual([section("play", [c])]);
  });
});
