import { Deferred, Duration, Effect, Exit, type Fiber } from "effect";

import {
  AdBusyReason,
  AdError,
  TimedOutReason,
  UnavailableReason,
  type AdState,
} from "../contracts";
import {
  DEFAULT_HOST_TIMEOUT,
  hostFailure,
  unavailableReason,
  withTimeout,
  type HostAd,
  type HostError,
} from "./host";

/** WeChat's code for "no suitable ad", which the page to share hides. */
const NO_AD: HostError = { errCode: 1004 };

export interface Ads<TClose> {
  preload(placement: string): void;
  state(placement: string): AdState;
  onState(listener: (placement: string, state: AdState) => void): () => void;
  show(placement: string): Effect.Effect<TClose, AdError>;
  dispose(): void;
}

export interface AdsTimeouts {
  readonly timeout?: Duration.Input;
  readonly interactiveTimeout?: Duration.Input;
}

interface Slot<TClose> {
  readonly unit: string;
  readonly ad: HostAd<TClose>;
  state: AdState;
  /** It has only the page that offers to share the game, which is no ad and earns nothing. */
  fallback: boolean;
}

type Presentation<TClose> =
  | { readonly _tag: "idle" }
  | { readonly _tag: "busy"; readonly slot: Slot<TClose>; readonly release: () => void };

function toHostError(error: unknown): HostError {
  if (typeof error === "object" && error !== null) return error as HostError;
  return { errMsg: String(error) };
}

