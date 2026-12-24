import type { Rect } from "@takten/math";
import { fitIconPath, type IconPathOptions } from "./vectorPath";

/** Strokes in a 24 x 24 square, as x, y, x, y, ... Round ends and joins. */
export interface IconShape {
  readonly strokes: readonly (readonly number[])[];
  /** Line width in the same units. */
  readonly width: number;
}

const icon = (...strokes: readonly (readonly number[])[]): IconShape => ({ strokes, width: 2.5 });

/**
 * Compiles an SVG path string with an arbitrary (possibly non-square) `viewBox` uniformly into
 * a 24 × 24 stroke `IconShape` within 0.125 UI unit chord error.
 */
export function iconPath(d: string, viewBox: Rect, options?: IconPathOptions): IconShape {
  return fitIconPath(d, viewBox, options);
}

/** What the widgets need. Games draw their own from textures, or pass any `IconShape` to `Icon`. */
export const icons = {
  check: icon([5, 12.5, 10, 17.5, 19, 7]),
  close: icon([6, 6, 18, 18], [18, 6, 6, 18]),
  minus: icon([5, 12, 19, 12]),
  plus: icon([5, 12, 19, 12], [12, 5, 12, 19]),
  undo: icon([8, 4, 4, 8, 8, 12], [4, 8, 14, 8, 17.5, 9.5, 19, 13, 17.5, 16.5, 14, 18, 8, 18]),
  size: icon([14, 4, 20, 4, 20, 10], [10, 20, 4, 20, 4, 14], [20, 4, 14, 10], [4, 20, 10, 14]),
  opacity: icon(
    [12, 3, 18, 11, 18, 15, 15.5, 19, 12, 20.5, 8.5, 19, 6, 15, 6, 11, 12, 3],
    [12, 12, 12, 16],
  ),
  pointer: icon([5, 5, 20, 12, 5, 19, 9, 12, 5, 5]),
  chevronUp: icon([6, 15, 12, 9, 18, 15]),
  chevronDown: icon([6, 9, 12, 15, 18, 9]),
  chevronLeft: icon([15, 6, 9, 12, 15, 18]),
  chevronRight: icon([9, 6, 15, 12, 9, 18]),
  direction: icon([20, 12, 5, 5, 10, 12, 5, 19, 20, 12]),
  aim: icon(
    [
      12, 4, 9.264, 4.482, 6.858, 5.872, 5.072, 8, 4.122, 10.611, 4.122, 13.389, 5.072, 16, 6.858,
      18.128, 9.264, 19.518, 12, 20, 14.736, 19.518, 17.142, 18.128, 18.928, 16, 19.878, 13.389,
      19.878, 10.611, 18.928, 8, 17.142, 5.872, 14.736, 4.482, 12, 4,
    ],
    [12, 2, 12, 6],
    [12, 18, 12, 22],
    [2, 12, 6, 12],
    [18, 12, 22, 12],
  ),
  ammunition: icon(
    [
      8, 20, 8, 11, 8.344, 8.203, 9.25, 5.875, 10.531, 4.109, 12, 3, 13.469, 4.109, 14.75, 5.875,
      15.656, 8.203, 16, 11, 16, 20, 8, 20,
    ],
    [8, 14, 16, 14],
  ),
  pack: icon(
    [6, 9, 18, 9, 18, 20, 6, 20, 6, 9],
    [9, 9, 9, 6, 9.402, 4.5, 10.5, 3.402, 12, 3, 13.5, 3.402, 14.598, 4.5, 15, 6, 15, 9],
    [9, 14, 15, 14],
  ),
  map: icon(
    [3, 6, 9, 4, 15, 6, 21, 4, 21, 18, 15, 20, 9, 18, 3, 20, 3, 6],
    [9, 4, 9, 18],
    [15, 6, 15, 20],
  ),
  sound: icon(
    [4, 10, 8, 10, 13, 6, 13, 18, 8, 14, 4, 14, 4, 10],
    [16.5, 9, 17.433, 10.373, 17.761, 12, 17.433, 13.627, 16.5, 15],
    [19, 6.5, 20.505, 8.444, 21.3, 10.771, 21.3, 13.229, 20.505, 15.556, 19, 17.5],
  ),
} as const satisfies Readonly<Record<string, IconShape>>;

export type IconName = keyof typeof icons;
