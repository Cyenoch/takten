import { aiPlugin, perceptionPlugin } from "@takten/ai";
import { animationPlugin, Animations } from "@takten/animation";
import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { cameraPlugin } from "@takten/camera";
import { createApp, type App, type AppOptions } from "@takten/core";
import { inputPlugin } from "@takten/input";
import { light2dPlugin, PointLight2D } from "@takten/light2d";
import { logPlugin } from "@takten/log";
import { meshNavigation, navigationPlugin } from "@takten/navigation";
import { particlesPlugin } from "@takten/particles";
import { physics2dPlugin } from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiParticles, pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { tweenPlugin } from "@takten/tween";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { hunt } from "./hunt";
import { actions, layers, names } from "./setup";
import { speakers } from "./speakers";
import { summit } from "./summit";
import { interfacePlugin } from "./ui";

export const inputs = [actions.resource];
export const resolveAsset = (app: App) => app.get(Animations).resolveAsset;

export const configure = Effect.fn("Emberfall.configure")(function* (
  options: AppOptions,
  { scene }: { readonly scene?: string | undefined } = {},
) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  // Pixi caps the device ratio at 2. Keep even the 28px damage face at or below 84 physical pixels.
  const ui = uiPlugin({
    platform,
    scale: ({ width, height }) =>
      Math.min(
        1.5,
        Math.max(0.76, height / 760),
        Math.max(1, width) / 760,
        Math.max(1, height) / 430,
      ),
  });
  const app = createApp({ maxEntities: 192, deterministic: true, rollback: true, ...options })
    .use(logPlugin)
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(light2dPlugin)
    .use(headless ? headlessRender({ platform, layers }) : pixiRender({ layers }))
    .use(cameraPlugin)
    .use(textPlugin(headless ? {} : { platform }))
    .use(particlesPlugin({ platform }))
    .use(ui)
    .use(inputPlugin(actions, ui.input))
    .use(
      audioPlugin({
        backend: headless ? silentAudio() : speakers(),
        sounds: { "hit.wav": { pitch: [0.94, 1.08] }, "strike.wav": { pitch: [0.9, 1.14] } },
      }),
    )
    .use(physics2dPlugin({ motors: true, backend: box2dPhysics2d(), settings: { gravityY: 0 } }))
    .use(
      navigationPlugin({
        backend: meshNavigation({
          source: { polygons: [{ points: [100, 204, 1180, 204, 1180, 700, 100, 700] }] },
          agentRadii: [18, 32],
        }),
        capacity: { agents: 12, avoidance: 12, obstacles: 12, links: 1 },
      }),
    )
    .use(perceptionPlugin({ rays: 8, hearing: 128 }))
    .use(aiPlugin({ brains: [hunt], readText: platform.fetchText }))
    .use(animationPlugin({ names, readText: platform.fetchText }))
    .use(tweenPlugin({ targets: [PointLight2D], capacity: { tweens: 12, groups: 2 } }))
    .use(summit(scene !== undefined))
    .use(interfacePlugin(platform));
  if (!headless) app.use(pixiParticles()).use(pixiText()).use(pixiUi());
  return app;
});
