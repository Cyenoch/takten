import { Assets, type AssetsApi } from "@takten/assets";
import { CurrentApp, type App, type AppBuilder } from "@takten/core";
import { Context, Effect, Layer } from "effect";

import type { TilemapsApi, TilemapsService } from "./tilemaps";

export class Tilemaps extends Context.Service<Tilemaps, TilemapsApi>()(
  "@takten/tilemap/Tilemaps",
) {}

export function provideTilemaps(
  b: AppBuilder<any, any>,
  make: (app: App, assets: AssetsApi) => TilemapsService,
): void {
  b.provide(Tilemaps, {
    backend: "builtin",
    capabilities: { deterministic: true, rollback: true },
    layer: Layer.effect(
      Tilemaps,
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        const assets = yield* Assets;
        const service = make(app, assets);
        yield* Effect.addFinalizer(() => Effect.sync(() => service.release()));
        return service;
      }),
    ),
  });
}
