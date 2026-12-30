import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { light2dPlugin } from "@takten/light2d";
import { logPlugin } from "@takten/log";
import { particlesPlugin } from "@takten/particles";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiParticles, pixiRender, pixiText, pixiTilemap, pixiUi } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { tilemapPlugin } from "@takten/tilemap";
import { transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";

import { displayPlugin } from "./display";
import { driftPlugin, roomInput } from "./load";
import { speakers } from "./speakers";
import { viewPlugin } from "./view";

/** Room transitions are consumed at the same step during replay. */
export const inputs = [roomInput.resource];

export const configure = Effect.fn("DeviceCheck.configure")(function* (options: AppOptions) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const app = createApp({ maxEntities: 4096, ...options })
    .use(logPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(light2dPlugin)
    .use(headless ? headlessRender({ platform }) : pixiRender())
    .use(textPlugin(headless ? {} : { platform }))
    .use(tilemapPlugin())
    .use(particlesPlugin({ platform }))
    .use(cameraPlugin)
    .use(uiPlugin({ platform, scale: ({ width, height }) => Math.min(width, height) / 420 }))
    .use(
      audioPlugin({
        backend: headless ? silentAudio() : speakers(),
        // Every tap has to sound, also fast ones.
        sounds: { "hit.wav": { limit: false } },
      }),
    )
    .use(driftPlugin)
    .use(displayPlugin(platform))
    .use(viewPlugin(platform));
  if (!headless) app.use(pixiParticles()).use(pixiTilemap()).use(pixiText()).use(pixiUi());
  return app;
});
