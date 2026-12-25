import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  previewThreads,
  resolvePreviewRemoteEnvironment,
  seededPreviewRandom,
} from "./threadRowPreviewThreads.ts";

it("puts every sample title first about equally often across seeds", () => {
  const seeds = 1600;
  const firstCounts = new Map<string, number>();
  for (let seed = 0; seed < seeds; seed += 1) {
    const [first] = previewThreads({
      environmentId: EnvironmentId.make("environment-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: 0,
      random: seededPreviewRandom(seed),
    });
    firstCounts.set(first!.thread.title, (firstCounts.get(first!.thread.title) ?? 0) + 1);
  }
  const expected = seeds / firstCounts.size;
  expect(firstCounts.size).toBe(8);
  for (const count of firstCounts.values()) {
    expect(Math.abs(count - expected)).toBeLessThan(expected * 0.25);
  }
});

describe("resolvePreviewRemoteEnvironment", () => {
  it("labels remote preview rows with the user's linked environments", () => {
    const remoteEnvironments = [
      { label: "Home Linux Box", machine: "server" as const },
      { label: "Work MacBook", machine: "laptop" as const },
    ];
    const remoteThreads = previewThreads({
      environmentId: EnvironmentId.make("env-local"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: Date.parse("2026-01-02T12:00:00Z"),
      random: null,
    }).filter((sample) => sample.remote);

    expect(
      remoteThreads.map((sample) =>
        resolvePreviewRemoteEnvironment({ remoteEnvironments, index: sample.remoteIndex ?? 0 }),
      ),
    ).toEqual([
      { label: "Home Linux Box", machine: "server" },
      { label: "Work MacBook", machine: "laptop" },
      { label: "Home Linux Box", machine: "server" },
    ]);
  });

  it("falls back to a clearly sample name when no remote environment has a label", () => {
    expect(
      resolvePreviewRemoteEnvironment({
        remoteEnvironments: [{ label: "   ", machine: "server" }],
        index: 0,
      }),
    ).toEqual({ label: "Example Mac", machine: "laptop" });
  });
});
