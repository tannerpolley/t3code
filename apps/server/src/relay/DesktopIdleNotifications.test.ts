import { describe, expect, it } from "@effect/vitest";
import { type HostPowerSnapshot } from "@t3tools/contracts/background";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DesktopIdleNotifications from "./DesktopIdleNotifications.ts";

const THREAD_ID = ThreadId.make("idle-thread");
const completed = {
  phase: "completed",
  updatedAt: "2000-01-01T00:00:00.000Z",
} as RelayAgentActivityState;
const running = { ...completed, phase: "running" } as RelayAgentActivityState;

const makeGate = Effect.fnUntraced(function* (
  minutes: number,
  idleSeconds: number | null,
  power: Partial<HostPowerSnapshot> = {},
) {
  const monitor = yield* HostPowerMonitor.make();
  const updatedAt = yield* DateTime.now;
  const report = (seconds: number | null) =>
    monitor.report({
      source: "electron-main",
      idle: "unknown",
      idleSeconds: seconds,
      locked: "unknown",
      suspended: false,
      onBattery: "unknown",
      lowPowerMode: "unknown",
      thermalState: "unknown",
      stale: false,
      updatedAt,
      ...power,
    });
  yield* report(idleSeconds);
  const gate = yield* DesktopIdleNotifications.make.pipe(
    Effect.provideService(HostPowerMonitor.HostPowerMonitor, monitor),
    Effect.provide(ServerSettings.layerTest({ mobileNotifyAfterDesktopIdleMinutes: minutes })),
  );
  return { gate, report };
});

describe("DesktopIdleNotifications", () => {
  it.effect("sends right away when off", () =>
    Effect.gen(function* () {
      const { gate } = yield* makeGate(0, 0);
      expect(yield* gate.admit(THREAD_ID, completed)).toBe(completed);
    }),
  );

  it.effect("holds below the threshold and releases a re-dated alert at it", () =>
    Effect.gen(function* () {
      const { gate, report } = yield* makeGate(5, 299);
      expect(yield* gate.admit(THREAD_ID, completed)).toBe("hold");
      expect(yield* gate.releasable).toEqual([]);

      yield* report(300);
      expect(yield* gate.releasable).toEqual([THREAD_ID]);
      const released = yield* gate.admit(THREAD_ID, completed);
      expect(released).toEqual({ ...completed, updatedAt: "1970-01-01T00:00:00.000Z" });

      // A retry or rename after the user returns keeps the same alert date.
      yield* report(0);
      expect(yield* gate.admit(THREAD_ID, completed)).toEqual(released);
      expect(yield* gate.releasable).toEqual([]);
    }),
  );

  it.effect("never holds states that cannot alert", () =>
    Effect.gen(function* () {
      const { gate } = yield* makeGate(5, 0);
      expect(yield* gate.admit(THREAD_ID, running)).toBe(running);
      expect(yield* gate.admit(THREAD_ID, null)).toBe(null);
    }),
  );

  it.effect.each([
    ["no desktop", { source: "unknown" }, 0],
    ["a stale desktop", { stale: true }, 0],
    ["an unreadable idle time", {}, null],
  ] as const)("sends right away with %s", ([, power, idleSeconds]) =>
    Effect.gen(function* () {
      const { gate } = yield* makeGate(5, idleSeconds, power);
      expect(yield* gate.admit(THREAD_ID, completed)).toBe(completed);
    }),
  );
});
