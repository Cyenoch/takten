import { expect, test } from "bun:test";
import { DataReader } from "@takten/assets";
import { readWfc, type WfcDef } from "@takten/procgen/tilemap";
import { parseCell, readPattern } from "@takten/tilemap";

import { standingAlone } from "./cells";
import { cornerProblem, withEdges, withName, withoutSample } from "./rulesModel";

const DEF: WfcDef = {
  tileset: "crypt.tileset.json",
  model: "neighbours",
  turn: true,
  samples: [{ rows: ["1:0,0 1:1,0", "1:1,0x 1:0,0"] }, { rows: ["1:0,0 1:2,0"] }],
  names: { wall: "1:0,0", door: "1:2,0" },
  symmetric: { wall: "all", "1:1,0": "both", door: "all" },
  weights: { door: 2 },
  constraints: [
    { name: "doors", count: ["door"], max: 3 },
    { name: "connected", path: { "1:1,0": ["left"], door: ["left", "right"] } },
  ],
  edges: ["wall"],
  onlyAtEdges: ["door"],
};
const read = (def: WfcDef) => readWfc(new DataReader(def, "test"));

test("a tile gets its new name everywhere in the file, and loses it again", () => {
  const renamed = read(withName(withName(DEF, "1:0,0", "rock"), "1:1,0", "floor"));
  expect(renamed.names).toEqual({ door: "1:2,0", rock: "1:0,0", floor: "1:1,0" });
  expect(renamed.edges).toEqual(["rock"]);
  expect(read(withName(DEF, "1:2,0", "gate")).onlyAtEdges).toEqual(["gate"]);
  expect(renamed.symmetric).toEqual({ rock: "all", floor: "both", door: "all" });
  expect(renamed.constraints?.[1]).toEqual({
    name: "connected",
    path: { floor: ["left"], door: ["left", "right"] },
  });
  expect(read(withName(renamed, "1:0,0", "")).edges).toEqual(["1:0,0"]);
});

test("removing a sample leaves a valid file without the tiles that only it had", () => {
  const left = read(withoutSample(DEF, 1));
  expect(left.names).toEqual({ wall: "1:0,0" });
  expect(left.weights).toBeUndefined();
  expect(left.constraints).toEqual([{ name: "connected", path: { "1:1,0": ["left"] } }]);
});

test("what the editor takes for a corner without tiles is what a file cannot have", () => {
  const none = { above: [], right: [], below: [], left: [] };
  const apart = { ...none, above: ["wall"], left: ["door"] };
  const meeting = { ...none, above: ["wall"], left: ["door", "wall"], below: ["door"] };
  expect(cornerProblem(apart)).toEqual(["above", "left"]);
  expect(() => read(withEdges(DEF, apart))).toThrow();
  expect(cornerProblem(meeting)).toBeNull();
  expect(read(withEdges(DEF, meeting)).edges).toBeDefined();
});

test("edges are written as one list when all four are the same, and not at all when none is limited", () => {
  const wall = ["wall"];
  const none = { above: [], right: [], below: [], left: [] };
  expect(read(withEdges(DEF, { above: wall, right: wall, below: wall, left: wall })).edges).toEqual(
    wall,
  );
  expect(read(withEdges(DEF, { ...none, above: wall })).edges).toEqual({ above: wall });
  expect("edges" in withEdges(DEF, none)).toBe(false);
});

test("a house on grass stays upright when rules turn the sample, a road does not", () => {
  const [grass, road, house] = ["1:0,0", "1:1,0", "1:2,0"];
  const sample = readPattern({
    rows: [
      `3*${grass} ${road} ${grass}`,
      `${grass} ${house} ${grass} ${road} ${grass}`,
      `3*${grass} ${road} ${grass}`,
    ],
  });
  const alone = standingAlone([sample]);
  expect(alone.has(parseCell(house))).toBe(true);
  expect(alone.has(parseCell(road))).toBe(false);
});
