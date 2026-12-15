import { mat2d, type Mat2d, type Vec2 } from "@takten/math";

import type { Viewport } from "./types";

/** Where a point in the space of `matrix` is in the world. */
export const toWorld = (matrix: Readonly<Mat2d>, x: number, y: number): Vec2 =>
  mat2d.transformPoint({ x: 0, y: 0 }, matrix, x, y);

/** A length or coordinate as a person would write it. */
export const onStep = (value: number, step: number) =>
  Number((Math.round(value / step) * step).toFixed(3)) + 0;

/** For short numbers: the largest of 1, 0.1, 0.01 and so on times `step` that is not more than `step` in the world. */
function stepBelow(step: number, scale: number): number {
  // A turned matrix has a scale of almost 1.
  const digits = Math.ceil(Math.log10(scale) - 1e-6);
  return step * 10 ** -Math.max(0, digits);
}

/** Where a point of the world is in the space of `matrix`, on the grid of the world. */
export function pointIn(viewport: Viewport, matrix: Readonly<Mat2d>, p: Vec2): Vec2 {
  const { x, y } = viewport.snap(p.x, p.y);
  const inverse = mat2d.invert(mat2d.identity(), matrix);
  const local = mat2d.transformPoint({ x: 0, y: 0 }, inverse, x, y);
  const { a, b, c, d } = matrix;
  const stepOf = (scale: number) => (viewport.snapping ? 0.001 : stepBelow(viewport.step, scale));
  return {
    x: onStep(local.x, stepOf(Math.hypot(a, b))),
    y: onStep(local.y, stepOf(Math.hypot(c, d))),
  };
}
