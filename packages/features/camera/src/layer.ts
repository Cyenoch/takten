import { CurrentApp, type AnyAppBuilder } from "@takten/core";
import type { World } from "@takten/ecs";
import { Platform } from "@takten/platform";
import { Context, Effect, Layer, Option } from "effect";

import type { SpatialCameraSource } from "./camera3d";
import { SpatialCameras } from "./components";
import { LocalChoice, type LocalCameraApi } from "./local";
import type { VisibilityApi } from "./visibility";

export class LocalCamera extends Context.Service<LocalCamera, LocalCameraApi>()(
  "@takten/camera/LocalCamera",
) {}

export class Visibility extends Context.Service<Visibility, VisibilityApi>()(
  "@takten/camera/Visibility",
) {}

export function provideCamera(b: AnyAppBuilder, makeVisibility: () => VisibilityApi) {
  const capabilities = { deterministic: false, rollback: false, presentationOnly: true } as const;
  return b
    .provide(LocalCamera, {
      backend: "camera",
      capabilities,
      layer: Layer.effect(
        LocalCamera,
        Effect.gen(function* () {
          const app = yield* CurrentApp;
          const platform = yield* Effect.serviceOption(Platform);
          return new LocalChoice(app, Option.getOrUndefined(platform));
        }),
      ),
    })
    .provide(Visibility, {
      backend: "camera",
      capabilities,
      layer: Layer.sync(Visibility, makeVisibility),
    });
}

export function provideSpatialCameras(
  b: AnyAppBuilder,
  component: string,
  make: (world: World, presentation: boolean) => SpatialCameraSource,
) {
  b.layer(
    Layer.effectDiscard(
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        if (app.components.has(component)) {
          app.world.setResource(SpatialCameras, make(app.world, false));
        } else if (!app.hasPresentation) {
          throw new Error(
            "[camera] presentation storage requires presentationEntities or an editor preview",
          );
        }
        if (app.hasPresentation) {
          app.presentation.setResource(SpatialCameras, make(app.presentation, true));
        }
      }),
    ),
  );
}
