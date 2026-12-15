import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { EditSession, parseData, projectCommands, type DataRoot } from "@takten/commands";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Deferred, Effect, Fiber } from "effect";
import {
  AREA_BLOCKED,
  AREA_GROUND,
  gridNavigation,
  NavigationGrid,
  navigationPlugin,
} from "@takten/navigation";
import { physics2dPlugin, Physics2D } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { ComponentRegistry } from "@takten/scene";
import { transformPlugin } from "@takten/transform";

import { applyMapRules, tilemapKind, tilesetKind } from "../authoring";
import {
  createTileSet,
  EMPTY,
  feedNavigation,
  parseCell,
  parseTilemap,
  spawnTilemap,
  tilemapNavigationPlugin,
  tilemapPhysics2dPlugin,
  Tilemaps,
  tilemapPlugin,
  withChanges,
  type CellPosition,
  type TilemapDef,
  type TileSetDef,
} from "../index";
import { createStroke, paintCommand, tilemapOf, type StrokePaint, type StrokeShape } from "./index";

const MAP = "maps/cave.tilemap.json";
const SET = "maps/cave.tileset.json";
const ROCK = parseCell("1:0,0");
const BRICK = parseCell("1:1,0");
const me = "user:a";

const sides = (...names: string[]) => ({
  terrain: {
    set: "paths",
    terrain: "road",
    sides: Object.fromEntries(names.map((name) => [name, "road"])),
  },
});
const tiles: TileSetDef = {
  grid: { shape: "square", width: 16, height: 16 },
  collision: { walls: { layer: "wall", mask: "enemy player" } },
  terrains: { paths: { match: "sides", terrains: { road: {} } } },
  sources: {
    1: {
      columns: 4,
      rows: 4,
      tiles: {
        "0,0": { collision: { walls: true } },
        "0,1": sides("left", "right"),
        "1,1": sides("top", "bottom"),
        "2,1": sides("left"),
        "3,1": sides("top"),
        "0,2": sides("right", "bottom"),
        "1,2": sides("left", "bottom"),
        "2,2": sides("top", "left"),
        "3,2": sides("top", "right"),
        "0,3": sides("right"),
        "1,3": sides("bottom"),
      },
    },
  },
};
/** Two chunks: one to paint in, one to leave alone. */
const cave = {
  layers: [
    { name: "floor", tileset: SET },
    { name: "walls", tileset: SET, chunks: { "0,0": ["4*1:0,0"], "5,5": ["1:0,0"] } },
  ],
};

function open() {
  const names = { physics: ["wall", "player", "enemy", "foe"] };
  const registry = new ComponentRegistry({ names });
  const data = new Map<string, DataRoot>([
    [MAP, parseData(tilemapKind, JSON.stringify(cave), MAP)],
    [SET, parseData(tilesetKind, JSON.stringify(tiles), SET)],
  ]);
  const session = new EditSession({
    registry,
    documents: new Map(),
    kinds: [tilesetKind, tilemapKind],
    commands: projectCommands({
      registry,
      dataKinds: [tilesetKind, tilemapKind],
      commands: [applyMapRules],
    }),
    data,
  });
  return { session, names, mapNow: () => tilemapOf(session.data.get(MAP)!, MAP) };
}

function draw(shape: StrokeShape, paint: StrokePaint, [start, ...rest]: [number, number][]) {
  const layer = open().mapNow().layers[1]!;
  const at = ([x, y]: [number, number]): CellPosition => ({ x, y });
  const stroke = createStroke(
    { layer, tileset: createTileSet(tiles, SET, open().names), shape, paint },
    at(start!),
  );
  for (const cell of rest) stroke.to(at(cell));
  return { stroke, after: withChanges(layer, stroke.changes) };
}

