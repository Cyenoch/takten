import { expect, test } from "bun:test";

import { defineBlueprint, defineComponent, entry, f32, type EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { CompiledPrefab } from "@takten/scene/runtime";
import {
  cellsIn,
  CHUNK_SIZE,
  copyPattern,
  createLayer,
  createTileSet,
  EMPTY,
  FLIP_X,
  paintTerrain,
  parseCell,
  readPattern,
  spawnTilemap,
  stampPattern,
  Tilemaps,
  tilemapPlugin,
  transformPattern,
  TRANSPOSE,
  unpackCell,
  withChanges,
  writeTilemap,
  type LiveLayer,
  type Pattern,
  type TileDef,
  type TilemapGenerator,
} from "@takten/tilemap";
import { addTransform, GlobalTransform2D, Transform2D, transformPlugin } from "@takten/transform";

import { hashValue } from "../bench/outputs";
import { MARCHING, MARCHING_DEF } from "../bench/tiles";
import {
  caves,
  createChunks,
  FLOOR,
  orThrow,
  regenerateRegion,
  scatterPoints,
  tilesFromSides,
  WALL,
  waveFunctionCollapse,
  wfcChunks,
} from "./index";
import { createNoise } from "./noise";
import { spawnPrefabsAt } from "./scene";
import {
  gridTerrains,
  layerGrid,
  learnLayerPatterns,
  learnLayerTiles,
  terrainLayer,
  terrainRules,
  terrainTiles,
  wfcCells,
  wfcPattern,
} from "./tilemap";

const options = { set: "ground", seed: 5 };

test("terrain tiles continue across blocks, in whatever order the blocks are made", () => {
  const noise = createNoise({ seed: 2, frequency: 0.2 });
  const terrainAt = (x: number, y: number) => {
    const n = noise(x, y);
    return n > 0.5 ? undefined : n > 0 ? "grass" : "dirt";
  };
  const whole = terrainTiles(
    MARCHING,
    { x: -24, y: -16, width: 48, height: 32 },
    terrainAt,
    options,
  );
  expect(new Set(whole).size).toBeGreaterThan(20);
  for (const [x, y] of [
    [8, 0],
    [-24, -16],
    [-8, 0],
    [-8, -16],
  ] as const) {
    const block = terrainTiles(MARCHING, { x, y, width: 16, height: 16 }, terrainAt, options);
    block.forEach((cell, i) => {
      const at = (y + 16 + (i >> 4)) * 48 + x + 24 + (i & 15);
      expect(cell).toBe(whole[at] as number);
    });
  }
  // Both sides of every border show the same terrain.
  const sideOf = (cell: number, side: "right" | "left") =>
    MARCHING.tile(cell).terrain?.sides?.[side];
  for (let i = 0; i < whole.length - 1; i++) {
    const [a, b] = [whole[i] as number, whole[i + 1] as number];
    if (i % 48 === 47 || a === 0 || b === 0) continue;
    const [own, other] = [MARCHING.tile(a).terrain?.terrain, MARCHING.tile(b).terrain?.terrain];
    expect([sideOf(a, "right"), sideOf(b, "left")]).toEqual([other, own]);
  }
});

test("a cave becomes a map in a running game", () => {
  const { grid } = orThrow(caves({ seed: 3, width: 70, height: 50 }));
  const app = buildTestApp(createApp().use(transformPlugin).use(assetsPlugin).use(tilemapPlugin()));
  const tilemaps = app.get(Tilemaps);
  const layer = terrainLayer({
    ...options,
    name: "ground",
    path: tilemaps.defineTileSet(MARCHING_DEF),
    tileset: MARCHING,
    area: { x: -10, y: -10, width: 70, height: 50 },
    terrainAt: gridTerrains(grid, { [WALL]: "dirt", [FLOOR]: "grass" }, -10, -10),
  });
  const map = tilemaps.define(writeTilemap({ layers: [layer] }));
  const { layers } = spawnTilemap(app, { map });
  app.step();
  const live = tilemaps.layer(layers[0] as EntityId);
  grid.cells.forEach((cell, i) => {
    const terrain = live.tileAt((i % 70) - 10, Math.floor(i / 70) - 10)?.terrain?.terrain;
    expect(terrain).toBe(cell === FLOOR ? "grass" : "dirt");
  });
  expect(live.tileAt(60, 0)).toBeUndefined();
});

test("far through an endless noise world and back: the same cells, and changes are still there", () => {
  const MAX_CHUNKS = 32;
  const TREE = parseCell("1:0,0");
  const made = new Map<string, number>();
  const count = (what: string) => made.set(what, (made.get(what) ?? 0) + 1);
  const world: TilemapGenerator<null> = {
    version: 1,
    options: () => null,
    create({ seed, tileset }) {
      const land = createNoise({ seed, frequency: 0.05, octaves: 3 });
      const places = scatterPoints({ seed, spacing: 6, minDistance: 3 });
      // Both layers use them: the ground is bare under a tree, also under one just across the border of a chunk.
      const trees = createChunks({
        seed,
        size: CHUNK_SIZE,
        keep: MAX_CHUNKS,
        generate: ({ cx, cy, area }) => {
          count(`trees ${cx},${cy}`);
          const at = places(area).map(({ x, y }) => `${Math.floor(x)},${Math.floor(y)}`);
          return new Set(at);
        },
      });
      const hasTree = (x: number, y: number) =>
        trees.get(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE)).has(`${x},${y}`);
      const terrainAt = (x: number, y: number) =>
        land(x, y) > 0 && !hasTree(x, y) ? "grass" : "dirt";
      return (layer, cx, cy) => {
        count(`${layer} ${cx},${cy}`);
        const size = { width: CHUNK_SIZE, height: CHUNK_SIZE };
        const area = { x: cx * CHUNK_SIZE, y: cy * CHUNK_SIZE, ...size };
        if (layer === "ground") return terrainTiles(tileset(layer), area, terrainAt, options);
        return Uint32Array.from(cellsIn(area), ({ x, y }) => (hasTree(x, y) ? TREE : EMPTY));
      };
    },
  };
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(tilemapPlugin({ generators: { world }, maxChunks: MAX_CHUNKS })),
  );
  const tilemaps = app.get(Tilemaps);
  const tileset = tilemaps.defineTileSet(MARCHING_DEF);
  const map = tilemaps.define({
    generator: "world",
    seed: 9,
    options: {},
    layers: [
      { name: "ground", tileset },
      { name: "trees", tileset },
    ],
  });
  const layers = spawnTilemap(app, { map }).layers.map((e) => tilemaps.layer(e));
  const [ground, trees] = layers as [LiveLayer, LiveLayer];
  expect(trees.get(6, 40)).toBe(EMPTY);
  expect(ground.get(5, 40)).not.toBe(EMPTY);
  tilemaps.setCell(ground.entity, 5, 40, EMPTY);
  tilemaps.setCell(trees.entity, 6, 40, TREE);
  app.step();

  /** The cells around a player in chunk `cx`. One chunk of the ground is made ahead, the others when they are read. */
  const look = (cx: number) => {
    const area = { x: (cx - 1) * CHUNK_SIZE, y: -CHUNK_SIZE, width: 96, height: 96 };
    ground.prepare(area, 1, () => 0);
    const cells = layers.map((layer) => Array.from(cellsIn(area), ({ x, y }) => layer.get(x, y)));
    for (const layer of layers) expect(layer.chunkCount).toBeLessThanOrEqual(MAX_CHUNKS);
    return hashValue(cells);
  };
  const way = Array.from({ length: 30 }, (_, i) => i * 10);
  const out = way.map(look);
  expect(new Set(out).size).toBe(way.length);
  expect(way.toReversed().map(look)).toEqual(out.toReversed());

  // It really was dropped and made again, in every layer and in the cache they share.
  for (const what of ["ground 0,1", "trees 0,1"]) expect(made.get(what)).toBeGreaterThan(1);
  expect(ground.get(5, 40)).toBe(EMPTY);
  expect(trees.get(6, 40)).toBe(TREE);
  // Every tree stands on bare ground, so the layers agree about the trees.
  let standing = 0;
  trees.forEachCell(
    (x, y) => {
      if (y === 40 && x === 6) return;
      standing++;
      expect(ground.tileAt(x, y)?.terrain?.terrain).toBe("dirt");
    },
    { x: -32, y: -32, width: 96, height: 96 },
  );
  expect(standing).toBeGreaterThan(50);
});

