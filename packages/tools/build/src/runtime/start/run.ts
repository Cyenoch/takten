import { logLayer } from "@takten/log/effect";
import { Platform, type PlatformApi } from "@takten/platform";
import { Context, Effect, Exit, Layer, Scope } from "effect";

/** Runs a web or web-dev game entry inside a page-lifetime `Scope`, closing it if startup fails. */
export async function runWeb<E>(
  platformLayer: Layer.Layer<Platform>,
  wrap: (platform: PlatformApi, scope: Scope.Scope) => PlatformApi,
  program: Effect.Effect<void, E, Scope.Scope | Platform>,
): Promise<void> {
  const scope = Scope.makeUnsafe();
  const baseLayer = platformLayer.pipe(Layer.provideMerge(logLayer));
  try {
    const rawContext = await Effect.runPromise(Layer.buildWithScope(baseLayer, scope));
    const context = Context.add(
      rawContext,
      Platform,
      wrap(Context.get(rawContext, Platform), scope),
    );
    await Effect.runPromise(program.pipe(Scope.provide(scope), Effect.provide(context)));
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(error)));
    throw error;
  }
}
