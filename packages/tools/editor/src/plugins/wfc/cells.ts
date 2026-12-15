import type { Rect } from "@takten/math";
import { EMPTY, formatCell, packCell, unpackCell, type Pattern } from "@takten/tilemap";

/** The tiles of some cells without flips and turns, as files write them. */
export const tilesOf = (cells: ArrayLike<number>): readonly string[] => [
  ...new Set(
    Array.from(cells, (cell) =>
      formatCell(cell === EMPTY ? EMPTY : packCell({ ...unpackCell(cell), transform: 0 })),
    ),
  ),
];

export const isIn = (
  { x, y, width, height }: Rect,
  cell: Readonly<{ x: number; y: number }>,
): boolean => cell.x >= x && cell.y >= y && cell.x < x + width && cell.y < y + height;

/**
 * The tiles of painted samples that have the same one next to them on all four sides, such as a house on grass. How they
 * are turned has nothing to do with what is around them, unlike a road.
 */
export function standingAlone(samples: readonly Pattern[]): ReadonlySet<number> {
  /** Per tile and the one next to it, a bit for each side. */
  const sides = new Map<string, number>();
  const found = new Set<number>();
  for (const { width, height, cells } of samples) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const cell = cells[y * width + x] as number;
        for (const [side, dx, dy] of [
          [1, 1, 0],
          [2, 0, 1],
          [4, -1, 0],
          [8, 0, -1],
        ] as const) {
          const [nx, ny] = [x + dx, y + dy];
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const key = `${cell} ${cells[ny * width + nx]}`;
          const all = (sides.get(key) ?? 0) | side;
          sides.set(key, all);
          if (all === 15) found.add(cell);
        }
      }
    }
  }
  return found;
}
