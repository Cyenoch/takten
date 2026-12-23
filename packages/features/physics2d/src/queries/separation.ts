import { STRIDE, type Hulls } from "./hulls";

/** A solid sweep must cross the margin by at least this many metres. */
export const SWEEP_TOLERANCE = 1e-5;

/** Result of the last `separate` call. */
export const sep = {
  /** Between the surfaces; negative is the penetration depth. */
  distance: 0,
  /** Unit vector from A to B. */
  nx: 0,
  ny: 0,
  /** Nearest points of the two hulls before their radii are added. */
  ax: 0,
  ay: 0,
  bx: 0,
  by: 0,
  /** Edge whose normal separates best: 0 to 7 on A, 8 to 15 on B, -1 when a corner or a capsule end is nearest. */
  edge: -1,
};

/** Axes this much better replace the current best, so rounding noise does not flip between parallel faces. */
const AXIS_TOLERANCE = 1e-9;

let bestDistSq = 0;

/** Nearest points between the vertices of `p` (shifted by o) and the edges of `q`; `sep.a` is always on hull A. */
function nearestVertexEdge(
  h: Hulls,
  p: number,
  ox: number,
  oy: number,
  q: number,
  pIsA: boolean,
): void {
  const pb = p * STRIDE;
  const qb = q * STRIDE;
  const pn = h.count[p]!;
  const qn = h.count[q]!;
  const edges = qn === 2 ? 1 : qn;
  for (let k = 0; k < edges; k++) {
    const x0 = h.x[qb + k]!;
    const y0 = h.y[qb + k]!;
    const next = qb + (k + 1 === qn ? 0 : k + 1);
    const ex = h.x[next]! - x0;
    const ey = h.y[next]! - y0;
    const lengthSq = ex * ex + ey * ey;
    for (let i = 0; i < pn; i++) {
      const px = h.x[pb + i]! + ox;
      const py = h.y[pb + i]! + oy;
      let t = lengthSq > 0 ? ((px - x0) * ex + (py - y0) * ey) / lengthSq : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const cx = x0 + ex * t;
      const cy = y0 + ey * t;
      const d = (px - cx) * (px - cx) + (py - cy) * (py - cy);
      if (d >= bestDistSq) continue;
      bestDistSq = d;
      if (pIsA) {
        sep.ax = px;
        sep.ay = py;
        sep.bx = cx;
        sep.by = cy;
      } else {
        // Here B was shifted by -o instead of A by +o: undo that.
        sep.ax = cx - ox;
        sep.ay = cy - oy;
        sep.bx = px - ox;
        sep.by = py - oy;
      }
    }
  }
}

