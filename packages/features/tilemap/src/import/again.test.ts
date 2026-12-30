import { expect, test } from "bun:test";

import { formatCell, parseTilemap, parseTileSet, type TileSetDef } from "../index";
import { importLdtk, importTiled, type ImportResult } from "./index";

const SET = "maps/all.tileset.json";
const MAP = "maps/cave.tilemap.json";

interface Atlas {
  readonly name: string;
  /** The name by default. */
  readonly image?: string;
  readonly rows: number;
  /** Properties of tiles as Tiled writes them. */
  readonly tiles?: readonly object[];
}

const tiled = (
  atlases: readonly Atlas[],
  data: readonly number[],
  previous?: ImportResult["documents"],
  layer = "ground",
) =>
  importTiled({
    tileset: SET,
    texture: (path) => path.replace(/^maps\/(.*)\.png$/, "art/$1.webp"),
    ...(previous && { previous }),
    files: {
      "maps/cave.tmj": JSON.stringify({
        type: "map",
        orientation: "orthogonal",
        width: data.length,
        height: 1,
        tilewidth: 16,
        tileheight: 16,
        tilesets: atlases.map(({ name, image = name, rows, tiles = [] }, i) => ({
          firstgid: 1 + i * 100,
          name,
          image: `${image}.png`,
          tilewidth: 16,
          tileheight: 16,
          columns: 2,
          tilecount: 2 * rows,
          tiles,
        })),
        layers: [{ type: "tilelayer", name: layer, width: data.length, height: 1, data }],
      }),
    },
  });

const ldtk = (solid: readonly number[], previous?: ImportResult["documents"], opacities = [1]) =>
  importLdtk({
    project: "world.ldtk",
    tileset: SET,
    solid: { Walls: solid },
    ...(previous && { previous }),
    files: {
      "world.ldtk": JSON.stringify({
        defs: {
          tilesets: [
            {
              uid: 1,
              identifier: "Icons",
              relPath: null,
              tileGridSize: 8,
              __cWid: 4,
              __cHei: 4,
              padding: 0,
              spacing: 0,
            },
          ],
          layers: [{ uid: 11, identifier: "Walls", intGridValues: [{ value: 1 }, { value: 2 }] }],
        },
        levels: [
          {
            identifier: "Start",
            worldX: 0,
            worldY: 0,
            pxWid: 16,
            pxHei: 8,
            fieldInstances: [],
            layerInstances: [
              {
                __identifier: "Walls",
                iid: "w",
                __type: "IntGrid",
                __cWid: 2,
                __cHei: 1,
                __gridSize: 8,
                __opacity: 1,
                __pxTotalOffsetX: 0,
                __pxTotalOffsetY: 0,
                __tilesetDefUid: 1,
                layerDefUid: 11,
                visible: true,
                intGridCsv: [1, 2],
                autoLayerTiles: opacities.map((a, i) => ({
                  px: [i * 8, 0],
                  src: [0, 0],
                  f: 0,
                  t: 5,
                  a,
                })),
              },
            ],
          },
        ],
      }),
    },
  });

const setOf = ({ documents }: ImportResult) => parseTileSet(documents[SET] as string, SET);

/** The documents after somebody changed the tile set in the editor. */
const edited = (
  result: ImportResult,
  change: (set: TileSetDef) => object,
): Record<string, string> => ({
  ...result.documents,
  [SET]: JSON.stringify({ ...setOf(result), ...change(setOf(result)) }),
});

const wall = { id: 1, objectgroup: { objects: [{ id: 1, x: 0, y: 0, width: 16, height: 8 }] } };

