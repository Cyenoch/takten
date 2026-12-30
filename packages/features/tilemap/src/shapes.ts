import { polygonArea } from "@takten/math";

import { FLIP_X, FLIP_Y, TRANSPOSE } from "./cell";

/** The same polygon clockwise on screen. */
export function clockwise(points: readonly number[]): readonly number[] {
  if (polygonArea(points) >= 0) return points;
  const out: number[] = [];
  for (let i = points.length - 2; i >= 0; i -= 2) {
    out.push(points[i] as number, points[i + 1] as number);
  }
  return out;
}

/** Turns a shape with its picture, whose centre is at (cx, cy). */
export function transformPolygon(
  points: readonly number[],
  transform: number,
  cx: number,
  cy: number,
  targetX = cx,
  targetY = cy,
): readonly number[] {
  if (transform === 0) return points;
  const out: number[] = [];
  for (let i = 0; i < points.length; i += 2) {
    let x = (points[i] as number) - cx;
    let y = (points[i + 1] as number) - cy;
    if (transform & TRANSPOSE) [x, y] = [y, x];
    out.push(targetX + (transform & FLIP_X ? -x : x), targetY + (transform & FLIP_Y ? -y : y));
  }
  return clockwise(out);
}

/** Without points in the middle of a straight line. */
function withoutCollinear(points: readonly number[]): readonly number[] {
  const n = points.length / 2;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = (i + n - 1) % n;
    const q = (i + 1) % n;
    const [x, y] = [points[2 * i] as number, points[2 * i + 1] as number];
    const ax = x - (points[2 * p] as number);
    const ay = y - (points[2 * p + 1] as number);
    const bx = (points[2 * q] as number) - x;
    const by = (points[2 * q + 1] as number) - y;
    if (ax * by - ay * bx !== 0) out.push(x, y);
  }
  return out;
}

/**
 * The outline around touching polygons: clockwise loops, holes the other way round, so the solid side is always on
 * the right of the direction of travel. Edges that two polygons share in full disappear.
 */
export function mergeOutlines(polygons: readonly (readonly number[])[]): (readonly number[])[] {
  // Corners of neighbouring cells are computed from different centres, so they are compared on a fine grid.
  const keyOf = (x: number, y: number) => `${Math.round(x * 64)},${Math.round(y * 64)}`;
  const edges = new Map<string, Map<string, readonly [number, number]>>();
  for (const polygon of polygons) {
    const n = polygon.length;
    for (let i = 0; i < n; i += 2) {
      const ax = polygon[i] as number;
      const ay = polygon[i + 1] as number;
      const bx = polygon[(i + 2) % n] as number;
      const by = polygon[(i + 3) % n] as number;
      const a = keyOf(ax, ay);
      const b = keyOf(bx, by);
      if (edges.get(b)?.delete(a)) continue;
      const from = edges.get(a) ?? new Map<string, readonly [number, number]>();
      edges.set(a, from.set(b, [bx, by]));
    }
  }
  const loops: (readonly number[])[] = [];
  for (const [start, from] of edges) {
    while (from.size > 0) {
      const points: number[] = [];
      let at = start;
      let [dx, dy] = [0, 0];
      let [x, y] = [0, 0];
      do {
        const out = edges.get(at) as Map<string, readonly [number, number]>;
        let best: string | undefined;
        let bestTurn = -Infinity;
        for (const [key, [nx, ny]] of out) {
          const turn = out.size === 1 ? 0 : turnOf(dx, dy, nx - x, ny - y);
          if (turn > bestTurn) [best, bestTurn] = [key, turn];
        }
        const next = out.get(best as string) as readonly [number, number];
        out.delete(best as string);
        [dx, dy] = [next[0] - x, next[1] - y];
        [x, y] = next;
        points.push(x, y);
        at = best as string;
      } while (at !== start);
      loops.push(withoutCollinear(points));
    }
  }
  return loops;
}

/** Larger the further right the second direction turns; keeps pieces apart that only touch at a corner. */
function turnOf(ax: number, ay: number, bx: number, by: number): number {
  const cross = ax * by - ay * bx;
  const dot = ax * bx + ay * by;
  const length = Math.sqrt((ax * ax + ay * ay) * (bx * bx + by * by));
  if (length === 0) return 0;
  return cross >= 0 ? 1 - dot / length : dot / length - 1;
}
