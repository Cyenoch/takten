import type { GameStart } from "@takten/build/runtime";
import { perception3DPlugin } from "@takten/ai/spatial";
import { navigation3DPlugin } from "@takten/navigation/spatial";
import { patrol } from "./patrol";
import { audioPlugin } from "@takten/audio";
import { spatialAudio3D } from "@takten/audio/spatial3d";
import { silentAudio, type SilentAudio } from "@takten/audio-silent";
import { speakers } from "./speakers";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions, type AnyAppBuilder, type AnyPlugin } from "@takten/core";
import { inputPlugin } from "@takten/input";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { Physics3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { Platform, type PlatformInput } from "@takten/platform";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";

import { actions } from "./controls";
import { geometry } from "./geometry";
import { delivery } from "./rules";

export const inputs = [actions.resource];

export const setup = Effect.fn("Sunshift.setup")(function* (
  options: AppOptions,
  start: GameStart,
  renderer?: (builder: AnyAppBuilder, input: PlatformInput) => AnyPlugin,
  trace?: SilentAudio,
) {
  const platform = yield* Platform;
  const asset = start.navigation3D?.patrol;
  if (!asset) throw new Error("[Sunshift] missing patrol navigation map");
  const ui = uiPlugin({
    platform,
    scale: ({ width, height }) => Math.max(0.8, Math.min(width / 480, height / 720)),
  });
  const headless = platform.name === "headless";
  const builder = createApp({
    maxEntities: 80,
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
        motors: true,
        geometry,
        settings: { gravityY: -18, substeps: 2 },
      }),
    )
    .use(
      audioPlugin({
        backend: headless ? (trace ?? silentAudio()) : speakers(),
        spatial3D: spatialAudio3D,
        obstruction: { spatial: Physics3D },
      }),
    )
    .use(navigation3DPlugin(asset, { capacity: 32, starts: 8, expansions: 32, frontier: 256 }))
    .use(perception3DPlugin({ rays: 8, hearing: 16, queue: 64 }))
    .use(patrol)
    .use(delivery);
  const graphics = renderer?.(builder, ui.input);
  builder
    .use(!headless && graphics ? graphics : headlessRender({ platform }))
    .use(textPlugin(headless ? {} : { platform }))
    .use(ui)
    .use(inputPlugin(actions, ui.input));
  return builder;
});
