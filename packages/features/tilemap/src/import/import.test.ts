import { expect, test } from "bun:test";

import {
  applyRules,
  cellsIn,
  createLayer,
  createTileSet,
  parseCell,
  parseTilemap,
  parseTileSet,
} from "../index";
import { importLdtk, importTiled, type ImportResult } from "./index";

/** The documents as the game reads them. */
function load({ documents }: ImportResult, map: string, tileset: string) {
  const { layers } = parseTilemap(documents[map] as string, map);
  return { layers, tiles: createTileSet(parseTileSet(documents[tileset] as string, tileset)) };
}

test("Tiled millisecond boundaries are opt-in and do not change native animation sampling", () => {
  const frames = [
    { tile: [0, 0], seconds: 0.125 },
    { tile: [1, 0], seconds: 0.375 },
  ] as const;
  const definition = (duration: number) =>
    ({
      grid: { shape: "square", width: 8, height: 8 },
      sources: {
        1: {
          columns: 2,
          rows: 1,
          tiles: {
            "0,0": { animation: { frames } },
            "1,0": {
              animation: {
                frames: [{ tile: [0, 0], seconds: duration }, frames[1]],
                timing: "inclusiveMilliseconds",
              },
            },
          },
        },
      },
    }) as const;
  expect(() => createTileSet(definition(0.1255))).toThrow(/seconds.*whole milliseconds/);
  const tiles = createTileSet(definition(0.125));
  const sample = (time: number) => {
    const out = new Float32Array(6);
    tiles.animationOffsets(time, out);
    return [out[2], 8 + out[4]!];
  };
  expect(sample(-0.001)).toEqual([0, 0]);
  expect(sample(-0.501)).toEqual([0, 0]);
  expect(sample(0)).toEqual([0, 0]);
  expect(sample(0.125)).toEqual([8, 0]);
  expect(sample(0.126)).toEqual([8, 8]);
  expect(sample(0.5)).toEqual([0, 8]);
  expect(sample(Infinity)).toEqual([8, 8]);
  expect(sample(NaN)).toEqual([8, 8]);
});

