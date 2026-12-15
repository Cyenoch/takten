import { expect, test } from "bun:test";
import { deflateSync } from "node:zlib";

import { formatCell, parseTilemap } from "../index";
import { importLdtk, importTiled } from "./index";

const tiled = (map: object, layer: object = {}, tileset: object = {}, limits: object = {}) =>
  importTiled({
    tileset: "a.tileset.json",
    ...limits,
    files: {
      "a.tmj": JSON.stringify({
        type: "map",
        orientation: "orthogonal",
        width: 2,
        height: 2,
        tilewidth: 16,
        tileheight: 16,
        tilesets: [
          {
            firstgid: 1,
            name: "rock",
            image: "rock.png",
            tilewidth: 8,
            tileheight: 8,
            columns: 2,
            tilecount: 2,
            ...tileset,
          },
        ],
        layers: [
          { type: "tilelayer", name: "a", width: 2, height: 2, data: [1, 0, 0, 0], ...layer },
        ],
        ...map,
      }),
    },
  });

const zlib = (gids: Uint32Array) => ({
  encoding: "base64",
  compression: "zlib",
  data: deflateSync(new Uint8Array(gids.buffer)).toString("base64"),
});
const zeros = (bytes: number) => zlib(new Uint32Array(bytes / 4));
const far = Array.from({ length: 50 }, (_, i) => ({
  x: i * 64,
  y: 0,
  width: 1,
  height: 1,
  data: [1],
}));

test.each([
  ["a huge map", () => tiled({ width: 1e9, height: 1e9 }), /"a\.tmj" width: .*maxCells/],
  ["a huge layer", () => tiled({}, { width: 1e5, height: 1e5 }), /"a\.tmj" layers\[0\].*maxCells/],
  [
    "a layer with more data than tiles",
    () => tiled({}, zeros(1e6)),
    /layers\[0\]\.data: .*4 tiles/,
  ],
  [
    "many layers that are small in the file",
    () =>
      tiled({
        layers: Array.from({ length: 5 }, () => ({
          type: "group",
          name: "g",
          layers: [{ type: "tilelayer", name: "a", width: 1000, height: 1000, ...zeros(4e6) }],
        })),
      }),
    /layers\[4\]\.layers\[0\].*maxCells/,
  ],
  [
    "tiles far apart",
    () => tiled({}, { data: undefined, chunks: far }, {}, { maxCells: 40_000 }),
    /layers\[0\].*maxCells/,
  ],
  [
    "many groups in each other",
    () => {
      const group = (depth: number): object => ({
        type: "group",
        name: "g",
        layers: depth > 0 ? [group(depth - 1)] : [],
      });
      return tiled({ layers: [group(5)] }, {}, {}, { maxLayers: 5 });
    },
    /"a\.tmj" layers\[0\].*maxLayers/,
  ],
  ["a huge atlas", () => tiled({}, {}, { tilecount: 1e9 }), /"a\.tmj" tilesets\[0\]\.tilecount/],
])("Tiled: %s is refused", async (_, run, message) => {
  await expect(run()).rejects.toThrow(message);
});

const ldtk =
  (layer: object, atlas: object = {}, rule?: object, limits: object = {}) =>
  () =>
    importLdtk({
      ...limits,
      project: "a.ldtk",
      tileset: "a.tileset.json",
      files: {
        "a.ldtk": JSON.stringify({
          defs: {
            tilesets: [
              {
                uid: 1,
                identifier: "Rock",
                relPath: "rock.png",
                tileGridSize: 8,
                __cWid: 4,
                __cHei: 4,
                padding: 0,
                spacing: 0,
                ...atlas,
              },
            ],
            layers: [
              {
                uid: 11,
                identifier: "Walls",
                gridSize: 16,
                tilesetDefUid: 1,
                intGridValues: [{ value: 1 }],
                autoRuleGroups: rule ? [{ name: "g", active: true, rules: [rule] }] : [],
              },
            ],
          },
          levels: [
            {
              identifier: "Start",
              worldX: 0,
              worldY: 0,
              pxWid: 32,
              pxHei: 16,
              fieldInstances: [],
              layerInstances: [
                {
                  __identifier: "Walls",
                  iid: "w",
                  __type: "IntGrid",
                  __cWid: 2,
                  __cHei: 1,
                  __gridSize: 16,
                  __opacity: 1,
                  __pxTotalOffsetX: 0,
                  __pxTotalOffsetY: 0,
                  __tilesetDefUid: 1,
                  layerDefUid: 11,
                  visible: true,
                  intGridCsv: [1, 0],
                  autoLayerTiles: [{ px: [0, 0], f: 0, t: 5 }],
                  ...layer,
                },
              ],
            },
          ],
        }),
      },
    });

test.each([
  ["a huge layer", ldtk({ __cWid: 1e9 }), /"a\.ldtk" .*layerInstances\[0\]\.__cWid: .*maxCells/],
  ["a layer with fewer values than cells", ldtk({ __cWid: 2000 }), /intGridCsv: .*2000/],
  [
    "a stack of many tiles",
    ldtk({ autoLayerTiles: Array(6).fill({ px: [0, 0], f: 0, t: 5 }) }, {}, undefined, {
      maxLayers: 5,
    }),
    /layerInstances\[0\]: .*maxLayers/,
  ],
  [
    "a broken tile in a list",
    ldtk({
      autoLayerTiles: [
        { px: [0, 0], f: 0, t: 5 },
        { px: [0, 0], f: 9, t: 5 },
      ],
    }),
    /"a\.ldtk" .*autoLayerTiles\[1\]\.f: /,
  ],
  ["a huge value", ldtk({ intGridCsv: [1e9, 0] }), /intGridCsv\[0\]/],
  ["a huge atlas", ldtk({}, { __cWid: 1e9 }), /tilesets\[0\]\.__cWid/],
  [
    "a huge stamp",
    ldtk(
      {},
      {},
      {
        uid: 1,
        active: true,
        size: 1,
        pattern: [1],
        tileRectsIds: [[0, 1e9]],
        tileMode: "Stamp",
        chance: 1,
        breakOnMatch: true,
        flipX: false,
        flipY: false,
        checker: "None",
      },
    ),
    /tileRectsIds\[0\]\[1\]/,
  ],
])("LDtk: %s is refused", (_, run, message) => {
  expect(run).toThrow(message);
});

test("the limits leave normal files alone", async () => {
  const { documents, issues } = await tiled({}, zlib(Uint32Array.of(1, 0, 0, 2)));
  expect(issues).toEqual([]);
  const [a] = parseTilemap(documents["a.tilemap.json"] as string, "a").layers;
  expect([a?.get(0, 0), a?.get(1, 0), a?.get(1, 1)].map((c) => formatCell(c ?? 0))).toEqual([
    "1:0,0",
    formatCell(0),
    "1:1,0",
  ]);
  expect((await tiled({}, { data: undefined, chunks: far })).issues).toEqual([]);
  expect(ldtk({})().issues).toEqual([]);
});
