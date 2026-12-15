import { rectContains, type Rect, type Vec2 } from "@takten/math";

import { EMPTY, FLIP_X, FLIP_Y, transformCell, TRANSPOSE } from "./cell";
import { createGrid, type Grid, type GridOffset } from "./grid";
import { pickWeighted } from "./random";
import { formatRow, parseRow } from "./rows";
import type { PatternDef } from "./tilesetDef";
import type { TileSet } from "./tileset";

/** Anything with cells: a layer of a map, a layer in a running game, or an editor's preview of either. */
export interface CellReader {
  get(x: number, y: number): number;
}

/**
 * Every operation returns the cells it changes and touches nothing. Apply them with `withChanges` to a map or with
 * `Tilemaps.apply` to a running one; `revertChanges` is the undo.
 */
export interface CellChange {
  readonly x: number;
  readonly y: number;
  readonly before: number;
  readonly after: number;
}

export type CellPosition = Readonly<Vec2>;

/** What to paint: one cell value, or a choice per cell. Undefined leaves the cell alone, `EMPTY` erases it. */
export type Brush = number | ((x: number, y: number) => number | undefined);

export const positionKey = (x: number, y: number): number => (x + 0x8000) * 0x10000 + y + 0x8000;

export class Changes {
  private readonly list = new Map<number, CellChange>();
  constructor(private readonly cells: CellReader) {}

  set(x: number, y: number, after: number | undefined): void {
    if (after === undefined) return;
    const key = positionKey(x, y);
    const before = this.cells.get(x, y);
    if (before === after) this.list.delete(key);
    else this.list.set(key, { x, y, before, after });
  }

  done(): CellChange[] {
    return [...this.list.values()];
  }
}

const paintWith = (brush: Brush, x: number, y: number): number | undefined =>
  typeof brush === "number" ? brush : brush(x, y);

export function paintCells(
  cells: CellReader,
  positions: Iterable<CellPosition>,
  brush: Brush,
): CellChange[] {
  const changes = new Changes(cells);
  for (const { x, y } of positions) changes.set(x, y, paintWith(brush, x, y));
  return changes.done();
}

/** Every cell of a block, in columns and rows. */
export function* cellsIn({ x, y, width, height }: Rect): Generator<CellPosition> {
  for (let cy = y; cy < y + height; cy++) {
    for (let cx = x; cx < x + width; cx++) yield { x: cx, y: cy };
  }
}

export const paintRect = (cells: CellReader, rect: Rect, brush: Brush): CellChange[] =>
  paintCells(cells, cellsIn(rect), brush);

/** Swaps before and after: the undo of an operation. */
export const revertChanges = (changes: readonly CellChange[]): CellChange[] =>
  changes.map(({ x, y, before, after }) => ({ x, y, before: after, after: before }));

/** Cells on the straight line between two cells, both included. */
export function lineCells(grid: Grid, from: CellPosition, to: CellPosition): CellPosition[] {
  const { def } = grid;
  if (def.offset === undefined) return squareLine(from, to);
  if (def.shape === "isometric") {
    // The same cells on the diamond grid, whose axes run along the sides.
    const diamond = createGrid({ shape: "isometric", width: def.width, height: def.height });
    const convert = (source: Grid, target: Grid, p: CellPosition, shift: number) => {
      const at = source.cellToLocal({ x: 0, y: 0 }, p.x, p.y);
      return target.localToCell(at, at.x + shift, at.y);
    };
    const toDiamond = (p: CellPosition) => convert(grid, diamond, p, -def.width / 2);
    return squareLine(toDiamond(from), toDiamond(to)).map((p) =>
      convert(diamond, grid, p, def.width / 2),
    );
  }
  return hexLine(grid, def.offset, from, to);
}