test("Tiled: tiles, flips, groups, tile properties, terrains and objects", async () => {
  const result = await importTiled({
    tileset: "maps/all.tileset.json",
    files: {
      "maps/cave.tmj": JSON.stringify({
        type: "map",
        orientation: "orthogonal",
        renderorder: "right-down",
        width: 3,
        height: 2,
        tilewidth: 16,
        tileheight: 16,
        infinite: false,
        tilesets: [{ firstgid: 1, source: "../tiles/rock.tsj" }],
        layers: [
          {
            type: "group",
            name: "back",
            offsetx: 4,
            opacity: 0.5,
            layers: [
              {
                type: "tilelayer",
                name: "walls",
                width: 3,
                height: 2,
                parallaxx: 0.5,
                // The third is turned a quarter clockwise: flipped diagonally, then horizontally.
                data: [1, 0, 0xa0000002, 0, 3, 0],
              },
            ],
          },
          {
            type: "objectgroup",
            name: "things",
            opacity: 0.5,
            objects: [
              { id: 7, name: "exit", type: "door", x: 16, y: 8, width: 8, height: 4, rotation: 90 },
              { id: 8, template: "rock.tj", x: 0, y: 32 },
            ],
          },
          { type: "imagelayer", name: "sky", image: "sky.png" },
        ],
      }),
      "maps/rock.tj": JSON.stringify({
        type: "template",
        tileset: { firstgid: 1, source: "../tiles/rock.tsx" },
        object: { gid: 2, width: 16, height: 16 },
      }),
      "tiles/rock.tsj": JSON.stringify({
        type: "tileset",
        name: "rock",
        image: "rock.png",
        imagewidth: 37,
        imageheight: 37,
        tilewidth: 16,
        tileheight: 16,
        columns: 2,
        tilecount: 4,
        margin: 2,
        spacing: 1,
        tiles: [
          {
            id: 1,
            properties: [{ name: "damage", type: "int", value: 2 }],
            objectgroup: { objects: [{ id: 1, x: 0, y: 8, width: 16, height: 8 }] },
            animation: [
              { tileid: 1, duration: 100 },
              { tileid: 3, duration: 250 },
            ],
          },
        ],
        wangsets: [
          {
            name: "ground",
            type: "edge",
            colors: [{ name: "grass", color: "#00ff00", probability: 1 }],
            // Clockwise from the top: top and right.
            wangtiles: [{ tileid: 2, wangid: [1, 0, 1, 0, 0, 0, 0, 0] }],
          },
        ],
      }),
    },
  });
  const { layers, tiles } = load(result, "maps/cave.tilemap.json", "maps/all.tileset.json");

  expect(result.coverage).toMatchObject({
    version: 1,
    status: "blocked",
    sources: ["maps/cave.tmj"],
    differences: result.issues,
  });
  const [walls] = layers;
  expect(walls).toMatchObject({ name: "back/walls", offsetX: 4, tint: 0xffffff80 });
  const cells = [0, 1].map((y) => [0, 1, 2].map((x) => walls?.get(x, y)));
  expect(cells).toEqual([
    [parseCell("1:0,0"), 0, parseCell("1:1,0tx")],
    [0, parseCell("1:0,1"), 0],
  ]);
  const slab = tiles.tile(parseCell("1:1,0"));
  expect(slab.source.texture).toBe("tiles/rock.png");
  expect(slab.frame).toEqual({ x: 19, y: 2, width: 16, height: 16 });
  expect(slab.data).toEqual({ damage: 2 });
  expect(slab.animation?.ends).toEqual([0.1, 0.35]);
  // The lower half of the tile, and its left half once the tile is turned.
  expect(boundsOf(tiles.collidersOf(parseCell("1:1,0"))[0]?.polygon)).toEqual([-8, 0, 8, 8]);
  expect(boundsOf(tiles.collidersOf(parseCell("1:1,0tx"))[0]?.polygon)).toEqual([-8, -8, 0, 8]);
  expect(tiles.tile(parseCell("1:0,1")).terrain).toEqual({
    set: "ground",
    terrain: "grass",
    sides: { top: "grass", right: "grass" },
  });

  const [exit, tile] = result.maps[0]?.objects ?? [];
  // It turns around its top left corner, so a quarter turn puts the middle to the lower left of it.
  expect(exit).toMatchObject({ name: "exit", type: "door", shape: "rectangle", layersBelow: 1 });
  expect([exit?.x, exit?.y].map((v) => Math.round(v as number))).toEqual([14, 12]);
  expect(tile).toMatchObject({ shape: "tile", tile: "1:1,0", x: 8, y: 24, tint: 0xffffff80 });
  expect(result.maps[0]?.visuals).toMatchObject([
    { layer: "back/walls", offset: [4, 0], parallax: [0.5, 1] },
    { layer: "sky", image: "maps/sky.png", layersBelow: 1, repeat: [false, false] },
  ]);
  expect(result.issues.map((i) => i.where)).toEqual([
    'maps/cave.tmj layer "back/walls"',
    'maps/cave.tmj layer "sky"',
  ]);
});

test("a rectangular Tiled quarter turn keeps the bottom left and moves projected collision with the image", async () => {
  const result = await importTiled({
    tileset: "all.tileset.json",
    files: {
      "ramp.tmj": JSON.stringify({
        type: "map",
        orientation: "isometric",
        width: 2,
        height: 1,
        tilewidth: 32,
        tileheight: 16,
        tilesets: [
          {
            firstgid: 1,
            name: "rock",
            image: "rock.png",
            tilewidth: 32,
            tileheight: 24,
            columns: 1,
            tilecount: 1,
            tileoffset: { x: 3, y: -2 },
            grid: { orientation: "isometric", width: 32, height: 16 },
            tiles: [
              {
                id: 0,
                objectgroup: {
                  objects: [
                    {
                      id: 4,
                      x: 8,
                      y: 0,
                      rotation: 90,
                      template: "slope.tj",
                    },
                  ],
                },
              },
            ],
          },
        ],
        layers: [{ type: "tilelayer", name: "floor", width: 2, height: 1, data: [1, 0xa0000001] }],
      }),
      "slope.tj": JSON.stringify({
        type: "template",
        object: {
          polygon: [
            { x: 0, y: 0 },
            { x: 8, y: 0 },
            { x: 0, y: 8 },
          ],
        },
      }),
    },
  });
  const { layers, tiles } = load(result, "ramp.tilemap.json", "all.tileset.json");
  const flat = layers[0]!.get(0, 0),
    turned = layers[0]!.get(1, 0);
  expect(tiles.tile(flat)).toMatchObject({ offsetX: 3, offsetY: -6 });
  expect(tiles.tile(turned)).toMatchObject({ offsetX: -1, offsetY: -10 });
  expect(tiles.transformOf(turned)).toBe(5);
  // The projected origin lies eight pixels right of the original image center.
  const vertices = (cell: number) => tiles.collidersOf(cell)[0]!.polygon.map(Math.round);
  expect(vertices(flat)).toEqual([11, -6, 7, 2, 7, -14]);
  expect(vertices(turned)).toEqual([-1, -2, -9, -6, 7, -6]);
  expect(result.coverage.status).toBe("exact");
});

