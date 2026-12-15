import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { DebugDraw, headlessRender, Render, view2D } from "@takten/render";
import { transformPlugin } from "@takten/transform";

import { tilemapDebug } from "./debug";
import { EMPTY, parseCell, spawnTilemap, Tilemaps, tilemapPlugin, type TileSetDef } from "./index";

const tiles: TileSetDef = {
  grid: { shape: "square", width: 10, height: 10 },
  areas: { mud: { area: 2 } },
  terrains: { ground: { match: "sides", terrains: { grass: { color: "#00ff00" } } } },
  sources: {
    1: {
      columns: 4,
      rows: 1,
      tiles: {
        "0,0": { area: "blocked" },
        "1,0": { area: "mud" },
        "2,0": { terrain: { set: "ground", terrain: "grass", sides: { right: "grass" } } },
      },
    },
  },
};

test("debug layers show what is in view, light up a changed chunk, and write nothing", () => {
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(headlessRender())
      .use(tilemapPlugin()),
  );
  const maps = app.get(Tilemaps);
  const tileset = maps.defineTileSet(tiles);
  const far = ["1:0,0"];
  const chunks = { "0,0": ["1:0,0 1:1,0 1:2,0"], "9,9": far };
  const map = maps.define({ layers: [{ name: "ground", tileset, chunks }] });
  const layer = spawnTilemap(app, { map, x: 100 }).layers[0]!;
  app.get(Render).setViews([
    view2D({
      x: 200,
      y: 100,
      zoom: 1,
      rotation: 0,
      viewport: { x: 0, y: 0, width: 400, height: 300 },
      clearColor: 0,
    }),
  ]);
  app.step();
  const parts = tilemapDebug.map((d) => d.create(app)!);
  const look = (index: number) => {
    const out = new DebugDraw();
    parts[index]!.draw!(out);
    return out.shapes.map(({ color, fill, points }) => ({ color, fill, at: points.slice(0, 2) }));
  };
  const hash = app.world.stateHash();
  const [border] = look(0);
  expect(look(0)).toHaveLength(1);
  expect(border).toMatchObject({ fill: false, at: [100, 0] });
  const areas = look(1);
  expect(areas).toHaveLength(2);
  expect(areas[0]?.color).not.toBe(areas[1]!.color);
  expect(areas[1]?.at[0]).toBe(areas[0]!.at[0]! + 10);
  // The middle, and the side on which the grass goes on.
  expect(look(2).map((s) => s.color)).toEqual([0x00ff00, 0x00ff00]);
  expect(app.world.stateHash()).toBe(hash);

  maps.setCell(layer, 1, 0, EMPTY);
  maps.setCell(layer, 2, 0, parseCell("1:2,0x"));
  expect(look(0).map((s) => s.fill)).toEqual([false, true]);
  expect(look(0)).toHaveLength(1);
  expect(look(1)).toHaveLength(1);
  expect(look(2)).toEqual([]);
});