test("importing again keeps what was set in the editor and takes the rest from Tiled", async () => {
  const first = await tiled([{ name: "rock", rows: 2, tiles: [wall] }], [1, 2]);
  expect(setOf(first).sources["1"]?.texture).toBe("art/rock.webp");
  const before = edited(first, ({ sources }) => ({
    collision: { solid: { friction: 0.5 } },
    areas: { mud: { area: 2, cost: 3 } },
    patterns: { pair: { rows: ["1:0,0 1:1,0"] } },
    sources: {
      1: {
        ...sources["1"],
        tiles: {
          ...sources["1"]?.tiles,
          "0,0": { area: "mud", alternatives: { 1: { tint: "#ff0000" } } },
        },
      },
    },
  }));
  before[MAP] = (before[MAP] as string).replace(
    '"name": "ground"',
    '"name": "ground", "zIndex": 4',
  );

  // The collider was deleted in Tiled, and an atlas now comes before the one that was there.
  const second = await tiled(
    [
      { name: "grass", rows: 1 },
      { name: "rock", rows: 2 },
    ],
    [1, 101],
    before,
  );
  expect(second.lost).toEqual([]);
  expect(setOf(second)).toMatchObject({
    collision: { solid: { friction: 0.5 } },
    areas: { mud: { area: 2, cost: 3 } },
    patterns: { pair: { rows: ["1:0,0 1:1,0"] } },
    sources: { 1: { name: "rock" }, 2: { name: "grass" } },
  });
  expect(setOf(second).sources["1"]?.tiles).toEqual({
    "0,0": { area: "mud", alternatives: { 1: { tint: "#ff0000" } } },
  });
  const [ground] = parseTilemap(second.documents[MAP] as string, MAP).layers;
  expect(ground?.zIndex).toBe(4);
  expect([0, 1].map((x) => formatCell(ground?.get(x, 0) ?? 0))).toEqual(["2:0,0", "1:0,0"]);

  const third = await tiled(
    [
      { name: "grass", rows: 1 },
      { name: "rock", rows: 2 },
    ],
    [1, 101],
    second.documents,
  );
  expect(third.documents).toEqual(second.documents);
});

test("the number of a source that is gone is never given to another one", async () => {
  const numbers = (result: ImportResult) =>
    Object.entries(setOf(result).sources).map(([id, { name }]) => `${id} ${name}`);
  const rock = { name: "rock", rows: 1 };
  const use = (atlases: readonly Atlas[], previous?: ImportResult) =>
    tiled(
      atlases,
      atlases.map((_, i) => 1 + i * 100),
      previous?.documents,
    );
  const both = await use([rock, { name: "grass", rows: 1 }]);
  expect(numbers(both)).toEqual(["1 rock", "2 grass"]);
  // Imports in between do not forget it.
  const less = await use([rock], await use([rock], both));
  const other = await use([rock, { name: "snow", rows: 1 }], less);
  expect(numbers(other)).toEqual(["1 rock", "3 snow"]);
});

test("edits without a place any more are reported", async () => {
  const first = await tiled(
    [
      { name: "rock", rows: 2 },
      { name: "grass", rows: 1 },
    ],
    [1, 101],
  );
  const before = edited(first, ({ sources }) => ({
    patterns: { low: { rows: ["1:0,1"] }, high: { rows: ["1:0,0"] } },
    sources: {
      1: { ...sources["1"], tiles: { "0,0": { zIndex: 1 }, "1,1": { zIndex: 2 } } },
      2: { ...sources["2"], tiles: { "0,0": { zIndex: 3 } } },
    },
  }));
  before[MAP] = (before[MAP] as string).replace(
    '"name": "ground"',
    '"name": "ground", "zIndex": 4',
  );

  const second = await tiled([{ name: "rock", rows: 1 }], [1], before, "floor");
  expect(second.lost.map((l) => l.where).sort()).toEqual([
    `${MAP} layer "ground"`,
    'patterns "low"',
    'source "grass" tile 0,0',
    'source "rock" tile 1,1',
  ]);
  expect(setOf(second).sources["1"]?.tiles).toEqual({ "0,0": { zIndex: 1 } });
  expect(Object.keys(setOf(second).patterns ?? {})).toEqual(["high"]);
});

