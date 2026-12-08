import { describe, expect, it } from "vite-plus/test";
import { dispatchRoleMove, projectWorkflow } from "./projectWorkflow.ts";
import type { ProjectBoard } from "./projectBoard.ts";

const field = (id: string, name: string, statuses: readonly string[]) => ({
  id,
  name,
  type: "SINGLE_SELECT",
  options: statuses.map((name, index) => ({ id: `o${index}`, name, color: null })),
});

describe("Dispatch workflow resolution", () => {
  it("matches the standard Status names and prefers a unique Triage for intake", () => {
    const status = field("status", "STATUS", [
      "backlog",
      "READY",
      "In progress",
      "Needs you",
      "In review",
      "Done",
    ]);
    expect(projectWorkflow({ fields: [status] })).toEqual({
      fieldId: "status",
      roles: { intake: "o0", ready: "o1", active: "o2", waiting: "o3", review: "o4", done: "o5" },
    });
    const triage = { id: "triage", name: "Triage", color: null };
    const withTriage = { ...status, options: [triage, ...status.options] };
    expect(projectWorkflow({ fields: [withTriage] }).roles.intake).toBe("triage");
    const ambiguous = {
      ...withTriage,
      options: [...withTriage.options, { ...triage, id: "duplicate", name: "triage" }],
    };
    expect(projectWorkflow({ fields: [ambiguous] }).roles.intake).toBeNull();
  });

  it("leaves a role without its status, or a board without a Status field, unmapped", () => {
    const partial = projectWorkflow({ fields: [field("status", "Status", ["Ready", "Done"])] });
    expect(partial.roles).toMatchObject({ ready: "o0", done: "o1", active: null, waiting: null });
    expect(projectWorkflow({ fields: [field("stage", "Process", ["Ready"])] })).toEqual({
      fieldId: null,
      roles: { intake: null, ready: null, active: null, waiting: null, review: null, done: null },
    });
  });

  it("moves a card only to a role the board has", () => {
    const board: ProjectBoard = {
      id: "board",
      fields: [field("status", "Status", ["Ready", "Done"])],
      title: "",
      url: "",
      items: [],
    };
    expect(dispatchRoleMove(board, "done")).toEqual({
      role: "done",
      boardId: "board",
      fieldId: "status",
      optionId: "o1",
    });
    expect(dispatchRoleMove(board, "active")).toBeNull();
  });
});
