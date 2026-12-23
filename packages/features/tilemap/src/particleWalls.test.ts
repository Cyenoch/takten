import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { ParticleEmitter, Particles, particlesPlugin } from "@takten/particles";
import { addTransform, transformPlugin } from "@takten/transform";

import { spawnTilemap, tileParticleWalls, Tilemaps, tilemapPlugin, type TileSetDef } from "./index";

const SIZE = 16;
const tiles = {
  grid: { shape: "square", width: SIZE, height: SIZE },
  collision: { walls: {} },
  sources: {
    1: {
      columns: 2,
      rows: 1,
      tiles: {
        "0,0": { collision: { walls: true } },
        // Upper half of the cell, to jump through from below.
        "1,0": { collision: { walls: [{ polygon: [-8, -8, 8, -8, 8, 0, -8, 0], oneWay: true }] } },
      },
    },
  },
} satisfies TileSetDef;

/** A row of `tile` at row 4 (y 64 to 80), and one particle shot straight at it from `y`. */
function shoot(tile: string, y: number, speed: number) {
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(tilemapPlugin())
      .use(particlesPlugin({ walls: tileParticleWalls })),
  );
  const tilemaps = app.get(Tilemaps);
  const tileset = tilemaps.defineTileSet(tiles);
  const map = tilemaps.define({
    layers: [{ name: "floor", tileset, chunks: { "0,0": ["", "", "", "", `8*${tile}`] } }],
  });
  spawnTilemap(app, { map });
  const e = app.world.spawn();
  addTransform(app.world, e, { x: 40, y });
  const effect = app.get(Particles).effects.inline({
    max: 1,
    lifetime: 5,
    loop: false,
    bursts: [{ at: 0, count: 1 }],
    direction: Math.sign(speed) * (Math.PI / 2),
    speed: Math.abs(speed),
    collision: { walls: true, bounce: 0.5 },
  });
  app.world.add(e, ParticleEmitter, { effect });
  for (let i = 0; i < 60; i++) app.frame(1 / 60);
  const [view] = app.get(Particles).views;
  if (!view || !("columns" in view)) throw new Error("Expected a colliding particle emitter");
  return { y: view.columns.y[view.base]!, vy: view.columns.vy[view.base]! };
}

test("presentation particles bounce off solid tiles, also fast ones", () => {
  // 50 units a frame against a floor 16 thick.
  const { y, vy } = shoot("1:0,0", 0, 3000);
  expect(y).toBeLessThan(64);
  expect(vy).toBeLessThan(0);
});

test("a one-way tile stops particles from the side only that is up in its picture", () => {
  expect(shoot("1:1,0", 0, 600).y).toBeLessThan(64);
  expect(shoot("1:1,0", 120, -600).y).toBeLessThan(0);
  expect(shoot("1:1,0y", 120, -600).y).toBeGreaterThan(80);
  expect(shoot("1:1,0y", 0, 600).y).toBeGreaterThan(120);
});
