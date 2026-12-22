import type { ComponentRegistry } from "@takten/scene";
import { logLayer } from "@takten/log/effect";
import { Platform, type PlatformApi } from "@takten/platform";
import { Effect, Layer, Scope } from "effect";

import type { GameModule, StartOptions } from "../createGameApp";
import { headlessGame, type HeadlessGame, type ReadFile } from "../headless";
import type { RunHashes } from "../runHashes";

export function openHeadless<R extends Platform>(
  game: GameModule,
  createPlatformLayer: (readFile: ReadFile) => Layer.Layer<R>,
  wrapPlatform: (platform: PlatformApi, scope: Scope.Scope) => PlatformApi,
  start: StartOptions,
  hashes: RunHashes,
  inputModule?: { readonly default?: unknown },
  subpackages: readonly string[] = [],
  registry?: ComponentRegistry,
): HeadlessGame {
  const methods = headlessGame(game, start, hashes, inputModule, subpackages, registry);
  const execute = <A, E>(
    readFile: ReadFile,
    effect: Effect.Effect<A, E, Scope.Scope | Platform>,
    signal?: AbortSignal,
  ): Promise<A> => {
    const wrappedPlatform = Layer.effect(
      Platform,
      Effect.gen(function* () {
        const platform = yield* Platform;
        const scope = yield* Scope.Scope;
        return wrapPlatform(platform, scope);
      }),
    );
    const layer = wrappedPlatform.pipe(
      Layer.provideMerge(createPlatformLayer(readFile)),
      Layer.provideMerge(logLayer),
    );
    return Effect.runPromise(
      effect.pipe(Effect.scoped, Effect.provide(layer)) as unknown as Effect.Effect<A, E>,
      { signal },
    );
  };
  return {
    run: (args) => execute(args.readFile, methods.run(args)),
    syncTest: (args) => execute(args.readFile, methods.syncTest(args)),
    replay: (args) => execute(args.readFile, methods.replay(args), args.signal),
    bakeNavigation: (args) => execute(args.readFile, methods.bakeNavigation(args)),
  };
}
