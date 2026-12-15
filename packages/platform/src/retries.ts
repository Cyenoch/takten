import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Option,
  PubSub,
  type Scope,
  SubscriptionRef,
} from "effect";

import { downloadErrorIn } from "./downloadError";
import type { Unsubscribe } from "./emitter";

/** Seconds before each further attempt: a minute in all. */
export const DOWNLOAD_PAUSES = [1, 2, 4, 8, 15, 30] as const;

/** Tells when the next attempt is worth it. */
export interface RetrySignals {
  readonly hidden: SubscriptionRef.SubscriptionRef<boolean>;
  readonly online: SubscriptionRef.SubscriptionRef<boolean>;
}

/** @internal Updates a `SubscriptionRef` synchronously from a host callback. */
export function setSubscriptionRefUnsafe<A>(
  ref: SubscriptionRef.SubscriptionRef<A>,
  value: A,
): void {
  ref.value = value;
  PubSub.publishUnsafe(ref.pubsub, value);
}

/** Subscribes to a platform callback and unsubscribes when the surrounding `Scope` closes. */
export function listenScoped<A extends readonly unknown[]>(
  subscribe: (listener: (...args: A) => void) => Unsubscribe,
  listener: (...args: A) => void,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => subscribe(listener)),
    (unsubscribe) => Effect.sync(unsubscribe),
  ).pipe(Effect.asVoid);
}

/**
 * Retries `attempt` when it fails with a transient `DownloadError` (`passing === true`), waiting
 * 1, 2, 4, 8, 15 and 30 seconds. Pauses while `signals.hidden` is true, and starts a fresh minute
 * of attempts immediately when the app returns to the foreground or `signals.online` fires.
 */
export function retryDownload<A, E, R>(
  attempt: Effect.Effect<A, E, R>,
  options?: {
    readonly signals?: RetrySignals | undefined;
    readonly onFailure?: ((error: E, failedAtMs: number) => void) | undefined;
    /** Called before each pause with a function that wakes the pause immediately for the next attempt. */
    readonly onPause?: ((wake: () => void) => void) | undefined;
  },
): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    const signals = options?.signals;
    let paused = 0;
    for (;;) {
      const exit = yield* Effect.exit(attempt);
      if (Exit.isSuccess(exit)) return exit.value;
      const failure = Cause.findErrorOption(exit.cause);
      if (Option.isNone(failure)) return yield* Effect.failCause(exit.cause);
      const error = failure.value;
      const seconds = DOWNLOAD_PAUSES[paused];
      if (seconds === undefined || !downloadErrorIn(error)?.passing) {
        return yield* Effect.fail(error);
      }
      paused++;
      options?.onFailure?.(error, yield* Clock.currentTimeMillis);
      const manualWake = Deferred.makeUnsafe<"wake">();
      options?.onPause?.(() => void Deferred.doneUnsafe(manualWake, Effect.succeed("wake")));

      if (!signals) {
        yield* Effect.raceFirst(
          Effect.sleep(Duration.seconds(seconds)),
          Deferred.await(manualWake),
        );
        continue;
      }

      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          const hiddenSub = yield* PubSub.subscribe(signals.hidden.pubsub);
          const onlineSub = yield* PubSub.subscribe(signals.online.pubsub);
          // Drain the 1-item replay window synchronously before racing.
          yield* PubSub.take(hiddenSub);
          yield* PubSub.take(onlineSub);

          const waitWake = Effect.gen(function* () {
            for (;;) {
              const ev = yield* Effect.raceFirst(
                PubSub.take(hiddenSub).pipe(Effect.map((v) => ({ tag: "hidden" as const, v }))),
                PubSub.take(onlineSub).pipe(Effect.map((v) => ({ tag: "online" as const, v }))),
              );
              if (ev.tag === "hidden" && !ev.v) return "reset" as const;
              if (ev.tag === "online" && ev.v && !SubscriptionRef.getUnsafe(signals.hidden)) {
                return "reset" as const;
              }
            }
          });

          const waitTimer = Effect.gen(function* () {
            yield* Effect.sleep(Duration.seconds(seconds));
            // Hosts refuse downloads in the background; wait until the player returns.
            if (SubscriptionRef.getUnsafe(signals.hidden)) {
              return yield* Effect.never;
            }
            return "timer" as const;
          });

          return yield* Effect.raceFirst(
            Effect.raceFirst(waitTimer, waitWake),
            Deferred.await(manualWake),
          );
        }),
      );

      if (outcome === "reset") paused = 0;
    }
  });
}
