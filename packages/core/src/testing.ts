import { Cause, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";

import { buildApp, type App, type AppBuilder, type CurrentApp } from "./app";

/**
 * Runs `effect` in a test, with the services of `layer` and a clock that only moves with `TestClock.adjust`. The layer
 * is built with that clock too, so what its services do in the background waits for it. Rejects if `effect` fails.
 */
export function runTest<A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A>;
export function runTest<A, E, R, E2>(
  effect: Effect.Effect<A, E, R | Scope.Scope>,
  layer: Layer.Layer<R, E2>,
): Promise<A>;
export function runTest<A, E, R = never, E2 = never>(
  effect: Effect.Effect<A, E, R | Scope.Scope>,
  layer: Layer.Layer<R, E2> = Layer.empty as unknown as Layer.Layer<R, E2>,
): Promise<A> {
  const services = Layer.provideMerge(layer, TestClock.layer());
  const complete = effect.pipe(Effect.scoped, Effect.provide(services));
  // TypeScript cannot work out that nothing is left of R once R is taken away.
  return Effect.runPromise(complete as Effect.Effect<A, E | E2>);
}

/**
 * Builds an `App` synchronously in unit tests whose plugins require no external services or async acquisition.
 * Unwraps failures and defects directly so synchronous `expect(() => buildTestApp(...)).toThrow(...)` assertions work.
 */
export function buildTestApp<E = never, Out = CurrentApp>(
  builder: AppBuilder<E, never, Out>,
  scope: Scope.Scope = Scope.makeUnsafe(),
): App {
  const exit = Effect.runSyncExit(buildApp(builder).pipe(Scope.provide(scope)));
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}
