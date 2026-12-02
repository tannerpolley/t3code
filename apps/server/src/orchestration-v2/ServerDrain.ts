import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

export interface ServerDrainState {
  readonly draining: boolean;
  /** Threads with work a restart would cut. Null from the drain's start until they are counted. */
  readonly activeCount: number | null;
}

const IDLE: ServerDrainState = { draining: false, activeCount: 0 };

/**
 * Holds new runs so the server can restart once the running ones end. It lives in memory only, so
 * a restarted server never comes up draining.
 */
export class ServerDrain extends Context.Reference<{
  readonly isDraining: Effect.Effect<boolean>;
  readonly state: Effect.Effect<ServerDrainState>;
  readonly changes: Stream.Stream<ServerDrainState>;
  /** Emits each time a drain is cancelled, so held work starts again. */
  readonly released: Stream.Stream<void>;
  readonly setDraining: (draining: boolean) => Effect.Effect<void>;
  readonly report: (activeCount: number) => Effect.Effect<void>;
}>("t3/orchestration-v2/ServerDrain", {
  defaultValue: () => ({
    isDraining: Effect.succeed(false),
    state: Effect.succeed(IDLE),
    changes: Stream.never,
    released: Stream.never,
    setDraining: () => Effect.void,
    report: () => Effect.void,
  }),
}) {}

export const layer = Layer.effect(
  ServerDrain,
  Effect.gen(function* () {
    const ref = yield* SubscriptionRef.make(IDLE);
    const changes = SubscriptionRef.changes(ref);
    return {
      isDraining: SubscriptionRef.get(ref).pipe(Effect.map((state) => state.draining)),
      state: SubscriptionRef.get(ref),
      changes,
      released: changes.pipe(
        Stream.map((state) => state.draining),
        Stream.changes,
        Stream.drop(1),
        Stream.filter((draining) => !draining),
        Stream.map(() => undefined),
      ),
      setDraining: Effect.fn("ServerDrain.setDraining")(function* (draining) {
        yield* SubscriptionRef.update(ref, (state) =>
          state.draining === draining
            ? state
            : draining
              ? { draining: true, activeCount: null }
              : IDLE,
        );
      }),
      report: Effect.fn("ServerDrain.report")(function* (activeCount) {
        yield* SubscriptionRef.update(ref, (state) =>
          state.draining && state.activeCount !== activeCount
            ? { draining: true, activeCount }
            : state,
        );
      }),
    };
  }),
);
