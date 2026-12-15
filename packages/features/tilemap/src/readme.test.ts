import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { EntityId } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { EditSession, parseData, projectCommands } from "@takten/commands";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { meshNavigation, Navigation, navigationPlugin } from "@takten/navigation";
import { headlessPlatform } from "@takten/platform/headless";
import { Platform } from "@takten/platform";
import { physics2dPlugin } from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { ComponentRegistry } from "@takten/scene";
import { transformPlugin } from "@takten/transform";
import { createStroke, outlinesOf, paintCommand, tilemapOf } from "@takten/tilemap/editing";
import { importLdtk, importTiled } from "@takten/tilemap/import";
import { Effect } from "effect";

import { tilemapKind, tilesetKind } from "./authoring";
import {
  applyRules,
  cellRandom,
  cellsIn,
  CHUNK_SIZE,
  copyPattern,
  createLayer,
  createTileSet,
  dualGridMaskTiles,
  EMPTY,
  feedNavigation,
  paintTerrain,
  packCell,
  parseCell,
  spawnDualGridTilemap,
  spawnTilemap,
  stampPattern,
  tileDataReader,
  tilemapNavigationPlugin,
  tilemapPhysics2dPlugin,
  Tilemaps,
  tilemapPlugin,
  withChanges,
  type TilemapGenerator,
  type TileSetDef,
} from "./index";

const MAP = "maps/cave.tilemap.json";
const SET = "maps/cave.tileset.json";
const cave = {
  grid: { shape: "square", width: 16, height: 16 },
  collision: { walls: { layer: "wall", mask: "player" } },
  data: { damage: 0 },
  terrains: { ground: { match: "corners", terrains: { grass: {} } } },
  sources: {
    1: {
      columns: 4,
      rows: 1,
      tiles: {
        "0,0": { collision: { walls: true } },
        "1,0": { data: { damage: 3 } },
        "2,0": { terrain: { set: "ground", terrain: "grass" } },
      },
    },
  },
} satisfies TileSetDef;
const texts: Record<string, string> = {
  [SET]: JSON.stringify(cave),
  [MAP]: JSON.stringify({
    layers: [{ name: "walls", tileset: SET, chunks: { "0,0": ["2*1:0,0 1:1,0"] } }],
  }),
};
const testPlatformLayer = headlessPlatform({
  readFile: async (path: string) =>
    path in texts
      ? new TextEncoder().encode(texts[path]!)
      : new Uint8Array(await Bun.file(path).arrayBuffer()),
});
const files = {
  fetchText: (path: string) => Effect.succeed(texts[path] as string),
};
const hit = { x: 20, y: 4 };

/** Every example of the README is in this file, so it is type-checked and runs. */
test("the README shows the code below", () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  // Comments, imports and the layout may differ.
  const plain = (code: string) =>
    code
      .replace(/^import .*$/gm, "")
      .replace(/(^|\s)\/\/.*$/gm, "")
      .replace(/\s+/g, "")
      .replace(/,(?=[)\]}])/g, "");
  const examples = [...read("../README.md").matchAll(/```ts\n(.*?)```/gs)].map((m) => m[1]!);
  expect(examples.length).toBeGreaterThan(0);
  const here = plain(read("./readme.test.ts"));
  for (const example of examples) {
    if (!here.includes(plain(example))) throw new Error(`not in readme.test.ts:\n${example}`);
  }
});

const names = { physics: ["wall", "player"] };

test("a game loads a map and breaks a wall", async () => {
  await runTest(
    Effect.gen(function* () {
      const names = { physics: ["wall", "player"] };
      const platform = yield* Platform;
      const app = yield* buildApp(
        createApp({ rollback: true })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(physics2dPlugin({ backend: box2dPhysics2d() }))
          .use(tilemapPlugin({ files: platform, names }))
          .use(tilemapPhysics2dPlugin),
      );

      const tilemaps = app.get(Tilemaps);
      const map = tilemaps.file("maps/cave.tilemap.json");
      yield* app.get(Assets).whenLoaded();
      const { layers } = spawnTilemap(app, { map });
      const walls = layers[0]!;

      const cell = tilemaps.layer(walls).worldToCell(hit.x, hit.y);
      tilemaps.setCell(walls, cell.x, cell.y, EMPTY);

      const dataOf = tileDataReader<typeof cave>();
      const tile = tilemaps.layer(walls).tileAt(2, 0);
      const damage = tile ? dataOf(tile, "damage") : 0;

      app.step();
      expect(tilemaps.layer(walls).get(1, 0)).toBe(EMPTY);
      expect(damage).toBe(3);
    }),
    testPlatformLayer,
  );
});