test("Tiled template tiles keep their own GIDs, scaled offsets, flip and hex turn around the object anchor", async () => {
  const result = await importTiled({
    tileset: "all.tileset.json",
    files: {
      "maps/room.tmj": JSON.stringify({
        type: "map",
        orientation: "hexagonal",
        staggeraxis: "x",
        staggerindex: "odd",
        hexsidelength: 8,
        width: 1,
        height: 1,
        tilewidth: 16,
        tileheight: 16,
        tilesets: [
          {
            firstgid: 1,
            name: "floor",
            image: "floor.png",
            tilewidth: 16,
            tileheight: 16,
            columns: 1,
            tilecount: 1,
          },
        ],
        layers: [
          { type: "tilelayer", name: "floor", width: 1, height: 1, data: [1] },
          {
            type: "objectgroup",
            name: "actors",
            offsetx: 2,
            offsety: -3,
            objects: [
              {
                id: 7,
                template: "../props/pot.tx",
                x: 20,
                y: 30,
                rotation: 90,
                width: 16,
                height: 24,
                class: "Jar",
              },
              {
                id: 8,
                template: "../props/pot.tj",
                x: 0,
                y: 40,
                gid: 0x10000001,
                width: 16,
                height: 16,
              },
            ],
          },
        ],
      }),
      "props/pot.tj": JSON.stringify({
        type: "template",
        tileset: { firstgid: 1, source: "art/pot.tsx" },
        object: { gid: 0xa0000001, type: "Pot" },
      }),
      "props/art/pot.tsj": JSON.stringify({
        type: "tileset",
        name: "pot",
        image: "pot.png",
        tilewidth: 8,
        tileheight: 8,
        columns: 1,
        tilecount: 1,
        tileoffset: { x: 1, y: -2 },
        objectalignment: "right",
      }),
    },
  });
  const { tiles } = load(result, "maps/room.tilemap.json", "all.tileset.json");
  const [pot, floor] = result.maps[0]!.objects;
  expect(pot).toMatchObject({
    template: "props/pot.tj",
    type: "Jar",
    tile: "2:0,0x",
    x: 28,
    y: 21,
  });
  expect(tiles.tile(parseCell(pot!.tile)).source.texture).toBe("props/art/pot.png");
  expect(pot!.rotation).toBeCloseTo((5 * Math.PI) / 6, 12);
  expect(floor).toMatchObject({ tile: "1:0,0", x: 10, y: 29 });
  expect(floor!.rotation).toBeCloseTo((2 * Math.PI) / 3, 12);
  expect(result.coverage.status).toBe("exact");
});

