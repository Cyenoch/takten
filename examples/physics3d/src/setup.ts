import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions, type AnyAppBuilder, type AnyPlugin } from "@takten/core";
import { inputPlugin } from "@takten/input";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { Platform } from "@takten/platform";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";

import { actions } from "./controls";
import { geometry } from "./harbor";
import { delivery } from "./rules";

export const inputs = [actions.resource];

export const setup = Effect.fn("Sunshift.setup")(function* (
  options: AppOptions,
  renderer?: (builder: AnyAppBuilder) => AnyPlugin,
) {
  const platform = yield* Platform;
  const ui = uiPlugin({
    platform,
    scale: ({ width, height }) => Math.max(0.8, Math.min(width / 480, height / 720)),
  });
  const builder = createApp({
    maxEntities: 48,
    presentationEntities: 512,
    deterministic: true,
    rollback: true,
    ...options,
  })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(
      physics3dPlugin({
        backend: rapierPhysics3d(),
        geometry,
        settings: { gravityY: -18, substeps: 2 },
      }),
    )
    .use(delivery);
  const graphics = renderer?.(builder);
  const headless = platform.name === "headless";
  builder
    .use(!headless && graphics ? graphics : headlessRender({ platform }))
    .use(textPlugin(headless ? {} : { platform }))
    .use(ui)
    .use(inputPlugin(actions, ui.input));
  return builder;
});