test("editing operations work on document layers", () => {
  const tileset = createTileSet(cave, SET, names);
  let layer = createLayer("walls", "maps/cave.tileset.json");
  const cells = cellsIn({ x: 0, y: 0, width: 8, height: 4 });
  const grass = { set: "ground", terrain: "grass", seed: 1 };
  layer = withChanges(layer, paintTerrain(layer, tileset, cells, grass));
  const pattern = copyPattern(layer, tileset.grid, { x: 0, y: 0, width: 2, height: 2 });
  layer = withChanges(layer, stampPattern(layer, tileset.grid, pattern, 12, 2));
  expect(layer.get(13, 3)).toBe(parseCell("1:2,0"));
});

test("paths lead around walls", async () => {
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(navigationPlugin({ backend: meshNavigation() }))
      .use(tilemapPlugin({ files, names }))
      .use(tilemapNavigationPlugin),
  );
  const map = app.get(Tilemaps).file(MAP);
  await runTest(app.get(Assets).whenLoaded());
  const [ground, walls] = [1, 2].map(() => spawnTilemap(app, { map }).layers[0]!) as [
    EntityId,
    EntityId,
  ];
  feedNavigation(app, [ground, walls]);
  const nav = app.get(Navigation);
  expect(nav.closestPoint(40, 8)).toEqual({ x: 40, y: 8 });
  expect(nav.closestPoint(24, 8)?.x).toBeCloseTo(32, 1);
});

test("a map without an end comes from a function", () => {
  const rock = parseCell("1:0,0");
  const builder = createApp({ rollback: true }).use(transformPlugin).use(assetsPlugin);

  const hills: TilemapGenerator<{ readonly top: number }> = {
    version: 1,
    options: (r) => ({ top: r.only("top").at("top").integer() }),
    create:
      ({ seed, options }) =>
      (_layer, cx, cy) =>
        Uint32Array.from({ length: CHUNK_SIZE * CHUNK_SIZE }, (_, i) => {
          const x = cx * CHUNK_SIZE + (i % CHUNK_SIZE);
          const y = cy * CHUNK_SIZE + Math.floor(i / CHUNK_SIZE);
          return y >= options.top + 3 * cellRandom(seed, x, 0) ? rock : EMPTY;
        }),
  };
  builder.use(tilemapPlugin({ generators: { hills } }));
  const app = buildTestApp(builder);
  const tilemaps = app.get(Tilemaps);
  const ground = tilemaps.defineTileSet({ ...cave, collision: { walls: {} } });

  const endless = tilemaps.define({
    generator: "hills",
    seed: 7,
    options: { top: 4 },
    layers: [{ name: "ground", tileset: ground }],
  });

  const layer = tilemaps.layer(spawnTilemap(app, { map: endless }).layers[0]!);
  expect([layer.get(20_000, 3), layer.get(20_000, 7)]).toEqual([EMPTY, rock]);
});

test("rules make a layer in a running game", () => {
  const app = buildTestApp(createApp().use(transformPlugin).use(assetsPlugin).use(tilemapPlugin()));
  const tilemaps = app.get(Tilemaps);
  const kinds: TileSetDef = {
    grid: cave.grid,
    data: { kind: 0 },
    sources: { 1: { columns: 4, rows: 1, tiles: { "0,0": { data: { kind: 1 } } } } },
  };

  const withRules: TileSetDef = {
    ...kinds,
    rules: {
      look: {
        value: "kind",
        rules: [
          { pattern: [". !1 .", ". 1 .", ". . ."], tiles: ["1:2,0", "1:3,0"], chance: 0.5 },
          { pattern: ["1"], tiles: ["1:1,0"] },
        ],
      },
    },
  };
  const tileset = tilemaps.defineTileSet(withRules);
  const chunks = { "0,0": ["", "", "3*. 1:0,0", "3*. 1:0,0"] };
  const map = tilemaps.define({
    layers: [
      { name: "painted", tileset, chunks },
      { name: "made", tileset },
    ],
  });
  const [below, made] = spawnTilemap(app, { map }).layers as [EntityId, EntityId];
  const painted = tilemaps.layer(below);

  const look = { tileset: createTileSet(withRules), rules: "look", from: painted, seed: 1 };
  tilemaps.apply(made, applyRules(tilemaps.layer(made), [{ x: 3, y: 2 }], look));

  expect(tilemaps.layer(made).get(3, 3)).toBe(parseCell("1:1,0"));
  expect(["1:1,0", "1:2,0", "1:3,0"].map(parseCell)).toContain(tilemaps.layer(made).get(3, 2));
});