test("hex half turns compose, while individual hex rotations and group blends require review", async () => {
  const result = await importTiled({
    tileset: "set.tileset.json",
    files: {
      "hex.tmj": JSON.stringify({
        type: "map",
        orientation: "hexagonal",
        staggerindex: "odd",
        staggeraxis: "y",
        hexsidelength: 8,
        width: 3,
        height: 1,
        tilewidth: 16,
        tileheight: 16,
        tilesets: [
          {
            firstgid: 1,
            name: "hex",
            image: "hex.png",
            tilewidth: 16,
            tileheight: 16,
            columns: 1,
            tilecount: 1,
          },
        ],
        layers: [
          {
            type: "group",
            name: "mist",
            mode: "multiply",
            parallaxx: 0.25,
            layers: [
              {
                type: "tilelayer",
                name: "ground",
                width: 3,
                height: 1,
                data: [0x30000001, 0x20000001, 0x10000001],
              },
            ],
          },
        ],
      }),
    },
  });
  expect(load(result, "hex.tilemap.json", "set.tileset.json").layers[0]?.get(0, 0)).toEqual(
    parseCell("1:0,0xy"),
  );
  expect(result.maps[0]?.visuals).toMatchObject([
    { layer: "mist", blend: "multiply", parallax: [0.25, 1] },
    { layer: "mist/ground", parallax: [0.25, 1] },
  ]);
  expect(result.coverage.differences).toMatchObject([
    { where: 'hex.tmj layer "mist"', message: expect.stringContaining("multiply") },
    { where: 'hex.tmj layer "mist/ground"', message: expect.stringContaining("0.25") },
    {
      where: 'hex.tmj layer "mist/ground" cell (1,0)',
      message: expect.stringContaining("60 degrees"),
    },
    {
      where: 'hex.tmj layer "mist/ground" cell (2,0)',
      message: expect.stringContaining("120 degrees"),
    },
  ]);
});

test("Tiled effective parallax can cancel, and a keyed image keeps its placement and blend", async () => {
  const read = (layers: object[]) =>
    importTiled({
      tileset: "set.tileset.json",
      bakeAtlas: ({ colorKey, images }) => images[0]! + (colorKey ?? "") + ".png",
      files: {
        "room.tmj": JSON.stringify({
          type: "map",
          orientation: "orthogonal",
          width: 1,
          height: 1,
          tilewidth: 8,
          tileheight: 8,
          parallaxoriginx: 100,
          parallaxoriginy: -10,
          layers: [{ type: "group", name: "back", parallaxx: 2, offsetx: 4, layers }],
        }),
      },
    });
  const cancelled = await read([
    { type: "tilelayer", name: "ground", width: 1, height: 1, data: [0], parallaxx: 0.5 },
  ]);
  expect(cancelled.coverage.status).toBe("exact");
  expect(cancelled.maps[0]!.visuals).toBeUndefined();
  const result = await read([
    {
      type: "imagelayer",
      name: "sky",
      image: "sky.png",
      imagewidth: 8,
      imageheight: 16,
      transparentcolor: "#FF0000",
      repeatx: true,
      offsetx: -8,
      offsety: 12,
      parallaxx: 0.25,
      mode: "screen",
    },
  ]);
  expect(result.maps[0]!.visuals?.at(-1)).toMatchObject({
    layer: "back/sky",
    offset: [-4, 12],
    origin: [100, -10],
    blend: "screen",
    parallax: [0.5, 1],
    repeat: [true, false],
    image: "sky.png#ff0000.png",
  });
  expect(result.coverage.status).toBe("blocked");
  expect(result.issues.map((i) => i.where)).toEqual(Array(3).fill('room.tmj layer "back/sky"'));
});

test.each(["x", "y"])(
  "staggered %s Wang edges and corners use the diamond neighbors even for sparse image IDs",
  async (axis) => {
    const result = await importTiled({
      tileset: "all.tileset.json",
      files: {
        "field.tmj": JSON.stringify({
          type: "map",
          orientation: "staggered",
          staggeraxis: axis,
          staggerindex: "odd",
          width: 1,
          height: 1,
          tilewidth: 32,
          tileheight: 16,
          tilesets: [
            {
              firstgid: 1,
              name: "grass",
              tilewidth: 32,
              tileheight: 16,
              columns: 0,
              tilecount: 1,
              tiles: [{ id: 7, image: "grass.png", imagewidth: 32, imageheight: 16 }],
              wangsets: [
                {
                  name: "ground",
                  type: "mixed",
                  colors: [{ name: "grass", color: "#33bb00" }],
                  wangtiles: [{ tileid: 7, wangid: [1, 1, 0, 0, 0, 0, 0, 0] }],
                },
              ],
            },
          ],
          layers: [{ type: "tilelayer", name: "field", width: 1, height: 1, data: [8] }],
        }),
      },
    });
    const { layers, tiles } = load(result, "field.tilemap.json", "all.tileset.json");
    expect(tiles.tile(layers[0]!.get(0, 0)).terrain).toEqual({
      set: "ground",
      terrain: "grass",
      sides: { topRight: "grass" },
      corners: { right: "grass" },
    });
    expect(result.coverage.status).toBe("exact");
  },
);