test("LDtk opacity alternatives retain their meaning when the tile order or palette changes", () => {
  const first = ldtk([], undefined, [0.3, 0.7]);
  const alternatives = (result: ImportResult) =>
    setOf(result).sources[2]!.tiles!["1,1"]!.alternatives!;
  expect(alternatives(first)[1]?.tint).toBe("#ffffff4d");
  const reordered = ldtk([], first.documents, [0.7, 0.3]);
  expect(alternatives(reordered)).toEqual(alternatives(first));
  const revised = ldtk([], reordered.documents, [0.1, 0.3]);
  expect(alternatives(revised)[1]?.tint).toBe("#ffffff4d");
  expect(alternatives(revised)[2]?.tint).not.toBe("#ffffff1a");
});

test("LDtk: colliders and the texture of a built-in atlas are the editor's, solid values the import's", () => {
  const first = ldtk([2]);
  expect(first.issues).toHaveLength(1);
  const before = edited(first, ({ sources }) => ({
    collision: { solid: {}, water: { sensor: true } },
    sources: {
      1: {
        ...sources["1"],
        tiles: {
          ...sources["1"]?.tiles,
          "1,0": { ...sources["1"]?.tiles?.["1,0"], collision: { water: true } },
        },
      },
      2: {
        ...sources["2"],
        texture: "icons.webp",
        normal: "icons-normal.webp",
        tiles: { ...sources["2"]?.tiles, "1,1": { collision: { solid: true } } },
      },
    },
  }));

  // Value 1 is solid now, and 2 is not.
  const second = ldtk([1], before);
  expect([second.lost, second.issues]).toEqual([[], []]);
  const { sources } = setOf(second);
  expect(sources["1"]?.tiles?.["1,0"]?.collision).toEqual({ solid: true, water: true });
  expect(sources["1"]?.tiles?.["2,0"]?.collision).toBeUndefined();
  expect(sources["2"]).toMatchObject({ texture: "icons.webp", normal: "icons-normal.webp" });
  expect(sources["2"]?.tiles?.["1,1"]?.collision).toEqual({ solid: true });
  expect(ldtk([1], second.documents).documents).toEqual(second.documents);
});

test("edits stay with their atlas when another one has the same name", async () => {
  const [a, b] = [
    { name: "rock", image: "a", rows: 1 },
    { name: "rock", image: "b", rows: 1 },
  ];
  const before = edited(await tiled([a, b], [1, 101]), ({ sources }) => ({
    sources: { ...sources, 1: { ...sources["1"], tiles: { "0,0": { zIndex: 1 } } } },
  }));

  const swapped = await tiled([b, a], [1, 101], before);
  expect(swapped.lost).toEqual([]);
  expect(setOf(swapped).sources).toEqual(parseTileSet(before[SET] as string, SET).sources);

  // Nobody can say which of the two is the old one with a new image.
  const replaced = await tiled(
    [
      { ...b, image: "c" },
      { ...b, image: "d" },
    ],
    [1, 101],
    before,
  );
  expect(replaced.lost.length).toBeGreaterThan(0);
  const alone = await tiled([a], [1]);
  expect((await tiled([b, a], [1, 101], alone.documents)).lost).toEqual([]);
  const tinted = edited(alone, ({ sources }) => ({
    sources: { 1: { ...sources["1"], tiles: { "0,0": { zIndex: 1 } } } },
  }));
  const added = await tiled([b, a], [1, 101], tinted);
  expect(added.lost.map((l) => l.where)).toEqual(['source "rock"']);

  const twins = await tiled([a, a], [1, 101]);
  expect((await tiled([a, a], [1, 101], twins.documents)).lost).toEqual([]);
  const oneEdited = edited(twins, ({ sources }) => ({
    sources: { ...sources, 1: { ...sources["1"], tiles: { "0,0": { zIndex: 1 } } } },
  }));
  expect((await tiled([a, a], [1, 101], oneEdited)).lost.map((l) => l.where)).toEqual([
    'source "rock"',
  ]);
});

