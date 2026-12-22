import { assetsPlugin, Assets } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, Time, type AppOptions, type Plugin } from "@takten/core";
import { button, defineActions, inputPlugin, readInput } from "@takten/input";
import { Platform } from "@takten/platform";
import { fillLayer, WfcFiles, wfcPlugin } from "@takten/procgen/tilemap";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiTilemap } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { TileLayer, Tilemaps, tilemapPlugin } from "@takten/tilemap";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { generators } from "./orchard";

const actions = defineActions({
  next: button({ keys: ["Space"], gamepadButtons: [0], pointerButtons: ["primary"] }),
});

/** The rules of each map. */
const RULES = {
  "country.tilemap.json": "country.wfc.json",
  "crypt.tilemap.json": "crypt.wfc.json",
} as const;
const isMap = (name: string): name is keyof typeof RULES => name in RULES;

/** Makes the map of the scene again, each time from another seed. */
const mapmakerPlugin: Plugin = {
  name: "mapmaker",
  requires: ["tilemap", "wfc", "input"],
  build(b) {
    b.system("update", "mapmaker", (app) => {
      const input = readInput(app, actions);
      const tilemaps = app.get(Tilemaps);
      const layers = app.world.query(TileLayer);
      const files = app.get(WfcFiles);
      // Asked for here, so that they are loaded before the first step.
      for (const path of Object.values(RULES)) files.file(path);
      return (world) => {
        const wanted = input.justPressed("next");
        layers.each((entity, { map: file }) => {
          const map = app.get(Assets).nameOf(file);
          if (!isMap(map)) return;
          const rules = files.rules(RULES[map]);
          const layer = tilemaps.layer(entity);
          const area = layer.drawnBox;
          if (!wanted || !rules || !area) return;
          const seed = world.resource(Time).step;
          const made = fillLayer({ rules, cells: layer, area, region: area, seed });
          if (made.ok) tilemaps.apply(entity, made.changes);
        });
      };
    });
  },
};

export const inputs = [actions.resource];

/** The maps are in `scenes/` and `assets/`. */
export const configure = Effect.fn("Mapmaker.configure")(function* (options: AppOptions) {
  const platform = yield* Platform;
  const app = createApp({ maxEntities: 64, deterministic: true, rollback: true, ...options })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(inputPlugin(actions, platform.input))
    .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender())
    .use(cameraPlugin)
    .use(tilemapPlugin({ files: platform, generators }))
    .use(wfcPlugin({ files: platform }))
    .use(mapmakerPlugin);
  if (platform.name !== "headless") app.use(pixiTilemap());
  return app;
});
