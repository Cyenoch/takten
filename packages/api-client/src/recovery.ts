import { Duration, Effect, Exit, Schedule, Scope } from "effect";

/** Apply server minima to fixed early delays, then jitter the capped delay only. */
export function recoverySchedule<E>(retryAfter: (error: E) => number) {
  return Schedule.exponential(250).pipe(
    Schedule.setInputType<E>(),
    Schedule.modifyDelay(({ duration }) =>
      Effect.succeed(Duration.min(duration, Duration.millis(2000))),
    ),
    Schedule.jittered,
    Schedule.modifyDelay(({ input, duration, output }) =>
      Effect.succeed(
        Duration.millis(
          Math.max(
            retryAfter(input),
            Duration.toMillis(output) <= 2000
              ? Duration.toMillis(output)
              : Duration.toMillis(duration),
          ),
        ),
      ),
    ),
  );
}

/** Close each rejected attempt before retrying. Keep a healthy connection through a live switch. */
export function roomAttempts() {
  let active: Scope.Closeable | undefined;
  return <A, E, R>(parent: Scope.Scope, attempt: () => Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(parent);
        return yield* restore(Effect.suspend(attempt).pipe(Scope.provide(scope))).pipe(
          Effect.onExit((exit) => {
            if (Exit.isFailure(exit)) return Scope.close(scope, exit);
            const prior = active;
            active = scope;
            return prior ? Scope.close(prior, Exit.void) : Effect.void;
          }),
        );
      }),
    );
}
