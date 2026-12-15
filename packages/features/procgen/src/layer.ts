import { Assets, type AssetsApi } from "@takten/assets";
import type { AppBuilder } from "@takten/core";
import { Tilemaps, type TilemapsApi } from "@takten/tilemap";
import { Context, Effect, Layer } from "effect";

import type { WfcFilesApi } from "./wfcPlugin";

export class WfcFiles extends Context.Service<WfcFiles, WfcFilesApi>()(
  "@takten/procgen/WfcFiles",
) {}

export function provideWfcFiles(
  b: AppBuilder<any, any>,
  make: (
    assets: AssetsApi,
    tilemaps: TilemapsApi,
  ) => { readonly api: WfcFilesApi; readonly release: () => void },
): void {
  b.provide(WfcFiles, {
    backend: "builtin",
    capabilities: { deterministic: true, rollback: true },
    layer: Layer.effect(
      WfcFiles,
      Effect.gen(function* () {
        const assets = yield* Assets;
        const tilemaps = yield* Tilemaps;
        const { api, release } = make(assets, tilemaps);
        yield* Effect.addFinalizer(() => Effect.sync(release));
        return api;
      }),
    ),
  });
}
