import { describe, expect, test } from "bun:test";

import { mat2d } from "./index";

describe("mat2d.interpolate", () => {
  const trs = (x: number, rotation: number, sx: number, sy: number) =>
    mat2d.fromTRS(mat2d.identity(), x, 0, rotation, sx, sy);

  test("a spinning object keeps its size and turns the shorter way", () => {
    const m = mat2d.interpolate(mat2d.identity(), trs(0, 3, 2, 1), trs(10, -3, 2, 1), 0.5);
    const expected = trs(5, Math.PI, 2, 1);
    for (const k of ["a", "b", "c", "d", "tx", "ty"] as const) {
      expect(m[k]).toBeCloseTo(expected[k], 9);
    }
  });

  test("a mirror flip snaps instead of squashing the image to a line", () => {
    const m = mat2d.interpolate(mat2d.identity(), trs(0, 0, 1, 1), trs(10, 0, -1, 1), 0.5);
    expect(m.a).toBe(-1);
    expect(m.tx).toBe(5);
  });
});
