import { describe, expect, it } from "@effect/vitest";
import { AuthSessionId, RpcClientId, type HostPowerSnapshot } from "@t3tools/contracts";
import type { TailnetPeerProbeResult } from "@t3tools/tailscale";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NotificationPresence from "./NotificationPresence.ts";

const interfaces = () => ({
  enp42s0: [
    {
      address: "10.0.0.15",
      netmask: "255.255.255.0",
      family: "IPv4" as const,
      mac: "",
      internal: false,
      cidr: "10.0.0.15/24",
    },
  ],
});

const layer = <E>(
  probe: () => Effect.Effect<TailnetPeerProbeResult, E>,
  peer = "pixel-9",
  isLocalHostActive: Effect.Effect<boolean> = Effect.succeed(false),
) =>
  NotificationPresence.layerWithProbe(probe, interfaces, isLocalHostActive).pipe(
    Layer.provide(ServerSettings.layerTest({ notificationPresencePeer: peer })),
  );

describe("NotificationPresence", () => {
  it.effect.each([
    { probe: { kind: "direct", endpoint: "10.0.0.72" } as const, expected: "home" },
    { probe: { kind: "direct", endpoint: "10.0.1.72" } as const, expected: "away" },
    { probe: { kind: "direct", endpoint: "100.70.9.108" } as const, expected: "away" },
    { probe: { kind: "relayed" } as const, expected: "away" },
    { probe: { kind: "offline" } as const, expected: "away" },
    { probe: { kind: "timeout" } as const, expected: "away" },
  ])("classifies probe $probe.kind as $expected", ({ probe, expected }) =>
    Effect.gen(function* () {
      const presence = yield* NotificationPresence.NotificationPresence;
      expect(yield* presence.read()).toBe(expected);
    }).pipe(Effect.provide(layer(() => Effect.succeed(probe)))),
  );

  it.effect("routes probe failures to the phone", () =>
    Effect.gen(function* () {
      const presence = yield* NotificationPresence.NotificationPresence;
      expect(yield* presence.read()).toBe("away");
    }).pipe(Effect.provide(layer(() => Effect.fail("tailscale unavailable")))),
  );

  it.effect("leaves routing off without probing if the phone is unset", () =>
    Effect.gen(function* () {
      const presence = yield* NotificationPresence.NotificationPresence;
      expect(yield* presence.read()).toBe("off");
    }).pipe(
      Effect.provide(
        layer(
          () => {
            throw new Error("Unexpected probe");
          },
          "",
          Effect.succeed(true),
        ),
      ),
    ),
  );

  it.effect("shares a cached probe and requires two LAN readings to return from away", () => {
    let result: TailnetPeerProbeResult = { kind: "offline" };
    let probes = 0;
    return Effect.gen(function* () {
      const presence = yield* NotificationPresence.NotificationPresence;
      expect(yield* Effect.all([presence.read(), presence.read()], { concurrency: 2 })).toEqual([
        "away",
        "away",
      ]);
      expect(probes).toBe(1);
      result = { kind: "direct", endpoint: "10.0.0.72" };
      yield* TestClock.adjust("15 seconds");
      expect(yield* presence.read()).toBe("away");
      yield* TestClock.adjust("15 seconds");
      expect(yield* presence.read()).toBe("home");
      result = { kind: "relayed" };
      yield* TestClock.adjust("15 seconds");
      expect(yield* presence.read()).toBe("away");
      expect(probes).toBe(4);
    }).pipe(
      Effect.provide(
        layer(() =>
          Effect.sync(() => {
            probes += 1;
            return result;
          }),
        ),
      ),
    );
  });

  it.effect(
    "holds home across a single transient ping timeout but flips away on consecutive timeouts or explicit DERP",
    () => {
      let result: TailnetPeerProbeResult = { kind: "direct", endpoint: "10.0.0.72" };
      return Effect.gen(function* () {
        const presence = yield* NotificationPresence.NotificationPresence;
        expect(yield* presence.read()).toBe("home");

        // Single Doze timeout stays home; a subsequent LAN reply resets the streak.
        result = { kind: "timeout" };
        yield* TestClock.adjust("15 seconds");
        expect(yield* presence.read()).toBe("home");

        result = { kind: "direct", endpoint: "10.0.0.72" };
        yield* TestClock.adjust("15 seconds");
        expect(yield* presence.read()).toBe("home");

        // Two consecutive timeouts transition to away.
        result = { kind: "timeout" };
        yield* TestClock.adjust("15 seconds");
        expect(yield* presence.read()).toBe("home");
        yield* TestClock.adjust("15 seconds");
        expect(yield* presence.read()).toBe("away");

        // Explicit non-LAN reply fails over immediately from home without waiting for a second probe.
        result = { kind: "direct", endpoint: "10.0.0.72" };
        yield* TestClock.adjust("15 seconds");
        expect(yield* presence.read()).toBe("away");
        yield* TestClock.adjust("15 seconds");
        expect(yield* presence.read()).toBe("home");

        result = { kind: "relayed" };
        yield* TestClock.adjust("15 seconds");
        expect(yield* presence.read()).toBe("away");
      }).pipe(Effect.provide(layer(() => Effect.sync(() => result))));
    },
  );

  it.effect(
    "keeps home during local host activity without probing, and probes immediately once idle",
    () =>
      Effect.gen(function* () {
        const localActive = yield* Ref.make(true);
        let probes = 0;
        let result: TailnetPeerProbeResult = { kind: "timeout" };
        const presence = yield* NotificationPresence.NotificationPresence.pipe(
          Effect.provide(
            layer(
              () =>
                Effect.sync(() => {
                  probes += 1;
                  return result;
                }),
              "pixel-9",
              Ref.get(localActive),
            ),
          ),
        );

        expect(yield* presence.read()).toBe("home");
        expect(probes).toBe(0);

        // Once desktop becomes idle/locked, an explicit DERP reply flips to away immediately.
        yield* Ref.set(localActive, false);
        result = { kind: "relayed" };
        expect(yield* presence.read()).toBe("away");
        expect(probes).toBe(1);
      }),
  );

  it.effect(
    "uses BackgroundPolicy so local desktop activity guards home while remote mobile activity does not",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-10-01T12:00:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const idleHostPower: HostPowerSnapshot = {
          source: "unknown",
          idle: "unknown",
          idleSeconds: null,
          locked: "unknown",
          suspended: false,
          onBattery: "unknown",
          lowPowerMode: "unknown",
          thermalState: "unknown",
          stale: true,
          updatedAt: now,
        };
        const settingsLayer = ServerSettings.layerTest({ notificationPresencePeer: "pixel-9" });
        const hostPowerLayer = Layer.effect(
          HostPowerMonitor.HostPowerMonitor,
          HostPowerMonitor.make(idleHostPower),
        );
        const backgroundLayer = BackgroundPolicy.layer.pipe(
          Layer.provide(Layer.merge(hostPowerLayer, settingsLayer)),
        );
        const presenceLayer = Layer.unwrap(
          Effect.gen(function* () {
            const policy = yield* BackgroundPolicy.BackgroundPolicy;
            return NotificationPresence.layerWithProbe(
              () => Effect.succeed({ kind: "timeout" as const }),
              interfaces,
              policy.isLocalHostActive,
            );
          }),
        ).pipe(Layer.provide(Layer.merge(backgroundLayer, settingsLayer)));

        yield* Effect.gen(function* () {
          const policy = yield* BackgroundPolicy.BackgroundPolicy;
          const presence = yield* NotificationPresence.NotificationPresence;

          yield* policy.reportClientActivity(
            AuthSessionId.make("mobile-session"),
            RpcClientId.make(1),
            {
              clientId: "mobile-1",
              clientKind: "mobile",
              visible: true,
              focused: true,
              recentlyInteracted: true,
              scopes: [],
              observedAt: now,
            },
            { local: false },
          );
          expect(yield* presence.read()).toBe("away");

          yield* policy.reportClientActivity(
            AuthSessionId.make("desktop-session"),
            RpcClientId.make(2),
            {
              clientId: "desktop-1",
              clientKind: "desktop-renderer",
              visible: true,
              focused: true,
              recentlyInteracted: true,
              scopes: [],
              observedAt: now,
            },
            { local: true },
          );
          expect(yield* presence.read()).toBe("home");
        }).pipe(Effect.provide(Layer.merge(backgroundLayer, presenceLayer)));
      }),
  );
});
