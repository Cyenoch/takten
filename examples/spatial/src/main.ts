import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, FRAME_ORDER, type AppOptions, type FrameInfo } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { onSceneEnter, scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { createTheme, darkTheme, uiPlugin } from "@takten/ui";
import { Effect } from "effect";

import { controls } from "./controls";
import { hud, scale } from "./hud";
import { attach, layers, renderer, stage } from "./renderer";
import { choice, clearing, hunt } from "./rules";

export const inputs = [choice.resource];

export type Mode = "simulation" | "presentation" | "planar";

export const configure = Effect.fn("Foxfire.configure")(function* (
  options: AppOptions,
  _start: unknown,
  mode: Mode = "simulation",
) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const theme = createTheme(darkTheme, { motion: { normal: darkTheme.motion.none } });
  const ui = uiPlugin({ platform, scale, theme });
  const builder = createApp({
    maxEntities: 64,
    presentationEntities: 384,
    deterministic: true,
    rollback: true,
    ...options,
  })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(hunt);
  const graphics = renderer(builder, mode, platform);
  builder
    .use(headless ? headlessRender({ platform, layers }) : graphics)
    .use(textPlugin(headless ? {} : { platform }))
    .use(ui);
  if (!headless) attach(builder);

  let draw: ((info: FrameInfo) => void) | undefined;
  builder.beforeStep("input.sample", (app) => {
    const input = controls(app, ui.input);
    onSceneEnter(app, (event) => {
      if (event.file !== clearing) return;
      const fox = event.instance?.entities.get("fox");
      if (!fox) throw new Error(clearing + " requires the fox entity");
      const scene = stage(app, event, fox, input, mode);
      draw = scene?.draw;
      event.context.onCleanup(hud(app, fox, input, scene !== undefined));
      event.context.onCleanup(() => {
        draw = undefined;
        input.leave();
      });
    });
    return input.sample;
  });
  // Copy the current pose after graphics3D advances its clocks and before camera extraction.
  builder.presentationFrame("foxfire.draw", () => (info) => draw?.(info), FRAME_ORDER.views - 1);
  return builder;
});