test("Tiled projects isometric collision around the lower cell and merges template properties", async () => {
  const result = await importTiled({
    tileset: "all.tileset.json",
    files: {
      "hall.tmj": JSON.stringify({
        type: "map",
        orientation: "isometric",
        width: 1,
        height: 1,
        tilewidth: 32,
        tileheight: 16,
        tilesets: [
          {
            firstgid: 1,
            name: "rock",
            image: "rock.png",
            tilewidth: 32,
            tileheight: 32,
            columns: 1,
            tilecount: 1,
            grid: { orientation: "isometric", width: 32, height: 16 },
            tiles: [
              { id: 0, objectgroup: { objects: [{ id: 1, x: 0, y: 0, width: 16, height: 16 }] } },
            ],
          },
        ],
        layers: [
          { type: "tilelayer", name: "floor", width: 1, height: 1, data: [1] },
          {
            type: "objectgroup",
            name: "props",
            objects: [
              {
                id: 2,
                x: 16,
                y: 0,
                template: "chest.tj",
                properties: [{ name: "gold", value: 4 }],
              },
            ],
          },
        ],
      }),
      "chest.tj": JSON.stringify({
        type: "template",
        object: {
          type: "Chest",
          name: "box",
          width: 8,
          height: 8,
          properties: [
            { name: "gold", value: 8 },
            { name: "key", value: 1 },
          ],
        },
      }),
    },
  });
  expect(result.issues).toEqual([]);
  const { layers, tiles } = load(result, "hall.tilemap.json", "all.tileset.json");
  expect(boundsOf(tiles.collidersOf(layers[0]!.get(0, 0))[0]?.polygon)).toEqual([-16, -8, 16, 8]);
  expect(result.maps[0]?.objects[0]).toMatchObject({
    id: "2",
    template: "chest.tj",
    type: "Chest",
    name: "box",
    data: { gold: 4, key: 1 },
    x: 16,
    y: 8,
  });
});

test("mixed image animation frames identify the tile requiring a common canvas before publication", async () => {
  const result = await importTiled({
    tileset: "art.tileset.json",
    files: {
      "town.tmj": JSON.stringify({
        type: "map",
        orientation: "orthogonal",
        width: 1,
        height: 1,
        tilewidth: 8,
        tileheight: 8,
        tilesets: [
          {
            firstgid: 1,
            name: "smoke",
            tilewidth: 16,
            tileheight: 8,
            columns: 0,
            tilecount: 2,
            tiles: [
              {
                id: 0,
                image: "small.png",
                imagewidth: 8,
                imageheight: 8,
                animation: [{ tileid: 3, duration: 120 }],
              },
              { id: 3, image: "wide.png", imagewidth: 16, imageheight: 8 },
            ],
          },
        ],
        layers: [{ type: "tilelayer", name: "roof", width: 1, height: 1, data: [1] }],
      }),
    },
  });
  expect(result.coverage).toMatchObject({
    status: "blocked",
    differences: [
      {
        where: 'town.tmj tile set "smoke" tile 0',
        message: expect.stringMatching(/tile 3.*8x8/),
      },
    ],
  });
});

