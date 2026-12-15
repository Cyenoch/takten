import { Corner, STRIDE, type Hulls } from "./hulls";
import { sep, separate, sweep, sweepSolid, swept } from "./separation";

/*
 * Edges of chains meet other shapes as if the whole line were one surface. The separating direction between one edge and
 * a shape can point along the line at a joint, where only the neighbour decides what is in the way; taken at face value
 * it would stop a box at every joint it slides over.
 */

/** The direction is right for this edge. */
export const ADMIT = 0;
/** The shape meets the neighbour there, not this edge. */
export const SKIP = 1;
/** The shape is on this edge, but the only direction out is the edge's normal. */
export const FACE = 2;

const ALIGNED = 0.99999;
const SLACK = 1e-6;

/** Whether the middle of hull `other`, moved by (ox, oy), is on the open side of the chain edge `e`. */
export function inFront(h: Hulls, e: number, other: number, ox: number, oy: number): boolean {
  const b = e * STRIDE;
  const first = other * STRIDE;
  const n = h.count[other]!;
  let x = 0;
  let y = 0;
  for (let k = first; k < first + n; k++) {
    x += h.x[k]!;
    y += h.y[k]!;
  }
  return (x / n + ox - h.x[b]!) * h.nx[b]! + (y / n + oy - h.y[b]!) * h.ny[b]! >= -SLACK;
}

/** Judges the direction (mx, my) from the chain edge `e` to a shape in front of it. */
export function judge(h: Hulls, e: number, mx: number, my: number): number {
  const b = e * STRIDE;
  const nx = h.nx[b]!;
  const ny = h.ny[b]!;
  const along = mx * nx + my * ny;
  if (along > ALIGNED) return ADMIT;
  if (along < -SLACK) return FACE;
  // Towards the end of the edge, or towards its start.
  const at = my * nx - mx * ny > 0 ? 2 * e + 1 : 2 * e;
  const corner = h.corner[at]!;
  if (corner === Corner.Free) return ADMIT;
  if (corner === Corner.Flat) return FACE;
  return along >= nx * h.cornerX[at]! + ny * h.cornerY[at]! - SLACK ? ADMIT : SKIP;
}

function extentAlong(h: Hulls, i: number, nx: number, ny: number): number {
  const rx = h.radius[i]!;
  const ry = h.radiusY[i]!;
  return rx === ry ? rx : Math.sqrt(rx * rx * nx * nx + ry * ry * ny * ny);
}

/**
 * Corrects the last `separate(h, a, 0, 0, b)` if one of the two is a chain edge. False: they do not touch each other,
 * whatever the distance.
 */
export function resolveEdge(h: Hulls, a: number, b: number): boolean {
  const edgeIsA = h.isEdge[a] === 1;
  if (!edgeIsA && h.isEdge[b] === 0) return true;
  const e = edgeIsA ? a : b;
  const other = edgeIsA ? b : a;
  if (h.isEdge[other] === 1 || !inFront(h, e, other, 0, 0)) return false;
  const sign = edgeIsA ? 1 : -1;
  const verdict = judge(h, e, sign * sep.nx, sign * sep.ny);
  if (verdict !== FACE) return verdict === ADMIT;
  // Beside the line without crossing it, the nearest point is the joint: that is the neighbour's business.
  const isEllipse = h.radius[other] !== h.radiusY[other];
  return (
    (isEllipse ? sep.distance <= 0 : sep.distance + h.radius[other]! <= 0) &&
    faceEdge(h, e, other, edgeIsA)
  );
}

