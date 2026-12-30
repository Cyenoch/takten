import { describe, expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { PlatformError } from "@takten/platform";
import {
  gridNavigation,
  meshNavigation,
  Navigation,
  NavigationGrid,
  NavigationMesh,
  navigationPlugin,
  type NavArea,
  COST_STRAIGHT,
} from "@takten/navigation";
import type { Rect } from "@takten/math";
import {
  box,
  Collider2D,
  physics2dPlugin,
  RigidBody2D,
  ShapeKind,
  Velocity2D,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { headlessRender } from "@takten/render";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { Deferred, Effect, Fiber } from "effect";

import {
  cellsIn,
  chunkColliders,
  CHUNK_SIZE,
  createGrid,
  createLayer,
  createTileSet,
  EMPTY,
  feedNavigation,
  GRID_OFFSETS,
  paintCells,
  paintTerrain,
  parseCell,
  spawnTilemap,
  tileDataReader,
  tilemapGround,
  tilemapNavigationPlugin,
  tilemapPhysics2dPlugin,
  TileGridWork,
  TileNavigation,
  Tilemaps,
  tilemapPlugin,
  withChanges,
  withChunks,
  writeTilemap,
  type GridDef,
  type LiveLayer,
  type TileDef,
  type TileSetDef,
} from "./index";
import { createGroundReader } from "./navigationMesh";

const SIZE = 16;
interface RowOptions {
  readonly ground?: NavArea;
  readonly empty?: number;
  /** Pixels that each layer is further to the right than the one before. */
  readonly offset?: number;
  /** Of a grid. */
  readonly cellSize?: number;
}

const WALL = parseCell("1:0,0");
const tiles = {
  grid: { shape: "square", width: SIZE, height: SIZE },
  collision: { walls: { friction: 0 }, belt: { friction: 1, velocity: [60, 0] } },
  data: { damage: 0, name: "" },
  sources: {
    1: {
      columns: 4,
      rows: 4,
      tiles: {
        "0,0": { collision: { walls: true } },
        "1,0": { data: { damage: 3 } },
        "3,0": { collision: { belt: true } },
        // A platform to jump through, on the upper half of the cell.
        "2,0": {
          collision: {
            walls: [{ polygon: [-8, -8, 8, -8, 8, 0, -8, 0], oneWay: true, oneWayMargin: 6 }],
          },
        },
      },
    },
  },
} satisfies TileSetDef;

const grids: readonly GridDef[] = [
  { shape: "square", width: 16, height: 24 },
  { shape: "isometric", width: 64, height: 32 },
  ...GRID_OFFSETS.flatMap((offset): GridDef[] => [
    { shape: "square", width: 16, height: 24, offset },
    { shape: "isometric", width: 64, height: 32, offset },
    { shape: "hexagonal", width: 30, height: 34, offset, side: 12 },
  ]),
];

test.each(grids)("cells and positions agree on %j", (def) => {
  const grid = createGrid(def);
  const p = { x: 0, y: 0 };
  for (let y = -9; y < 9; y++) {
    for (let x = -9; x < 9; x++) {
      const { x: cx, y: cy } = grid.cellToLocal({ x: 0, y: 0 }, x, y);
      // The centre, and points just inside each corner: cells neither overlap nor leave gaps.
      const inside = grid.outline.map((v) => v * 0.98);
      for (let i = -2; i < inside.length; i += 2) {
        grid.localToCell(p, cx + (inside[i] ?? 0), cy + (inside[i + 1] ?? 0));
        expect(p).toEqual({ x, y });
      }
    }
  }
});

test("painting a terrain picks the tiles that fit, here and around", () => {
  // The column of each tile says on which sides its terrain goes on: 1 right, 2 bottom, 4 left, 8 top.
  const sideNames = ["right", "bottom", "left", "top"];
  const tileset = createTileSet({
    grid: { shape: "square", width: SIZE, height: SIZE },
    terrains: { ground: { match: "sides", terrains: { grass: {} } } },
    sources: {
      1: {
        columns: 16,
        rows: 1,
        tiles: Object.fromEntries(
          Array.from({ length: 16 }, (_, mask) => {
            const sides = sideNames.filter((_side, i) => mask & (1 << i)).map((s) => [s, "grass"]);
            const terrain = { set: "ground", terrain: "grass", sides: Object.fromEntries(sides) };
            return [`${mask},0`, { terrain }];
          }),
        ),
      },
    },
  });
  const paint = { set: "ground", terrain: "grass", seed: 1 };
  let layer = createLayer("ground", "");
  const masks = () =>
    [0, 1, 2].map((y) =>
      [0, 1, 2].map((x) => (layer.get(x, y) === EMPTY ? "." : layer.get(x, y) & 0xff)).join(" "),
    );
  layer = withChanges(
    layer,
    paintTerrain(layer, tileset, cellsIn({ x: 0, y: 0, width: 3, height: 2 }), paint),
  );
  expect(masks()).toEqual(["3 7 6", "9 13 12", ". . ."]);
  layer = withChanges(layer, paintTerrain(layer, tileset, [{ x: 1, y: 2 }], paint));
  expect(masks()).toEqual(["3 7 6", "9 15 12", ". 8 ."]);
  const erased = paintTerrain(layer, tileset, [{ x: 1, y: 1 }], { ...paint, terrain: null });
  layer = withChanges(layer, erased);
  expect(masks()).toEqual(["3 5 6", "8 . 8", ". 0 ."]);
});

test.each([undefined, ...GRID_OFFSETS])(
  "merged colliders cover exactly the solid cells (offset %p)",
  (offset) => {
    const tileset = createTileSet({ ...tiles, grid: { ...tiles.grid, offset } });
    const { grid } = tileset;
    const solid = (x: number, y: number) => (x * 7 + y * 13 + x * y) % 5 < 3 || y > 25;
    const cells = new Uint32Array(CHUNK_SIZE * CHUNK_SIZE);
    for (let i = 0; i < cells.length; i++) {
      cells[i] = solid(i % CHUNK_SIZE, Math.floor(i / CHUNK_SIZE)) ? WALL : EMPTY;
    }
    const colliders = chunkColliders(tileset, { cx: -1, cy: 2, cells });
    const covers = colliders.map(({ shape, x, y }) => {
      expect(shape.shape).toBe(ShapeKind.Box);
      const { halfWidth = 0, halfHeight = 0 } = shape;
      return (px: number, py: number) =>
        Math.abs(px - x) < halfWidth && Math.abs(py - y) < halfHeight;
    });
    const p = { x: 0, y: 0 };
    // Four points in each cell: a box that is off by half a cell would miss some.
    const counts = [...cells].map((_, i) => {
      grid.cellToLocal(
        p,
        (i % CHUNK_SIZE) - CHUNK_SIZE,
        Math.floor(i / CHUNK_SIZE) + 2 * CHUNK_SIZE,
      );
      return [-7, 7].flatMap((dx) =>
        [-7, 7].map((dy) => covers.filter((c) => c(p.x + dx, p.y + dy)).length),
      );
    });
    expect(counts).toEqual([...cells].map((c) => Array(4).fill(c === EMPTY ? 0 : 1)));
    expect(colliders.length).toBeLessThan([...cells].filter((c) => c !== EMPTY).length * 0.7);
  },
);

test("custom data is typed by the layers a tile set declares", () => {
  const dataOf = tileDataReader<typeof tiles>();
  const tile = createTileSet(tiles).tile(parseCell("1:1,0"));
  const damage: number = dataOf(tile, "damage");
  expect(damage).toBe(3);
  expect(dataOf(tile, "name")).toBe("");
  // @ts-expect-error there is no such layer
  expect(() => dataOf(tile, "damgae")).toThrow("damgae");
});

test("a layer made of whole chunks is the same as one painted cell by cell", () => {
  const empty = createLayer("walls", "a.tileset.json");
  const cells = [...cellsIn({ x: -40, y: 20, width: 60, height: 30 })].filter(
    ({ x, y }) => (x + y) % 3,
  );
  const painted = withChanges(empty, paintCells(empty, cells, WALL));
  const chunks = [1, 0, -1].flatMap((cy) =>
    [0, -1, -2].map((cx) => {
      const at = { x: cx * CHUNK_SIZE, y: cy * CHUNK_SIZE, width: CHUNK_SIZE, height: CHUNK_SIZE };
      const block = Uint32Array.from(cellsIn(at), ({ x, y }) => painted.get(x, y));
      return [cx, cy, block] as const;
    }),
  );
  const text = writeTilemap({ layers: [withChunks(empty, chunks)] });
  expect(JSON.stringify(text)).toBe(JSON.stringify(writeTilemap({ layers: [painted] })));
  expect(() => withChunks(empty, [[0, 0, new Uint32Array(5)]])).toThrow("5 cells");
});

test("masks are names of the project's lists, whatever order those have", () => {
  const collision = { ...tiles.collision, walls: { layer: "wall", mask: "player enemy" } };
  const wallsOf = (physics: string[]) =>
    createTileSet({ ...tiles, collision }, "caves.tileset.json", { physics }).collision.find(
      (layer) => layer.name === "walls",
    );
  expect(wallsOf(["wall", "player", "enemy"])).toMatchObject({ layer: 1, mask: 6 });
  expect(wallsOf(["enemy", "wall", "player"])).toMatchObject({ layer: 2, mask: 5 });
  expect(() => wallsOf(["wall", "player"])).toThrow(/caves.*collision.walls.mask.*"enemy"/);
});

describe("in a game", () => {
  /** A floor of two chunks at row 4, with nothing else. */
  function start() {
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 600 } }))
        .use(
          navigationPlugin({
            backend: gridNavigation({ cols: 64, rows: 8, cellSize: SIZE, maxCells: 501 * 12 }),
          }),
        )
        .use(tilemapPlugin())
        .use(tilemapPhysics2dPlugin)
        .use(tilemapNavigationPlugin),
    );
    const tilemaps = app.get(Tilemaps);
    const tileset = tilemaps.defineTileSet(tiles);
    const floor = ["", "", "", "", "32*1:0,0"];
    const map = tilemaps.define({
      layers: [{ name: "walls", tileset, chunks: { "0,0": floor, "1,0": floor } }],
    });
    const walls = spawnTilemap(app, { map }).layers[0]!;
    return { app, world: app.world, tilemaps, walls };
  }

  test("a destroyed tile comes back with a restore, and destroying it again gives the same state", () => {
    const { app, world, tilemaps, walls } = start();
    feedNavigation(app, [walls], { empty: 1 });
    app.step();
    const before = world.snapshot();
    const hash = world.stateHash();
    const areaOf = () => app.get(Navigation).areaAt(33.5 * SIZE, 4.5 * SIZE);

    const destroy = () => {
      tilemaps.setCell(walls, 33, 4, EMPTY);
      tilemaps.setCell(walls, 500, -7, WALL);
      app.step();
    };
    destroy();
    const destroyed = world.stateHash();
    expect(tilemaps.layer(walls).get(33, 4)).toBe(EMPTY);
    expect(areaOf()).toBe(1);
    expect(destroyed).not.toBe(hash);

    world.restore(before);
    expect(world.stateHash()).toBe(hash);
    expect(tilemaps.layer(walls).get(33, 4)).toBe(WALL);
    expect(tilemaps.layer(walls).get(500, -7)).toBe(EMPTY);
    expect(areaOf()).toBe(0);
    destroy();
    expect(world.stateHash()).toBe(destroyed);
    expect(tilemaps.layer(walls).get(33, 4)).toBe(EMPTY);
  });

  test("the live map bounds expand with added tiles and return after restoring", () => {
    const { app, world, tilemaps, walls } = start();
    app.step();
    const snapshot = world.snapshot();
    const bounds = () => tilemaps.layer(walls).drawnBox;
    expect(bounds()).toEqual({ x: 0, y: 4, width: 64, height: 1 });

    tilemaps.setCell(walls, 65, 3, WALL);
    expect(bounds()).toEqual({ x: 0, y: 3, width: 66, height: 2 });

    world.restore(snapshot);
    expect(bounds()).toEqual({ x: 0, y: 4, width: 64, height: 1 });
  });

  test("a changed cell gives the mesh one other piece of ground, and a change of looks none", () => {
    const { world, tilemaps, walls } = start();
    const read = createGroundReader(() => []);
    const ground = () => read([{ layer: tilemaps.layer(walls), empty: 1 }]);
    const first = ground();
    const others = (now: ReturnType<typeof ground>) =>
      now.flatMap((piece, i) => (piece === first[i] ? [] : [i]));
    // The same wall, mirrored.
    tilemaps.setCell(walls, 40, 4, parseCell("1:0,0x"));
    expect(others(ground())).toEqual([]);
    const before = world.snapshot();
    tilemaps.setCell(walls, 41, 4, EMPTY);
    const dug = ground();
    expect(dug).toHaveLength(first.length);
    expect(others(dug)).toEqual([17]);
    world.restore(before);
    expect(ground()).toEqual(first);
  });

  test("the ground of a map before it is spawned is the one that it has later", () => {
    const { app, tilemaps } = start();
    const tileset = tilemaps.defineTileSet(tiles);
    const floor = Array.from({ length: 12 }, () => "32*1:1,0");
    const map = tilemaps.define({
      layers: [
        { name: "floor", tileset, chunks: { "-1,0": floor, "0,0": floor } },
        { name: "walls", tileset, chunks: { "0,0": ["", "", "3*. 5*1:0,0 1:2,0"] } },
      ],
    });
    const place = { map, x: 100.5, y: -40 };
    const ahead = tilemapGround(app, place);
    const { layers } = spawnTilemap(app, place);
    app.step();
    const sources = layers.map((e) => ({ layer: tilemaps.layer(e), empty: 0 }));
    expect(ahead).toEqual(createGroundReader(() => [])(sources));
    expect(ahead.some(({ polygons }) => polygons.length > 0)).toBe(true);
  });

  test("cells are found by tile, with the changes and after a restore", () => {
    const { world, tilemaps, walls } = start();
    const find = (ref: Parameters<LiveLayer["findCells"]>[0], area?: Rect) =>
      tilemaps.layer(walls).findCells(ref, area);
    const before = world.snapshot();
    expect(find({ source: 1 })).toHaveLength(64);
    tilemaps.setCell(walls, 5, 4, EMPTY);
    tilemaps.setCell(walls, 40, 4, parseCell("1:1,0"));
    tilemaps.setCell(walls, -3, 9, parseCell("1:0,0x"));
    expect(find({ source: 1, column: 0, row: 0 })).toHaveLength(63);
    expect(find({ source: 1, column: 0, row: 0, transform: 0 })).toHaveLength(62);
    expect(find({ source: 1, column: 1 })).toEqual([{ x: 40, y: 4 }]);
    const area = { x: -5, y: 4, width: 11, height: 9 };
    const visited: { x: number; y: number }[] = [];
    tilemaps.layer(walls).forEachCell((x, y) => visited.push({ x, y }), area);
    expect(find({ source: 1 }, area)).toEqual(visited);
    expect(visited).toHaveLength(6);
    expect(find({ source: 2 })).toEqual([]);
    world.restore(before);
    expect(find({ source: 1, column: 0, row: 0 })).toHaveLength(64);
  });

  test("waiting for one of two maps waits for the image that their tile sets share", async () => {
    await runTest(
      Effect.gen(function* () {
        const image = yield* Deferred.make<Uint8Array<ArrayBuffer>, PlatformError>();
        const platform = {
          fetchBytes: () => Deferred.await(image),
          fetchText: () => Effect.fail(new PlatformError({ detail: "no text files here" })),
          texturePath: (path: string) => path,
        };
        const app = buildTestApp(
          createApp()
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(tilemapPlugin())
            .use(headlessRender({ platform })),
        );
        const tilemaps = app.get(Tilemaps);
        const maps = [1, 2].map((columns) => {
          const sources = { 1: { texture: "a.png", columns, rows: 1 } };
          const tileset = tilemaps.defineTileSet({ grid: tiles.grid, sources });
          return tilemaps.define({ layers: [{ name: "ground", tileset, chunks: {} }] });
        });
        const done: number[] = [];
        const fibers = yield* Effect.forEach(maps, (map) =>
          app
            .get(Assets)
            .whenLoaded([map])
            .pipe(
              Effect.tap(() => Effect.sync(() => void done.push(map))),
              Effect.forkScoped,
            ),
        );
        for (let i = 0; i < 6; i++) yield* Effect.yieldNow;
        expect(done).toEqual([]);
        // The first bytes of a PNG of 32 x 16.
        const png = new Uint8Array(33);
        png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        new DataView(png.buffer).setUint32(16, 32);
        new DataView(png.buffer).setUint32(20, 16);
        yield* Deferred.succeed(image, png);
        yield* Effect.forEach(fibers, Fiber.join);
        expect(done.slice().sort()).toEqual(maps.slice().sort());
      }),
    );
  });

  test("until they have loaded, steps miss a map file and then its tile set", async () => {
    await runTest(
      Effect.gen(function* () {
        const tileset = yield* Deferred.make<string>();
        const layers = [{ name: "ground", tileset: "a.tileset.json", chunks: {} }];
        const files = {
          fetchText: (path: string) =>
            path === "a.tilemap.json"
              ? Effect.succeed(JSON.stringify({ layers }))
              : Deferred.await(tileset),
        };
        const app = buildTestApp(
          createApp().use(transformPlugin).use(assetsPlugin).use(tilemapPlugin({ files })),
        );
        const map = app.get(Tilemaps).file("a.tilemap.json");
        const missing = () =>
          app
            .get(Assets)
            .missingInSteps([map])
            .map((m) => m.path);
        expect(missing()).toEqual(["a.tilemap.json"]);
        for (let i = 0; i < 6; i++) yield* Effect.yieldNow;
        expect(missing()).toEqual(["a.tileset.json"]);
        yield* Deferred.succeed(tileset, JSON.stringify({ grid: tiles.grid, sources: {} }));
        yield* app.get(Assets).whenLoaded([map]);
        expect(missing()).toEqual([]);
      }),
    );
  });

  /** One row of cells as ground. `areaAt` is the area at `x`, in cells from the left, in the middle of the row. */
  function row(
    kind: string,
    tileDefs: Readonly<Record<string, TileDef>>,
    rows: readonly string[],
    { empty, offset = 0, cellSize = SIZE, ground }: RowOptions = {},
  ) {
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(
          navigationPlugin({
            areas: ground ? { 1: ground } : {},
            backend:
              kind === "mesh"
                ? meshNavigation()
                : gridNavigation({ cols: 1, rows: 1, cellSize, maxCells: 256 }),
          }),
        )
        .use(tilemapPlugin())
        .use(tilemapNavigationPlugin),
    );
    const tilemaps = app.get(Tilemaps);
    const tileset = tilemaps.defineTileSet({
      grid: tiles.grid,
      areas: { mud: { area: 2 } },
      collision: { walls: {}, water: { sensor: true } },
      sources: { 1: { columns: 8, rows: 1, tiles: tileDefs } },
    });
    const map = tilemaps.define({
      layers: rows.map((cells, i) => ({
        name: `${i}`,
        tileset,
        offset: [i * offset, 0] as const,
        chunks: { "0,0": [cells] },
      })),
    });
    const { layers } = spawnTilemap(app, { map });
    feedNavigation(app, layers, empty === undefined ? {} : { empty });
    app.step();
    const areaAt = (column: number): number => {
      const [x, y] = [column * SIZE, SIZE / 2 - 1];
      const cells = app.tryGet(NavigationMesh)?.cells();
      if (!cells) {
        const { grid } = app.get(NavigationGrid);
        const col = Math.floor(x / cellSize);
        return col < grid.cols ? grid.areaAt(col, 0) : 0;
      }
      const here = cells.filter(
        ({ points: [x0, y0, x1, , , y1] }) =>
          x > (x0 as number) && x < (x1 as number) && y > (y0 as number) && y < (y1 as number),
      );
      expect(here.length).toBeLessThan(2);
      return here[0]?.area ?? 0;
    };
    return { app, tilemaps, layers, areaAt };
  }

  function pricedFloor(ground?: NavArea) {
    const { app, tilemaps } = row("grid", {}, ["3*1:0,0"], ground ? { ground } : {});
    const nav = app.get(Navigation);
    const grid = app.get(NavigationGrid);
    const road = (cost: number) => {
      const tileset = tilemaps.defineTileSet({ ...tiles, areas: { road: { area: 1, cost } } });
      const map = tilemaps.define({
        layers: [{ name: "road", tileset, chunks: { "0,0": ["1:1,0"] } }],
      });
      return { tileset, map };
    };
    const add = (cost: number) => {
      const { tileset, map } = road(cost);
      const layer = spawnTilemap(app, { map }).layers[0]!;
      feedNavigation(app, [layer]);
      app.step();
      return { tileset, layer };
    };
    const cost = () => nav.findPath(8, 8, 40, 8)?.cost;
    const distance = () => grid.flowField(2)?.dist[0];
    return { app, world: app.world, tilemaps, nav, road, add, cost, distance };
  }

  test("removing a priced layer restores the floor under it and its cached routes", () => {
    const { app, world, add, cost, distance } = pricedFloor();
    expect(cost()).toBe(32);
    const { layer } = add(3);
    expect(cost()).toBe(96);
    expect(distance()).toBe(6 * COST_STRAIGHT);
    const priced = world.snapshot();
    world.remove(layer, TileNavigation);
    app.step();
    expect(cost()).toBe(32);
    expect(distance()).toBe(2 * COST_STRAIGHT);
    const plain = world.snapshot();
    world.restore(priced);
    expect(cost()).toBe(96);
    world.restore(plain);
    expect(cost()).toBe(32);
  });

  test("configured and runtime area fields survive layer replacement and rollback", () => {
    const { app, world, nav, add, cost } = pricedFloor({ cost: 2, layers: 3 });
    const base = add(3);
    const top = add(4);
    expect(cost()).toBe(128);
    nav.areas.set(1, { layers: 5 });
    const saved = world.snapshot();
    const remove = () => {
      world.remove(top.layer, TileNavigation);
      app.step();
      expect(nav.areas.layers(1)).toBe(5);
      expect(cost()).toBe(96);
      world.remove(base.layer, TileNavigation);
      app.step();
      expect(nav.areas.layers(1)).toBe(5);
      expect(cost()).toBe(64);
      return world.stateHash();
    };
    const hash = remove();
    world.restore(saved);
    nav.areas.set(1, { cost: 4 });
    world.remove(top.layer, TileNavigation);
    app.step();
    expect(cost()).toBe(128);
    world.restore(saved);
    expect(remove()).toBe(hash);
  });

  test("a tile set replacement also reaches a restored layer before its first read", () => {
    const game = pricedFloor();
    game.add(1);
    const reopened = pricedFloor();
    const { tileset } = reopened.road(1);
    reopened.world.restore(game.world.snapshot());
    reopened.tilemaps.replaceTileSet(tileset, { ...tiles, areas: { road: { area: 1, cost: 3 } } });
    reopened.app.step();
    expect(reopened.cost()).toBe(96);
  });

  test("replacing a tile set updates the winning area without changing the map handle", () => {
    const { app, tilemaps, nav, add, cost, distance } = pricedFloor();
    const { tileset } = add(1);
    expect(cost()).toBe(32);
    expect(distance()).toBe(2 * COST_STRAIGHT);
    const pending = nav.beginReachability(8, 8, 40, 8, 50);
    tilemaps.replaceTileSet(tileset, { ...tiles, areas: { road: { area: 1, cost: 3 } } });
    app.step();
    expect(cost()).toBe(96);
    expect(distance()).toBe(6 * COST_STRAIGHT);
    expect(pending.lost).toBe(true);
    tilemaps.replaceTileSet(tileset, tiles);
    app.step();
    expect(cost()).toBe(32);
  });

  test("growing a floor gives the same grid and route as building it at full size", () => {
    const floor = row("grid", {}, ["2*1:0,0"]);
    const sample = ({ app }: typeof floor) => {
      const { grid } = app.get(NavigationGrid);
      return [grid.cols, grid.areaAt(2, 0), app.get(Navigation).findPath(8, 8, 40, 8)?.cost];
    };
    const built = sample(row("grid", {}, ["3*1:0,0"]));
    expect(built).toEqual([3, 1, 32]);
    floor.tilemaps.setCell(floor.layers[0]!, 2, 0, WALL);
    floor.app.step();
    expect(sample(floor)).toEqual(built);
  });

  test("an edited floor retires pending paths, clears completely and regrows across a chunk edge", () => {
    const { app, tilemaps, layers } = row("grid", {}, ["3*1:0,0"]);
    const layer = layers[0]!;
    const nav = app.get(Navigation);
    const { grid } = app.get(NavigationGrid);
    const search = nav.beginReachability(8, 8, 40, 8, 100);
    expect(search.advance(0)).toBeUndefined();
    tilemaps.setCell(layer, 2, 0, EMPTY);
    app.step();
    expect(search.lost).toBe(true);
    expect(nav.findPath(8, 8, 40, 8)).toBeNull();
    const shrunk = app.world.snapshot();
    const rebuild = () => {
      tilemaps.setCell(layer, 0, 0, EMPTY);
      tilemaps.setCell(layer, 1, 0, EMPTY);
      app.step();
      expect(nav.findPath(8, 8, 8, 8)).toBeNull();
      for (const x of [-33, -32, -31]) tilemaps.setCell(layer, x, -1, WALL);
      app.step();
      expect([grid.originX, grid.originY, grid.cols, grid.rows]).toEqual([-528, -16, 3, 1]);
      expect(nav.findPath(-520, -8, -488, -8)?.cost).toBe(32);
      return app.world.stateHash();
    };
    const built = rebuild();
    app.world.restore(shrunk);
    expect([grid.originX, grid.cols]).toEqual([0, 2]);
    expect(rebuild()).toBe(built);
  });

  test("different construction orders commit the same occupied cells and state", () => {
    const { app, tilemaps, layers } = row("grid", {}, ["1:0,0"]);
    const before = app.world.snapshot();
    const positions = Array.from({ length: 220 }, (_, i) => i - 110);
    const build = () => {
      for (const x of positions) tilemaps.setCell(layers[0]!, x, 0, WALL);
      for (let x = -106; x < 110; x += 7) tilemaps.setCell(layers[0]!, x, 0, EMPTY);
      app.step();
      return app.world.stateHash();
    };
    const expected = build();
    app.world.restore(before);
    positions.reverse();
    expect(build()).toBe(expected);
  });

  test("walkable empty cells reserve the authored floor while other layers expand or shrink", () => {
    const { app, tilemaps, layers } = row("grid", {}, ["3*1:0,0", "1:0,0"], {
      empty: 1,
      offset: 16,
    });
    const { grid } = app.get(NavigationGrid);
    tilemaps.setCell(layers[0]!, 2, 0, EMPTY);
    tilemaps.setCell(layers[1]!, -2, 0, WALL);
    app.step();
    expect([grid.originX, grid.cols]).toEqual([-16, 4]);
    expect(app.get(Navigation).findPath(-8, 8, 40, 8)?.cost).toBe(48);
    tilemaps.reset(layers[1]!);
    app.step();
    expect([grid.originX, grid.cols, grid.areaAt(2, 0)]).toEqual([0, 3, 1]);
  });

  test("a door invalidates a cached route and clearance without rebuilding a distant chunk", () => {
    const { app, tilemaps, layers } = row("grid", { "1,0": { area: "blocked" } }, ["32*1:0,0"]);
    const api = app.get(NavigationGrid);
    const nav = app.get(Navigation);
    const floor = layers[0]!;
    for (let x = 0; x < 64; x++) {
      for (let y = 0; y < 3; y++) tilemaps.setCell(floor, x, y, WALL);
    }
    app.step();
    const goal = api.grid.cellAt(88, 24);
    const start = api.grid.cellAt(24, 24);
    const cost = () => api.flowField(goal, { radiusCells: 1 })?.dist[start];
    expect(cost()).toBeLessThan(Infinity);
    tilemaps.setCell(floor, 3, 0, parseCell("1:1,0"));
    app.step();
    expect(app.world.getResource(TileGridWork)).toEqual({ chunks: 1, rebuilds: 0 });
    expect(cost()).toBe(Infinity);
    expect(nav.findPath(24, 24, 88, 24)?.cost).toBe(64);
    expect(nav.findPath(24, 24, 88, 24, { radius: 9 })).toBeNull();
    tilemaps.setCell(floor, 3, 0, WALL);
    app.step();
    expect(cost()).toBeLessThan(Infinity);
  });

  test.each(["grid", "mesh"])("%s: tiles are ground unless something says otherwise", (kind) => {
    const defs = { "1,0": { area: "blocked" }, "2,0": { area: "mud" } };
    const areas = (rows: readonly string[], options: { empty?: number } = {}, offset = 0) => {
      const { areaAt } = row(kind, defs, rows, { ...options, offset });
      return Array.from({ length: 8 }, (_, column) => areaAt(column + 0.5));
    };
    // Plain, none, blocked, mud; then the last two and nothing with a plain tile on them.
    const floor = "1:0,0 . 1:1,0 1:2,0 1:1,0 1:2,0 . 1:0,0";
    const decoration = ". . . . 3*1:0,0 .";
    expect(areas([floor, decoration])).toEqual([1, 0, 0, 2, 0, 2, 1, 1]);
    expect(areas([floor, decoration], { empty: 2 })).toEqual([1, 2, 0, 2, 0, 2, 1, 1]);
    // A little to the side, so that the cells do not lie on each other.
    expect(areas([floor, decoration], undefined, 2)).toEqual([1, 0, 0, 2, 0, 2, 1, 1]);
    // `empty` is for cells without a tile in any layer, not for gaps in one of them.
    const gap = "1:0,0 6*. 1:0,0";
    expect(areas([floor, gap], { empty: 2 }, 2)).toEqual([1, 2, 0, 2, 0, 2, 2, 1]);
    expect(areas(["8*1:0,0", gap], { empty: 2 }, 2)).toEqual(Array(8).fill(1));
  });

  test.each(["grid", "mesh"])("%s: solid tiles are blocked where they are solid", (kind) => {
    const half = [-8, -8, 0, -8, 0, 8, -8, 8];
    const [PLAIN, ROCK, HALF, WATER, LEDGE, BRIDGE, MUD] = "0123456"
      .split("")
      .map((c) => `1:${c},0`);
    const defs: Record<string, TileDef> = {
      "1,0": { collision: { walls: true } },
      "2,0": { collision: { walls: [{ polygon: half }] } },
      "3,0": { collision: { water: true } },
      "4,0": { collision: { walls: [{ polygon: [-8, -8, 8, -8, 8, 8, -8, 8], oneWay: true }] } },
      "5,0": { collision: { walls: true }, area: "mud" },
      "6,0": { area: "mud" },
    };
    const halves = ({ areaAt }: ReturnType<typeof row>, columns: number) =>
      Array.from({ length: columns }, (_, c) => [areaAt(c + 0.25), areaAt(c + 0.75)]);
    const small = { cellSize: SIZE / 2 };
    const floor = [PLAIN, PLAIN, PLAIN, PLAIN, MUD, ROCK, MUD, ROCK].join(" ");
    const front = [ROCK, HALF, WATER, LEDGE, ROCK, BRIDGE, `${HALF}x`, PLAIN].join(" ");
    const room = row(kind, defs, [floor, front], small);
    const before = [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 1],
      [0, 0],
      [2, 2],
      [2, 0],
      [0, 0],
    ];
    expect(halves(room, 8)).toEqual(before);

    // The same area, but the other half of the cell.
    const start = room.app.world.snapshot();
    room.tilemaps.setCell(room.layers[1]!, 1, 0, parseCell(`${HALF}x`));
    room.app.step();
    expect(halves(room, 2)).toEqual([
      [0, 0],
      [1, 0],
    ]);
    room.app.world.restore(start);
    expect(halves(room, 8)).toEqual(before);

    const shifted = row(kind, defs, [`2*${PLAIN}`, `${ROCK} ${HALF}`], { ...small, offset: 2 });
    expect(halves(shifted, 2)).toEqual([
      [0, 0],
      [0, 1],
    ]);
  });

  test("a grid cell is blocked if a solid shape touches its centre", () => {
    const shape = (polygon: readonly number[]) => ({ collision: { walls: [{ polygon }] } });
    const defs = {
      "1,0": shape([-8, -8, 0, -8, 0, 8, -8, 8]),
      "2,0": shape([-8, -8, -1, -8, -1, 8, -8, 8]),
    };
    const { areaAt } = row("grid", defs, ["1:1,0 1:1,0x 1:2,0"]);
    expect([0, 1, 2].map((c) => areaAt(c + 0.5))).toEqual([0, 0, 1]);
  });

  test("the navigation mesh opens where a wall breaks, and closes with a restore", () => {
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(navigationPlugin({ backend: meshNavigation() }))
        .use(tilemapPlugin())
        .use(tilemapNavigationPlugin),
    );
    const tilemaps = app.get(Tilemaps);
    // A room of 9x5 cells across the border between two chunks, with walls around it and through the middle.
    const empty = createLayer("walls", tilemaps.defineTileSet(tiles));
    const room = { x: 28, y: 0, width: 9, height: 5 };
    const cells = [...cellsIn(room)].filter(({ x, y }) => y % 4 === 0 || (x - room.x) % 4 === 0);
    const layers = [withChanges(empty, paintCells(empty, cells, WALL))];
    const map = tilemaps.define(writeTilemap({ layers }));
    // The second room shares a wall with the first.
    const [a, b] = [0, 8].map((column) => {
      const layer = spawnTilemap(app, { map, x: column * SIZE }).layers[0]!;
      feedNavigation(app, [layer], { empty: 1 });
      return layer;
    }) as [EntityId, EntityId];
    const canWalk = (from: number, to: number) => {
      const [x0, x1] = [(from + 0.5) * SIZE, (to + 0.5) * SIZE];
      return app.get(Navigation).findPath(x0, 1.5 * SIZE, x1, 1.5 * SIZE) !== null;
    };
    const closed = app.world.snapshot();
    expect(canWalk(29, 31)).toBe(true);
    expect(canWalk(29, 33)).toBe(false);
    // An editor makes walls walkable for a moment.
    tilemaps.replaceTileSet(empty.tileset, { ...tiles, sources: { 1: { columns: 4, rows: 4 } } });
    expect(canWalk(29, 33)).toBe(true);
    tilemaps.replaceTileSet(empty.tileset, tiles);
    expect(canWalk(29, 33)).toBe(false);
    tilemaps.setCell(a, 32, 2, EMPTY);
    expect(canWalk(29, 33)).toBe(true);
    tilemaps.setCell(a, 36, 2, EMPTY);
    expect(canWalk(29, 37)).toBe(false);
    tilemaps.setCell(b, 28, 2, EMPTY);
    expect(canWalk(29, 37)).toBe(true);
    app.world.restore(closed);
    expect(canWalk(29, 33)).toBe(false);
  });

  test("a box slightly below the top of a one-way tile is lifted onto it, a lower one falls", () => {
    const { app, world, tilemaps, walls } = start();
    for (let x = 0; x < 8; x++) tilemaps.setCell(walls, x, 2, parseCell("1:2,0"));
    const top = 2 * SIZE;
    const [near, low] = [4, 8].map((below, i) => {
      const body = world.spawn();
      addTransform(world, body, { x: 24 + 64 * i, y: top - 6 + below });
      world.add(body, Collider2D, box(6, 6));
      world.add(body, RigidBody2D, {});
      world.add(body, Velocity2D, {});
      return body;
    }) as [EntityId, EntityId];
    for (let i = 0; i < 60; i++) app.step();
    expect(world.getField(near, Transform2D, "y")).toBeCloseTo(top - 6, 0);
    expect(world.getField(low, Transform2D, "y")).toBeCloseTo(4 * SIZE - 6, 0);
  });

  test("a conveyor belt of tiles carries a box along", () => {
    const { app, world, tilemaps } = start();
    const tileset = tilemaps.defineTileSet(tiles);
    const belt = { name: "belt", tileset, chunks: { "0,0": ["", "", "20*1:3,0"] } };
    spawnTilemap(app, { map: tilemaps.define({ layers: [belt] }) });
    const body = world.spawn();
    addTransform(world, body, { x: 40, y: 2 * SIZE - 6 });
    world.add(body, Collider2D, box(6, 6));
    world.add(body, RigidBody2D, { fixedRotation: true });
    world.add(body, Velocity2D, {});
    for (let i = 0; i < 60; i++) app.step();
    expect(world.getField(body, Velocity2D, "vx")).toBeCloseTo(60, 0);
  });

  test("a box slides over flat tiles and across chunks without catching, and falls into a hole", () => {
    const { app, world, tilemaps, walls } = start();
    // Splits the floor of the first chunk into several colliders.
    tilemaps.setCell(walls, 12, 5, WALL);
    tilemaps.setCell(walls, 13, 5, WALL);
    const body = world.spawn();
    const ground = 4 * SIZE;
    addTransform(world, body, { x: 40, y: ground - 6 });
    world.add(body, Collider2D, { ...box(6, 6), friction: 0 });
    world.add(body, RigidBody2D, { fixedRotation: true });
    world.add(body, Velocity2D, { vx: 240 });
    for (let i = 0; i < 180; i++) {
      app.step();
      expect(world.getField(body, Velocity2D, "vx")).toBeCloseTo(240, 3);
      expect(world.getField(body, Transform2D, "y")).toBeCloseTo(ground - 6, 0);
    }
    const column = Math.floor(world.getField(body, Transform2D, "x") / SIZE);
    expect(column).toBeGreaterThan(CHUNK_SIZE);
    for (let x = column - 1; x < column + 8; x++) tilemaps.setCell(walls, x, 4, EMPTY);
    for (let i = 0; i < 30; i++) app.step();
    expect(world.getField(body, Transform2D, "y")).toBeGreaterThan(ground + 6);
  });
});
