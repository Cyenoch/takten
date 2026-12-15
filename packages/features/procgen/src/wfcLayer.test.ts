import { expect, test } from "bun:test";

import { EMPTY, parseCell } from "@takten/tilemap";

import { finish } from "./steps";
import { blockOfSteps, compileWfc, fillLayer, neighboursIn, type LayerFill } from "./tilemap";

const GROUND = "1:0,0";
const ROAD = "1:1,0t";
/** Roads that go on until they meet again: nothing ends one. */
const rules = compileWfc({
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
  symmetric: { "1:0,0": "all", "1:1,0": "both", "1:2,0": "rising" },
});

/** A map of `G`round and roads (`-`); unknown tiles are `?`, and nothing is painted at `.`. */
function mapOf(rows: readonly string[], region: LayerFill["region"]): LayerFill {
  const tiles: Record<string, string> = { G: GROUND, "-": ROAD, "?": "1:9,9" };
  const cells = rows.map((row) => [...row].map((c) => (tiles[c] ? parseCell(tiles[c]) : EMPTY)));
  return {
    rules,
    cells: { get: (x, y) => cells[y]?.[x] ?? EMPTY },
    area: { x: 0, y: 0, width: (rows[0] as string).length, height: rows.length },
    region,
    seed: 1,
  };
}

test("a road that cannot go on where the region ends is a seam, one that goes on is none", () => {
  const seams = (middle: string) => {
    const region = { x: 1, y: 1, width: 2, height: 1 };
    const result = fillLayer(mapOf(["GGGG", middle, "GGGG"], region));
    if (!result.ok) throw new Error(result.reason);
    return result.seams;
  };
  expect(seams("-..-")).toEqual([]);
  expect(seams("G...")).toEqual([]);
  expect(seams("-..G")).toMatchObject([{ isUnknown: false }]);
  expect(seams("G..?")).toEqual([{ cell: { x: 2, y: 1 }, side: "right", isUnknown: true }]);
});

test("with patterns, a road that ends at the border is one seam, where it ends", () => {
  const wide = compileWfc({
    ...rules.def,
    model: "patterns",
    samples: [
      {
        rows: [
          ...Array(3).fill("10*1:0,0"),
          "3*1:0,0 1:2,0y 2*1:1,0t 1:2,0xy 3*1:0,0",
          ...Array(2).fill("3*1:0,0 1:1,0 2*1:0,0 1:1,0 3*1:0,0"),
          "3*1:0,0 1:2,0 2*1:1,0t 1:2,0x 3*1:0,0",
          ...Array(3).fill("10*1:0,0"),
        ],
      },
    ],
  });
  const ground = Array<string>(3).fill("GGGGGGGGG");
  const region = { x: 3, y: 2, width: 3, height: 3 };
  const map = mapOf([...ground, "---...GGG", ...ground], region);
  expect(fillLayer({ ...map, rules: wide })).toMatchObject({
    ok: true,
    seams: [{ cell: { x: 3, y: 3 }, side: "left", isUnknown: false }],
  });
});

test("what is named as in the way of a fill is enough to take away", () => {
  // The road has to go on at (4, 1), and there is ground on its three other sides.
  const around = [
    { x: 4, y: 0 },
    { x: 3, y: 1 },
    { x: 5, y: 1 },
    { x: 4, y: 2 },
  ];
  const whole = { x: 0, y: 0, width: 6, height: 3 };
  const fill = {
    ...mapOf(["GGGGGG", "GGGG.-", "GGGGGG"], whole),
    keep: [{ x: 0, y: 0 }, ...around],
  };
  expect(fillLayer(fill).ok).toBe(false);
  expect(finish(blockOfSteps(fill))).toEqual({ kind: "keep", cells: around, takesAll: false });

  const count = { name: "many", count: [ROAD], min: 19 };
  const strict = { ...rules, options: { ...rules.options, constraints: [count] } };
  expect(finish(blockOfSteps({ ...fill, keep: [], rules: strict }))).toEqual({
    kind: "constraints",
    names: ["many"],
    takesAll: false,
  });
  // Neither can hold, and the third has nothing to do with it.
  const none = { name: "none", count: [GROUND, ROAD], max: 0 };
  const few = { name: "few", count: [ROAD], max: 12 };
  const both = { ...rules, options: { ...rules.options, constraints: [few, count, none] } };
  expect(finish(blockOfSteps({ ...fill, keep: [], rules: both }))).toEqual({
    kind: "constraints",
    names: ["many", "none"],
    takesAll: true,
  });
});

test("the neighbours of a tile are those it has in the samples, turned with it", () => {
  const { right, below } = neighboursIn(rules, ROAD);
  // A road goes on to its right, straight or in a bend, and has ground below.
  expect(right).not.toContain(GROUND);
  expect(right).toHaveLength(3);
  expect(below).toEqual([GROUND]);
});