test("a drag is one undo step that changes only its chunk, and saves as the map format", () => {
  const { session, mapNow } = open();
  const before = session.data.get(MAP)!;
  const layer = mapNow().layers[1]!;
  const tileset = createTileSet(tiles, SET, open().names);
  const paint = { kind: "tiles", brush: BRICK } as const;
  const stroke = createStroke({ layer, tileset, shape: "pencil", paint }, { x: 1, y: 0 });
  const drag = session.begin(me, "paint");
  const start = drag.mark();
  for (const x of [3, 6]) {
    stroke.to({ x, y: 0 });
    drag.bailTo(start);
    const { name, input } = paintCommand(MAP, "walls", stroke.changes)!;
    drag.run(name, input);
  }
  drag.commit();

  const after = session.data.get(MAP)!;
  expect(tilemapKind.serialize(after)).toContain(`"1:0,0 6*1:1,0"`);
  expect(parseTilemap(tilemapKind.serialize(after), MAP).layers[1]?.get(6, 0)).toBe(BRICK);
  const chunkOf = (data: DataRoot, key: string) =>
    (data as unknown as typeof cave).layers[1]?.chunks?.[key as "5,5"];
  expect(chunkOf(after, "5,5")).toBe(chunkOf(before, "5,5")!);
  expect(session.history).toHaveLength(1);
  session.undo(me);
  expect(session.data.get(MAP)).toEqual(before);
});

test("erasing the end of a row and the last tile of a chunk works", () => {
  const { session, mapNow } = open();
  const tileset = createTileSet(tiles, SET, open().names);
  const layer = mapNow().layers[1]!;
  const paint = { kind: "tiles", brush: EMPTY } as const;
  const stroke = createStroke({ layer, tileset, shape: "rectangle", paint }, { x: 160, y: 160 });
  stroke.to({ x: 0, y: 0 });
  const { name, input } = paintCommand(MAP, "walls", stroke.changes)!;
  session.run(name, input, me);
  expect(mapNow().layers[1]?.chunks.size).toBe(0);
  expect(tilemapKind.serialize(session.data.get(MAP)!)).not.toContain("chunks");
});

test("a tile the set does not have and a broken file are refused with their place", () => {
  const { session } = open();
  const run = (tiles: string) =>
    session.run("tilemap.paint", { file: MAP, layer: "walls", rows: [{ x: 0, y: 0, tiles }] }, me);
  expect(() => run("1:9,0")).toThrow(/no tile 1:9,0/);
  expect(() => run("2*")).toThrow(/tilemap.paint/);
  const path = ["layers", "1", "chunks", "0,0", "0"];
  expect(() => session.run("data.set", { file: MAP, path, value: "33*1:0,0" }, me)).toThrow(
    expect.objectContaining({
      issues: [expect.objectContaining({ file: MAP, path: "/layers/1/chunks/0,0/0" })],
    }),
  );
});

test("a layer is made from a painted one as one undo step", () => {
  const withRules: TileSetDef = {
    ...tiles,
    data: { kind: 0 },
    rules: { look: { value: "kind", rules: [{ pattern: ["7"], tiles: ["1:1,0"] }] } },
    sources: { 1: { columns: 4, rows: 4, tiles: { "0,0": { data: { kind: 7 } } } } },
  };
  const registry = new ComponentRegistry({ names: {} });
  const session = new EditSession({
    registry,
    documents: new Map(),
    data: new Map<string, DataRoot>([
      [MAP, parseData(tilemapKind, JSON.stringify(cave), MAP)],
      [SET, parseData(tilesetKind, JSON.stringify(withRules), SET)],
    ]),
    kinds: [tilemapKind, tilesetKind],
    commands: projectCommands({
      registry,
      dataKinds: [tilemapKind, tilesetKind],
      commands: [applyMapRules],
    }),
  });
  const before = session.data.get(MAP)!;
  const run = (rules: string) =>
    session.run("tilemap.applyRules", { file: MAP, layer: "floor", from: "walls", rules }, me);
  expect(() => run("looks")).toThrow(/no rules "looks"; it has look/);
  run("look");
  const floor = tilemapOf(session.data.get(MAP)!, MAP).layers[0]!;
  expect([0, 3, 4, 160].map((x) => floor.get(x, x === 160 ? 160 : 0))).toEqual([
    BRICK,
    BRICK,
    EMPTY,
    BRICK,
  ]);
  session.undo(me);
  expect(session.data.get(MAP)).toEqual(before);
});

