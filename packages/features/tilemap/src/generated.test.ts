import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { light2dPlugin, LightOccluder2D, PointLight2D } from "@takten/light2d";
import {
  gridNavigation,
  meshNavigation,
  Navigation,
  NavigationGrid,
  navigationPlugin,
  type NavigationBackend,
} from "@takten/navigation";
import { box, Collider2D, physics2dPlugin, RigidBody2D, Velocity2D } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import {
  cellRandom,
  CHUNK_SIZE,
  EMPTY,
  feedNavigation,
  parseCell,
  spawnTilemap,
  TileFocus,
  TileNavigation,
  tilemapLight2dPlugin,
  tilemapNavigationPlugin,
  tilemapPhysics2dPlugin,
  tilemapPlugin,
  Tilemaps,
  type GeneratedMapDef,
  type TilemapGenerator,
  type TileSetDef,
} from "./index";

const SIZE = 16;
const WALL = parseCell("1:0,0");
const FLOOR = parseCell("1:1,0");
const MAX_CHUNKS = 64;
const tiles: TileSetDef = {
  grid: { shape: "square", width: SIZE, height: SIZE },
  collision: { walls: {} },
  occlusion: { shadows: {} },
  sources: {
    1: {
      columns: 2,
      rows: 1,
      tiles: {
        "0,0": { collision: { walls: true }, occlusion: { shadows: true }, area: "blocked" },
      },
    },
  },
};

/** Random walls above and below a road along y = 0. */
const rocks: TilemapGenerator<{ readonly share: number }> = {
  version: 1,
  options: (r) => ({ share: r.only("share").at("share").number(0, 1) }),
  create:
    ({ seed, options }) =>
    (_layer, cx, cy) =>
      Uint32Array.from({ length: CHUNK_SIZE * CHUNK_SIZE }, (_, i) => {
        const [x, y] = [cx * CHUNK_SIZE + (i & 31), cy * CHUNK_SIZE + (i >> 5)];
        return y !== 0 && cellRandom(seed, x, y) < options.share ? WALL : FLOOR;
      }),
};

function start({
  generator = rocks as TilemapGenerator<unknown>,
  navigation = meshNavigation() as NavigationBackend,
  ...changes
}: Partial<Omit<GeneratedMapDef, "generator">> & {
  generator?: TilemapGenerator<unknown>;
  navigation?: NavigationBackend;
} = {}) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 16_384 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } }))
      .use(light2dPlugin)
      .use(navigationPlugin({ backend: navigation }))
      .use(tilemapPlugin({ generators: { rocks: generator }, maxChunks: MAX_CHUNKS }))
      .use(tilemapPhysics2dPlugin)
      .use(tilemapLight2dPlugin)
      .use(tilemapNavigationPlugin),
  );
  const { world } = app;
  const tilemaps = app.get(Tilemaps);
  const map = tilemaps.define({
    generator: "rocks",
    seed: 7,
    options: { share: 0.1 },
    layers: [{ name: "ground", tileset: tilemaps.defineTileSet(tiles) }],
    ...changes,
  });
  return {
    app,
    world,
    tilemaps,
    /** Puts the map and a walker on the road into the World. */
    play() {
      const ground = spawnTilemap(app, { map }).layers[0] as EntityId;
      const walker = world.spawn();
      addTransform(world, walker, { x: SIZE / 2, y: SIZE / 2 });
      world.add(walker, Collider2D, box(5, 5));
      world.add(walker, RigidBody2D, { fixedRotation: true });
      world.add(walker, Velocity2D, { vx: 0 });
      world.add(walker, TileFocus, { chunks: 1 });
      return { ground, walker };
    },
  };
}

const cellsAround = (layer: { get(x: number, y: number): number }, x: number): number[] =>
  Array.from({ length: 400 }, (_, i) => layer.get(x + (i % 20), Math.floor(i / 20) - 10));

