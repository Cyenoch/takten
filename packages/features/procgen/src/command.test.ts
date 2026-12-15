import { expect, test } from "bun:test";

import {
  CommandError,
  EditSession,
  parseData,
  projectCommands,
  type DataKind,
  type DataRoot,
} from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import { EMPTY, formatCell, parseCell } from "@takten/tilemap";
import { tilemapKind, tilesetKind } from "@takten/tilemap/authoring";
import { tilemapOf } from "@takten/tilemap/editing";

import { explainTiles, generateTiles, wfcKind } from "./authoring";
import type { WfcDef } from "./tilemap";

const MAP = "assets/crypt.tilemap.json";
const RULES = "assets/crypt.wfc.json";
const CRYPT: WfcDef = {
  tileset: "crypt.tileset.json",
  model: "patterns",
  turn: true,
  mirror: true,
  samples: [
    {
      rows: [
        "12*1:0,0",
        "1:0,0 4*1:1,0 1:0,0 5*1:1,0 1:0,0",
        "1:0,0 4*1:1,0 1:0,0 5*1:1,0 1:0,0",
        "1:0,0 10*1:1,0 1:0,0",
        "1:0,0 4*1:1,0 1:0,0 5*1:1,0 1:0,0",
        "3*1:0,0 1:1,0 4*1:0,0 1:1,0 3*1:0,0",
        "1:0,0 6*1:1,0 1:0,0 3*1:1,0 1:0,0",
        "1:0,0 6*1:1,0 1:0,0 3*1:1,0 1:0,0",
        "1:0,0 10*1:1,0 1:0,0",
        "12*1:0,0",
      ],
    },
  ],
  names: { wall: "1:0,0", floor: "1:1,0" },
  symmetric: { wall: "all", floor: "all" },
  edges: ["wall"],
};

function sessionWith(rules: object, layer: object = {}) {
  const read = (kind: DataKind, file: string, content: object): [string, DataRoot] => [
    file,
    parseData(kind, JSON.stringify(content), file),
  ];
  const registry = new ComponentRegistry();
  const kinds = [tilemapKind, tilesetKind, wfcKind];
  return new EditSession({
    registry,
    documents: new Map(),
    data: new Map([
      read(tilemapKind, MAP, {
        layers: [{ name: "ground", tileset: "crypt.tileset.json", ...layer }],
      }),
      read(wfcKind, RULES, rules),
    ]),
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds, commands: [generateTiles] }),
  });
}
const layerIn = (session: EditSession) => {
  const [layer] = tilemapOf(session.data.get(MAP) as DataRoot).layers;
  if (!layer) throw new Error("no layer");
  return layer;
};
const base = { file: MAP, layer: "ground", rules: RULES };
const messageOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof CommandError) return error.message;
    throw error;
  }
  throw new Error("expected an error");
};

test("a region is filled as one undo step, closed at the edge of the map, and later made again", () => {
  const session = sessionWith(CRYPT);
  const whole = { x: -4, y: 2, width: 20, height: 16 };
  session.run("wfc.generate", { ...base, region: whole, seed: 3 }, "user:a");
  const first = layerIn(session);
  for (let y = 2; y < 18; y++) {
    for (let x = -4; x < 16; x++) {
      const isEdge = x === -4 || y === 2 || x === 15 || y === 17;
      expect([x, y, first.get(x, y)]).not.toEqual([x, y, EMPTY]);
      if (isEdge) expect([x, y, formatCell(first.get(x, y))]).toEqual([x, y, "1:0,0"]);
    }
  }

  const region = { x: 1, y: 5, width: 9, height: 8 };
  const keep = { x: 4, y: 8 };
  session.run("wfc.generate", { ...base, region, keep: [keep], seed: 4 }, "user:a");
  const second = layerIn(session);
  let changed = 0;
  for (let y = 2; y < 18; y++) {
    for (let x = -4; x < 16; x++) {
      const isIn = x >= 1 && x < 10 && y >= 5 && y < 13 && (x !== 4 || y !== 8);
      if (first.get(x, y) === second.get(x, y)) continue;
      changed++;
      expect([x, y, isIn]).toEqual([x, y, true]);
    }
  }
  expect(changed).toBeGreaterThan(0);
  session.undo("user:a");
  expect(layerIn(session).get(5, 8)).toBe(first.get(5, 8));
  session.undo("user:a");
  expect(layerIn(session).get(0, 5)).toBe(EMPTY);
});

