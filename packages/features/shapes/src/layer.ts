import { Assets, type AssetsApi } from "@takten/assets";
import type { AppBuilder } from "@takten/core";
import { Context, Effect, Layer } from "effect";

import type { ShapesApi } from "./plugin";

export class Shapes extends Context.Service<Shapes, ShapesApi>()("@takten/shapes/Shapes") {}

export function provideShapes(
  b: AppBuilder<any, any>,
  make: (assets: AssetsApi) => { readonly api: ShapesApi; readonly release: () => void },
): void {
  b.provide(Shapes, {
    backend: "builtin",
    capabilities: { deterministic: true, rollback: true, presentationOnly: true },
    layer: Layer.effect(
      Shapes,
      Effect.gen(function* () {
        const assets = yield* Assets;
        const { api, release } = make(assets);
        yield* Effect.addFinalizer(() => Effect.sync(release));
        return api;
      }),
    ),
  });
}