test("LDtk preserves hidden stacked rule tiles and reports missing output at the level and layer", () => {
  const layer = {
    iid: "layer-1",
    __identifier: "ivy",
    __type: "AutoLayer",
    __cWid: 1,
    __cHei: 1,
    __gridSize: 8,
    __opacity: 0.5,
    __pxTotalOffsetX: -3,
    __pxTotalOffsetY: 12,
    __tilesetDefUid: 1,
    visible: false,
    gridTiles: [],
  };
  const tile = { px: [0, 0], f: 0, t: 0 };
  const read = (output?: object[], embedded = false) =>
    importLdtk({
      project: "world.ldtk",
      tileset: "world.tileset.json",
      files: {
        "world.ldtk": JSON.stringify({
          defs: {
            layers: [],
            tilesets: [
              {
                uid: 1,
                identifier: "Ivy",
                relPath: embedded ? null : "ivy.png",
                tileGridSize: 8,
                __cWid: 2,
                __cHei: 2,
                padding: 0,
                spacing: 0,
              },
            ],
          },
          levels: [
            {
              iid: "area",
              identifier: "yard",
              worldX: 0,
              worldY: 0,
              pxWid: 8,
              pxHei: 8,
              bgRelPath: "sky.png",
              __bgPos: { topLeftPx: [1, 2] },
              fieldInstances: [],
              layerInstances: [{ ...layer, autoLayerTiles: output }],
            },
          ],
        }),
      },
    });
  expect(() => read()).toThrow(/yard.*ivy.*missing stored rule output/);
  const result = read([tile, { ...tile, t: 1 }]);
  const { layers } = load(result, "yard.tilemap.json", "world.tileset.json");
  expect(layers.map((l) => [l.visible, l.offsetX, l.offsetY, l.tint, l.get(0, 0)])).toEqual([
    [false, -3, 12, 0xffffff80, parseCell("1:0,0")],
    [false, -3, 12, 0xffffff80, parseCell("1:1,0")],
  ]);
  expect(result.maps[0]).toMatchObject({
    region: "area",
    backgroundImage: "sky.png",
    backgroundPlacement: { topLeftPx: [1, 2] },
  });
  expect(read([tile], true).issues.some((i) => i.message.includes("built into LDtk"))).toBeTrue();
});

test("Tiled: a layer with missing tiles is an error that names the place", async () => {
  const map = {
    type: "map",
    orientation: "orthogonal",
    width: 2,
    height: 2,
    tilewidth: 16,
    tileheight: 16,
    layers: [
      { type: "tilelayer", name: "a", width: 2, height: 2, encoding: "base64", data: "AQAAAAEA" },
    ],
  };
  const files = { "a.tmj": JSON.stringify(map) };
  await expect(importTiled({ files, tileset: "a.tileset.json" })).rejects.toThrow(
    /"a\.tmj" layers\[0\]\.data/,
  );
});

