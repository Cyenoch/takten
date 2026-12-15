/**
 * What a cell holds, as one unsigned 32-bit integer: 8 bits column and 8 bits row in the atlas, 5 bits alternative,
 * 8 bits source, 3 bits transform. 0 is an empty cell.
 */
export const EMPTY = 0;

export const FLIP_X = 1;
export const FLIP_Y = 2;
/** Swaps x and y, before the flips. */
export const TRANSPOSE = 4;

export const MAX_SOURCES = 255;
export const MAX_ATLAS_CELLS = 256;
export const MAX_ALTERNATIVE = 31;

const TRANSFORM_SHIFT = 29;
const TILE_MASK = 0x1fffffff;

export interface TileRef {
  /** Id of the atlas in the tile set, 1 to 255. */
  readonly source: number;
  readonly column: number;
  readonly row: number;
  /** 0 is the tile itself. */
  readonly alternative?: number;
  /** Sum of `FLIP_X`, `FLIP_Y` and `TRANSPOSE`. */
  readonly transform?: number;
}

const inRange = (v: number, min: number, max: number): boolean =>
  Number.isInteger(v) && v >= min && v <= max;

export function packCell(ref: TileRef): number {
  const { source, column, row, alternative = 0, transform = 0 } = ref;
  if (
    !inRange(source, 1, MAX_SOURCES) ||
    !inRange(column, 0, MAX_ATLAS_CELLS - 1) ||
    !inRange(row, 0, MAX_ATLAS_CELLS - 1) ||
    !inRange(alternative, 0, MAX_ALTERNATIVE) ||
    !inRange(transform, 0, 7)
  ) {
    throw new Error(
      `[tilemap] no such tile: source ${source}, column ${column}, row ${row}, alternative ${alternative}, transform ${transform}`,
    );
  }
  return (
    ((transform << TRANSFORM_SHIFT) |
      (source << 21) |
      (alternative << 16) |
      (row << 8) |
      column) >>>
    0
  );
}

export const cellSource = (cell: number): number => (cell >>> 21) & 0xff;
export const cellColumn = (cell: number): number => cell & 0xff;
export const cellRow = (cell: number): number => (cell >>> 8) & 0xff;
export const cellAlternative = (cell: number): number => (cell >>> 16) & 0x1f;
export const cellTransform = (cell: number): number => cell >>> TRANSFORM_SHIFT;
/** The opposite of `packCell`. An empty cell has source 0. */
export const unpackCell = (cell: number): Required<TileRef> => ({
  source: cellSource(cell),
  column: cellColumn(cell),
  row: cellRow(cell),
  alternative: cellAlternative(cell),
  transform: cellTransform(cell),
});

/** The cell without flips: two cells with the same one show the same tile. */
export const cellTile = (cell: number): number => cell & TILE_MASK;
export const withTransform = (cell: number, transform: number): number =>
  (cellTile(cell) | (transform << TRANSFORM_SHIFT)) >>> 0;

/** The transform that does `inner` first, then `outer`. */
export function composeTransforms(outer: number, inner: number): number {
  const swapped = (outer & TRANSPOSE) !== 0;
  const innerX = (inner & (swapped ? FLIP_Y : FLIP_X)) !== 0 ? FLIP_X : 0;
  const innerY = (inner & (swapped ? FLIP_X : FLIP_Y)) !== 0 ? FLIP_Y : 0;
  return ((outer ^ inner) & TRANSPOSE) | ((outer & 3) ^ (innerX | innerY));
}

/** A quarter turn clockwise on screen. */
export const ROTATE_90 = TRANSPOSE | FLIP_X;

/** Brush rotation and mirroring: applies `transform` on top of what the cell already does. Empty cells stay empty. */
export const transformCell = (cell: number, transform: number): number =>
  cell === EMPTY ? EMPTY : withTransform(cell, composeTransforms(transform, cellTransform(cell)));

const TRANSFORM_LETTERS = [
  ["t", TRANSPOSE],
  ["x", FLIP_X],
  ["y", FLIP_Y],
] as const;

/** `"1:4,2"`, with an alternative `"1:4,2/3"`, flipped `"1:4,2x"`; `"."` is empty. */
export function formatCell(cell: number): string {
  if (cell === EMPTY) return ".";
  const alternative = cellAlternative(cell);
  const transform = cellTransform(cell);
  let text = `${cellSource(cell)}:${cellColumn(cell)},${cellRow(cell)}`;
  if (alternative !== 0) text += `/${alternative}`;
  for (const [letter, bit] of TRANSFORM_LETTERS) if (transform & bit) text += letter;
  return text;
}

export function parseCell(text: string): number {
  if (text === ".") return EMPTY;
  const m = /^(\d+):(\d+),(\d+)(?:\/(\d+))?(t?)(x?)(y?)$/.exec(text);
  if (!m) throw new Error(`expected a tile like "1:4,2", got "${text}"`);
  return packCell({
    source: Number(m[1]),
    column: Number(m[2]),
    row: Number(m[3]),
    alternative: Number(m[4] ?? 0),
    transform: (m[5] ? TRANSPOSE : 0) | (m[6] ? FLIP_X : 0) | (m[7] ? FLIP_Y : 0),
  });
}