test("a dual grid draws the tile laid out for each corner mask", () => {
  const app = buildTestApp(createApp().use(transformPlugin).use(assetsPlugin).use(tilemapPlugin()));
  const tileset = app
    .get(Tilemaps)
    .defineTileSet({ grid: cave.grid, sources: { 1: { columns: 4, rows: 4 } } });

  const grass = spawnDualGridTilemap(app, {
    tileset,
    width: 64,
    height: 64,
    maskTiles: dualGridMaskTiles({
      source: 1,
      columns: 4,
      layout: [1, 2, 4, 8, 3, 12, 5, 10, 6, 9, 7, 11, 13, 14, 15, 0],
    }),
  });
  grass.set(10, 4, 1);

  // Bottom-right corner of the drawn tile at (10, 4) is the filled cell: mask 1, the first tile of the block.
  expect(grass.visualAt(10, 4)).toBe(packCell({ source: 1, column: 0, row: 0 }));
  expect(grass.visualAt(11, 5)).toBe(packCell({ source: 1, column: 3, row: 0 }));
  // The logical layer holds the fully covered tile (mask 15) as its solid cell.
  expect(grass.get(10, 4)).toBe(packCell({ source: 1, column: 2, row: 3 }));
});

test("a stroke is a command, and the view shows it", async () => {
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(tilemapPlugin({ files, names })),
  );
  const tilemaps = app.get(Tilemaps);
  const walls = tilemaps.file(MAP);
  await runTest(app.get(Assets).whenLoaded());
  const tileset = tilemaps.tileset(SET)!;
  const entity = spawnTilemap(app, { map: walls }).layers[0]!;
  const registry = new ComponentRegistry();
  const session = new EditSession({
    registry,
    documents: new Map(),
    kinds: [tilesetKind, tilemapKind],
    commands: projectCommands({ registry, dataKinds: [tilesetKind, tilemapKind] }),
    data: new Map([
      [MAP, parseData(tilemapKind, texts[MAP]!, MAP)],
      [SET, parseData(tilesetKind, texts[SET]!, SET)],
    ]),
  });
  const file = MAP;
  const paint = { kind: "tiles", brush: parseCell("1:0,0") } as const;
  const [pressed, moved] = [
    { x: 4, y: 3 },
    { x: 6, y: 3 },
  ];

  const before = tilemapOf(session.data.get(file)!);
  const options = { layer: before.layers[0]!, tileset, shape: "pencil", paint } as const;

  const stroke = createStroke(options, pressed);
  stroke.to(moved);
  const command = paintCommand(file, "walls", stroke.changes);
  if (command) session.run(command.name, command.input, "user:a");

  tilemaps.replaceMap(file, tilemapOf(session.data.get(file)!));
  const lines = outlinesOf(tileset.grid, stroke.changes);

  expect(tilemaps.layer(entity).get(5, 3)).toBe(parseCell("1:0,0"));
  expect(lines).toHaveLength(1);
});

test("the importers take and give text", async () => {
  const cave = JSON.stringify({
    type: "map",
    orientation: "orthogonal",
    renderorder: "right-down",
    width: 1,
    height: 1,
    tilewidth: 16,
    tileheight: 16,
    infinite: false,
    tilesets: [{ firstgid: 1, source: "../tiles/rock.tsj" }],
    layers: [{ type: "tilelayer", name: "walls", width: 1, height: 1, data: [1] }],
  });
  const rock = JSON.stringify({
    type: "tileset",
    name: "rock",
    image: "rock.png",
    imagewidth: 16,
    imageheight: 16,
    tilewidth: 16,
    tileheight: 16,
    columns: 1,
    tilecount: 1,
  });
  const walls = {
    __identifier: "Collisions",
    iid: "a",
    __type: "IntGrid",
    __cWid: 2,
    __cHei: 1,
    __gridSize: 16,
    __opacity: 1,
    __pxTotalOffsetX: 0,
    __pxTotalOffsetY: 0,
    layerDefUid: 1,
    visible: true,
    intGridCsv: [1, 2],
  };
  const level = { identifier: "Start", worldX: 0, worldY: 0, pxWid: 32, pxHei: 16 };
  const project = JSON.stringify({
    defs: { tilesets: [], layers: [{ uid: 1, identifier: "Collisions" }] },
    levels: [{ ...level, fieldInstances: [], layerInstances: [walls] }],
  });

  const previous = {};

  const { documents, maps, issues, lost } = await importTiled({
    files: { "maps/cave.tmj": cave, "tiles/rock.tsj": rock },
    tileset: "maps/cave.tileset.json",
    texture: (path) => path.replace(/\.png$/, ".webp"), // optional: what the game calls an image
    previous, // optional: the documents as they are on disk, by path
  });
  const world = importLdtk({
    project: "world.ldtk",
    files: { "world.ldtk": project },
    tileset: "world.tileset.json",
    solid: { Collisions: [1, 2] },
  });

  expect([maps.length, issues, lost]).toEqual([1, [], []]);
  expect(Object.keys(documents)).toContain("maps/cave.tilemap.json");
  expect(world.maps).toHaveLength(1);
});
