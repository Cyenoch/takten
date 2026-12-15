import { expect, test } from "bun:test";
import { mat2d } from "@takten/math";

import { pointIn, toWorld } from "./points";
import type { Viewport } from "./types";

const viewport = (grid: number | null, step = 1) =>
  ({
    snapping: grid !== null,
    step: grid ?? step,
    snap: (x: number, y: number) =>
      grid === null ? { x, y } : { x: Math.round(x / grid) * grid, y: Math.round(y / grid) * grid },
  }) as Viewport;

const place = (rotation: number, scaleX: number, scaleY: number) =>
  mat2d.fromTRS(mat2d.identity(), 1200.5, 700, rotation, scaleX, scaleY);

const decimals = (value: number) => `${value}`.split(".")[1]?.length ?? 0;

test("a dragged point stays within a pixel of the pointer, with no more digits than that takes", () => {
  for (const [scaleX, scaleY, digitsX, digitsY] of [
    [1, 1, 0, 0],
    [0.5, 0.5, 0, 0],
    [4, 4, 1, 1],
    [10, 1, 1, 0],
    [0.25, -30, 0, 2],
  ] as const) {
    for (const rotation of [0, 0.3, Math.PI / 6, 2]) {
      const matrix = place(rotation, scaleX, scaleY);
      for (let i = 0; i < 40; i++) {
        const pointer = { x: 1100 + i * 7.37, y: 640 + i * 3.19 };
        const { x, y } = pointIn(viewport(null), matrix, pointer);
        const at = toWorld(matrix, x, y);
        expect(Math.hypot(at.x - pointer.x, at.y - pointer.y)).toBeLessThan(1);
        expect(decimals(x)).toBeLessThanOrEqual(digitsX);
        expect(decimals(y)).toBeLessThanOrEqual(digitsY);
      }
    }
  }
});

test("on the grid it is a point of the grid of the world", () => {
  const matrix = place(0, 4, 3);
  const { x, y } = pointIn(viewport(16), matrix, { x: 1291, y: 771 });
  const at = toWorld(matrix, x, y);
  expect(at.x).toBeCloseTo(1296, 1);
  expect(at.y).toBeCloseTo(768, 1);
});