test("names.rename reaches the masks of tile sets", () => {
  const { session } = open();
  session.run("names.rename", { names: "physics", from: "enemy", to: "foe" }, me);
  expect(session.data.get(SET)).toMatchObject({
    collision: { walls: { layer: "wall", mask: "foe player" } },
  });
});

test("asset.rename reaches the tile sets of maps and the images of tile sets", () => {
  const generated = {
    generator: "caves",
    seed: 1,
    options: {},
    layers: [{ name: "a", tileset: SET }],
  };
  const set = {
    grid: { shape: "square", width: 16, height: 16 },
    sources: {
      2: { columns: 1, rows: 1 },
      7: { texture: "art/rock.png", normal: "art/rock-normal.png", columns: 1, rows: 1 },
    },
  };
  const files = ["far.tilemap.json", MAP, SET, "art/rock.png", "art/rock-normal.png"];
  const registry = new ComponentRegistry({ names: {} });
  const session = new EditSession({
    registry,
    documents: new Map(),
    data: new Map<string, DataRoot>([
      ["far.tilemap.json", parseData(tilemapKind, JSON.stringify(generated), "far.tilemap.json")],
      [MAP, parseData(tilemapKind, JSON.stringify(cave), MAP)],
      [SET, parseData(tilesetKind, JSON.stringify(set), SET)],
    ]),
    kinds: [tilemapKind, tilesetKind],
    commands: projectCommands({
      registry,
      dataKinds: [tilemapKind, tilesetKind],
      commands: [applyMapRules],
    }),
    assetsDir: "",
    disk: {
      list: () => files,
      unsaved: () => new Set(),
      saved: () => ({ documents: new Map(), data: new Map() }),
      version: () => null,
      isOther: () => false,
      rename: () => {},
      mkdir: () => {},
      removeEmptyFolder: () => {},
    },
  });
  session.run("asset.rename", { from: SET, to: "sets/new.tileset.json" }, me);
  session.run("asset.rename", { from: "art/rock.png", to: "art/stone.png" }, me);
  session.run("asset.rename", { from: "art/rock-normal.png", to: "art/stone-normal.png" }, me);
  for (const map of ["far.tilemap.json", MAP]) {
    const { layers } = session.data.get(map) as unknown as TilemapDef;
    expect(new Set(layers.map((l) => l.tileset))).toEqual(new Set(["sets/new.tileset.json"]));
  }
  expect(session.data.get("sets/new.tileset.json")).toMatchObject({
    sources: { 7: { texture: "art/stone.png", normal: "art/stone-normal.png" } },
  });
});

test("a stroke does not depend on how fast the pointer moved", () => {
  const paint = { kind: "tiles", brush: BRICK } as const;
  const fast = draw("pencil", paint, [
    [0, 2],
    [5, 2],
  ]);
  const slow = draw("pencil", paint, [
    [0, 2],
    [1, 2],
    [2, 2],
    [3, 2],
    [4, 2],
    [5, 2],
  ]);
  expect(fast.stroke.changes).toEqual(slow.stroke.changes);
  expect(fast.stroke.changes).toHaveLength(6);
});

test("a stamp on top of another puts back the tiles that were there", () => {
  const pattern = { width: 2, height: 1, cells: [ROCK, BRICK] };
  // The first stamp paints a brick over the rock at 1, the second a rock again.
  const { stroke, after } = draw("pencil", { kind: "pattern", pattern }, [
    [0, 0],
    [1, 0],
  ]);
  expect([0, 1, 2, 3].map((x) => after.get(x, 0))).toEqual([ROCK, ROCK, BRICK, ROCK]);
  expect(stroke.changes.map((c) => c.x)).toEqual([2]);
});

