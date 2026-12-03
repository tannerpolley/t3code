import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { sidebarRowModel, threadLifeRing } from "./sidebarRowModel.ts";

const selection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const codex = ProviderDriverKind.make("codex");
const model = {
  slug: selection.model,
  name: selection.model,
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "serviceTier",
        label: "Service Tier",
        type: "select",
        options: [
          { id: "default", label: "Standard", isDefault: true },
          { id: "priority", label: "Fast" },
          { id: "ultrafast", label: "Ultrafast" },
        ],
      },
    ],
  },
} satisfies ServerProviderModel;

describe("sidebar row speed", () => {
  it.each([
    { options: [], speed: "standard" },
    { options: [{ id: "serviceTier", value: "priority" }], speed: "fast" },
    { options: [{ id: "serviceTier", value: "ultrafast" }], speed: "ultrafast" },
    { options: [{ id: "fastMode", value: true }], speed: "fast" },
    { options: [{ id: "fastMode", value: false }], speed: "standard" },
  ])("shows $speed for $options", ({ options, speed }) => {
    expect(sidebarRowModel({ ...selection, options }, model, codex).speed).toBe(speed);
  });

  it("uses the server's Codex default speed only when the thread leaves its tier unset", () => {
    expect(sidebarRowModel(selection, model, codex, "ultrafast").speed).toBe("ultrafast");
    const options = [{ id: "serviceTier", value: "default" }];
    expect(sidebarRowModel({ ...selection, options }, model, codex, "fast").speed).toBe("standard");
  });

  it("keeps a saved tier visible before the provider catalog loads", () => {
    const options = [{ id: "serviceTier", value: "priority" }];
    expect(sidebarRowModel({ ...selection, options }, undefined, undefined).speed).toBe("fast");
  });
});

describe("thread life ring", () => {
  const shell = (compactionCount?: number, runCount?: number, contextWindowUsedTokens?: number) =>
    ({
      lineage: { parentThreadId: null },
      compactionCount,
      runCount,
      contextFillPercent: 90,
      contextWindowUsedTokens,
    }) as unknown as OrchestrationV2ThreadShell;

  it.each([
    [2, 40, 5, null, 40, false],
    [5, 0, 5, null, 100, true],
    [5, 21, null, 35, 60, false],
    [0, 39, null, 35, 100, true],
    [2, 21, 5, 35, 60, false],
    [4, 21, 5, 35, 80, false],
    [5, 21, 5, 35, 100, true],
    [2, 35, 5, 35, 100, true],
    [undefined, undefined, 5, 35, 0, false],
  ])(
    "with %s compactions and %s runs against limits %s and %s, fills to %s and warns: %s",
    (compactionCount, runCount, compactions, runs, fill, warning) => {
      expect(
        threadLifeRing(shell(compactionCount, runCount), {
          compactions,
          runs,
          contextTokens: null,
        }),
      ).toEqual({
        compactionCount: compactionCount ?? 0,
        runCount: runCount ?? 0,
        context: 90,
        contextTokens: undefined,
        fill,
        warning,
      });
    },
  );

  it.each([
    { contextTokens: 250_000, used: 175_000, compactions: 2, runs: 21, fill: 70, warning: false },
    { contextTokens: 250_000, used: 250_000, compactions: 2, runs: 21, fill: 100, warning: true },
    { contextTokens: 250_000, used: 300_000, compactions: 2, runs: 21, fill: 100, warning: true },
    { contextTokens: 250_000, used: 125_000, compactions: 4, runs: 21, fill: 80, warning: false },
    { contextTokens: null, used: 300_000, compactions: 2, runs: 21, fill: 60, warning: false },
  ])("fills to $fill with $used context tokens and a $contextTokens limit", (row) => {
    expect(
      threadLifeRing(shell(row.compactions, row.runs, row.used), {
        compactions: 5,
        runs: 35,
        contextTokens: row.contextTokens,
      }),
    ).toMatchObject({ fill: row.fill, warning: row.warning, contextTokens: row.used });
  });

  it("supports a context-only ceiling and hides the ring when all limits are disabled", () => {
    const thread = shell(5, 35, 100_000);
    expect(
      threadLifeRing(thread, { compactions: null, runs: null, contextTokens: 250_000 }),
    ).toMatchObject({ fill: 40, warning: false });
    expect(
      threadLifeRing(thread, { compactions: null, runs: null, contextTokens: null }),
    ).toBeNull();
  });
});
