import { describe, expect, test } from "bun:test";

import { createRng, decomposeTRS, mat2d, polygonArea, triangulate } from "./index";

/** Sum of the triangles' areas; fails on any that is flipped or empty. */
function coveredArea(points: readonly number[], indices: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const corners = indices.slice(i, i + 3).flatMap((v) => points.slice(2 * v, 2 * v + 2));
    const area = polygonArea(corners);
    expect(area).toBeGreaterThan(0);
    sum += area;
  }
  return sum;
}

const reversed = (points: readonly number[]): number[] => {
  const out: number[] = [];
  for (let i = points.length - 2; i >= 0; i -= 2) out.push(points[i]!, points[i + 1]!);
  return out;
};

const L_SHAPE = [0, 0, 20, 0, 20, 10, 10, 10, 10, 30, 0, 30];
const SQUARE = [0, 0, 100, 0, 100, 100, 0, 100];

describe("triangulate", () => {
  test.each([
    ["convex", SQUARE],
    ["L", L_SHAPE],
    ["arrow", [0, 0, 10, 5, 0, 10, 4, 5]],
    ["comb", [0, 0, 70, 0, 70, 50, 60, 10, 50, 50, 40, 10, 30, 50, 20, 10, 10, 50]],
    ["points on a straight edge", [0, 0, 5, 0, 10, 0, 10, 10, 5, 10, 0, 10]],
  ])("%s: covers the polygon exactly once in both windings", (_name, points) => {
    const area = Math.abs(polygonArea(points));
    for (const ring of [points, reversed(points)]) {
      const indices = triangulate(ring);
      expect(indices).toHaveLength((ring.length / 2 - 2) * 3);
      expect(coveredArea(ring, indices)).toBeCloseTo(area, 9);
    }
  });

  test("random star-shaped outlines with many reflex corners", () => {
    const rng = createRng(7);
    for (let round = 0; round < 200; round++) {
      const n = 5 + Math.floor(rng() * 40);
      const points: number[] = [];
      for (let i = 0; i < n; i++) {
        const angle = (i / n) * 2 * Math.PI;
        const radius = 10 + rng() * 90;
        points.push(Math.cos(angle) * radius, Math.sin(angle) * radius);
      }
      const indices = triangulate(points);
      expect(indices).toHaveLength((n - 2) * 3);
      expect(coveredArea(points, indices)).toBeCloseTo(polygonArea(points), 6);
    }
  });

  test("holes stay empty, whatever their winding and however many share a side", () => {
    const hole = (x: number, y: number) => [x, y, x + 10, y, x + 10, y + 10, x, y + 10];
    const holes = [hole(10, 10), reversed(hole(40, 10)), hole(70, 10), hole(40, 60)];
    const points = [...SQUARE, ...holes.flat()];
    expect(coveredArea(points, triangulate(SQUARE, holes))).toBeCloseTo(10000 - 400, 9);
  });

  test("rejects outlines it cannot fill", () => {
    expect(() => triangulate([0, 0, 1, 1])).toThrow("at least 3");
    expect(() => triangulate([0, 0, Number.NaN, 0, 1, 1])).toThrow("coordinate 2");
    expect(() => triangulate(SQUARE, [[200, 0, 210, 0, 210, 10]])).toThrow("hole");
  });
});

describe("decomposeTRS", () => {
  const out = { x: 0, y: 0, rotation: 0, scaleX: 0, scaleY: 0, shear: 0 };

  test("gives back what fromTRS was made of, also for a mirrored one", () => {
    for (const scaleY of [3, -3]) {
      decomposeTRS(out, mat2d.fromTRS(mat2d.identity(), 5, 6, 0.7, 2, scaleY));
      expect(out.rotation).toBeCloseTo(0.7, 12);
      expect(out.scaleX).toBeCloseTo(2, 12);
      expect(out.scaleY).toBeCloseTo(scaleY, 12);
      expect(out.shear).toBeCloseTo(0, 12);
      expect([out.x, out.y]).toEqual([5, 6]);
    }
  });

  test("reports the shear a rotation inside an uneven scale leaves", () => {
    const uneven = mat2d.fromTRS(mat2d.identity(), 0, 0, 0, 4, 1);
    const turned = mat2d.fromTRS(mat2d.identity(), 0, 0, Math.PI / 4, 1, 1);
    expect(
      Math.abs(decomposeTRS(out, mat2d.multiply(uneven, uneven, turned)).shear),
    ).toBeGreaterThan(0.5);
  });
});
