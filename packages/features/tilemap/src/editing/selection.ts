import type { Rect } from "@takten/math";

import { EMPTY } from "../cell";
import {
  copyPattern,
  type CellChange,
  type CellPosition,
  type CellReader,
  type Pattern,
} from "../edit";
import type { Grid } from "../grid";

const keyOf = (x: number, y: number): string => `${x},${y}`;

/** The cells of the rectangle that two of its corners span. */
export function rectangleCells(a: CellPosition, b: CellPosition): CellPosition[] {
  const [x, y] = [Math.min(a.x, b.x), Math.min(a.y, b.y)];
  const width = Math.abs(a.x - b.x) + 1;
  return Array.from({ length: width * (Math.abs(a.y - b.y) + 1) }, (_, i) => ({
    x: x + (i % width),
    y: y + Math.floor(i / width),
  }));
}

/** The box around cells, or undefined without any. */
function boxAround(cells: readonly CellPosition[]): Rect | undefined {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { x, y } of cells) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  if (left > right) return undefined;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

/** Selected cells as a pattern, with nothing where the cells between them are. Undefined if all are empty. */
export function copyCells(
  layer: CellReader,
  grid: Grid,
  cells: readonly CellPosition[],
): Pattern | undefined {
  const filled = cells.filter(({ x, y }) => layer.get(x, y) !== EMPTY);
  const box = boxAround(filled);
  if (!box) return undefined;
  const selected = new Set(filled.map(({ x, y }) => keyOf(x, y)));
  const only = {
    get: (x: number, y: number) => (selected.has(keyOf(x, y)) ? layer.get(x, y) : EMPTY),
  };
  // On offset grids a straight block of cells is a slanted one of the pattern, by at most half a cell.
  const offset = grid.def.offset !== undefined;
  const block = offset
    ? { x: box.x - 1, y: box.y - 1, width: box.width + 2, height: box.height + 2 }
    : box;
  return offset ? trimmed(copyPattern(only, grid, block), grid) : copyPattern(only, grid, block);
}

/** Without empty columns and rows around it. Offset grids keep the parity of the first line. */
function trimmed({ width, height, cells }: Pattern, grid: Grid): Pattern {
  const used = boxAround(
    Array.from({ length: width * height }, (_, i) => ({
      x: i % width,
      y: Math.floor(i / width),
    })).filter(({ x, y }) => cells[y * width + x] !== EMPTY),
  ) as Rect;
  const rows = grid.def.offset?.endsWith("Rows") === true;
  const x = rows ? used.x : used.x - (used.x % 2);
  const y = rows ? used.y - (used.y % 2) : used.y;
  const [w, h] = [used.x + used.width - x, used.y + used.height - y];
  return {
    width: w,
    height: h,
    cells: Array.from(
      { length: w * h },
      (_, i) => cells[(y + Math.floor(i / w)) * width + x + (i % w)] as number,
    ),
  };
}

export interface MovedCells {
  readonly changes: readonly CellChange[];
  /** Where the selection is afterwards. */
  readonly cells: readonly CellPosition[];
}

/** Moves selected cells by the way from one cell to another. Empty ones leave what is there. */
export function moveCells(
  layer: CellReader,
  grid: Grid,
  cells: readonly CellPosition[],
  from: CellPosition,
  to: CellPosition,
): MovedCells {
  const a = grid.cellToLocal({ x: 0, y: 0 }, from.x, from.y);
  const b = grid.cellToLocal({ x: 0, y: 0 }, to.x, to.y);
  const target = ({ x, y }: CellPosition): CellPosition => {
    const at = grid.cellToLocal({ x: 0, y: 0 }, x, y);
    return grid.localToCell({ x: 0, y: 0 }, at.x + b.x - a.x, at.y + b.y - a.y);
  };
  const after = new Map(cells.map((p) => [keyOf(p.x, p.y), { ...p, after: EMPTY }]));
  const moved = cells.map(target);
  cells.forEach(({ x, y }, i) => {
    const cell = layer.get(x, y);
    const { x: tx, y: ty } = moved[i] as CellPosition;
    if (cell !== EMPTY) after.set(keyOf(tx, ty), { x: tx, y: ty, after: cell });
  });
  return {
    changes: [...after.values()]
      .map(({ x, y, after: cell }) => ({ x, y, before: layer.get(x, y), after: cell }))
      .filter((c) => c.before !== c.after),
    cells: moved,
  };
}