/** Signed distance, normal and nearest points between hull `a` moved by (ox, oy) and hull `b`. Writes `sep`. */
export function separate(h: Hulls, a: number, ox: number, oy: number, b: number): void {
  if (h.radius[a] !== h.radiusY[a]) {
    separateEllipse(h, a, ox, oy, b);
    return;
  }
  const ab = a * STRIDE;
  const bb = b * STRIDE;
  const an = h.count[a]!;
  const bn = h.count[b]!;
  const radii = h.radius[a]! + h.radius[b]!;

  let best = -Infinity;
  let nx = 0;
  let ny = -1;
  let edge = -1;
  let support = 0;
  for (let k = 0, axes = h.axes[a]!; k < axes; k++) {
    const x = h.nx[ab + k]!;
    const y = h.ny[ab + k]!;
    // Axis 2 of a capsule points out of vertex 0, axis 3 out of vertex 1.
    const v = ab + (an === 2 ? k & 1 : k);
    const offset = x * (h.x[v]! + ox) + y * (h.y[v]! + oy);
    let min = Infinity;
    let at = 0;
    for (let j = bb, end = bb + bn; j < end; j++) {
      const d = x * h.x[j]! + y * h.y[j]!;
      if (d < min) {
        min = d;
        at = j;
      }
    }
    if (min - offset > best + AXIS_TOLERANCE) {
      best = min - offset;
      nx = x;
      ny = y;
      edge = k;
      support = at;
    }
  }
  for (let k = 0, axes = h.axes[b]!; k < axes; k++) {
    const x = h.nx[bb + k]!;
    const y = h.ny[bb + k]!;
    const v = bb + (bn === 2 ? k & 1 : k);
    const offset = x * h.x[v]! + y * h.y[v]!;
    let min = Infinity;
    let at = 0;
    for (let i = ab, end = ab + an; i < end; i++) {
      const d = x * (h.x[i]! + ox) + y * (h.y[i]! + oy);
      if (d < min) {
        min = d;
        at = i;
      }
    }
    if (min - offset > best + AXIS_TOLERANCE) {
      best = min - offset;
      nx = -x;
      ny = -y;
      edge = STRIDE + k;
      support = at;
    }
  }

  // The hulls overlap: the best axis is the shallowest way out. Two points have no axes and never get here.
  if (edge >= 0) {
    if (edge < STRIDE) {
      sep.bx = h.x[support]!;
      sep.by = h.y[support]!;
      sep.ax = sep.bx - nx * best;
      sep.ay = sep.by - ny * best;
    } else {
      sep.ax = h.x[support]! + ox;
      sep.ay = h.y[support]! + oy;
      sep.bx = sep.ax + nx * best;
      sep.by = sep.ay + ny * best;
    }
  }

  if (edge < 0) {
    sep.ax = h.x[ab]! + ox;
    sep.ay = h.y[ab]! + oy;
    sep.bx = h.x[bb]!;
    sep.by = h.y[bb]!;
    const dx = sep.bx - sep.ax;
    const dy = sep.by - sep.ay;
    best = Math.sqrt(dx * dx + dy * dy);
    if (best > 0) {
      nx = dx / best;
      ny = dy / best;
    }
  } else if (best > 0) {
    bestDistSq = Infinity;
    if (bn > 1) nearestVertexEdge(h, a, ox, oy, b, true);
    if (an > 1) nearestVertexEdge(h, b, -ox, -oy, a, false);
    const distance = Math.sqrt(bestDistSq);
    // At a face the axis is exact; the difference of two nearby points is not.
    if (distance > best + 1e-7) {
      nx = (sep.bx - sep.ax) / distance;
      ny = (sep.by - sep.ay) / distance;
      best = distance;
      edge = -1;
    }
  }

  sep.distance = best - radii;
  sep.nx = nx;
  sep.ny = ny;
  sep.edge = edge >= 0 && (edge & 7) < (edge < STRIDE ? an : bn) ? edge : -1;
}

let eNx = 0;
let eNy = -1;

/** Outward unit normal on the boundary of axis-aligned ellipse `(rx, ry)` at the point closest to `(dx, dy)`. */
function closestEllipseNormal(dx: number, dy: number, rx: number, ry: number): void {
  const swapped = rx < ry;
  const e0 = swapped ? ry : rx;
  const e1 = swapped ? rx : ry;
  const d0 = swapped ? dy : dx;
  const d1 = swapped ? dx : dy;
  const s0 = d0 < 0 ? -1 : 1;
  const s1 = d1 < 0 ? -1 : 1;
  const y0 = Math.abs(d0);
  const y1 = Math.abs(d1);

  let x0 = 0;
  let x1 = e1;
  if (y1 > 0) {
    if (y0 > 0) {
      const z0 = y0 / e0;
      const z1 = y1 / e1;
      const g = z0 * z0 + z1 * z1 - 1;
      if (g === 0) {
        x0 = y0;
        x1 = y1;
      } else {
        const r0 = (e0 / e1) * (e0 / e1);
        let t0 = -1 + z1;
        let t1 = -1 + Math.sqrt(r0 * r0 * z0 * z0 + z1 * z1);
        let t = g > 0 ? 0 : 0.5 * (t0 + t1);
        for (let iter = 0; iter < 54; iter++) {
          if (t <= t0 || t >= t1) t = 0.5 * (t0 + t1);
          const n0 = (r0 * z0) / (t + r0);
          const n1 = z1 / (t + 1);
          const f = n0 * n0 + n1 * n1 - 1;
          if (f === 0 || t1 - t0 <= 1e-15 * (1 + Math.abs(t))) break;
          if (f > 0) t0 = t;
          else t1 = t;
          const df = -2 * ((n0 * n0) / (t + r0) + (n1 * n1) / (t + 1));
          t -= f / df;
        }
        x0 = (r0 * y0) / (t + r0);
        x1 = y1 / (t + 1);
      }
    }
  } else {
    const numer0 = e0 * y0;
    const denom0 = e0 * e0 - e1 * e1;
    if (numer0 < denom0) {
      const xde0 = numer0 / denom0;
      x0 = e0 * xde0;
      x1 = e1 * Math.sqrt(Math.max(0, 1 - xde0 * xde0));
    } else {
      x0 = e0;
      x1 = 0;
    }
  }

  const gx = (swapped ? s1 * x1 : s0 * x0) / (rx * rx);
  const gy = (swapped ? s0 * x0 : s1 * x1) / (ry * ry);
  const len = Math.sqrt(gx * gx + gy * gy);
  if (len > 0) {
    eNx = gx / len;
    eNy = gy / len;
  } else {
    eNx = 0;
    eNy = -1;
  }
}

