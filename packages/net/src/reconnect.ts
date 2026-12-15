import { Cause, Clock, Deferred, Effect, Exit, Fiber, Queue, Schedule, Scope } from "effect";

import type { ClientSession, ClientStatus } from "./client";
import type { SessionEvent } from "./session";
import { CONNECTION_TOO_SLOW, type Transport } from "./transport";

/** Default reconnection policy: 20 attempts spaced 1.5 seconds apart (deterministic under `TestClock`). */
export const DEFAULT_RECONNECT_SCHEDULE = Schedule.max([
  Schedule.spaced("1500 millis"),
  Schedule.recurs(20),
]);

export type ReconnectState =
  | { readonly phase: "reconnecting"; readonly attempt: number; readonly reason: string }
  | { readonly phase: "reconnected"; readonly attempt: number }
  | { readonly phase: "exhausted"; readonly attempts: number; readonly reason: string };

export interface ReconnectOptions<E = never, R = never> {
  /** Opens a fresh scoped transport for each retry; any previous retry scope is closed automatically. */
  readonly connect: Effect.Effect<Transport, E, R | Scope.Scope>;
  /** Delay and attempt limit policy. Defaults to `DEFAULT_RECONNECT_SCHEDULE`. */
  readonly schedule?: Schedule.Schedule<unknown, unknown>;
  /** Returns false for permanent disconnect reasons that should not be retried. Defaults to refusing `CONNECTION_TOO_SLOW`. */
  readonly shouldRetry?: (reason: string) => boolean;
  /** Called whenever reconnection begins an attempt, succeeds (`start`), or stops (`exhausted`). */
  readonly onState?: (state: ReconnectState) => void;
}

/**
 * Watches a `ClientSession` and drives reconnection with an Effect `Schedule` inside the caller's `Scope`.
 * Each reconnection attempt owns a child `Scope` for its transport, sleeps via Effect `Clock` (testable with
 * `TestClock`), resets after `"start"`, and cancels immediately when the session or parent `Scope` closes.
 */
export const autoReconnect = Effect.fn("Net.autoReconnect")(function* <E = never, R = never>(
  client: ClientSession,
  options: ReconnectOptions<E, R>,
): Effect.fn.Return<void, never, R | Scope.Scope> {
  const parentScope = yield* Effect.scope;
  const watcherScope = yield* Scope.fork(parentScope, "sequential");
  const schedule = options.schedule ?? DEFAULT_RECONNECT_SCHEDULE;
  const shouldRetry = options.shouldRetry ?? ((reason: string) => reason !== CONNECTION_TOO_SLOW);

  let attemptScope: Scope.Closeable | undefined;
  const closeAttemptScope = Effect.suspend(() => {
    const prev = attemptScope;
    attemptScope = undefined;
    return prev ? Scope.close(prev, Exit.void) : Effect.void;
  });

  yield* Effect.gen(function* () {
    const events = yield* Queue.unbounded<SessionEvent>();
    const closedSignal = yield* Deferred.make<void>();

    let initialLostReason: string | undefined;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (client.status === "lost") {
          initialLostReason = client.reason ?? "disconnected";
        }
        return client.onEvent((event) => {
          Queue.offerUnsafe(events, event);
          if (event.type === "close") Deferred.doneUnsafe(closedSignal, Exit.void);
        });
      }),
      (unsubscribe) =>
        Effect.sync(() => {
          unsubscribe();
          Deferred.doneUnsafe(closedSignal, Exit.void);
        }),
    );
    yield* Effect.addFinalizer(() => closeAttemptScope);

    const statusOf = (): ClientStatus => client.status;
    if (statusOf() === "closed") return;

    const waitForNextEvent = () => Queue.take(events);

    const recoverFromLoss = (
      initialReason: string,
    ): Effect.Effect<"recovered" | "stop", never, R> =>
      Effect.gen(function* () {
        let reason = initialReason;
        let attempts = 0;
        if (!shouldRetry(reason)) {
          yield* closeAttemptScope;
          options.onState?.({ phase: "exhausted", attempts: 0, reason });
          return "stop" as const;
        }

        const step = yield* Schedule.toStep(schedule);
        for (;;) {
          if (statusOf() === "closed") return "stop" as const;
          const now = yield* Clock.currentTimeMillis;
          const stepped = yield* Effect.result(step(now, reason));
          if (stepped._tag === "Failure") {
            yield* closeAttemptScope;
            options.onState?.({ phase: "exhausted", attempts, reason });
            return "stop" as const;
          }
          const [, delay] = stepped.success;
          options.onState?.({ phase: "reconnecting", attempt: attempts + 1, reason });
          yield* Effect.sleep(delay);
          if (statusOf() === "closed") return "stop" as const;
          attempts++;

          yield* closeAttemptScope;
          if (statusOf() !== "lost") {
            if (statusOf() === "closed") return "stop" as const;
            return "recovered" as const;
          }

          const nextScope = yield* Effect.uninterruptible(
            Scope.make("sequential").pipe(
              Effect.tap((scope) =>
                Effect.sync(() => {
                  attemptScope = scope;
                }),
              ),
            ),
          );
          const connected = yield* Effect.result(options.connect.pipe(Scope.provide(nextScope)));
          if (connected._tag === "Failure") {
            reason =
              connected.failure instanceof Error
                ? connected.failure.message
                : String(connected.failure);
            yield* closeAttemptScope;
            if (!shouldRetry(reason)) {
              options.onState?.({ phase: "exhausted", attempts, reason });
              return "stop" as const;
            }
            continue;
          }

          if (statusOf() !== "lost") {
            yield* closeAttemptScope;
            return statusOf() === "closed" ? ("stop" as const) : ("recovered" as const);
          }

          client.reconnect(connected.success);

          for (;;) {
            const event = yield* waitForNextEvent();
            if (event.type === "close") return "stop" as const;
            if (event.type === "start") {
              options.onState?.({ phase: "reconnected", attempt: attempts });
              return "recovered" as const;
            }
            if (event.type === "lost") {
              reason = event.reason;
              if (!shouldRetry(reason)) {
                yield* closeAttemptScope;
                options.onState?.({ phase: "exhausted", attempts, reason });
                return "stop" as const;
              }
              break;
            }
          }
        }
      });

    const runLoop: Effect.Effect<void, never, R> = Effect.gen(function* () {
      if (initialLostReason !== undefined) {
        const outcome = yield* recoverFromLoss(initialLostReason);
        if (outcome === "stop") return;
      }

      for (;;) {
        const event = yield* waitForNextEvent();
        if (event.type === "close") return;
        if (event.type === "lost") {
          const outcome = yield* recoverFromLoss(event.reason);
          if (outcome === "stop") return;
        }
      }
    });

    const worker = yield* Effect.raceFirst(Deferred.await(closedSignal), runLoop).pipe(
      Effect.forkScoped,
    );
    const exit = yield* Fiber.await(worker);
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
      return yield* Effect.failCause(exit.cause);
    }
  }).pipe(Scope.provide(watcherScope), Effect.ensuring(Scope.close(watcherScope, Exit.void)));
});
