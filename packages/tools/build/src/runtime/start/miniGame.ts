import { logLayer } from "@takten/log/effect";
import { Platform, type PlatformApi, type StartScreen } from "@takten/platform";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { openScreen, problemOf, type Start, type StartConfig } from "./start";

interface HostErrors {
  onError(listener: (error: { readonly message?: string } | string) => void): void;
  offError(listener: (error: { readonly message?: string } | string) => void): void;
}

export interface MiniGameBoot<R> {
  readonly scope: Scope.Closeable;
  readonly context: Context.Context<R>;
  readonly host: PlatformApi;
  readonly start: Start;
}

/** Runs before the code of the game, whose errors nobody else could show. */
export function open<R extends Platform>(
  hostErrors: HostErrors,
  platformLayer: Layer.Layer<R>,
  screen: StartScreen,
  config: StartConfig,
): MiniGameBoot<R> {
  const scope = Scope.makeUnsafe();
  const context = Effect.runSync(
    Layer.buildWithScope(platformLayer.pipe(Layer.provideMerge(logLayer)), scope),
  );
  const host = Context.get(context as Context.Context<Platform>, Platform);
  const opened = openScreen(screen, config, host.languages);
  const fail = (error: { readonly message?: string } | string) => {
    const message = typeof error === "string" ? error : (error.message ?? "");
    opened.show({ status: "failed", problem: problemOf(new Error(message), opened.texts) });
  };
  hostErrors.onError(fail);
  return {
    scope,
    context,
    host,
    start: { ...opened, takeOver: () => hostErrors.offError(fail) },
  };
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
