import { Cause, Effect, Exit, Scope } from "effect";

/**
 * Acquires a synchronous scoped `@takten/net` resource (`hostGame` / `joinGame`) in unit tests,
 * unwrapping typed failures so synchronous `expect(() => ...).toThrow(...)` assertions work.
 */
export function runScopedSync<A, E>(
  effect: Effect.Effect<A, E, Scope.Scope>,
  scope: Scope.Scope = Scope.makeUnsafe(),
): A {
  const exit = Effect.runSyncExit(effect.pipe(Scope.provide(scope)));
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}
