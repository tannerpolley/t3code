import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  dispatchRoleMove,
  DispatchWorkflow,
  DispatchWorkflowSettings,
  resolveDispatchWorkflow,
} from "./projectWorkflow.ts";
import { dispatchTemplates, templateWorkflow } from "./projectWorkflowTemplates.ts";
import type { ProjectBoard } from "./projectBoard.ts";

const decodeSettings = Schema.decodeSync(DispatchWorkflowSettings);
const decodeWorkflow = Schema.decodeSync(DispatchWorkflow);

const field = (id: string, name: string, statuses: readonly string[]) => ({
  id,
  name,
  type: "SINGLE_SELECT",
  options: statuses.map((name, index) => ({ id: `o${index}`, name, color: null })),
});

describe("Dispatch workflow resolution", () => {
  it("uses all five legacy names without configuration and prefers a unique Triage for intake", () => {
    const status = field("status", "STATUS", [
      "backlog",
      "READY",
      "In progress",
      "In review",
      "Done",
    ]);
    const automatic = resolveDispatchWorkflow({ fields: [status] });
    expect(automatic.roles).toEqual({
      intake: { optionId: "o0" },
      ready: { optionId: "o1" },
      active: { optionId: "o2" },
      waiting: { optionId: null },
      review: { optionId: "o3" },
      done: { optionId: "o4" },
    });
    const triage = { id: "triage", name: "Triage", color: null };
    const withTriage = { ...status, options: [triage, ...status.options] };
    expect(resolveDispatchWorkflow({ fields: [withTriage] }).roles.intake.optionId).toBe("triage");
    const ambiguous = {
      ...withTriage,
      options: [...withTriage.options, { ...triage, id: "duplicate", name: "triage" }],
    };
    expect(resolveDispatchWorkflow({ fields: [ambiguous] }).roles.intake).toEqual({
      optionId: null,
      problem: "missing-option",
    });
  });

  it("maps the six Dispatch statuses, and Needs you on a workflow saved before that role", () => {
    const { statuses } = dispatchTemplates.dispatch;
    expect(statuses).toEqual(["Backlog", "Ready", "In progress", "Needs you", "In review", "Done"]);
    const status = field("status", "Status", statuses);
    const roles = { intake: "o0", ready: "o1", active: "o2", review: "o4", done: "o5" };
    expect(templateWorkflow("dispatch", status)?.roles).toEqual({ ...roles, waiting: "o3" });

    const saved = decodeSettings({
      fieldId: "status",
      roles,
      limits: {},
    });
    expect(resolveDispatchWorkflow({ fields: [status] }, saved).roles.waiting).toEqual({
      optionId: "o3",
    });
    const taken = { ...saved, roles: { ...roles, review: "o3" } };
    expect(resolveDispatchWorkflow({ fields: [status] }, taken).roles).toMatchObject({
      waiting: { optionId: null },
      review: { optionId: "o3" },
    });
  });

  it("reads a board from a server without the waiting role", () => {
    const { waiting: _waiting, ...roles } = resolveDispatchWorkflow({
      fields: [field("status", "Status", ["Backlog"])],
    }).roles;
    expect(decodeWorkflow({ fieldId: "status", roles, counts: {} }).roles.waiting).toEqual({
      optionId: null,
    });
  });

  it("holds the explicit field and role IDs across renames and disables only a deleted mapped option", () => {
    const stages = field("stage", "Process", [
      "Inbox",
      "Approved",
      "Build",
      "Validate",
      "Verified",
    ]);
    const settings = {
      fieldId: stages.id,
      limits: {},
      roles: { intake: "o0", ready: "o1", active: "o2", review: "o3", done: "o4" },
    };
    const renamed = {
      ...stages,
      name: "New process",
      options: stages.options
        .toReversed()
        .map((option) => ({ ...option, name: `Renamed: ${option.name}` })),
    };
    const board: ProjectBoard = {
      id: "board",
      fields: [renamed],
      title: "",
      url: "",
      viewer: "",
      cost: 1,
      items: [],
      views: [],
      labels: [],
      assignees: [],
      milestones: [],
      types: [],
      workflow: { ...resolveDispatchWorkflow({ fields: [renamed] }, settings), counts: {} },
    };
    for (const [role, optionId] of Object.entries(settings.roles)) {
      expect(board.workflow?.roles[role as keyof typeof settings.roles]).toEqual({ optionId });
    }
    expect(dispatchRoleMove(board, "done")).toEqual({
      role: "done",
      boardId: "board",
      fieldId: "stage",
      optionId: "o4",
    });
    const trimmed = { ...renamed, options: renamed.options.filter(({ id }) => id !== "o3") };
    const repaired = resolveDispatchWorkflow({ fields: [trimmed] }, settings);
    expect(repaired.roles.review).toEqual({ optionId: null, problem: "missing-option" });
    expect(repaired.roles.active.optionId).toBe("o2");
    expect(
      resolveDispatchWorkflow({ fields: [field("replacement", "Status", ["Ready"])] }, settings)
        .roles.ready.problem,
    ).toBe("missing-field");
  });

  it("requires explicit sharing for Simple and leaves the Bug tracker active stage unmapped", () => {
    const simple = field("simple", "Status", ["Todo", "In progress", "Done"]);
    const simpleMapping = templateWorkflow("simple", simple)!;
    expect(resolveDispatchWorkflow({ fields: [simple] }, simpleMapping).roles).toEqual({
      intake: { optionId: "o0" },
      ready: { optionId: "o0" },
      active: { optionId: "o1" },
      waiting: { optionId: null },
      review: { optionId: null },
      done: { optionId: "o2" },
    });
    const conflict = { ...simpleMapping, roles: { ...simpleMapping.roles, active: "o0" } };
    expect(resolveDispatchWorkflow({ fields: [simple] }, conflict).roles.active.problem).toBe(
      "conflict",
    );
    const bug = field("bug", "Status", ["New", "Triaged", "Confirmed", "Fixed", "Verified"]);
    expect(templateWorkflow("bugs", bug)?.roles).toEqual({
      intake: "o0",
      ready: "o2",
      active: null,
      waiting: null,
      review: "o3",
      done: "o4",
    });
  });
});