const CARD_X = [1, 0, -1, 0] as const;
const CARD_Y = [0, 1, 0, -1] as const;
const ARC_SAMPLES = Float64Array.from([
  0,
  1 / 256,
  1 / 64,
  1 / 16,
  2 / 16,
  3 / 16,
  4 / 16,
  5 / 16,
  6 / 16,
  7 / 16,
  8 / 16,
  9 / 16,
  10 / 16,
  11 / 16,
  12 / 16,
  13 / 16,
  14 / 16,
  15 / 16,
  1 - 1 / 64,
  1 - 1 / 256,
  1,
]);

/** Exact signed distance, unit normal and nearest points when hull `a` is an axis-aligned ellipse `(rx, ry)`. */
function separateEllipse(h: Hulls, a: number, ox: number, oy: number, b: number): void {
  const ab = a * STRIDE;
  const bb = b * STRIDE;
  const bn = h.count[b]!;
  const rx = h.radius[a]!;
  const ry = h.radiusY[a]!;
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const diffR2 = rx2 - ry2;
  const rb = h.radius[b]!;
  const cx = h.x[ab]! + ox;
  const cy = h.y[ab]! + oy;

  let best = -Infinity;
  let nx = 0;
  let ny = -1;
  let edge = -1;
  let support = bb;
  let bestSA = ry;

  const evalValue = (ux: number, uy: number): { g: number; sA: number; at: number } => {
    let minProj = Infinity;
    let at = bb;
    for (let j = bb, end = bb + bn; j < end; j++) {
      const p = (h.x[j]! - cx) * ux + (h.y[j]! - cy) * uy;
      if (p < minProj) {
        minProj = p;
        at = j;
      }
    }
    const sA = Math.sqrt(rx2 * ux * ux + ry2 * uy * uy);
    return { g: minProj - sA, sA, at };
  };

  const consider = (ux: number, uy: number, edgeId: number): number => {
    const { g, sA, at } = evalValue(ux, uy);
    // Keep an exact face normal when a nearby vertex direction only matches it within rounding.
    const tol = edgeId < 0 && edge >= STRIDE && best > 0 ? 1e-7 : AXIS_TOLERANCE;
    if (g > best + tol) {
      best = g;
      nx = ux;
      ny = uy;
      edge = edgeId;
      support = at;
      bestSA = sA;
    }
    return g;
  };

  /** Searches a single-quadrant sub-arc (<= 90°) for local maxima of `g_k(u) = <d, u> - h_E(u)`. */
  const searchQuadrantArc = (
    ax: number,
    ay: number,
    bx: number,
    by: number,
    dx: number,
    dy: number,
  ): void => {
    if (ax * by - ay * bx <= 1e-12) return;
    const slopeAt = (t: number): number => {
      const wx = ax + (bx - ax) * t;
      const wy = ay + (by - ay) * t;
      const len = Math.sqrt(wx * wx + wy * wy);
      const ux = wx / len;
      const uy = wy / len;
      const sA = Math.sqrt(rx2 * ux * ux + ry2 * uy * uy);
      return dy * ux - dx * uy + (diffR2 * ux * uy) / sA;
    };

    let prevT = 0;
    let prevSlope = slopeAt(0);
    consider(ax, ay, -1);
    for (let m = 1; m < ARC_SAMPLES.length; m++) {
      const t = ARC_SAMPLES[m]!;
      const wx = ax + (bx - ax) * t;
      const wy = ay + (by - ay) * t;
      const len = Math.sqrt(wx * wx + wy * wy);
      const ux = wx / len;
      const uy = wy / len;
      consider(ux, uy, -1);
      const sA = Math.sqrt(rx2 * ux * ux + ry2 * uy * uy);
      const slope = dy * ux - dx * uy + (diffR2 * ux * uy) / sA;
      if (prevSlope >= 0 && slope <= 0) {
        let lo = prevT;
        let hi = t;
        for (let iter = 0; iter < 32; iter++) {
          const mid = 0.5 * (lo + hi);
          if (slopeAt(mid) >= 0) lo = mid;
          else hi = mid;
        }
        const mid = 0.5 * (lo + hi);
        const mx = ax + (bx - ax) * mid;
        const my = ay + (by - ay) * mid;
        const mLen = Math.sqrt(mx * mx + my * my);
        consider(mx / mLen, my / mLen, -1);
      }
      prevT = t;
      prevSlope = slope;
    }
  };

  /** Splits an oriented vertex cone `(u0 -> u1)` (span < 180°, `u0 x u1 > 0`) at `(±1, 0), (0, ±1)`. */
  const searchCone = (
    u0x: number,
    u0y: number,
    u1x: number,
    u1y: number,
    dx: number,
    dy: number,
  ): void => {
    let curX = u0x;
    let curY = u0y;
    const first = u0x > 0 && u0y >= 0 ? 1 : u0x <= 0 && u0y > 0 ? 2 : u0x < 0 && u0y <= 0 ? 3 : 0;
    for (let step = 0; step < 4; step++) {
      const idx = (first + step) & 3;
      const kx = CARD_X[idx]!;
      const ky = CARD_Y[idx]!;
      if (u0x * ky - u0y * kx > 0 && kx * u1y - ky * u1x > 0) {
        searchQuadrantArc(curX, curY, kx, ky, dx, dy);
        curX = kx;
        curY = ky;
      }
    }
    searchQuadrantArc(curX, curY, u1x, u1y, dx, dy);
  };

  if (bn === 2) {
    consider(-h.nx[bb]!, -h.ny[bb]!, STRIDE);
    consider(-h.nx[bb + 1]!, -h.ny[bb + 1]!, STRIDE + 1);
  } else if (bn >= 3) {
    for (let k = 0; k < bn; k++) {
      consider(-h.nx[bb + k]!, -h.ny[bb + k]!, STRIDE + k);
    }
  }

  for (let k = 0; k < bn; k++) {
    const dx = h.x[bb + k]! - cx;
    const dy = h.y[bb + k]! - cy;
    closestEllipseNormal(dx, dy, rx, ry);
    consider(eNx, eNy, -1);
    if (rx > ry ? dy === 0 : dx === 0) {
      consider(rx > ry ? eNx : -eNx, rx > ry ? -eNy : eNy, -1);
    }
  }

  if (bn >= 2 && best <= rb) {
    for (let k = 0; k < bn; k++) {
      const dx = h.x[bb + k]! - cx;
      const dy = h.y[bb + k]! - cy;
      if (bn >= 3) {
        const prev = (k + bn - 1) % bn;
        searchCone(-h.nx[bb + prev]!, -h.ny[bb + prev]!, -h.nx[bb + k]!, -h.ny[bb + k]!, dx, dy);
      } else {
        const n0x = -h.nx[bb]!;
        const n0y = -h.ny[bb]!;
        const n1x = -h.nx[bb + 1]!;
        const n1y = -h.ny[bb + 1]!;
        const tipX = -h.nx[bb + 2 + k]!;
        const tipY = -h.ny[bb + 2 + k]!;
        consider(tipX, tipY, -1);
        if (k === 0) {
          searchCone(n1x, n1y, tipX, tipY, dx, dy);
          searchCone(tipX, tipY, n0x, n0y, dx, dy);
        } else {
          searchCone(n0x, n0y, tipX, tipY, dx, dy);
          searchCone(tipX, tipY, n1x, n1y, dx, dy);
        }
      }
    }
  }

  sep.ax = cx + (rx * rx * nx) / bestSA;
  sep.ay = cy + (ry * ry * ny) / bestSA;
  if (edge >= STRIDE) {
    sep.bx = sep.ax + nx * best;
    sep.by = sep.ay + ny * best;
  } else {
    sep.bx = h.x[support]!;
    sep.by = h.y[support]!;
  }
  sep.distance = best - rb;
  sep.nx = nx;
  sep.ny = ny;
  sep.edge = edge >= 0 && (edge & 7) < bn ? edge : -1;
}