test("10,000 cells there and back: few chunks in memory, the same cells and edits at the start", () => {
  const { app, world, tilemaps, play } = start();
  const { ground, walker } = play();
  const layer = tilemaps.layer(ground);
  tilemaps.setCell(ground, 3, 2, layer.get(3, 2) === WALL ? FLOOR : WALL);
  tilemaps.setCell(ground, 4, 2, EMPTY);
  app.step();
  const cells = cellsAround(layer, 0);

  const walk = (from: number, to: number) => {
    for (let i = 0; i <= 1000; i++) {
      const x = from + ((to - from) * i) / 1000;
      world.set(walker, Transform2D, { x: (x + 0.5) * SIZE });
      app.step();
      expect(layer.chunkCount).toBeLessThanOrEqual(MAX_CHUNKS);
    }
  };
  walk(0, 10_000);
  Bun.gc(true);
  const { heapUsed } = process.memoryUsage();
  walk(10_000, 0);
  walk(0, 10_000);
  Bun.gc(true);
  expect(process.memoryUsage().heapUsed - heapUsed).toBeLessThan(4e6);
  walk(10_000, 0);
  expect(cellsAround(tilemaps.layer(ground), 0)).toEqual(cells);
  expect(layer.get(4, 2)).toBe(EMPTY);
}, 30_000);

test("a rollback over a chunk border and a restore into a new App give the same state and cells", () => {
  const a = start();
  const { ground, walker } = a.play();
  a.world.set(walker, Transform2D, { x: (CHUNK_SIZE - 2) * SIZE });
  a.world.set(walker, Velocity2D, { vx: 240 });
  a.app.step();
  const before = a.world.snapshot();
  const forty = ({ app, tilemaps }: ReturnType<typeof start>) => {
    for (let i = 0; i < 40; i++) {
      if (i === 5) tilemaps.setCell(ground, 70, 1, EMPTY);
      if (i === 30) tilemaps.setCell(ground, 71, 1, EMPTY);
      app.step();
    }
    return { hash: app.world.stateHash(), cells: cellsAround(tilemaps.layer(ground), 60) };
  };
  const first = forty(a);
  expect(a.world.getField(walker, Transform2D, "x")).toBeGreaterThan(CHUNK_SIZE * SIZE);
  // The chunk with the changes leaves the memory, and comes back without them.
  for (let i = 0; i < 2 * MAX_CHUNKS; i++) a.tilemaps.layer(ground).chunk(500 + i, 0);
  a.world.restore(before);
  expect(a.tilemaps.layer(ground).get(70, 1)).not.toBe(EMPTY);
  expect(forty(a)).toEqual(first);

  const b = start();
  b.world.restore(before);
  expect(forty(b)).toEqual(first);
});

test("what was looked at, and in which order, does not change the state", () => {
  const run = (look: readonly number[]) => {
    const { app, world, tilemaps, play } = start();
    const { ground, walker } = play();
    world.set(walker, Velocity2D, { vx: 600 });
    for (let i = 0; i < 120; i++) {
      for (const cx of look) tilemaps.layer(ground).chunk(cx + i, i % 3);
      if (i === 60) tilemaps.setCell(ground, 40, 1, EMPTY);
      app.step();
    }
    return world.stateHash();
  };
  const hash = run([]);
  expect(run([0, 1, 2, 300])).toBe(hash);
  expect(run([300, -40, 2, 1])).toBe(hash);
});

test("a snapshot does not fit another version, seed or options, and errors name what is wrong", () => {
  const { app, world, play } = start();
  const { ground } = play();
  app.step();
  const before = world.snapshot();
  // The handle is the same: only the version tells them apart.
  const newer = start({ generator: { ...rocks, version: 2 } as TilemapGenerator<unknown> });
  newer.world.restore(before);
  expect(() => newer.tilemaps.layer(ground)).toThrow("changed since this snapshot");

  expect(() => start({ options: { share: 3 } })).toThrow("options.share: expected a number from 0");
  expect(() =>
    newer.tilemaps.define({ generator: "caves", seed: 1, options: {}, layers: [] }),
  ).toThrow("layers: expected 1 to 255 layers");
  const layers = [{ name: "ground", tileset: newer.tilemaps.defineTileSet(tiles) }];
  expect(() => newer.tilemaps.define({ generator: "caves", seed: 1, options: {}, layers })).toThrow(
    'no generator "caves"; its generators: rocks',
  );

  const wrong = start({
    generator: {
      version: 1,
      options: () => null,
      create: () => () => new Uint32Array(CHUNK_SIZE * CHUNK_SIZE).fill(parseCell("1:5,5")),
    },
  });
  const bad = wrong.play().ground;
  expect(() => wrong.tilemaps.layer(bad).get(0, 0)).toThrow(
    'chunk (0, 0) of layer "ground" uses a tile',
  );
});