function squareLine(from: CellPosition, to: CellPosition): CellPosition[] {
  const dx = Math.abs(to.x - from.x);
  const dy = Math.abs(to.y - from.y);
  const sx = Math.sign(to.x - from.x);
  const sy = Math.sign(to.y - from.y);
  const out: CellPosition[] = [];
  let { x, y } = from;
  let error = dx - dy;
  for (;;) {
    out.push({ x, y });
    if (x === to.x && y === to.y) return out;
    const doubled = 2 * error;
    if (doubled > -dy) {
      error -= dy;
      x += sx;
    }
    if (doubled < dx) {
      error += dx;
      y += sy;
    }
  }
}

function hexLine(
  grid: Grid,
  offset: GridOffset,
  from: CellPosition,
  to: CellPosition,
): CellPosition[] {
  const a = grid.cellToLocal({ x: 0, y: 0 }, from.x, from.y);
  const b = grid.cellToLocal({ x: 0, y: 0 }, to.x, to.y);
  const steps = hexDistance(offset, from, to);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = steps === 0 ? 0 : i / steps;
    // A little off the line, so that it never runs exactly along a side.
    const x = a.x + (b.x - a.x) * t + grid.width * 1e-4;
    const y = a.y + (b.y - a.y) * t + grid.height * 2e-4;
    return grid.localToCell({ x: 0, y: 0 }, x, y);
  });
}

function hexDistance(offset: GridOffset, from: CellPosition, to: CellPosition): number {
  const byRows = offset.endsWith("Rows");
  const sign = offset.startsWith("odd") ? -1 : 1;
  const axial = (p: CellPosition) => {
    const [along, line] = byRows ? [p.x, p.y] : [p.y, p.x];
    return { q: along - (line + sign * (line & 1)) / 2, r: line };
  };
  const a = axial(from);
  const b = axial(to);
  const dq = b.q - a.q;
  const dr = b.r - a.r;
  return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr));
}

export const paintLine = (
  cells: CellReader,
  grid: Grid,
  from: CellPosition,
  to: CellPosition,
  brush: Brush,
): CellChange[] => paintCells(cells, lineCells(grid, from, to), brush);

/** The connected cells with the same content as the first, across sides. Never leaves `bounds`, in cells. */
export function floodCells(
  cells: CellReader,
  grid: Grid,
  start: CellPosition,
  bounds: Rect,
): CellPosition[] {
  if (!rectContains(bounds, start.x, start.y)) return [];
  const content = cells.get(start.x, start.y);
  const seen = new Set([positionKey(start.x, start.y)]);
  const found: CellPosition[] = [{ x: start.x, y: start.y }];
  const p = { x: 0, y: 0 };
  // `found` grows while it is walked.
  for (const { x, y } of found) {
    for (let side = 0; side < grid.sideNames.length; side++) {
      grid.neighbor(p, x, y, side);
      const key = positionKey(p.x, p.y);
      if (seen.has(key) || !rectContains(bounds, p.x, p.y) || cells.get(p.x, p.y) !== content)
        continue;
      seen.add(key);
      found.push({ x: p.x, y: p.y });
    }
  }
  return found;
}

export const floodFill = (
  cells: CellReader,
  grid: Grid,
  start: CellPosition,
  bounds: Rect,
  brush: Brush,
): CellChange[] => paintCells(cells, floodCells(cells, grid, start, bounds), brush);

/** Replaces every cell with a given content, connected or not. */
export const replaceCells = (
  cells: CellReader,
  bounds: Rect,
  content: number,
  brush: Brush,
): CellChange[] =>
  paintRect(cells, bounds, (x, y) =>
    cells.get(x, y) === content ? paintWith(brush, x, y) : undefined,
  );

export interface ScatterOptions {
  readonly seed: number;
  /** Weight of leaving a cell alone, next to the tiles' own weights. Default 0. */
  readonly skipWeight?: number;
}

