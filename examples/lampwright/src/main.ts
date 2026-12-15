import { aiPlugin, perceptionPlugin } from "@takten/ai";
import { Animations, animationPlugin } from "@takten/animation";
import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { cameraPlugin } from "@takten/camera";
import { createApp, type App, type AppOptions } from "@takten/core";
import { i18nPlugin } from "@takten/i18n";
import { inputPlugin } from "@takten/input";
import { light2dPlugin } from "@takten/light2d";
import { logPlugin } from "@takten/log";
import { meshNavigation, navigationPlugin } from "@takten/navigation";
import { particlesPlugin } from "@takten/particles";
import { physics2dPlugin } from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiParticles, pixiRender, pixiText, pixiTilemap, pixiUi } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { Sprite, spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import {
  tilemapLight2dPlugin,
  tilemapNavigationPlugin,
  tilemapPhysics2dPlugin,
  tilemapPlugin,
} from "@takten/tilemap";
import { Transform2D, transformPlugin } from "@takten/transform";
import { tweenPlugin } from "@takten/tween";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";

import { StrikeHits } from "./components";
import { feelPlugin } from "./feel";
import { brains, foesPlugin } from "./foes";
import { heroPlugin } from "./hero";
import { Texts } from "./messages";
import { preloadPlugin } from "./preload";
import { roomsPlugin } from "./rooms";
import { openGameSaves, savesPlugin } from "./saves";
import { actions, DANGER, DANGER_COST, layers, names } from "./setup";
import { speakers } from "./speakers";
import { uiViews } from "./ui";

export const inputs = [actions.resource];

export const resolveAsset = (app: App) => app.get(Animations).resolveAsset;

/**
 * The rooms are in `scenes/`. With `scene` a run begins in that room, and without it there is the title. Tests, `takten run` and replays step without waiting for files, so they have the whole
 * game from the start.
 */
export const configure = Effect.fn("Lampwright.configure")(function* (
  options: AppOptions,
  { scene }: { readonly scene?: string | undefined } = {},
  wholeGame?: boolean,
) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const allRooms = wholeGame ?? headless;
  const saves = yield* openGameSaves(platform);
  const { language } = saves.settings.value;
  // The limit keeps texts readable on a phone.
  const ui = uiPlugin({ platform, scale: (view) => Math.max(0.8, view.height / 720) });
  const app = createApp({ maxEntities: 256, deterministic: true, rollback: true, ...options })
    .use(logPlugin)
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(light2dPlugin)
    .use(headless ? headlessRender({ platform, layers }) : pixiRender({ layers }))
    .use(
      i18nPlugin(Texts, { files: platform, languages: language ? [language] : platform.languages }),
    )
    .use(textPlugin(headless ? {} : { platform }))
    .use(particlesPlugin({ platform }))
    .use(ui)
    .use(inputPlugin(actions, ui.input))
    .use(cameraPlugin)
    .use(tweenPlugin({ targets: [Transform2D, Sprite], capacity: { tweens: 64, groups: 8 } }))
    .use(
      audioPlugin({
        backend: headless ? silentAudio() : speakers(),
        sounds: {
          "hit.wav": { pitch: [0.92, 1.1] },
          "strike.wav": { pitch: [0.94, 1.08] },
        },
      }),
    )
    .use(physics2dPlugin({ backend: box2dPhysics2d(), settings: { gravityY: 0 } }))
    .use(tilemapPlugin({ files: platform, names }))
    .use(tilemapPhysics2dPlugin)
    .use(tilemapLight2dPlugin)
    .use(
      navigationPlugin({
        backend: meshNavigation({ agentRadii: [22, 46] }),
        areas: { [DANGER]: { cost: DANGER_COST } },
        capacity: { agents: 64, avoidance: 64, obstacles: 64, links: 1 },
      }),
    )
    .use(tilemapNavigationPlugin)
    .use(animationPlugin({ events: [StrikeHits], names, readText: platform.fetchText }))
    .use(perceptionPlugin)
    .use(aiPlugin({ brains, readText: platform.fetchText }))
    .use(roomsPlugin(scene))
    .use(heroPlugin)
    .use(foesPlugin)
    .use(feelPlugin)
    .use(savesPlugin(saves))
    .use(uiViews(platform, saves))
    .use(preloadPlugin(platform, saves, allRooms));
  if (!headless) {
    app.use(pixiTilemap()).use(pixiParticles()).use(pixiText()).use(pixiUi());
  }
  return app;
});