test("a road drawn diagonally goes from side to side without a gap", () => {
  const paint = { kind: "terrainPath", set: "paths", terrain: "road", seed: 1 } as const;
  const { stroke, after } = draw("pencil", paint, [
    [0, 4],
    [2, 6],
  ]);
  expect(stroke.changes).toHaveLength(5);
  const tileset = createTileSet(tiles, SET, open().names);
  let connections = 0;
  for (const { x, y } of stroke.changes) {
    const own = tileset.tile(after.get(x, y)).terrain?.sides ?? {};
    const right = after.get(x + 1, y);
    const below = after.get(x, y + 1);
    if (own.right) connections++;
    if (own.bottom) connections++;
    expect(!!own.right).toBe(right !== EMPTY && !!tileset.tile(right).terrain?.sides?.left);
    expect(!!own.bottom).toBe(below !== EMPTY && !!tileset.tile(below).terrain?.sides?.top);
  }
  expect(connections).toBe(4);
});

test("a running game shows an edited map at once, and only the changed chunk is another version", () => {
  const { session, names, mapNow } = open();
  const texts: Record<string, string> = {
    [MAP]: JSON.stringify(cave),
    [SET]: JSON.stringify(tiles),
  };
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dForTests() }))
      .use(tilemapPlugin({ names, files: { fetchText: (path) => Effect.succeed(texts[path]!) } }))
      .use(tilemapPhysics2dPlugin),
  );
  const tilemaps = app.get(Tilemaps);
  tilemaps.replaceTileSet(SET, session.data.get(SET) as unknown as TileSetDef);
  tilemaps.replaceMap(MAP, mapNow());
  const walls = spawnTilemap(app, { map: tilemaps.file(MAP) }).layers[1]!;
  const solidAt = (x: number, y: number) =>
    app.get(Physics2D).raycast(x * 16 + 8, y * 16 - 4, x * 16 + 8, y * 16 + 4) !== null;
  app.step();
  expect([solidAt(0, 0), solidAt(160, 160)]).toEqual([true, true]);
  const versions = () => {
    const layer = tilemaps.layer(walls);
    return [layer.chunk(0, 0)?.version, layer.chunk(5, 5)?.version];
  };
  const [near, far] = versions();

  session.run(
    "tilemap.paint",
    {
      file: MAP,
      layer: "walls",
      rows: [
        { x: 0, y: 0, tiles: "." },
        { x: 8, y: 0, tiles: "1:0,0" },
      ],
    },
    me,
  );
  tilemaps.replaceMap(MAP, mapNow());
  expect(tilemaps.layer(walls).get(0, 0)).toBe(EMPTY);
  expect(versions()[0]).not.toBe(near);
  expect(versions()[1]).toBe(far);
  app.step();
  expect([solidAt(0, 0), solidAt(8, 0), solidAt(160, 160)]).toEqual([false, true, true]);

  // Another property of the layer, and a chunk less.
  session.run("data.set", { file: MAP, path: ["layers", "1", "offset"], value: [0, 32] }, me);
  session.run("data.set", { file: MAP, path: ["layers", "1", "chunks", "5,5"] }, me);
  tilemaps.replaceMap(MAP, mapNow());
  app.step();
  expect([solidAt(8, 0), solidAt(8, 2), solidAt(160, 162)]).toEqual([false, true, false]);

  // A tile set that has no colliders any more.
  tilemaps.replaceTileSet(SET, { grid: tiles.grid, sources: { 1: { columns: 4, rows: 4 } } });
  app.step();
  expect(solidAt(8, 2)).toBe(false);
});

