import { expect, test } from "bun:test";

import { align, type Box } from "./align";

/** 20 wide and 40 high, standing on its origin. */
const standing = (x: number, y: number): Box => ({
  rect: { x: x - 10, y: y - 40, width: 20, height: 40 },
  origin: { x, y },
});

test("what is nearly level with another one becomes level with it, and only on that axis", () => {
  const { x, y, guides } = align(standing(0, 103), [standing(300, 100)], 5);
  expect([x, y]).toEqual([null, -3]);
  // From the left edge of the one to the right edge of the other.
  expect(guides).toContainEqual({ from: { x: -10, y: 100 }, to: { x: 310, y: 100 } });
});

test("it goes to the nearest of several, and not at all if all of them are too far away", () => {
  const others = [standing(304, 500), standing(298, 900)];
  expect(align(standing(300, 0), others, 5).x).toBe(-2);
  expect(align(standing(300, 0), others, 1)).toEqual({ x: null, y: null, guides: [] });
});

test("edges do not line up with middles or origins", () => {
  const wide: Box = { rect: { x: 0, y: 0, width: 200, height: 10 }, origin: { x: 60, y: 5 } };
  // Its left edge is at 61, beside the origin of the other one.
  expect(align(standing(71, 500), [wide], 4).x).toBeNull();
});
