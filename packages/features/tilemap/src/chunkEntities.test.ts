import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { light2dPlugin, Lighting, NO_HIT, PointLight2D } from "@takten/light2d";
import {
  box,
  Collider2D,
  physics2dPlugin,
  RigidBody2D,
  StaticGround2D,
  Velocity2D,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { defineLayers, view2D } from "@takten/render";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import {
  cellsIn,
  createLayer,
  EMPTY,
  paintCells,
  parseCell,
  spawnTilemap,
  TileFocus,
  TileLayer,
  tilemapLight2dPlugin,
  tilemapPhysics2dPlugin,
  tilemapPlugin,
  Tilemaps,
  withChanges,
  writeTilemap,
  type TileSetDef,
} from "./index";

const SIZE = 16;
const WALL = parseCell("1:0,0");
const tiles: TileSetDef = {
  grid: { shape: "square", width: SIZE, height: SIZE },
  collision: { walls: {} },
  occlusion: { shadows: {} },
  sources: {
    1: {
      columns: 2,
      rows: 1,
      tiles: { "0,0": { collision: { walls: true }, occlusion: { shadows: true } } },
    },
  },
};

function start(cells: Iterable<{ x: number; y: number }>) {
  const app = buildTestApp(
    createApp({ rollback: true, maxEntities: 8192 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 600 } }))
      .use(light2dPlugin)
      .use(tilemapPlugin())
      .use(tilemapPhysics2dPlugin)
      .use(tilemapLight2dPlugin),
  );
  const { world } = app;
  const tilemaps = app.get(Tilemaps);
  const empty = createLayer("walls", tilemaps.defineTileSet(tiles));
  const layers = [withChanges(empty, paintCells(empty, cells, WALL))];
  const { root, layers: spawned } = spawnTilemap(app, {
    map: tilemaps.define(writeTilemap({ layers })),
  });
  const walls = spawned[0] as EntityId;

  const lighting = new Lighting(world, defineLayers("world"), "medium");
  const view = view2D({
    x: 0,
    y: 0,
    zoom: 1,
    rotation: 0,
    viewport: { x: 0, y: 0, width: 4000, height: 4000 },
    clearColor: 0,
  });
  /** How far the light of the only lamp gets to the right, or Infinity. */
  const litUntil = () => {
    lighting.update(1, "medium");
    const row = lighting.forView(view)?.[0]?.batches[0]?.data[13] as number;
    const { atlas } = lighting;
    const distance = atlas.data[row * atlas.bins] as number;
    return distance === NO_HIT ? Infinity : distance * 400;
  };
  const lamp = (x: number, y: number) => {
    const e = world.spawn();
    addTransform(world, e, { x, y });
    world.add(e, PointLight2D, { castShadows: true, range: 400 });
  };
  const colliders = () => {
    const found: string[] = [];
    const everywhere = { x: -1e6, y: -1e6, width: 2e6, height: 2e6 };
    app.get(StaticGround2D).eachOutline(everywhere, (_outline, _closed, shape, owner) => {
      expect(owner).toBe(walls);
      const { offsetX, offsetY, halfWidth, halfHeight } = shape;
      found.push([offsetX, offsetY, halfWidth, halfHeight].join());
    });
    return found.sort();
  };
  return { app, world, tilemaps, root, walls, litUntil, lamp, colliders };
}

test("walls cast shadows, which go with the last tile or the layer and come back with a restore", () => {
  // The wall is alone in its chunk, from x 512 to 528.
  const { app, world, tilemaps, walls, litUntil, lamp } = start([{ x: 32, y: 0 }]);
  lamp(400, SIZE / 2);
  app.step();
  expect(litUntil()).toBeCloseTo(128, 0);
  const before = world.snapshot();
  const breakWall = () => {
    tilemaps.setCell(walls, 32, 0, EMPTY);
    app.step();
    return world.stateHash();
  };
  const broken = breakWall();
  expect(litUntil()).toBe(Infinity);
  world.restore(before);
  app.step();
  expect(litUntil()).toBeCloseTo(128, 0);
  world.restore(before);
  expect(breakWall()).toBe(broken);
  world.restore(before);
  world.remove(walls, TileLayer);
  app.step();
  expect(litUntil()).toBe(Infinity);
});