test("removeMap clears loaded tilemaps, physics colliders, and last NavigationGrid coverage while preserving ECS Overrides across replaceMap restore", () => {
  const names = { physics: ["wall", "player", "enemy"] };
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dForTests() }))
      .use(
        navigationPlugin({
          backend: gridNavigation({ cols: 1, rows: 1, cellSize: 16, maxCells: 1024 }),
        }),
      )
      .use(tilemapPlugin({ names }))
      .use(tilemapPhysics2dPlugin)
      .use(tilemapNavigationPlugin),
  );
  const tilemaps = app.get(Tilemaps);
  const mapHandle = tilemaps.file(MAP);
  const walkableCave = {
    layers: [{ name: "floor", tileset: SET, chunks: { "0,0": ["4*1:1,0"] } }, cave.layers[1]!],
  };
  tilemaps.replaceTileSet(SET, tiles);
  tilemaps.replaceMap(MAP, parseTilemap(JSON.stringify(walkableCave), MAP));

  const [floor, walls] = spawnTilemap(app, { map: mapHandle }).layers as [
    ReturnType<typeof spawnTilemap>["layers"][number],
    ReturnType<typeof spawnTilemap>["layers"][number],
  ];
  feedNavigation(app, [floor]);
  const solidAt = (x: number, y: number) =>
    app.get(Physics2D).raycast(x * 16 + 8, y * 16 - 4, x * 16 + 8, y * 16 + 4) !== null;
  const navAreaAt = (col: number, row: number) => app.get(NavigationGrid).grid.areaAt(col, row);

  app.step();
  expect(tilemaps.map(mapHandle)?.layers).toHaveLength(2);
  expect(tilemaps.tryLayer(walls)?.get(0, 0)).toBe(ROCK);
  expect(solidAt(0, 0)).toBe(true);
  expect(solidAt(3, 0)).toBe(true);
  expect(navAreaAt(0, 0)).toBe(AREA_GROUND);

  // Dig out cell (0, 0) on `walls` (creating 1 ECS override) before temporarily removing the map file.
  tilemaps.setCell(walls, 0, 0, EMPTY);
  expect(tilemaps.editCount).toBe(1);
  expect(tilemaps.layer(walls).get(0, 0)).toBe(EMPTY);
  app.step();
  expect(solidAt(0, 0)).toBe(false);
  expect(solidAt(3, 0)).toBe(true);

  // Removing the map makes `map()` & `tryLayer()` return undefined without throwing `0 layers`,
  // clears physics ground colliders immediately, clears NavigationGrid back to AREA_BLOCKED when
  // the last navigation source disappears, and preserves ECS Overrides (`editCount === 1`).
  tilemaps.removeMap(MAP);
  expect(tilemaps.isRemoved(mapHandle)).toBe(true);
  expect(tilemaps.map(mapHandle)).toBeUndefined();
  expect(tilemaps.tryLayer(walls)).toBeUndefined();
  expect(() => tilemaps.layer(walls)).toThrow(/was removed/);
  expect(tilemaps.editCount).toBe(1);
  expect(solidAt(3, 0)).toBe(false);
  app.step();
  expect(tilemaps.tryLayer(walls)).toBeUndefined();
  expect(solidAt(3, 0)).toBe(false);
  expect(navAreaAt(0, 0)).toBe(AREA_BLOCKED);

  // Restoring the map via `replaceMap` re-enables reads, restores NavigationGrid coverage,
  // and reapplies the preserved ECS override (`editCount === 1`, cell (0, 0) remains EMPTY).
  tilemaps.replaceMap(MAP, parseTilemap(JSON.stringify(walkableCave), MAP));
  expect(tilemaps.isRemoved(mapHandle)).toBe(false);
  expect(tilemaps.map(mapHandle)?.layers).toHaveLength(2);
  expect(tilemaps.editCount).toBe(1);
  expect(tilemaps.tryLayer(walls)?.get(0, 0)).toBe(EMPTY);
  expect(tilemaps.tryLayer(walls)?.get(3, 0)).toBe(ROCK);
  app.step();
  expect(solidAt(0, 0)).toBe(false);
  expect(solidAt(3, 0)).toBe(true);
  expect(navAreaAt(0, 0)).toBe(AREA_GROUND);
});

