import { logLayer } from "@takten/log/effect";
import { Platform, type PlatformApi } from "@takten/platform";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import type { Start } from "./start";

export interface MiniGameBoot<R> {
  readonly scope: Scope.Closeable;
  readonly context: Context.Context<R>;
  readonly host: PlatformApi;
  readonly start: Start;
}

export function open<R extends Platform>(
  platformLayer: Layer.Layer<R>,
  start: Start,
): MiniGameBoot<R> {
  const scope = Scope.makeUnsafe();
  const context = Effect.runSync(
    Layer.buildWithScope(platformLayer.pipe(Layer.provideMerge(logLayer)), scope),
  );
  const host = Context.get(context as Context.Context<Platform>, Platform);
  return { scope, context, host, start };
}

export function runMiniGame<R extends Platform, E>(
  boot: MiniGameBoot<R>,
  platform: PlatformApi,
  program: Effect.Effect<void, E, Scope.Scope | R>,
): void {
  const context = Context.add(boot.context, Platform, platform);
  Effect.runFork(
    program.pipe(
      Scope.provide(boot.scope),
      Effect.provide(context),
      Effect.onError((cause) => Scope.close(boot.scope, Exit.failCause(cause))),
    ),
  );
}
