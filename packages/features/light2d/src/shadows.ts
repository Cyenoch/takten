import { OccluderCull } from "./components";

const EDGE_STRIDE = 4;

/** Shadow-casting edges in world space, with the body on the right-hand side of a -> b. */
export interface Edges {
  readonly count: number;
  /** ax, ay, bx, by per edge. */
  readonly data: Float32Array;
  readonly cull: Uint8Array;
  readonly mask: Uint32Array;
}

/** No occluder in this direction. */
export const NO_HIT = 2;

const castsFrom = (cull: number, facing: boolean): boolean =>
  cull === OccluderCull.None || (cull === OccluderCull.Front ? !facing : facing);

function castPointEdge(
  row: Float32Array,
  n: number,
  toBin: number,
  x: number,
  y: number,
  range: number,
  mask: number,
  edges: Edges,
  e: number,
): void {
  if (((edges.mask[e] as number) & mask) === 0) return;
  const { data, cull } = edges;
  const ax = (data[e * EDGE_STRIDE] as number) - x;
  const ay = (data[e * EDGE_STRIDE + 1] as number) - y;
  const bx = (data[e * EDGE_STRIDE + 2] as number) - x;
  const by = (data[e * EDGE_STRIDE + 3] as number) - y;
  if (Math.min(ax, bx) > range || Math.max(ax, bx) < -range) return;
  if (Math.min(ay, by) > range || Math.max(ay, by) < -range) return;
  // Positive: the light is on the right of the edge, which is the body's side.
  const cross = ax * by - ay * bx;
  if (cross === 0 || !castsFrom(cull[e] as number, cross < 0)) return;
  let from = Math.atan2(ay, ax);
  let turn = Math.atan2(by, bx) - from;
  if (turn > Math.PI) turn -= 2 * Math.PI;
  else if (turn < -Math.PI) turn += 2 * Math.PI;
  if (turn < 0) {
    from += turn;
    turn = -turn;
  }
  const first = Math.ceil(from * toBin - 0.5);
  const last = Math.floor((from + turn) * toBin - 0.5);
  const dx = bx - ax;
  const dy = by - ay;
  for (let i = first; i <= last; i++) {
    const angle = (i + 0.5) / toBin;
    const hit = cross / (Math.cos(angle) * dy - Math.sin(angle) * dx) / range;
    const bin = ((i % n) + n) % n;
    if (hit >= 0 && hit < (row[bin] as number)) row[bin] = hit;
  }
}

/**
 * One row of a 1D shadow map around a point. Bin `i` looks towards the angle `(i + 0.5) / n` turns, clockwise on
 * screen from the x axis, and holds the distance to the nearest edge as a fraction of the range, or `NO_HIT`.
 */
export function castPointRow(
  row: Float32Array,
  x: number,
  y: number,
  range: number,
  mask: number,
  edges: Edges,
  candidates?: Int32Array,
  candidateCount?: number,
): void {
  row.fill(NO_HIT);
  const n = row.length;
  const toBin = n / (2 * Math.PI);
  if (candidates && candidateCount !== undefined) {
    for (let c = 0; c < candidateCount; c++) {
      castPointEdge(row, n, toBin, x, y, range, mask, edges, candidates[c] as number);
    }
    return;
  }
  for (let e = 0; e < edges.count; e++) {
    castPointEdge(row, n, toBin, x, y, range, mask, edges, e);
  }
}

/** Frame of a directional light over a circle that covers the view. */
export interface DirectionalFrame {
  readonly x: number;
  readonly y: number;
  /** Unit vector the light travels along. */
  readonly dirX: number;
  readonly dirY: number;
  readonly radius: number;
  /** How far before the circle occluders count. */
  readonly distance: number;
}

function castDirectionalEdge(
  row: Float32Array,
  n: number,
  x: number,
  y: number,
  dirX: number,
  dirY: number,
  radius: number,
  distance: number,
  span: number,
  toBin: number,
  mask: number,
  edges: Edges,
  e: number,
): void {
  if (((edges.mask[e] as number) & mask) === 0) return;
  const { data, cull } = edges;
  const ax = data[e * EDGE_STRIDE] as number;
  const ay = data[e * EDGE_STRIDE + 1] as number;
  const bx = data[e * EDGE_STRIDE + 2] as number;
  const by = data[e * EDGE_STRIDE + 3] as number;
  const ua = ((ay - y) * dirX - (ax - x) * dirY + radius) * toBin;
  const ub = ((by - y) * dirX - (bx - x) * dirY + radius) * toBin;
  // With the body on its right, an edge that runs to the left across the rays faces the light.
  if (ua === ub || !castsFrom(cull[e] as number, ub < ua)) return;
  const va = ((ax - x) * dirX + (ay - y) * dirY + radius + distance) / span;
  const vb = ((bx - x) * dirX + (by - y) * dirY + radius + distance) / span;
  const first = Math.max(0, Math.ceil(Math.min(ua, ub) - 0.5));
  const last = Math.min(n - 1, Math.floor(Math.max(ua, ub) - 0.5));
  for (let i = first; i <= last; i++) {
    const depth = va + ((vb - va) * (i + 0.5 - ua)) / (ub - ua);
    if (depth >= 0 && depth < (row[i] as number)) row[i] = depth;
  }
}

/**
 * One row for parallel light. Bin `i` is the ray at `((i + 0.5) / n * 2 - 1) * radius` to the right of the
 * centre, seen along the light. Depth runs from 0 at `distance` before the circle to 1 at its far side.
 */
export function castDirectionalRow(
  row: Float32Array,
  frame: DirectionalFrame,
  mask: number,
  edges: Edges,
  candidates?: Int32Array,
  candidateCount?: number,
): void {
  row.fill(NO_HIT);
  const n = row.length;
  const { x, y, dirX, dirY, radius, distance } = frame;
  const span = 2 * radius + distance;
  const toBin = n / (2 * radius);
  if (candidates && candidateCount !== undefined) {
    for (let c = 0; c < candidateCount; c++) {
      castDirectionalEdge(
        row,
        n,
        x,
        y,
        dirX,
        dirY,
        radius,
        distance,
        span,
        toBin,
        mask,
        edges,
        candidates[c] as number,
      );
    }
    return;
  }
  for (let e = 0; e < edges.count; e++) {
    castDirectionalEdge(row, n, x, y, dirX, dirY, radius, distance, span, toBin, mask, edges, e);
  }
}