test("files that were never saved can be shown, and count as loaded", async () => {
  const fetchText = (path: string): Effect.Effect<string, Error> =>
    Effect.fail(new Error(`${path} is not on disk`));
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(
        tilemapPlugin({ names: { physics: ["wall", "player", "enemy"] }, files: { fetchText } }),
      ),
  );
  const tilemaps = app.get(Tilemaps);
  tilemaps.replaceTileSet(SET, tiles);
  tilemaps.replaceMap(MAP, parseTilemap(JSON.stringify(cave), MAP));
  await runTest(app.get(Assets).whenLoaded());
  const walls = spawnTilemap(app, { map: tilemaps.file(MAP) }).layers[1]!;
  expect(tilemaps.layer(walls).get(3, 0)).toBe(ROCK);
});

test("a map that was replaced has loaded once the images of its new tile set have", async () => {
  const texts: Record<string, string> = {
    [MAP]: JSON.stringify(cave),
    [SET]: JSON.stringify(tiles),
    "new.tileset.json": JSON.stringify({
      grid: tiles.grid,
      sources: { 1: { texture: "new.png", columns: 1, rows: 1 } },
    }),
  };
  await runTest(
    Effect.gen(function* () {
      const image = yield* Deferred.make<string>();
      const app = buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use({ name: "render", build() {} })
          .use(
            tilemapPlugin({
              names: { physics: ["wall", "player", "enemy"] },
              files: { fetchText: (path) => Effect.succeed(texts[path]!) },
            }),
          ),
      );
      const assets = app.get(Assets);
      assets.setLoader("texture", { load: () => Deferred.await(image), unload() {} });
      const tilemaps = app.get(Tilemaps);
      const map = tilemaps.file(MAP);
      yield* assets.whenLoaded([map]);

      const layers = [{ name: "floor", tileset: "new.tileset.json" }];
      tilemaps.replaceMap(MAP, parseTilemap(JSON.stringify({ layers }), MAP));
      let loaded = false;
      const done = yield* assets.whenLoaded([map]).pipe(
        Effect.tap(() => Effect.sync(() => void (loaded = true))),
        Effect.forkScoped,
      );
      for (let i = 0; i < 6; i++) yield* Effect.yieldNow;
      expect(loaded).toBe(false);
      yield* Deferred.succeed(image, "pixels");
      yield* Fiber.join(done);
      expect(tilemaps.map(map)?.layers.map((l) => l.name)).toEqual(["floor"]);
    }),
  );
});

test("painting is refused for tiles that the tile set does not have", () => {
  // Files are named from the project, tile sets from its assets folder.
  const file = `assets/${MAP}`;
  const registry = new ComponentRegistry({ names: { physics: ["wall", "player", "enemy"] } });
  const session = new EditSession({
    registry,
    documents: new Map(),
    data: new Map<string, DataRoot>([
      [file, parseData(tilemapKind, JSON.stringify(cave), file)],
      [`assets/${SET}`, parseData(tilesetKind, JSON.stringify(tiles), SET)],
    ]),
    kinds: [tilemapKind, tilesetKind],
    commands: projectCommands({
      registry,
      dataKinds: [tilemapKind, tilesetKind],
      commands: [applyMapRules],
    }),
  });
  const paint = (tile: string) =>
    session.run("tilemap.paint", { file, layer: "floor", rows: [{ x: 0, y: 0, tiles: tile }] }, me);
  expect(() => paint("1:9,0")).toThrow("has no tile 1:9,0");
  paint("1:1,0");
});