test("turned tiles of wave function collapse are turned in the map", () => {
  // The only way to fill 2x1: an arrow to the right, met by one to the left.
  const arrows = tilesFromSides({ arrow: { sides: ["x", "o", "o", "o"], turn: true } });
  const result = orThrow(
    waveFunctionCollapse({
      ...arrows,
      seed: 1,
      width: 1,
      height: 2,
      allow: (_, y) => [y === 0 ? "arrow/1" : "arrow/3"],
    }),
  );
  const pattern = wfcPattern(result, { arrow: parseCell("1:2,3") });
  const layer = createLayer("a", "a.tileset.json");
  const stamped = withChanges(layer, stampPattern(layer, MARCHING.grid, pattern, 4, 4));
  expect(stamped.get(4, 4)).toBe(parseCell("1:2,3tx"));
  expect(stamped.get(4, 5)).toBe(parseCell("1:2,3ty"));
  expect(TRANSPOSE | FLIP_X).toBe(5);
});

test("prefabs are spawned at places, under a parent, and places may stay empty", () => {
  const Health = defineComponent("Health", { max: f32(5) });
  const app = buildTestApp(createApp().use(transformPlugin).component(Health));
  const prefab = (name: string, max: number): CompiledPrefab => ({
    file: `${name}.prefab`,
    root: 0,
    partIds: ["body"],
    entities: [
      {
        id: "body",
        parent: -1,
        references: [],
        relations: [],
        blueprint: defineBlueprint(name, [entry(Transform2D, { x: 99 }), entry(Health, { max })]),
      },
    ],
  });
  const [bat, boss] = [prefab("bat", 1), prefab("boss", 100)];
  const parent = app.world.spawn();
  addTransform(app.world, parent, { x: 1000 });
  app.step();
  const places = [
    { x: 1, y: 2 },
    { x: 3, y: 4 },
    { x: 5, y: 6, boss: true },
  ];
  const spawned = spawnPrefabsAt(
    app,
    places,
    (place, i) => (place.boss ? boss : i === 1 ? undefined : bat),
    parent,
  );
  app.step();
  const seen = spawned.map((id) => {
    const { x, y } = app.world.get(id, Transform2D);
    return [x, y, app.world.get(id, Health).max, app.world.get(id, GlobalTransform2D).tx];
  });
  expect(seen).toEqual([
    [1, 2, 1, 1001],
    [5, 6, 100, 1005],
  ]);
});

