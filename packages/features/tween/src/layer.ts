import { CurrentApp, type App, type AppBuilder } from "@takten/core";
import { Context, Effect, Layer } from "effect";

import type { MotionPool } from "./motionPool";
import type { TweenPlayer } from "./player";

/** @internal The app's `TweenPlayer`. */
export class Tweens extends Context.Service<Tweens, TweenPlayer>()("@takten/tween/Tweens") {}

/** Presentation-clock `MotionPool` service provided by `presentationTweensPlugin()`. */
export class PresentationTweens extends Context.Service<PresentationTweens, MotionPool>()(
  "@takten/tween/PresentationTweens",
) {}

export function provideTweens(b: AppBuilder<any, any>, make: (app: App) => TweenPlayer): void {
  b.provide(Tweens, {
    backend: "builtin",
    capabilities: { deterministic: true, rollback: true },
    layer: Layer.effect(
      Tweens,
      Effect.map(CurrentApp, (app) => make(app)),
    ),
  });
}

export function providePresentationTweens(b: AppBuilder<any, any>, make: () => MotionPool): void {
  b.provide(PresentationTweens, {
    backend: "presentation",
    capabilities: { deterministic: false, rollback: false, presentationOnly: true },
    layer: Layer.effect(
      PresentationTweens,
      Effect.gen(function* () {
        const pool = make();
        yield* Effect.addFinalizer(() => Effect.sync(() => pool.clear()));
        return pool;
      }),
    ),
  });
}
