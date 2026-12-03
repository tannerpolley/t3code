import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { delegatedLeafSkill, type OrchestratorMcpTaskRole } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  delegatedLeafInstructions,
  resolveDelegatedLeafSkillPath,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

it.effect("only directs a leaf worker to a role skill that exists on its host", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped();
    const providerHome = path.join(home, ".claude");
    const resolveSkill = resolveDelegatedLeafSkillPath("review", providerHome, {
      fileSystem,
      path,
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));

    const missingSkill = yield* resolveSkill;
    assert.isUndefined(missingSkill);
    const fallback = delegatedLeafInstructions("role-reviewer", missingSkill);
    assert.notInclude(fallback, "SKILL.md");
    assert.include(fallback, "without editing files");
    assert.include(fallback, "evidence");

    const skillDirectory = path.join(home, ".agents", "skills", "role-reviewer");
    const skillPath = path.join(skillDirectory, "SKILL.md");
    yield* fileSystem.makeDirectory(skillDirectory, { recursive: true });
    yield* fileSystem.writeFileString(skillPath, "---\nname: role-reviewer\n---\n");

    assert.include(delegatedLeafInstructions("role-reviewer", yield* resolveSkill), skillPath);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("prefers canonical role skills across roots and supports older installations", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped();
    const providerHome = path.join(home, ".claude");
    const providerSkills = path.join(providerHome, "skills");
    const agentSkills = path.join(home, ".agents", "skills");
    const resolveSkill = (role: OrchestratorMcpTaskRole) =>
      resolveDelegatedLeafSkillPath(role, providerHome, { fileSystem, path }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
    const writeSkill = (root: string, name: string) =>
      Effect.gen(function* () {
        const dir = path.join(root, name);
        const file = path.join(dir, "SKILL.md");
        yield* fileSystem.makeDirectory(dir, { recursive: true });
        yield* fileSystem.writeFileString(file, `---\nname: ${name}\n---\n`);
        return file;
      });
    const legacyDesign = yield* writeSkill(providerSkills, "role-designer");
    const legacyImplementor = yield* writeSkill(agentSkills, "role-implementor");
    for (const [role, legacyPath] of [
      ["design", legacyDesign],
      ["implementation", legacyImplementor],
      ["scientific", legacyImplementor],
      ["research", legacyImplementor],
      ["test", legacyImplementor],
    ] as const) {
      assert.equal(yield* resolveSkill(role), legacyPath);
    }

    const architect = yield* writeSkill(agentSkills, "role-architect");
    assert.equal(yield* resolveSkill("design"), architect);
    assert.include(
      delegatedLeafInstructions("role-architect", architect),
      "This supersedes `role-designer` in the task brief.",
    );
    for (const [role, skill, instruction] of [
      ["implementation", "role-software", "software change"],
      ["scientific", "role-scientific", "numerical model"],
    ] as const) {
      assert.equal(delegatedLeafSkill(role), skill);
      for (const file of [undefined, legacyImplementor]) {
        assert.include(delegatedLeafInstructions(skill, file), instruction);
      }
      const canonical = yield* writeSkill(providerSkills, skill);
      assert.equal(yield* resolveSkill(role), canonical);
      if (role === "implementation") {
        assert.include(
          delegatedLeafInstructions(skill, canonical),
          "This supersedes `role-implementor` in the task brief.",
        );
      }
    }
    const scientificResearchSkill = "role-scientific-researcher";
    assert.equal(delegatedLeafSkill("scientific_research"), scientificResearchSkill);
    assert.isUndefined(yield* resolveSkill("scientific_research"));
    const researcher = yield* writeSkill(providerSkills, "role-researcher");
    assert.equal(yield* resolveSkill("scientific_research"), researcher);
    assert.include(
      delegatedLeafInstructions(scientificResearchSkill, researcher),
      "read-only scientific research",
    );
    const scientificResearcher = yield* writeSkill(agentSkills, scientificResearchSkill);
    assert.equal(yield* resolveSkill("scientific_research"), scientificResearcher);
    assert.equal(yield* resolveSkill("research"), researcher);

    for (const file of [undefined, legacyImplementor]) {
      assert.include(delegatedLeafInstructions("role-researcher", file), "read-only");
      assert.include(delegatedLeafInstructions("role-tester", file), "authorized scope");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__t3-code__device_list,mcp__t3-code__device_open,mcp__t3-code__device_screenshot,mcp__t3-code__device_close`.";
    assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

it("replaces ACP orchestration guidance with leaf instructions and resends on role changes", () => {
  const prompt = "Check this derivation.";
  const coordinator = {
    interactionMode: "default",
    hasT3Mcp: true,
    hasDeviceTools: true,
    toolExposure: "deferred-proxy",
  } as const;
  const leaf = {
    ...coordinator,
    leafInstructions: delegatedLeafInstructions("role-scientific-researcher"),
  };
  const leafPrompt = t3AcpPromptWithInstructions({
    prompt,
    state: leaf,
    previousState: coordinator,
  });
  assert.include(leafPrompt, leaf.leafInstructions);
  assert.include(leafPrompt, "Work silently between tool calls");
  assert.include(leafPrompt, "`tool_search`");
  assert.notInclude(leafPrompt, "<t3_code_instructions>");
  assert.notInclude(leafPrompt, "delegate_task");
  assert.notInclude(leafPrompt, "## T3 Code devices");
  assert.equal(t3AcpPromptWithInstructions({ prompt, state: leaf, previousState: leaf }), prompt);
  assert.equal(t3AcpPromptWithInstructions({ prompt: "/compact", state: leaf }), "/compact");
  const coordinatorPrompt = t3AcpPromptWithInstructions({
    prompt,
    state: coordinator,
    previousState: leaf,
  });
  assert.include(coordinatorPrompt, "<t3_code_instructions>");
  assert.include(coordinatorPrompt, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
});