const readerOf = ({ width, height, cells }: Pattern) => ({
  get: (x: number, y: number) =>
    x < 0 || y < 0 || x >= width || y >= height ? EMPTY : (cells[y * width + x] as number),
});

test("tiles from the rules of a terrain set are those that painting the terrains would choose", () => {
  const rules = terrainRules(MARCHING, { set: "ground" });
  const size = { width: 24, height: 18 };
  for (const seed of [1, 2, 3]) {
    const made = wfcCells(orThrow(waveFunctionCollapse({ ...rules, ...size, seed })));
    const layer = readerOf(made);
    // Those at the edge have nothing beside them, which the tile set has no tiles for.
    const inner = [...cellsIn({ x: 1, y: 1, width: 22, height: 16 })];
    for (const terrain of ["dirt", "grass"]) {
      const own = inner.filter(
        ({ x, y }) => MARCHING.tile(layer.get(x, y)).terrain?.terrain === terrain,
      );
      expect(own.length).toBeGreaterThan(20);
      const changes = paintTerrain(layer, MARCHING, own, { set: "ground", terrain, seed });
      const isInner = ({ x, y }: { x: number; y: number }) => x > 0 && y > 0 && x < 23 && y < 17;
      expect(changes.filter(isInner)).toEqual([]);
    }
  }
});

test("turned and mirrored tiles show the other terrain exactly where it is", () => {
  // Sand has an edge towards water for each shape, drawn once; water has one plain tile and no edges.
  const [S, W] = ["sand", "water"];
  const shapes = [
    [S, S, S, S],
    [W, S, S, S],
    [W, W, S, S],
    [W, S, W, S],
    [W, W, W, S],
    [W, W, W, W],
  ];
  const tiles: Record<string, TileDef> = Object.fromEntries(
    shapes.map(([right, bottom, left, top], i) => [
      `${i},0`,
      { terrain: { set: "coast", terrain: "sand", sides: { right, bottom, left, top } } },
    ]) as [string, TileDef][],
  );
  const sides = { right: "water", bottom: "water", left: "water", top: "water" };
  tiles["6,0"] = { terrain: { set: "coast", terrain: "water", sides } };
  const coast = createTileSet({
    grid: { shape: "square", width: 16, height: 16 },
    terrains: { coast: { match: "sides", terrains: { sand: {}, water: {} } } },
    sources: { 1: { columns: 8, rows: 1, tiles } },
  });
  const rules = terrainRules(coast, { set: "coast", turn: true, mirror: true });
  const { width, cells } = wfcCells(
    orThrow(waveFunctionCollapse({ ...rules, width: 30, height: 20, seed: 4 })),
  );
  // What a tile shows, as a picture of 3x3 that the tile map turns: 1 where there is water.
  const mark = (terrain: string | undefined) => parseCell(terrain === "water" ? "1:1,0" : "1:0,0");
  const showsWater = (cell: number, dx: number, dy: number) => {
    const { column, transform } = unpackCell(cell);
    const [right, bottom, left, top] = (shapes[column] ?? [W, W, W, W]).map(mark) as number[];
    const none = mark("sand");
    const picture = [none, top, none, left, none, right, none, bottom, none] as number[];
    const seen = transformPattern({ width: 3, height: 3, cells: picture }, transform);
    return unpackCell(seen.cells[(dy + 1) * 3 + dx + 1] as number).column === 1;
  };
  const isWater = (cell: number) => unpackCell(cell).column === 6;
  let coasts = 0;
  cells.forEach((cell, i) => {
    for (const [dx, dy] of [
      [1, 0],
      [0, 1],
    ] as const) {
      const other = cells[i + dy * width + dx];
      if (other === undefined || (dx === 1 && i % width === width - 1)) continue;
      if (!isWater(cell)) expect(showsWater(cell, dx, dy)).toBe(isWater(other));
      if (!isWater(other)) expect(showsWater(other, -dx, -dy)).toBe(isWater(cell));
      if (isWater(cell) !== isWater(other)) coasts++;
    }
  });
  expect(coasts).toBeGreaterThan(30);
  expect(new Set([...cells].map((cell) => unpackCell(cell).transform)).size).toBeGreaterThan(3);
});

