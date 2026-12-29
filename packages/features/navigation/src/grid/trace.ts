import { detHypot } from "@takten/math";

import type { TraceHit } from "../contract";
import type { GridView } from "./view";

/** Crossings this close together (as a fraction of the line) count as passing through a cell corner. */
const CORNER_EPSILON = 1e-9;

function stop(hit: TraceHit | undefined, fraction: number, nx: number, ny: number): number {
  if (hit !== undefined) {
    hit.fraction = fraction;
    hit.nx = nx;
    hit.ny = ny;
  }
  return Infinity;
}

/**
 * Cost of a straight line: its length, weighted by the cost of the cells it crosses; Infinity when one is blocked.
 * The cell it starts in is never in the way. A line through a cell corner needs both cells beside it, like a
 * diagonal step.
 */
export function traceLine(
  view: GridView,
  costs: Float64Array,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  floor: number,
  hit?: TraceHit,
): number {
  const start = view.cellAt(x0, y0, floor);
  if (start < 0) return stop(hit, 0, 0, 0);
  const { cols, cellSize, cells } = view;
  const fx = (x0 - view.originX) / cellSize;
  const fy = (y0 - view.originY) / cellSize;
  const dx = (x1 - x0) / cellSize;
  const dy = (y1 - y0) / cellSize;
  let col = start % cols;
  const offset = floor * view.planeSize;
  let row = (start - offset - col) / cols;
  const stepX = dx > 0 ? 1 : -1;
  const stepY = dy > 0 ? 1 : -1;
  // Counted from the end cell, which may be outside, so rounding cannot make the walk miss it.
  let colsLeft = Math.abs(Math.floor((x1 - view.originX) / cellSize) - col);
  let rowsLeft = Math.abs(Math.floor((y1 - view.originY) / cellSize) - row);
  const length = detHypot(x1 - x0, y1 - y0);
  // In a blocked cell it is on its way out: normal ground.
  let cost = (costs[cells[start] as number] as number) || 1;
  let sum = 0;
  let from = 0;
  while (colsLeft > 0 || rowsLeft > 0) {
    const tx = colsLeft > 0 ? (col + (stepX > 0 ? 1 : 0) - fx) / dx : Infinity;
    const ty = rowsLeft > 0 ? (row + (stepY > 0 ? 1 : 0) - fy) / dy : Infinity;
    const corner = colsLeft > 0 && rowsLeft > 0 && Math.abs(tx - ty) <= CORNER_EPSILON;
    const t = Math.min(tx, ty);
    if (corner) {
      if (!(costAt(view, costs, col + stepX, row, offset) > 0)) return stop(hit, t, -stepX, 0);
      if (!(costAt(view, costs, col, row + stepY, offset) > 0)) return stop(hit, t, 0, -stepY);
    }
    const alongX = corner || tx < ty;
    if (alongX) {
      col += stepX;
      colsLeft--;
    }
    if (corner || !alongX) {
      row += stepY;
      rowsLeft--;
    }
    const next = costAt(view, costs, col, row, offset);
    if (!(next > 0)) return alongX ? stop(hit, t, -stepX, 0) : stop(hit, t, 0, -stepY);
    sum += (t - from) * cost;
    from = t;
    cost = next;
  }
  return length * (sum + (1 - from) * cost);
}

function costAt(
  view: GridView,
  costs: Float64Array,
  col: number,
  row: number,
  offset: number,
): number {
  if (col < 0 || row < 0 || col >= view.cols || row >= view.rows) return 0;
  return costs[view.cells[offset + row * view.cols + col] as number] as number;
}

/**
 * Like `traceLine` for a body of `radius`, at most one cell: cells are at least as wide as the gap between the
 * centre line and the two side lines, so no wall fits between them unseen.
 */
export function traceBody(
  view: GridView,
  costs: Float64Array,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
  floor: number,
  hit?: TraceHit,
): number {
  const cost = traceLine(view, costs, x0, y0, x1, y1, floor, hit);
  const length = detHypot(x1 - x0, y1 - y0);
  if (cost === Infinity || radius <= 0 || length === 0) return cost;
  const ox = (-(y1 - y0) / length) * radius;
  const oy = ((x1 - x0) / length) * radius;
  const left = traceLine(view, costs, x0 + ox, y0 + oy, x1 + ox, y1 + oy, floor, hit);
  if (left === Infinity) return left;
  const right = traceLine(view, costs, x0 - ox, y0 - oy, x1 - ox, y1 - oy, floor, hit);
  return right === Infinity ? right : cost;
}
