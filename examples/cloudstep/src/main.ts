import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { inputPlugin } from "@takten/input";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { physics2dPlugin } from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { actions, game, layers } from "./game";

export const inputs = [actions.resource];
export const configure = Effect.fnUntraced(function* (options: AppOptions) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const ui = uiPlugin({ platform });
  const app = createApp({ maxEntities: 64, deterministic: true, rollback: true, ...options })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(headless ? headlessRender({ platform, layers }) : pixiRender({ layers }))
    .use(textPlugin(headless ? {} : { platform }))
    .use(ui)
    .use(inputPlugin(actions, ui.input))
    .use(
      physics2dPlugin({
        backend: box2dPhysics2d(),
        motors: true,
        drives: {},
        settings: { gravityY: 780 },
      }),
    )
    .use(game);
  if (!headless) app.use(pixiText()).use(pixiUi());
  return app;
});
