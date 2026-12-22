import { logLayer } from "@takten/log/effect";
import { Effect, Exit, ManagedRuntime, Scope } from "effect";

/** Single Effect runtime for the editor web page. */
export const editorRuntime = ManagedRuntime.make(logLayer);

export function runEditorPromise<A, E>(
  effect: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  return editorRuntime.runPromise(effect, { signal });
}

export function runEditorSync<A, E>(effect: Effect.Effect<A, E>): A {
  return editorRuntime.runSync(effect);
}

export function closeEditorScope(scope: Scope.Closeable): void {
  editorRuntime.runFork(Scope.close(scope, Exit.void));
}

export function closeEditorScopeAsync(scope: Scope.Closeable): Promise<void> {
  return editorRuntime.runPromise(Scope.close(scope, Exit.void)).catch(() => {});
}

export function closeEditorScopeSync(scope: Scope.Closeable): void {
  editorRuntime.runSync(Scope.close(scope, Exit.void));
}

export function openScopedEditor<A, E>(
  make: (scope: Scope.Closeable) => Effect.Effect<A, E, Scope.Scope>,
  signal?: AbortSignal,
): Promise<A> {
  return runEditorPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      return yield* make(scope).pipe(
        Scope.provide(scope),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      );
    }),
    signal,
  );
}
