import type { AnyAppBuilder } from "@takten/core";
import { Platform } from "@takten/platform";
import { Context, Effect, Layer, Option } from "effect";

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
        Effect.serviceOption(Platform).pipe(
          Effect.map((platform) => new LocalChoice(Option.getOrUndefined(platform))),
        ),
      ),
    })
    .provide(Visibility, {
      backend: "camera",
      capabilities,
      layer: Layer.sync(Visibility, makeVisibility),
    });
}