test("an endless layer answers for areas and refuses the rest", () => {
  const { tilemaps, play } = start();
  const layer = tilemaps.layer(play().ground);
  expect(() => layer.chunks()).toThrow("has no end");
  expect(() => layer.drawnBox).toThrow("has no end");
  expect(() => layer.forEachCell(() => {})).toThrow("has no end");
  expect(() => layer.chunksIn({ x: 0, y: 0, width: 1e6, height: 1e6 })).toThrow("maxChunks");

  let walls = 0;
  layer.forEachCell((_x, _y, _tile, cell) => (walls += Number(cell === WALL)), {
    x: -50,
    y: -50,
    width: 100,
    height: 100,
  });
  expect(walls).toBeGreaterThan(800);
  expect(walls).toBeLessThan(1200);

  // The outermost cells exist, and beyond them there is nothing.
  expect(layer.get(32_767, 0)).toBe(FLOOR);
  expect(layer.get(32_768, 0)).toBe(EMPTY);
  expect(layer.chunk(1024, 0)).toBeUndefined();

  const area = { x: 320, y: 320, width: 96, height: 96 };
  let time = 0;
  expect(layer.prepare(area, 3, () => time++)).toBe(6);
  expect(layer.prepare(area, 100, () => time)).toBe(0);
});

test("an endless layer without a focus clears both a finite grid and its last focus window", () => {
  const { app, world, tilemaps, play } = start({
    navigation: gridNavigation({ cols: 1, rows: 1, cellSize: SIZE, maxCells: 96 * 96 }),
    options: { share: 0 },
  });
  const { ground, walker } = play();
  world.remove(walker, TileFocus);
  const map = tilemaps.define({
    layers: [
      { name: "floor", tileset: tilemaps.defineTileSet(tiles), chunks: { "0,0": ["3*1:1,0"] } },
    ],
  });
  const floor = spawnTilemap(app, { map }).layers[0]!;
  const { grid } = app.get(NavigationGrid);
  const sample = () => [grid.cols, grid.rows, app.get(Navigation).areaAt(8, 8)];
  feedNavigation(app, [floor]);
  app.step();
  expect(sample()).toEqual([3, 1, 1]);
  world.remove(floor, TileNavigation);
  feedNavigation(app, [ground], { empty: 1 });
  app.step();
  expect(sample()).toEqual([1, 1, 0]);
  world.add(walker, TileFocus, { chunks: 0 });
  app.step();
  expect(sample()).toEqual([96, 96, 1]);
  const focused = world.snapshot();
  app.schedule.addSystem("update", "dropFocus", () => world.commands.remove(walker, TileFocus));
  app.step();
  expect(sample()).toEqual([1, 1, 0]);
  const empty = world.stateHash();
  world.restore(focused);
  expect(sample()).toEqual([96, 96, 1]);
  app.step();
  expect(world.stateHash()).toBe(empty);
});

test.each([
  ["a grid", () => gridNavigation({ cols: 1, rows: 1, cellSize: SIZE, maxCells: 200 * 200 })],
  ["a mesh", () => meshNavigation()],
])("paths on %s go around walls wherever the focus is", (_name, backend) => {
  const { app, world, tilemaps, play } = start({ navigation: backend(), options: { share: 0 } });
  const { ground, walker } = play();
  feedNavigation(app, [ground], { empty: 1 });
  const costAt = (column: number): number | undefined => {
    const x = (column + 0.5) * SIZE;
    return app.get(Navigation).findPath(x, SIZE / 2, x + 10 * SIZE, SIZE / 2)?.cost;
  };
  app.step();
  expect(costAt(2)).toBeCloseTo(160, 3);
  expect(costAt(5000)).toBeUndefined();
  world.set(walker, Transform2D, { x: 5000 * SIZE });
  app.step();
  expect(costAt(5000)).toBeCloseTo(160, 3);
  const open = world.snapshot();
  for (let y = -3; y <= 3; y++) tilemaps.setCell(ground, 5005, y, WALL);
  app.step();
  expect(costAt(5000)).toBeGreaterThan(165);
  world.restore(open);
  app.step();
  expect(costAt(5000)).toBeCloseTo(160, 3);
});

test("walls cast shadows where a lamp reaches, far from any focus", () => {
  const { app, world, play } = start();
  play();
  app.step();
  expect(world.query(LightOccluder2D).count()).toBe(0);
  const lamp = world.spawn();
  addTransform(world, lamp, { x: 8000 * SIZE, y: 0 });
  world.add(lamp, PointLight2D, { castShadows: true, range: 200 });
  app.step();
  expect(world.query(LightOccluder2D).count()).toBeGreaterThan(0);
  world.set(lamp, PointLight2D, { enabled: false });
  app.step();
  expect(world.query(LightOccluder2D).count()).toBe(0);
});