/** One ad object per unit, as hosts share or limit them. `units` maps the game's placements to ad unit ids. */
export function createAds<TClose>(
  kind: string,
  units: Readonly<Record<string, string>>,
  create: (adUnitId: string) => HostAd<TClose>,
  timeouts: AdsTimeouts,
  forkScoped: (effect: Effect.Effect<void>) => Effect.Effect<Fiber.Fiber<void, never>>,
): Ads<TClose> {
  const timeout = timeouts.timeout ?? DEFAULT_HOST_TIMEOUT;
  const interactiveTimeout = timeouts.interactiveTimeout;
  const slots = new Map<string, Slot<TClose>>();
  const listeners = new Set<(placement: string, state: AdState) => void>();
  let presentation: Presentation<TClose> = { _tag: "idle" };
  let disposed = false;

  const unitOf = (placement: string): string => {
    const unit = Object.hasOwn(units, placement) ? units[placement] : undefined;
    if (!unit) throw new Error(`[platform-services] no ${kind} ad unit for "${placement}"`);
    return unit;
  };
  const notifyState = (unit: string, state: AdState) => {
    for (const [placement, mappedUnit] of Object.entries(units)) {
      if (mappedUnit !== unit) continue;
      for (const listener of listeners) listener(placement, state);
    }
  };
  const setState = (slot: Slot<TClose>, state: AdState) => {
    if (disposed || slots.get(slot.unit) !== slot || slot.state === state) return;
    slot.state = state;
    notifyState(slot.unit, state);
  };
  /**
   * Removes and destroys `slot` before returning a deferred `"none"` notifier, so callers can finish releasing
   * `presentation` first and any synchronous re-entrant `show()` inside `onState` always gets a fresh instance.
   */
  const evictSlot = (slot: Slot<TClose>): (() => void) => {
    if (slots.get(slot.unit) !== slot) return () => {};
    const shouldNotify = !disposed && slot.state !== "none";
    slot.state = "none";
    slots.delete(slot.unit);
    slot.ad.destroy();
    return shouldNotify ? () => notifyState(slot.unit, "none") : () => {};
  };
  const slotFor = (placement: string): Slot<TClose> => {
    const unit = unitOf(placement);
    let slot = slots.get(unit);
    if (!slot) {
      const ad = create(unit);
      const made: Slot<TClose> = (slot = { unit, ad, state: "none", fallback: false });
      slots.set(unit, made);
      ad.onLoad?.((info) => {
        made.fallback = info?.useFallbackSharePage === true;
        setState(made, made.fallback ? "none" : "ready");
      });
      // Also needed because hosts report an error without a listener as uncaught.
      ad.onError(() => {
        // While `runSlot` owns this slot, its `onError` handles eviction + notification after isolating the old instance.
        if (presentation._tag === "busy" && presentation.slot === made) return;
        setState(made, "none");
      });
    }
    return slot;
  };
  /** Resolves at once if the host has loaded the next one by itself. */
  const load = (slot: Slot<TClose>) => {
    if (slot.state !== "ready") setState(slot, "loading");
    slot.ad.load().then(
      () => setState(slot, slot.fallback ? "none" : "ready"),
      // `show` loads again and reports it.
      () => setState(slot, "none"),
    );
  };

  const runSlot = (slot: Slot<TClose>): Effect.Effect<TClose, AdError> =>
    Effect.gen(function* () {
      const { ad } = slot;
      const outcome = yield* Deferred.make<TClose, AdError>();
      let phase: "loading" | "showing" | "visible" = "loading";
      let callerActive = true;
      let finished = false;
      let detached = false;
      let presentTimedOut = false;
      let startupFailed = false;
      let showEpoch = 0;
      let showWatchdog: Fiber.Fiber<void, never> | undefined;

      const clearShowWatchdog = () => {
        showWatchdog?.interruptUnsafe();
        showWatchdog = undefined;
      };

      const detach = () => {
        if (detached) return;
        detached = true;
        clearShowWatchdog();
        ad.offClose(onClose);
        ad.offError(onError);
        if (presentation._tag === "busy" && presentation.release === release) {
          presentation = { _tag: "idle" };
        }
      };

      const armShowWatchdog = (): Effect.Effect<void> =>
        Effect.gen(function* () {
          clearShowWatchdog();
          const myEpoch = ++showEpoch;
          showWatchdog = yield* forkScoped(
            Effect.sleep(timeout).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (finished || disposed || phase !== "showing" || showEpoch !== myEpoch) return;
                  // `ad.show()` hung past startup timeout even after caller cancelled: evict the stuck ad instance first.
                  finished = true;
                  const notifyNone = evictSlot(slot);
                  detach();
                  if (callerActive) {
                    Deferred.doneUnsafe(
                      outcome,
                      Exit.fail(
                        new AdError({
                          reason: new TimedOutReason({ timeoutMs: Duration.toMillis(timeout) }),
                        }),
                      ),
                    );
                  }
                  notifyNone();
                }),
              ),
            ),
          );
        });

      const reloadAfterClose = () => {
        if (!disposed && slots.get(slot.unit) === slot) {
          setState(slot, "loading");
          load(slot);
        }
      };

      const onClose = (info: TClose) => {
        if (finished) return;
        finished = true;
        detach();
        if (callerActive) {
          Deferred.doneUnsafe(outcome, Exit.succeed(info));
        } else {
          // Caller cancelled/timed out while the native ad stayed on screen; reload once it actually closes.
          reloadAfterClose();
        }
      };

      // Errors before it is visible belong to a load that is tried again below.
      const onError = (error: HostError) => {
        if (finished || phase !== "visible") return;
        finished = true;
        // Destroy and evict the broken native instance before releasing `presentation` or notifying `onState`.
        const notifyNone = evictSlot(slot);
        detach();
        if (callerActive) {
          Deferred.doneUnsafe(outcome, Exit.fail(new AdError({ reason: hostFailure(error) })));
        }
        notifyNone();
      };

      const release = () => {
        finished = true;
        callerActive = false;
        detach();
        Deferred.doneUnsafe(outcome, Exit.fail(new AdError({ reason: new UnavailableReason({}) })));
      };

      presentation = { _tag: "busy", slot, release };
      ad.onClose(onClose);
      ad.onError(onError);

      const cleanup = Effect.sync(() => {
        callerActive = false;
        if (finished || disposed) {
          detach();
          return;
        }
        if (phase === "loading") {
          const shouldMarkNone =
            startupFailed && slots.get(slot.unit) === slot && slot.state !== "none";
          if (shouldMarkNone) slot.state = "none";
          detach();
          if (shouldMarkNone) notifyState(slot.unit, "none");
          return;
        }
        if (presentTimedOut && phase === "showing") {
          // Host `show()` itself hung past timeout: evict and destroy the stuck ad instance before notifying `onState`.
          finished = true;
          const notifyNone = evictSlot(slot);
          detach();
          notifyNone();
        }
        // Otherwise the native ad is on screen (or showing with the service-scoped watchdog still armed).
      });

      const tryPromise = <A>(fn: () => Promise<A>): Effect.Effect<A, HostError> =>
        Effect.tryPromise({
          try: fn,
          catch: toHostError,
        });

      const callShow = (): Effect.Effect<void, HostError> =>
        Effect.gen(function* () {
          phase = "showing";
          yield* armShowWatchdog();
          let showPromise: Promise<unknown>;
          try {
            showPromise = ad.show();
          } catch (error) {
            clearShowWatchdog();
            phase = "loading";
            return yield* Effect.fail(toHostError(error));
          }
          // Observe settlement independently so interrupting the caller never triggers an unhandled rejection.
          showPromise.then(
            () => {
              clearShowWatchdog();
              if (!finished) phase = "visible";
            },
            () => {
              clearShowWatchdog();
              if (phase === "showing") phase = "loading";
              if (!callerActive && !finished) {
                const shouldMarkNone =
                  !disposed && slots.get(slot.unit) === slot && slot.state !== "none";
                if (shouldMarkNone) slot.state = "none";
                detach();
                if (shouldMarkNone) notifyState(slot.unit, "none");
              }
            },
          );
          return yield* Effect.tryPromise({
            try: () => showPromise,
            catch: toHostError,
          });
        });

      const present: Effect.Effect<void, AdError> = withTimeout(
        callShow().pipe(
          // It had not loaded, or had expired.
          Effect.catch(() =>
            Effect.gen(function* () {
              if (!callerActive || finished) return;
              yield* tryPromise(() => ad.load());
              if (!callerActive || finished) return;
              if (slot.fallback) return yield* Effect.fail(NO_AD);
              yield* callShow();
            }),
          ),
          Effect.mapError((error) => new AdError({ reason: unavailableReason(error) })),
        ),
        timeout,
        (timedOut) => {
          presentTimedOut = true;
          return new AdError({ reason: timedOut });
        },
      ).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            startupFailed = true;
          }),
        ),
      );

      return yield* Effect.gen(function* () {
        // Race startup against dispose cancellation so disposing mid-load settles immediately.
        const startup = yield* Effect.raceFirst(
          present.pipe(Effect.as({ started: true as const })),
          Deferred.await(outcome).pipe(Effect.map((info) => ({ started: false as const, info }))),
        );
        if (!startup.started) return startup.info;
        return yield* withTimeout(
          Deferred.await(outcome),
          interactiveTimeout,
          (timedOut) => new AdError({ reason: timedOut }),
        );
      }).pipe(
        Effect.tap(() => Effect.sync(reloadAfterClose)),
        Effect.ensuring(cleanup),
      );
    });

  const show = Effect.fn(`Ads.${kind}.show`)(function* (
    placement: string,
  ): Effect.fn.Return<TClose, AdError> {
    if (disposed) return yield* new AdError({ reason: new UnavailableReason({}) });
    const slot = slotFor(placement);
    if (presentation._tag !== "idle") return yield* new AdError({ reason: new AdBusyReason({}) });
    if (slot.fallback) return yield* new AdError({ reason: new UnavailableReason({}) });
    return yield* runSlot(slot);
  });

  return {
    preload(placement) {
      load(slotFor(placement));
    },
    state: (placement) => slots.get(unitOf(placement))?.state ?? "none",
    onState(listener) {
      const own = (placement: string, state: AdState) => listener(placement, state);
      listeners.add(own);
      return () => void listeners.delete(own);
    },
    show,
    dispose() {
      disposed = true;
      if (presentation._tag === "busy") presentation.release();
      for (const { ad } of slots.values()) ad.destroy();
      slots.clear();
      listeners.clear();
    },
  };
}
