/**
 * Fork: phone alerts wait until the desktop computer has been idle for
 * `mobileNotifyAfterDesktopIdleMinutes`. The relay alerts when a published state enters an
 * alerting phase, so the only lever on this side is to hold that publish.
 */
import type { HostPowerSnapshot } from "@t3tools/contracts/background";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerSettings from "../serverSettings.ts";

const ALERTING_PHASES: ReadonlySet<RelayAgentActivityState["phase"]> = new Set([
  "waiting_for_approval",
  "waiting_for_input",
  "completed",
  "failed",
]);

// Without a fresh reading from the desktop app (headless, web-only, app closed) nothing is held.
// shortcut: an idle desktop samples every 2 minutes by default, so a return is noticed that late.
function isDesktopInUse(minutes: number, power: HostPowerSnapshot): boolean {
  return (
    minutes > 0 &&
    power.source === "electron-main" &&
    !power.stale &&
    power.idleSeconds !== null &&
    power.idleSeconds < minutes * 60
  );
}

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const hostPower = yield* HostPowerMonitor.HostPowerMonitor;
  const held = new Set<ThreadId>();
  // The last alert let through per thread, so its retries and renames are not held again.
  const sent = new Map<ThreadId, { readonly alert: string; readonly releasedAt?: string }>();

  const desktopInUse = Effect.all([settings.getSettings, hostPower.snapshot]).pipe(
    Effect.map(([current, power]) =>
      isDesktopInUse(current.mobileNotifyAfterDesktopIdleMinutes, power),
    ),
    Effect.orElseSucceed(() => false),
  );

  /** The state to publish now, or "hold". */
  const admit = Effect.fnUntraced(function* (
    threadId: ThreadId,
    state: RelayAgentActivityState | null,
    requestId?: string,
  ) {
    if (state === null || !ALERTING_PHASES.has(state.phase)) {
      held.delete(threadId);
      sent.delete(threadId);
      return state;
    }
    const alert = `${state.phase}:${requestId ?? ""}`;
    let previous = sent.get(threadId);
    if (previous?.alert !== alert) {
      if (yield* desktopInUse) {
        held.add(threadId);
        return "hold" as const;
      }
      // The relay drops finished alerts older than two minutes, so a released one is re-dated.
      previous = held.has(threadId)
        ? { alert, releasedAt: DateTime.formatIso(yield* DateTime.now) }
        : { alert };
      sent.set(threadId, previous);
    }
    held.delete(threadId);
    return previous.releasedAt === undefined ? state : { ...state, updatedAt: previous.releasedAt };
  });

  return {
    admit,
    desktopInUse,
    /** Drops a held alert whose thread went back to what the phone already has. */
    drop: (threadId: ThreadId) => void held.delete(threadId),
    reset: () => {
      held.clear();
      sent.clear();
    },
    /** Held threads that can publish now. */
    releasable: Effect.suspend(() =>
      held.size === 0
        ? Effect.succeed<ReadonlyArray<ThreadId>>([])
        : desktopInUse.pipe(Effect.map((inUse) => (inUse ? [] : [...held]))),
    ),
  };
});