test("shadows follow a layer that moves and is mirrored, also with outlines of many corners", () => {
  // A comb: far more corners than one occluder takes. Its spine is at the right, from x 80 to 96.
  const comb = [...cellsIn({ x: 0, y: 0, width: 6, height: 15 })].filter(
    ({ x, y }) => x === 5 || y % 2 === 0,
  );
  const { app, world, root, litUntil, lamp } = start(comb);
  lamp(0, 1.5 * SIZE);
  world.set(root, Transform2D, { x: 100 });
  app.step();
  // Through the gap between two teeth to the far side of the spine.
  expect(litUntil()).toBeCloseTo(196, 0);
  world.set(root, Transform2D, { x: 200, scaleX: -1 });
  app.step();
  // The spine is in front now, from x 104 to 120.
  expect(litUntil()).toBeCloseTo(120, 0);
});

test("a lamp in a small room in the rock lights the rock around it", () => {
  const rock = [...cellsIn({ x: 0, y: 0, width: 15, height: 15 })].filter(
    ({ x, y }) => Math.abs(x - 7) > 2 || Math.abs(y - 7) > 2,
  );
  const { app, litUntil, lamp } = start(rock);
  lamp(7.5 * SIZE, 7.5 * SIZE);
  app.step();
  expect(litUntil()).toBeCloseTo(7.5 * SIZE, 0);
});

test("after any edits the colliders are those of a map that was always like this", () => {
  const floor = [...cellsIn({ x: 0, y: 0, width: 96, height: 3 })];
  const { app, tilemaps, walls, colliders } = start(floor);
  app.step();
  const cells = new Map(floor.map((p) => [`${p.x},${p.y}`, p]));
  for (let i = 0; i < 60; i++) {
    const p = { x: (i * 37) % 130, y: (i * 11) % 4 };
    const solid = i % 3 === 0;
    if (solid) cells.set(`${p.x},${p.y}`, p);
    else cells.delete(`${p.x},${p.y}`);
    tilemaps.setCell(walls, p.x, p.y, solid ? WALL : EMPTY);
    if (i % 7 === 0) app.step();
  }
  app.step();
  const fresh = start(cells.values());
  fresh.app.step();
  expect(colliders()).toEqual(fresh.colliders());
});

test("with a TileFocus only chunks around it have colliders, and it never falls through the floor", () => {
  const { app, world, colliders } = start(cellsIn({ x: 0, y: 4, width: 640, height: 1 }));
  app.step();
  expect(colliders()).toHaveLength(20);
  const hero = world.spawn();
  addTransform(world, hero, { x: 40, y: 4 * SIZE - 6 });
  world.add(hero, Collider2D, { ...box(6, 6), friction: 0 });
  world.add(hero, RigidBody2D, { fixedRotation: true });
  world.add(hero, Velocity2D, {});
  world.add(hero, TileFocus, { chunks: 1 });
  app.step();
  // Chunks that were there already may be one further away.
  expect(colliders()).toHaveLength(3);
  let most = 0;
  // Back and forth over several borders between chunks.
  for (let i = 0; i < 900; i++) {
    world.set(hero, Velocity2D, { vx: i < 450 ? 400 : -400 });
    app.step();
    most = Math.max(most, colliders().length);
  }
  expect(world.getField(hero, Transform2D, "y")).toBeCloseTo(4 * SIZE - 6, 0);
  expect(most).toBeLessThanOrEqual(4);
  world.destroyImmediate(hero);
  app.step();
  expect(colliders()).toHaveLength(20);
});

test("an entity can show another map, without the changes made to the first", () => {
  const { app, world, tilemaps, walls, colliders } = start([{ x: 0, y: 0 }]);
  app.step();
  tilemaps.setCell(walls, 3, 0, WALL);
  app.step();
  const first = { colliders: colliders(), state: world.snapshot() };

  const layer = createLayer("walls", tilemaps.defineTileSet(tiles));
  const other = withChanges(layer, paintCells(layer, [{ x: 8, y: 8 }], WALL));
  const map = tilemaps.define(writeTilemap({ layers: [other] }));
  world.set(walls, TileLayer, { map });
  // In the same step, before the plugin has seen it.
  tilemaps.setCell(walls, 9, 8, WALL);
  app.step();
  expect(tilemaps.editCount).toBe(1);
  expect(colliders()).toEqual(["144,136,16,8"]);

  world.restore(first.state);
  app.step();
  expect(tilemaps.layer(walls).get(3, 0)).toBe(WALL);
  expect(colliders()).toEqual(first.colliders);

  world.set(walls, TileLayer, { map: 0 });
  app.step();
  expect(colliders()).toEqual([]);
});