test("a region that cannot be filled changes nothing and says where and why", () => {
  const session = sessionWith({
    ...CRYPT,
    constraints: [{ name: "big", count: ["floor"], min: 60 }],
  });
  const before = session.data;
  const region = { x: 0, y: 0, width: 9, height: 9 };
  expect(messageOf(() => session.run("wfc.generate", { ...base, region }, "user:a"))).toMatch(
    /The constraint "big" needs at least 60 cells, and only 49 [^]*It works without the constraint "big"/,
  );
  expect(session.data).toBe(before);
});

test("tiles that the rules do not know do not stand in the way", () => {
  // A statue beside the region, and another tile set's worth of nothing around it.
  const session = sessionWith(CRYPT);
  session.run(
    "tilemap.paint",
    { file: MAP, layer: "ground", rows: [{ x: 0, y: 3, tiles: "1:9,9" }] },
    "user:a",
  );
  const region = { x: 1, y: 0, width: 8, height: 8 };
  session.run("wfc.generate", { ...base, region }, "user:a");
  expect(layerIn(session).get(0, 3)).toBe(parseCell("1:9,9"));
  expect(layerIn(session).get(1, 3)).not.toBe(EMPTY);
  expect(explainTiles(session.data, "assets", { ...base, region })).toBe(
    "(1, 3) does not fit the tile on the left: the rules don't have that tile.",
  );
  const again = { ...base, region: { x: 0, y: 2, width: 4, height: 4 }, keep: [{ x: 0, y: 3 }] };
  expect(messageOf(() => session.run("wfc.generate", again, "user:a"))).toMatch(
    /\(0, 3\) cannot stay: the rules have no tile "1:9,9"/,
  );
});

test("surroundings that the rules cannot continue stay and do not stand in the way", () => {
  // The rules know both tiles, but no checkerboard of them.
  const session = sessionWith(CRYPT);
  const rows = Array.from({ length: 8 }, (_, y) => ({
    x: 0,
    y,
    tiles: y % 2 === 0 ? "1:0,0 1:1,0" : "1:1,0 1:0,0",
  }));
  session.run("tilemap.paint", { file: MAP, layer: "ground", rows }, "user:a");
  const before = layerIn(session);
  session.run("wfc.generate", { ...base, region: { x: 2, y: 0, width: 8, height: 8 } }, "user:a");
  const after = layerIn(session);
  for (let y = 0; y < 8; y++) {
    expect([after.get(0, y), after.get(1, y)]).toEqual([before.get(0, y), before.get(1, y)]);
    expect(after.get(2, y)).not.toBe(EMPTY);
  }
});

test("a command that would take long gives up and says what to do", () => {
  // Nearly no way through narrow walls keeps to both.
  const session = sessionWith({
    ...CRYPT,
    constraints: [{ path: ["floor"] }, { count: ["floor"], min: 1500, max: 1501 }],
    maxBacktracks: 1e7,
  });
  const run = (side: number) =>
    session.run(
      "wfc.generate",
      { ...base, region: { x: 0, y: 0, width: side, height: side } },
      "user:a",
    );
  expect(messageOf(() => run(64))).toMatch(/gave up on 64x64 cells.*use a smaller region/);
  expect(messageOf(() => run(65))).toMatch(/more than 4096 cells; make it in parts/);
});

test("a cell of a finished map is explained by reading only", () => {
  const session = sessionWith(CRYPT);
  const region = { x: 10, y: 10, width: 9, height: 9 };
  const text = explainTiles(session.data, "assets", { ...base, region, cell: { x: 10, y: 14 } });
  expect(text).toMatch(
    /^\(10, 14\) is "wall"\n\(10, 14\) is at the edge of the map and can only be "wall"/,
  );
});

test("rules files alone bring only the commands that write rules; wfc.generate needs maps and tile sets as well", () => {
  const registry = new ComponentRegistry();
  const names = projectCommands({ registry, dataKinds: [tilesetKind, wfcKind] }).map(
    ({ name }) => name,
  );
  expect(names).toEqual(["tilemap.createTileset", "wfc.createRules", "wfc.addSamples"]);
  expect(() =>
    projectCommands({ registry, dataKinds: [tilesetKind, wfcKind], commands: [generateTiles] }),
  ).toThrow(
    'wfc.generate needs the formats ".tilemap.json", ".tileset.json", ".wfc.json" in `dataKinds`; missing: ".tilemap.json"',
  );
});
