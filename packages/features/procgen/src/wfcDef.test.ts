import { expect, test } from "bun:test";

import { Assets, assetsPlugin, DataReader } from "@takten/assets";
import { parseData } from "@takten/commands";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Effect } from "effect";
import { DocumentError } from "@takten/scene";
import { parseCell, tilemapPlugin, transformPattern, unpackCell } from "@takten/tilemap";
import { transformPlugin } from "@takten/transform";

import { MARCHING_DEF } from "../bench/tiles";
import { wfcKind } from "./authoring";
import { wfcTypes } from "./documents";
import { orThrow, waveFunctionCollapse } from "./index";
import { compileWfc, readWfc, WfcFiles, wfcPlugin, type WfcDef } from "./tilemap";

const LOOP: WfcDef = {
  tileset: "roads.tileset.json",
  model: "neighbours",
  turn: true,
  mirror: true,
  samples: [
    {
      rows: [
        "6*1:0,0",
        "1:0,0 1:2,0y 2*1:1,0t 1:2,0xy 1:0,0",
        "1:0,0 1:1,0 2*1:0,0 1:1,0 1:0,0",
        "1:0,0 1:2,0 2*1:1,0t 1:2,0x 1:0,0",
        "6*1:0,0",
      ],
    },
  ],
  names: { ground: "1:0,0", road: "1:1,0", bend: "1:2,0" },
  symmetric: { ground: "all", road: "both", bend: "rising" },
  weights: { road: 2 },
  constraints: [
    { name: "one road", path: { road: ["above", "below"], bend: ["above", "right"] } },
    { count: ["bend"], min: 6, max: 20 },
  ],
};
const read = (def: object) => readWfc(new DataReader(def, `"a.wfc.json"`));

test("names and open sides of a file count for a tile however it is turned", () => {
  const rules = compileWfc(read(LOOP));
  expect(rules.tiles("bend")).toHaveLength(4);
  expect(rules.tiles("bend").map(rules.nameOf)).toEqual(Array(4).fill("bend"));

  // What each tile shows in 3x3 points, turned by the tile map.
  const pictures = ["000000000", "010010010", "010011000"];
  const openOf = (tile: string) => {
    const { column, transform } = unpackCell(parseCell(tile));
    const points = [...(pictures[column] as string)].map((p) => parseCell(`1:${p},0`));
    const { cells } = transformPattern({ width: 3, height: 3, cells: points }, transform);
    const at = { right: 5, below: 7, left: 3, above: 1 };
    return Object.entries(at).flatMap(([side, i]) =>
      unpackCell(cells[i] as number).column === 1 ? [side] : [],
    );
  };
  const [road, count] = rules.options.constraints as [{ path: object }, object];
  expect(Object.keys(road.path)).toHaveLength(6);
  for (const [tile, sides] of Object.entries(road.path)) {
    expect([tile, ...[...sides].sort()]).toEqual([tile, ...openOf(tile).sort()]);
  }
  expect(count).toMatchObject({ count: rules.tiles("bend"), min: 6, max: 20 });

  const { grid, tiles } = orThrow(
    waveFunctionCollapse({ ...rules.options, seed: 4, width: 16, height: 12 }),
  );
  const bends = [...grid.cells].filter((i) => rules.nameOf(tiles[i] as string) === "bend");
  expect(bends.length).toBeGreaterThanOrEqual(6);
  expect(bends.length).toBeLessThanOrEqual(20);
});

test("a mistake in a file is found with its place, before anything is generated", () => {
  const at = (change: object): readonly string[] => {
    try {
      parseData(wfcKind, JSON.stringify({ ...LOOP, ...change }), "a.wfc.json");
      return [];
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      return error.issues.map(({ path, message }) => `${path} ${message}`);
    }
  };
  expect(at({})).toEqual([]);
  expect(at({ weights: { raod: 2 } })[0]).toMatch(/^\/weights\/raod no tile is called "raod"/);
  expect(at({ weights: { "1:7,0": 2 } })).toEqual([
    '/weights/1:7,0 no sample has the tile "1:7,0"',
  ]);
  expect(at({ constraints: [{ path: ["road"], through: [[1, 2]] }] })).toEqual([
    "/constraints/0/through expected at least two cells",
  ]);
  expect(at({ constraints: [{ count: ["road"], min: 3, max: 2 }] })[0]).toMatch(
    /^\/constraints\/0\/max /,
  );
  expect(at({ samples: [{ rows: ["1:0,0 1:0"] }] })[0]).toMatch(/^\/samples\/0\/rows\/0 /);
  expect(at({ edges: { above: ["road"], left: ["ground"] } })).toEqual([
    '/edges no tile is in both "above" and "left", so their corner has none',
  ]);
  expect(at({ onlyAtEdges: ["road"] })).toEqual([]);
  expect(at({ onlyAtEdges: ["raod"] })[0]).toMatch(/^\/onlyAtEdges\/0 no tile is called "raod"/);
  // A slip of the finger in a run must not write out a billion cells.
  expect(at({ samples: [{ rows: ["999999999*1:0,0"] }] })).toEqual([
    "/samples/0/rows/0 expected at most 256 cells",
  ]);
  // Fields of another model would be ignored without a word.
  expect(at({ terrains: "ground" })[0]).toMatch(/unknown field "terrains"/);
});

test("renaming a tile set finds the files that name it", () => {
  const data = parseData(wfcKind, JSON.stringify(LOOP), "a.wfc.json");
  expect(wfcKind.assets?.(data)).toEqual([{ path: ["tileset"], asset: "roads.tileset.json" }]);
});

test("rules of a file wait for its tile set, and are others after an edit", async () => {
  const terrains: WfcDef = {
    tileset: "ground.tileset.json",
    model: "terrains",
    terrains: "ground",
  };
  const files: Record<string, object> = {
    "ground.wfc.json": terrains,
    "ground.tileset.json": MARCHING_DEF,
  };
  await runTest(
    Effect.gen(function* () {
      const platform = { fetchText: (path: string) => Effect.succeed(JSON.stringify(files[path])) };
      const app = yield* buildApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(tilemapPlugin({ files: platform }))
          .use(wfcPlugin({ files: platform })),
      );
      const wfc = app.get(WfcFiles);
      const rules = () => wfc.rules("ground.wfc.json");
      expect(rules()).toBeUndefined();
      yield* app.get(Assets).whenLoaded([wfc.file("ground.wfc.json")]);
      const before = rules();
      expect(before?.tiles("1:0,0")).toEqual(["1:0,0"]);
      expect(rules()).toBe(before);

      wfc.replaceRules("ground.wfc.json", { ...terrains, names: { dirt: "1:0,0" } });
      expect(rules()?.tiles("dirt")).toEqual(["1:0,0"]);
      const good = rules();
      expect(() =>
        wfc.replaceRules("ground.wfc.json", { ...terrains, names: { dirt: "x" } }),
      ).toThrow('"ground.wfc.json" names.dirt');
      expect(rules()).toBe(good);
    }),
  );
});

test("a broken file does not take the tile names of the others", () => {
  const text = wfcTypes(
    new Map([
      ["a.wfc.json", "{"],
      ["b.wfc.json", JSON.stringify(LOOP)],
    ]),
  );
  expect(text).toContain(`"a.wfc.json": never;`);
  expect(text).toContain(`"b.wfc.json": "ground" | "road" | "bend";`);
});
