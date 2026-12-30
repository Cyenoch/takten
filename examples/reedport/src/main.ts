import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { inputPlugin } from "@takten/input";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiText, pixiUi, pixiTilemap } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { gridNavigation, navigationPlugin } from "@takten/navigation";
import { tilemapNavigationPlugin, tilemapPlugin } from "@takten/tilemap";
import { savesPlugin } from "@takten/save";
import { i18nPlugin } from "@takten/i18n";
import { Texts } from "./messages";
import { hud } from "./hud";
import { actions, game, layers, names } from "./game";

export const inputs = [actions.resource];
export const configure = Effect.fnUntraced(function* (options: AppOptions) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const ui = uiPlugin({ platform });
  const app = createApp({ maxEntities: 384, deterministic: true, rollback: true, ...options })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(headless ? headlessRender({ platform, layers }) : pixiRender({ layers }))
    .use(textPlugin(headless ? {} : { platform }))
    .use(ui)
    .use(inputPlugin(actions, ui.input))
    .use(tilemapPlugin({ files: platform, names, maxEdits: 128 }))
    .use(
      navigationPlugin({
        backend: gridNavigation({ cols: 40, rows: 18, cellSize: 12, maxFlowFields: 16 }),
      }),
    )
    .use(tilemapNavigationPlugin)
    .use(savesPlugin({ deviceProfile: "reedport" }))
    .use(i18nPlugin(Texts, { files: platform, languages: platform.languages }))
    .use(hud)
    .use(game);
  if (!headless) app.use(pixiText()).use(pixiUi()).use(pixiTilemap());
  return app;
});
