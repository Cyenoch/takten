import { expect, test } from "bun:test";
import { rayCapsuleDistance3D } from "./index";

const center = { x: 5, y: 2, z: -3 };
const forward = { x: 0, y: 0, z: -2 };

test("upright capsule distances use inclusive world metres across the side, seam and caps", () => {
  const cast = (y: number, x = 5, range = 10) =>
    rayCapsuleDistance3D({ x, y, z: 2 }, forward, range, center, 1, 2);
  expect(cast(2, 5, 4)).toBe(4);
  expect(cast(2, 5, 3.999999)).toBeUndefined();
  expect(cast(2, 6)).toBe(5);
  expect(cast(2, 6.0000001)).toBeUndefined();
  expect(cast(4)).toBe(4);
  expect(cast(0)).toBe(4);
  expect(cast(-1)).toBe(5);
  expect(cast(5)).toBe(5);
  expect(cast(4.6)).toBeCloseTo(4.2, 10);
  expect(cast(-0.6)).toBeCloseTo(4.2, 10);
  expect(rayCapsuleDistance3D(center, forward, 0, center, 1, 2)).toBe(0);
  expect(rayCapsuleDistance3D({ ...center, y: 5 }, forward, 0, center, 1, 2)).toBe(0);
});

test("axial, oblique and degenerate sphere intersections use the first forward contact", () => {
  const above = { ...center, y: 8 };
  const down = { x: 0, y: -10, z: 0 };
  expect(rayCapsuleDistance3D(above, down, 3, center, 1, 2)).toBe(3);
  expect(rayCapsuleDistance3D(above, down, 5, center, 1, 0)).toBe(5);
  expect(rayCapsuleDistance3D({ ...above, x: 6 }, down, 4, center, 1, 2)).toBe(4);
  expect(rayCapsuleDistance3D({ ...above, x: 7 }, down, 10, center, 1, 2)).toBeUndefined();
  expect(rayCapsuleDistance3D(above, { ...down, y: 1 }, 10, center, 1, 2)).toBeUndefined();
  const start = { ...center, x: 8, z: 1 };
  for (const scale of [1, 1e-250, 1e250]) {
    expect(
      rayCapsuleDistance3D(start, { x: -3 * scale, y: 0, z: -4 * scale }, 4, center, 1, 0),
    ).toBeCloseTo(4, 12);
  }
});

test("ray and shape boundaries reject non-finite values and invalid dimensions", () => {
  const cast = (metres = 5, radius = 1, halfHeight = 1, direction = forward) =>
    rayCapsuleDistance3D(center, direction, metres, center, radius, halfHeight);
  expect(() => cast(-1)).toThrow();
  expect(() => cast(Infinity)).toThrow();
  expect(() => cast(5, 0)).toThrow();
  expect(() => cast(5, NaN)).toThrow();
  expect(() => cast(5, 1, -1)).toThrow();
  expect(() => cast(5, 1, 1, { ...forward, z: 0 })).toThrow();
  expect(() => cast(5, 1, 1, { ...forward, z: Infinity })).toThrow();
});