/** Picks one of several cells everywhere, by the weights of their tiles. Painting again gives the same result. */
export function scatterBrush(
  tileset: TileSet,
  cells: readonly number[],
  { seed, skipWeight = 0 }: ScatterOptions,
): Brush {
  const items: { readonly cell: number | undefined; readonly weight: number }[] = cells.map(
    (cell) => ({ cell, weight: cell === EMPTY ? 1 : tileset.tile(cell).weight }),
  );
  items.push({ cell: undefined, weight: skipWeight });
  return (x, y) => pickWeighted(items, (item) => item.weight, seed, x, y)?.cell;
}

/** A block of cells to stamp. Empty ones leave what is there. */
export interface Pattern {
  readonly width: number;
  readonly height: number;
  /** Row by row. */
  readonly cells: ArrayLike<number>;
}

export function readPattern(def: PatternDef): Pattern {
  const rows = def.rows.map((text) => {
    const row: number[] = [];
    parseRow(text, row, 0, Infinity);
    return row;
  });
  const width = Math.max(0, ...rows.map((row) => row.length));
  return {
    width,
    height: rows.length,
    cells: rows.flatMap((row) => Array.from({ length: width }, (_, x) => row[x] ?? EMPTY)),
  };
}

export const writePattern = ({ width, height, cells }: Pattern): PatternDef => ({
  rows: Array.from({ length: height }, (_, y) => formatRow(cells, y * width, width)),
});

/** Where cell (dx, dy) of a block goes when its first cell goes to (x, y). Offset grids shift every other line. */
function moved(grid: Grid, x: number, y: number, dx: number, dy: number): CellPosition {
  const origin = grid.cellToLocal({ x: 0, y: 0 }, 0, 0);
  const at = grid.cellToLocal({ x: 0, y: 0 }, x, y);
  const by = grid.cellToLocal({ x: 0, y: 0 }, dx, dy);
  return grid.localToCell({ x: 0, y: 0 }, at.x + by.x - origin.x, at.y + by.y - origin.y);
}

export function copyPattern(cells: CellReader, grid: Grid, block: Rect): Pattern {
  const { x, y, width, height } = block;
  return {
    width,
    height,
    cells: Array.from({ length: width * height }, (_, i) => {
      const p = moved(grid, x, y, i % width, Math.floor(i / width));
      return cells.get(p.x, p.y);
    }),
  };
}

export function stampPattern(
  cells: CellReader,
  grid: Grid,
  pattern: Pattern,
  x: number,
  y: number,
): CellChange[] {
  const changes = new Changes(cells);
  for (let i = 0; i < pattern.width * pattern.height; i++) {
    const cell = pattern.cells[i] as number;
    if (cell === EMPTY) continue;
    const p = moved(grid, x, y, i % pattern.width, Math.floor(i / pattern.width));
    changes.set(p.x, p.y, cell);
  }
  return changes.done();
}

/** Repeats a pattern over whatever is painted, aligned to (x, y). */
export function patternBrush({ width, height, cells }: Pattern, x = 0, y = 0): Brush {
  const wrap = (v: number, size: number) => ((v % size) + size) % size;
  return (cx, cy) => {
    const cell = cells[wrap(cy - y, height) * width + wrap(cx - x, width)];
    return cell === EMPTY ? undefined : cell;
  };
}

/** Flips or turns a pattern and the tiles in it. Only makes sense on square grids. */
export function transformPattern(pattern: Pattern, transform: number): Pattern {
  const { width, height, cells } = pattern;
  const swap = (transform & TRANSPOSE) !== 0;
  const [w, h] = swap ? [height, width] : [width, height];
  return {
    width: w,
    height: h,
    cells: Array.from({ length: w * h }, (_, i) => {
      let x = i % w;
      let y = Math.floor(i / w);
      if (transform & FLIP_X) x = w - 1 - x;
      if (transform & FLIP_Y) y = h - 1 - y;
      if (swap) [x, y] = [y, x];
      return transformCell(cells[y * width + x] as number, transform);
    }),
  };
}
