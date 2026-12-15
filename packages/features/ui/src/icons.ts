/** Strokes in a 24 x 24 square, as x, y, x, y, ... Round ends and joins. */
export interface IconShape {
  readonly strokes: readonly (readonly number[])[];
  /** Line width in the same units. */
  readonly width: number;
}

const icon = (...strokes: readonly (readonly number[])[]): IconShape => ({ strokes, width: 2.5 });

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
} as const satisfies Readonly<Record<string, IconShape>>;

export type IconName = keyof typeof icons;