test("in a set that matches corners, the four tiles around every corner show the same there", () => {
  const corners = ["bottomRight", "bottomLeft", "topLeft", "topRight"];
  // Grass at none, one, two, three and all corners, each drawn once. Bit i is corner i.
  const masks = [0, 1, 3, 5, 7, 15];
  const tiles = Object.fromEntries(
    masks.map((mask, column): [string, TileDef] => {
      const shown = corners.map((corner, i) => [corner, mask & (1 << i) ? "grass" : "dirt"]);
      const terrain = mask === 0 ? "dirt" : "grass";
      return [
        `${column},0`,
        { terrain: { set: "g", terrain, corners: Object.fromEntries(shown) } },
      ];
    }),
  );
  const set = createTileSet({
    grid: { shape: "square", width: 16, height: 16 },
    terrains: { g: { match: "corners", terrains: { grass: {}, dirt: {} } } },
    sources: { 1: { columns: 6, rows: 1, tiles } },
  });
  const size = { width: 24, height: 18 };
  const rules = terrainRules(set, { set: "g", turn: true, mirror: true });
  const made = wfcCells(orThrow(waveFunctionCollapse({ ...rules, ...size, seed: 2 })));
  /** Whether the tile shows grass at the top left, top right, bottom left and bottom right, as the tile map turns it. */
  const shown = (x: number, y: number) => {
    const { column, transform } = unpackCell(made.cells[y * size.width + x] as number);
    const points = [2, 3, 1, 0].map((corner) =>
      parseCell(`1:${((masks[column] as number) >> corner) & 1},0`),
    );
    const seen = transformPattern({ width: 2, height: 2, cells: points }, transform);
    return Array.from(seen.cells, (point) => unpackCell(point).column);
  };
  const seen = new Set<number | undefined>();
  for (let y = 0; y + 1 < size.height; y++) {
    for (let x = 0; x + 1 < size.width; x++) {
      const around = [
        shown(x, y)[3],
        shown(x + 1, y)[2],
        shown(x, y + 1)[1],
        shown(x + 1, y + 1)[0],
      ];
      expect(new Set(around).size).toBe(1);
      seen.add(around[0]);
    }
  }
  expect(seen.size).toBe(2);
});

test("wave function collapse fills an endless map, and its tiles fit across chunks", () => {
  const world: TilemapGenerator<null> = {
    version: 1,
    options: () => null,
    create({ seed, tileset }) {
      const land = wfcChunks({ ...terrainRules(tileset("ground"), { set: "ground" }), seed });
      return (_, cx, cy) => wfcCells({ grid: land.get(cx, cy), tiles: land.tiles }).cells;
    },
  };
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(tilemapPlugin({ generators: { world } })),
  );
  const tilemaps = app.get(Tilemaps);
  const tileset = tilemaps.defineTileSet(MARCHING_DEF);
  const layers = [{ name: "ground", tileset }];
  const map = tilemaps.define({ generator: "world", seed: 4, options: {}, layers });
  const ground = tilemaps.layer(spawnTilemap(app, { map }).layers[0] as EntityId);
  const terrainOf = (x: number, y: number) => ground.tileAt(x, y)?.terrain;
  const seen = new Set<string | undefined>();
  for (const { x, y } of cellsIn({ x: -40, y: -40, width: 80, height: 80 })) {
    const [own, right, below] = [terrainOf(x, y), terrainOf(x + 1, y), terrainOf(x, y + 1)];
    expect([own?.sides?.["right"], own?.sides?.["bottom"]]).toEqual([
      right?.terrain,
      below?.terrain,
    ]);
    expect([right?.sides?.["left"], below?.sides?.["top"]]).toEqual([own?.terrain, own?.terrain]);
    seen.add(own?.terrain);
  }
  expect(seen).toEqual(new Set(["dirt", "grass"]));
});