/** Result of the last `sweep` that returned true. */
export const swept = { fraction: 0, nx: 0, ny: 0, x: 0, y: 0 };

const MAX_ADVANCES = 32;

/**
 * Advances hull `a` from time `t` along (dx, dy) until it is `gap` away from hull `b`, moving each time by what the
 * separating direction allows, which never overshoots. Returns the time, or -1 if it does not get that close by time 1.
 * `sep` is then from a moment at most `tolerance` before. No progress is made if the hulls are that close already.
 */
function advance(
  h: Hulls,
  a: number,
  dx: number,
  dy: number,
  b: number,
  gap: number,
  tolerance: number,
  t: number,
): number {
  // Below this the motion does not go along the separating direction, so the hulls never meet. The slack absorbs the
  // rounding of a motion that was projected onto this very surface.
  const minApproach = 1e-6 * Math.sqrt(dx * dx + dy * dy);
  for (let i = 0; i < MAX_ADVANCES; i++) {
    separate(h, a, dx * t, dy * t, b);
    const approach = dx * sep.nx + dy * sep.ny;
    if (approach <= minApproach) return -1;
    const left = sep.distance - gap;
    if (left > 0) t += left / approach;
    // The slack lets a motion that ends exactly on the surface arrive despite rounding.
    if (t > 1 + 1e-9) return -1;
    if (left <= tolerance) break;
  }
  return Math.min(t, 1);
}

/** First time hull `a`, moving by (dx, dy), comes within `margin` of hull `b`. `b` already within it is hit at fraction 0. */
export function sweep(
  h: Hulls,
  a: number,
  dx: number,
  dy: number,
  b: number,
  margin: number,
  tolerance: number,
): boolean {
  const t = advance(h, a, dx, dy, b, margin, tolerance, 0);
  if (t < 0) return false;
  swept.fraction = t;
  swept.nx = -sep.nx;
  swept.ny = -sep.ny;
  swept.x = sep.bx - sep.nx * h.radius[b]!;
  swept.y = sep.by - sep.ny * h.radius[b]!;
  return true;
}

/**
 * `sweep` for solid shapes: a motion that stays within `tolerance` of the margin passes. Otherwise a shape sliding along
 * a floor would trip over the corner of every next collider in it.
 */
export function sweepSolid(
  h: Hulls,
  a: number,
  dx: number,
  dy: number,
  b: number,
  margin: number,
  tolerance: number,
): boolean {
  return (
    sweep(h, a, dx, dy, b, margin, tolerance) &&
    advance(h, a, dx, dy, b, margin - tolerance, 0.1 * tolerance, swept.fraction) >= 0
  );
}
