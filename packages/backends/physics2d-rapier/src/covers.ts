import { STRIDE, type Hulls } from "@takten/physics2d/queries";

/** A surface this close to the inside of a neighbour is covered by it. */
export const FLUSH = 0.01;

export interface HullAt {
  readonly hulls: Hulls;
  readonly index: number;
}

/** From (x, y) by (ex, ey), open in the direction of its unit normal. */
export interface Side {
  readonly x: number;
  readonly y: number;
  readonly ex: number;
  readonly ey: number;
  readonly nx: number;
  readonly ny: number;
}

/** A part of a side: 0 is its start, 1 its end. */
export type Interval = readonly [from: number, to: number];

/** Where a shape of static ground is solid right in front of a side. */
export function coverByHull({ hulls, index }: HullAt, side: Side): Interval | undefined {
  const at = index * STRIDE;
  const count = hulls.count[index]!;
  if (hulls.isEdge[index] === 0) {
    if (count < 3) return undefined;
    const corners: number[] = [];
    for (let k = at; k < at + count; k++) corners.push(hulls.x[k]!, hulls.y[k]!);
    return coverByCorners(corners, side);
  }
  // Of a line only what lies on it and faces it is known to be covered.
  const { ex, ey, nx, ny, x, y } = side;
  if (hulls.nx[at]! * nx + hulls.ny[at]! * ny > -0.9999) return undefined;
  const [sx, sy] = [hulls.x[at]! - x, hulls.y[at]! - y];
  const [tx, ty] = [hulls.x[at + 1]! - x, hulls.y[at + 1]! - y];
  if (Math.abs(sx * nx + sy * ny) > FLUSH || Math.abs(tx * nx + ty * ny) > FLUSH) return undefined;
  const square = ex * ex + ey * ey;
  return [(tx * ex + ty * ey) / square, (sx * ex + sy * ey) / square];
}

/** The same for a convex polygon, clockwise on the screen. */
export function coverByCorners(corners: readonly number[], side: Side): Interval | undefined {
  const { ex, ey } = side;
  const [x, y] = [side.x + side.nx * FLUSH, side.y + side.ny * FLUSH];
  let [from, to] = [0, 1];
  for (let k = 0; k < corners.length; k += 2) {
    const next = (k + 2) % corners.length;
    const [sx, sy] = [corners[next]! - corners[k]!, corners[next + 1]! - corners[k + 1]!];
    const length = Math.sqrt(sx * sx + sy * sy);
    const [nx, ny] = [sy / length, -sx / length];
    const start = (x - corners[k]!) * nx + (y - corners[k + 1]!) * ny - FLUSH / 10;
    const along = ex * nx + ey * ny;
    if (Math.abs(along) < 1e-9) {
      if (start > 0) return undefined;
    } else if (along > 0) to = Math.min(to, -start / along);
    else from = Math.max(from, -start / along);
  }
  return from < to ? [from, to] : undefined;
}

/** What of a side between `start` and `end` nothing covers, without slivers. */
export function exposed(
  { ex, ey }: Side,
  covers: readonly Interval[],
  start = 0,
  end = 1,
): Interval[] {
  const length = Math.sqrt(ex * ex + ey * ey);
  const result: Interval[] = [];
  const add = (from: number, to: number) => {
    if ((from === 0 && to === 1) || (to - from) * length > 2 * FLUSH) result.push([from, to]);
  };
  let from = start;
  for (const [a, b] of [...covers].sort((p, q) => p[0] - q[0])) {
    if (a >= end) break;
    if (a > from) add(from, a);
    from = Math.max(from, b);
  }
  if (from < end) add(from, end);
  return result;
}