test("a painted example, also turned and mirrored, gives squares of tiles that are turned with it", () => {
  // A road with a bend and lamps beside it. Ground, road and bend look the same in some ways, a lamp never does.
  const painted = readPattern({
    rows: [
      "3*1:0,0 1:1,0 1:2,0 4*1:0,0",
      "3*1:0,0 1:1,0 5*1:0,0",
      "3*1:0,0 1:1,0 1:2,0 4*1:0,0",
      "3*1:0,0 1:1,0 5*1:0,0",
      "3*1:0,0 1:3,0 5*1:1,0tx",
      "9*1:0,0",
      "9*1:0,0",
      "9*1:0,0",
    ],
  });
  const symmetric = { "1:0,0": "all", "1:1,0": "both", "1:3,0": "rising" } as const;
  // What each tile shows in 3x3 points, turned by the tile map.
  const pictures = ["000000000", "010010010", "110000000", "010011000"];
  const shown = (cell: number): string => {
    const { column, transform } = unpackCell(cell);
    const points = [...(pictures[column] as string)].map((p) => parseCell(`1:${p},0`));
    const seen = transformPattern({ width: 3, height: 3, cells: points }, transform);
    return Array.from(seen.cells, (point) => unpackCell(point).column).join("");
  };
  const blocks = (from: Pattern, width: number, height: number) => {
    const found = new Set<string>();
    for (let y = 0; y + height <= from.height; y++) {
      for (let x = 0; x + width <= from.width; x++) {
        const block = copyPattern(readerOf(from), MARCHING.grid, { x, y, width, height });
        found.add(Array.from(block.cells, shown).join());
      }
    }
    return found;
  };
  const inAllWays = Array.from({ length: 8 }, (_, t) => transformPattern(painted, t));
  const foreign = (made: Pattern, width: number, height: number) => {
    const known = new Set(inAllWays.flatMap((way) => [...blocks(way, width, height)]));
    return [...blocks(made, width, height)].filter((block) => !known.has(block));
  };
  const example = readerOf(painted);
  const area = { x: 0, y: 0, width: painted.width, height: painted.height };
  const options = { turn: true, mirror: true, symmetric };
  const learned = learnLayerPatterns(example, area, options);
  const result = orThrow(waveFunctionCollapse({ ...learned, seed: 3, width: 40, height: 30 }));
  const made = wfcCells(result);
  expect(foreign(made, 3, 3)).toEqual([]);
  // Roads go both ways in one map: the ground of the turned example is the ground of the painted one.
  const roads = [...made.cells].filter((cell) => unpackCell(cell).column === 1);
  expect(new Set(roads.map(shown)).size).toBe(2);

  // A part of a map that is already painted, with flips that the rules do not use.
  const whole = { x: 0, y: 0, width: 40, height: 30 };
  const flipped = {
    ...made,
    cells: made.cells.map((c) => (c === parseCell("1:0,0") ? parseCell("1:0,0x") : c)),
  };
  const current = layerGrid(readerOf(flipped), whole, learned, { symmetric });
  expect([...current.cells]).toEqual([...result.grid.cells]);
  const region = { x: 12, y: 9, width: 14, height: 12 };
  const again = orThrow(regenerateRegion({ ...learned, seed: 8, grid: current, region }));
  expect(foreign(wfcCells(again), 3, 3)).toEqual([]);
  made.cells[5 * 40 + 7] = parseCell("1:9,0");
  expect(() => layerGrid(readerOf(made), whole, learned, { symmetric })).toThrow(
    /"1:9,0", which is at \(7, 5\)/,
  );

  const pairs = learnLayerTiles(example, area, options);
  const simple = wfcCells(
    orThrow(waveFunctionCollapse({ ...pairs, seed: 5, width: 30, height: 20 })),
  );
  expect(foreign(simple, 2, 1)).toEqual([]);
  expect(foreign(simple, 1, 2)).toEqual([]);
});