/** Tiled maps of one tile each, by name, with the size of their cells and the names of their layers. */
const maps = (
  all: Readonly<Record<string, { readonly size: number; readonly layers?: readonly string[] }>>,
  previous?: ImportResult["documents"],
) =>
  importTiled({
    tileset: SET,
    ...(previous && { previous }),
    files: Object.fromEntries(
      Object.entries(all).map(([name, { size, layers = ["ground"] }]) => [
        `maps/${name}.tmj`,
        JSON.stringify({
          type: "map",
          orientation: "orthogonal",
          width: 1,
          height: 1,
          tilewidth: size,
          tileheight: size,
          tilesets: [
            {
              firstgid: 1,
              name: "rock",
              image: "rock.png",
              tilewidth: size,
              tileheight: size,
              columns: 2,
              tilecount: 2,
              tiles: [],
            },
          ],
          layers: layers.map((layer) => ({
            type: "tilelayer",
            name: layer,
            width: 1,
            height: 1,
            data: [1],
          })),
        }),
      ]),
    ),
  });

/** The tile set that a map uses. */
const setPathOf = ({ documents }: ImportResult, map: string) =>
  parseTilemap(documents[`maps/${map}.tilemap.json`] as string, map).layers[0]?.tileset as string;

test("a tile set keeps its name when maps with other grids come and go", async () => {
  const [a, b] = [{ size: 16 }, { size: 32 }];
  const first = await maps({ a, b });
  const large = setPathOf(first, "b");
  expect([setPathOf(first, "a"), large]).toEqual([SET, "maps/all-square-32x32.tileset.json"]);
  const tinted = (path: string) => {
    const set = parseTileSet(first.documents[path] as string, path);
    const sources = { 1: { ...set.sources["1"], tiles: { "0,0": { tint: "#ff0000" } } } };
    return { ...first.documents, [path]: JSON.stringify({ ...set, sources }) };
  };

  const alone = await maps({ b }, tinted(large));
  expect([setPathOf(alone, "b"), alone.lost]).toEqual([large, []]);
  expect(alone.documents[large]).toContain("#ff0000");
  // A new grid, read before the ones that were there.
  const more = await maps({ _: { size: 8 }, a, b }, tinted(large));
  expect(["_", "a", "b"].map((map) => setPathOf(more, map))).toEqual([
    "maps/all-square-8x8.tileset.json",
    SET,
    large,
  ]);
  expect(more.lost).toEqual([]);

  const unused = await maps({ b }, tinted(SET));
  expect(unused.lost.map((l) => l.where)).toEqual([SET]);
});

test("a map with another cell size gets another tile set, and the edits of the old one are reported", async () => {
  const first = await maps({ a: { size: 16 } });
  const before = edited(first, () => ({ collision: { solid: { friction: 0.5 } } }));
  const again = await maps({ a: { size: 32 } }, before);
  expect(setPathOf(again, "a")).toBe("maps/all-square-32x32.tileset.json");
  expect(again.lost.map((l) => l.where)).toEqual([SET]);
  expect((await maps({ a: { size: 32 } }, first.documents)).lost).toEqual([]);
});

test("layers with one name are reported when their number changes and one has a zIndex", async () => {
  const file = "maps/a.tilemap.json";
  const lostOf = async (before: readonly string[], now: readonly string[]) => {
    const { documents } = await maps({ a: { size: 16, layers: before } });
    const text = (documents[file] as string).replace(
      '"name": "wall"',
      '"name": "wall", "zIndex": 5',
    );
    const { lost } = await maps({ a: { size: 16, layers: now } }, { ...documents, [file]: text });
    return lost.map((l) => l.where);
  };
  const mixed = [`${file} layer "wall"`];
  expect(await lostOf(["wall", "wall"], ["wall"])).toEqual(mixed);
  expect(await lostOf(["wall"], ["wall", "wall"])).toEqual(mixed);
  // Nothing changed, or the names were different ones.
  expect(await lostOf(["wall", "wall", "wall 2"], ["wall", "wall", "wall 2"])).toEqual([]);
  expect(await lostOf(["wall"], ["wall", "wall 2"])).toEqual([]);
  expect(await lostOf(["wall", "floor", "floor"], ["wall", "floor"])).toEqual([]);
});