test("LDtk: stacked tiles, walls from an IntGrid, entities and the order of layers", () => {
  const rule = (uid: number, size: number, pattern: number[], tileRectsIds: number[][]) => ({
    uid,
    active: true,
    size,
    pattern,
    tileRectsIds,
    tileMode: "Single",
    chance: 1,
    breakOnMatch: true,
    flipX: false,
    flipY: false,
    xModulo: 1,
    yModulo: 1,
    checker: "None",
  });
  const tile = (x: number, y: number, t: number, f = 0) => ({
    px: [x, y],
    src: [0, 0],
    f,
    t,
    a: 1,
  });
  const layer = (name: string, type: string, uid: number, rest: object) => ({
    __identifier: name,
    iid: name,
    __type: type,
    __cWid: 2,
    __cHei: 2,
    __gridSize: 8,
    __opacity: 1,
    __pxTotalOffsetX: 0,
    __pxTotalOffsetY: 0,
    __tilesetDefUid: 1,
    layerDefUid: uid,
    visible: true,
    ...rest,
  });
  const result = importLdtk({
    project: "world.ldtk",
    tileset: "world.tileset.json",
    solid: { Collisions: [2] },
    files: {
      "world.ldtk": JSON.stringify({
        defs: {
          tilesets: [
            {
              uid: 1,
              identifier: "Rock",
              relPath: "art/rock.png",
              tileGridSize: 8,
              __cWid: 4,
              __cHei: 4,
              padding: 0,
              spacing: 0,
              enumTags: [{ enumValueId: "Wet", tileIds: [5] }],
              customData: [],
            },
          ],
          layers: [
            { uid: 10, identifier: "Things" },
            {
              uid: 11,
              identifier: "Collisions",
              intGridValues: [
                { value: 1, identifier: "grass" },
                { value: 2, identifier: null },
              ],
              tilesetDefUid: 1,
              gridSize: 8,
              autoRuleGroups: [
                {
                  name: "Ground",
                  active: true,
                  rules: [
                    {
                      ...rule(20, 3, [0, -1000001, 0, 0, 2, 0, 0, 0, 0], [[0, 4]]),
                      tileMode: "Stamp",
                      pivotY: 1,
                      outOfBoundsValue: 0,
                    },
                    rule(21, 1, [1], [[1], [2]]),
                    { ...rule(22, 1, [1], [[3]]), perlinActive: true },
                    { ...rule(23, 1, [1], [[3]]), active: false },
                  ],
                },
              ],
            },
          ],
        },
        levels: [
          {
            identifier: "Start",
            worldX: 64,
            worldY: -32,
            pxWid: 16,
            pxHei: 16,
            __bgColor: "#102030",
            fieldInstances: [{ __identifier: "music", __value: "calm" }],
            layerInstances: [
              layer("Things", "Entities", 10, {
                entityInstances: [
                  {
                    __identifier: "Chest",
                    __pivot: [0.5, 1],
                    __tile: { tilesetUid: 1, x: 0, y: 8, w: 8, h: 8 },
                    iid: "a-1",
                    px: [8, 16],
                    width: 8,
                    height: 6,
                    fieldInstances: [{ __identifier: "gold", __value: 5 }],
                  },
                ],
              }),
              layer("Collisions", "IntGrid", 11, {
                intGridCsv: [1, 0, 0, 2],
                autoLayerTiles: [
                  tile(0, 0, 5),
                  { ...tile(0, 0, 6, 1), a: 0.5 },
                  tile(8, 8, 1, 2),
                  tile(3, 0, 1),
                ],
              }),
            ],
          },
        ],
      }),
    },
  });
  const { layers, tiles } = load(result, "Start.tilemap.json", "world.tileset.json");

  expect(layers.map((l) => l.name)).toEqual([
    "Collisions",
    "Collisions tiles",
    "Collisions tiles 2",
  ]);
  const [values, lower, upper] = layers;
  expect(tiles.tile(values?.get(0, 0) ?? 0).data).toMatchObject({
    intGrid: 1,
    intGridName: "grass",
  });
  expect(tiles.collidersOf(values?.get(0, 0) ?? 0)).toEqual([]);
  expect(tiles.collidersOf(values?.get(1, 1) ?? 0)).toMatchObject([{ full: true }]);
  expect(lower?.get(0, 0)).toBe(parseCell("2:1,1"));
  expect(upper?.get(0, 0)).toBe(parseCell("2:2,1/1x"));
  expect(tiles.tile(parseCell("2:2,1/1")).tint).toBe(0xffffff80);
  expect(lower?.get(1, 1)).toBe(parseCell("2:1,0y"));
  expect(tiles.tile(parseCell("2:1,1")).data).toMatchObject({ Wet: true });

  expect(result.maps[0]).toMatchObject({ name: "Start", x: 64, y: -32, data: { music: "calm" } });
  expect(result.maps[0]?.objects).toMatchObject([
    { type: "", shape: "tile", tile: "2:1,0", x: 7, y: 4, layersBelow: 3 },
    {
      type: "Chest",
      x: 8,
      y: 13,
      pivot: [0.5, 1],
      art: { tilesetUid: 1, x: 0, y: 8, w: 8, h: 8 },
      layersBelow: 3,
      data: { gold: 5 },
    },
  ]);
  expect(result.issues.map((i) => i.where)).toEqual([
    'level "Start" layer "Collisions"',
    'entity "Chest"',
    'layer "Collisions" rule group "Ground" rule 22',
  ]);
  expect(tiles.def.rules?.Collisions).toMatchObject({
    value: "intGrid",
    rules: [
      { pattern: [". !* .", ". 2 .", ". . ."], tiles: [{ at: [0, -1] }], outside: 0 },
      { pattern: ["1"], tiles: ["2:1,0", "2:2,0"] },
    ],
  });
  const made = createLayer("made", "set");
  const paint = { tileset: tiles, rules: "Collisions", from: { get: values!.get, tileset: tiles } };
  const room = { x: 0, y: 0, width: 2, height: 2 };
  const changes = applyRules(made, cellsIn(room), { ...paint, seed: 1, bounds: room });
  const tileAt = (x: number, y: number) => changes.find((c) => c.x === x && c.y === y)?.after;
  expect([tileAt(1, 0), tileAt(1, 1)]).toEqual([parseCell("2:0,0"), parseCell("2:0,1")]);
  expect([parseCell("2:1,0"), parseCell("2:2,0")]).toContain(tileAt(0, 0)!);
});

function boundsOf(points: readonly number[] = []): number[] {
  const xs = points.filter((_, i) => i % 2 === 0);
  const ys = points.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
