import { Assets, type AssetLoader, type AssetsApi } from "@takten/assets";
import { CurrentApp, type App, type AppBuilder, type Capabilities } from "@takten/core";
import { Context, Effect, Layer } from "effect";

import type { Animator } from "./animator";
import { checkData, type AnimationData } from "./data";
import type { AnimationLibraryOptions, AnimationsApi } from "./library";

export type TextEffectReader = (path: string) => Effect.Effect<string, unknown>;

export class Animations extends Context.Service<Animations, AnimationsApi>()(
  "@takten/animation/Animations",
) {}

/** Structural service key for `@takten/text/Text` without adding a runtime dependency edge. */
export const TextServiceKey = Context.Service<{ readonly pin?: (text: string) => number }>(
  "@takten/text/Text",
);

/** @internal */
export class AnimatorContract extends Context.Service<
  AnimatorContract,
  {
    readonly simulation: Animator;
    readonly presentation: Animator | undefined;
  }
>()("@takten/animation/AnimatorContract") {}

export function makeShelfLoader<T>(
  dataKind: AnimationData["kind"],
  defined: ReadonlyMap<string, { readonly value: T }>,
  load: (data: AnimationData, name: string) => T,
  readText: AnimationLibraryOptions["readText"],
  readInSteps: boolean,
): AssetLoader<T, unknown> {
  return {
    readInSteps,
    load: (path, needs) =>
      Effect.gen(function* () {
        // Data defined together may name each other in any order.
        yield* Effect.yieldNow;
        const own = defined.get(path);
        if (own) return own.value;
        if (!readText) {
          return yield* Effect.fail(
            new Error("animationPlugin has no `readText` to load files with"),
          );
        }
        const text = yield* readText(path);
        const raw = yield* Effect.try({
          try: () => JSON.parse(text) as unknown,
          catch: (cause) => new Error(`[animation] ${path} is not valid JSON`, { cause }),
        });
        return yield* Effect.try({
          try: () => needs(() => load(checkData(raw, path, dataKind), path)),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }),
    unload() {},
  };
}

export function provideAnimation(
  b: AppBuilder<any, any>,
  capabilities: Capabilities,
  makeAnimations: (
    app: App,
    assets: AssetsApi,
  ) => { readonly api: AnimationsApi; readonly release: () => void },
  makeAnimator: (app: App, animations: AnimationsApi) => AnimatorContract["Service"],
): void {
  b.provide(Animations, {
    backend: "builtin",
    capabilities,
    layer: Layer.effect(
      Animations,
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        const assets = yield* Assets;
        const { api, release } = makeAnimations(app, assets);
        yield* Effect.addFinalizer(() => Effect.sync(release));
        return api;
      }),
    ),
  });
  b.provide(AnimatorContract, {
    backend: "builtin",
    capabilities,
    layer: Layer.effect(
      AnimatorContract,
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        const animations = yield* Animations;
        return makeAnimator(app, animations);
      }),
    ),
  });
}
