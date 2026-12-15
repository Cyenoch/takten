import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { inputPlugin } from "@takten/input";
import { logPlugin } from "@takten/log";
import { actionsInput, netPlugin, NetSeats } from "@takten/net";
import { smoothCorrectionsPlugin } from "@takten/net/smoothing";
import { particlesPlugin } from "@takten/particles";
import { physics2dPlugin } from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiParticles, pixiRender, pixiShapes, pixiText, pixiUi } from "@takten/render-pixi";
import { shapesPlugin } from "@takten/shapes";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";

import { actions } from "./actions";
import { feelPlugin } from "./feel";
import { hudPlugin, theme } from "./hud";
import { readLaunch, type Launch } from "./launch";
import { lobbyPlugin } from "./lobby";
import { matchPlugin } from "./match";
import { layers, SEATS } from "./setup";
import { speakers } from "./speakers";

export const inputs = [actions.resource, NetSeats];

/** The arena and the camera are in `scenes/main.scene`. */
export const configure = (options: AppOptions) => createTether(options, readLaunch());

export const createTether = Effect.fn("Tether.create")(function* (
  options: AppOptions,
  launch: Launch,
) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const ui = uiPlugin({ platform, theme, scale: (view) => view.height / 720 });
  const app = createApp({ maxEntities: 128, deterministic: true, rollback: true, ...options })
    .use(logPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(headless ? headlessRender({ platform, layers }) : pixiRender({ layers, antialias: true }))
    .use(textPlugin(headless ? {} : { platform }))
    .use(shapesPlugin())
    .use(particlesPlugin())
    .use(ui)
    .use(inputPlugin(actions, ui.input))
    .use(cameraPlugin)
    .use(physics2dPlugin({ backend: box2dPhysics2d(), settings: { gravityY: 0 } }))
    .use(
      audioPlugin({
        backend: headless ? silentAudio() : speakers(),
        sounds: { "bump.wav": { pitch: [0.9, 1.1] }, "clash.wav": { pitch: [0.94, 1.06] } },
      }),
    )
    .use(
      netPlugin({
        mode: "rollback",
        seats: SEATS,
        input: actionsInput(actions),
        version: import.meta.env.BUILD_ID ?? "dev",
      }),
    )
    .use(smoothCorrectionsPlugin)
    .use(matchPlugin)
    .use(lobbyPlugin(platform, launch))
    .use(hudPlugin)
    .use(feelPlugin);
  if (!headless) app.use(pixiShapes()).use(pixiParticles()).use(pixiText()).use(pixiUi());
  return app;
});