/** Writes `sep` along the normal of the chain edge `e`; false if no part of the other hull is over the edge. */
function faceEdge(h: Hulls, e: number, other: number, edgeIsA: boolean): boolean {
  const b = e * STRIDE;
  const nx = h.nx[b]!;
  const ny = h.ny[b]!;
  const x0 = h.x[b]!;
  const y0 = h.y[b]!;
  const length = (h.y[b + 1]! - y0) * nx - (h.x[b + 1]! - x0) * ny;
  const isEllipse = h.radius[other] !== h.radiusY[other];
  const extent = extentAlong(h, other, nx, ny);
  let min = Infinity;
  let at = other * STRIDE;
  let lo = Infinity;
  let hi = -Infinity;
  if (isEllipse) {
    const rx = h.radius[other]!;
    const ry = h.radiusY[other]!;
    const dx = h.x[at]! - x0;
    const dy = h.y[at]! - y0;
    min = dx * nx + dy * ny;
    const tCenter = dy * nx - dx * ny;
    const extSq = extent * extent;
    if (extSq > 0) {
      const clamped = min < -extent ? -extent : min > extent ? extent : min;
      const tMid = tCenter + (clamped * nx * ny * (rx * rx - ry * ry)) / extSq;
      const halfChord = ((rx * ry) / extSq) * Math.sqrt(Math.max(0, extSq - clamped * clamped));
      lo = tMid - halfChord;
      hi = tMid + halfChord;
    } else {
      lo = tCenter;
      hi = tCenter;
    }
  } else {
    for (let k = other * STRIDE, end = k + h.count[other]!; k < end; k++) {
      const dx = h.x[k]! - x0;
      const dy = h.y[k]! - y0;
      const d = dx * nx + dy * ny;
      const t = dy * nx - dx * ny;
      if (d < min) {
        min = d;
        at = k;
      }
      if (t < lo) lo = t;
      if (t > hi) hi = t;
    }
  }
  if (hi <= 0 || lo >= length) return false;
  const sign = edgeIsA ? 1 : -1;
  sep.nx = sign * nx;
  sep.ny = sign * ny;
  sep.distance = min - extent;
  sep.edge = edgeIsA ? 0 : STRIDE;
  const px = h.x[at]!;
  const py = h.y[at]!;
  if (isEllipse && extent > 0) {
    const rx = h.radius[other]!;
    const ry = h.radiusY[other]!;
    const ex = px - (rx * rx * nx) / extent;
    const ey = py - (ry * ry * ny) / extent;
    const bx = ex - nx * sep.distance;
    const by = ey - ny * sep.distance;
    sep.ax = edgeIsA ? bx : ex;
    sep.ay = edgeIsA ? by : ey;
    sep.bx = edgeIsA ? ex : bx;
    sep.by = edgeIsA ? ey : by;
  } else {
    sep.ax = edgeIsA ? px - nx * min : px;
    sep.ay = edgeIsA ? py - ny * min : py;
    sep.bx = edgeIsA ? px : px - nx * min;
    sep.by = edgeIsA ? py : py - ny * min;
  }
  return true;
}

/** `separate`, with chain edges taken as part of their line. False: the two do not touch, whatever the distance. */
export function separateSurfaces(h: Hulls, a: number, b: number): boolean {
  separate(h, a, 0, 0, b);
  return resolveEdge(h, a, b);
}

/**
 * `sweepSolid` (or `sweep` for a ray) of hull `a` against hull `b`, which may be a chain edge: then only from its open
 * side, and not stopped by its joints.
 */
export function sweepSurface(
  h: Hulls,
  a: number,
  dx: number,
  dy: number,
  b: number,
  margin: number,
  tolerance: number,
  isRay: boolean,
): boolean {
  const isEdge = h.isEdge[b] === 1;
  if (isEdge && !inFront(h, b, a, 0, 0)) return false;
  if (!(isRay ? sweep : sweepSolid)(h, a, dx, dy, b, margin, tolerance)) return false;
  if (!isEdge) return true;
  const verdict = judge(h, b, swept.nx, swept.ny);
  if (verdict !== FACE) return verdict === ADMIT;
  // It begins across the line, and sideways is the shortest way out: only the line itself counts.
  const nx = h.nx[b * STRIDE]!;
  const ny = h.ny[b * STRIDE]!;
  if (swept.fraction > 0 || dx * nx + dy * ny >= 0) return false;
  if (!faceEdge(h, b, a, false) || sep.distance > margin) return false;
  swept.nx = nx;
  swept.ny = ny;
  swept.x = sep.bx;
  swept.y = sep.by;
  return true;
}
