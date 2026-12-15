import { Assets, type AssetsApi } from "@takten/assets";
import type { AppBuilder } from "@takten/core";
import { Context, Effect, Layer } from "effect";

import type { PathsApi } from "./paths";

export class Paths extends Context.Service<Paths, PathsApi>()("@takten/path/Paths") {}

export function providePaths(
  b: AppBuilder<any, any>,
  make: (assets: AssetsApi) => PathsApi & { release(): void },
): void {
  b.provide(Paths, {
    backend: "builtin",
    capabilities: { deterministic: true, rollback: true },
    layer: Layer.effect(
      Paths,
      Effect.gen(function* () {
        const assets = yield* Assets;
        const paths = make(assets);
        yield* Effect.addFinalizer(() => Effect.sync(() => paths.release()));
        return paths;
      }),
    ),
  });
}
