import { type Hulls, STRIDE, sep, separateSurfaces } from "@takten/physics2d/queries";

/** Contact points found by the last `collide` call, at most two. */
export const manifold = {
  count: 0,
  /** Unit vector from A to B. */
  nx: 0,
  ny: 0,
  x: new Float64Array(2),
  y: new Float64Array(2),
  separation: new Float64Array(2),
  /** Same corner pair, same id: how a point finds its impulse of the previous step. */
  id: new Uint8Array(2),
};

function addPoint(x: number, y: number, separation: number, id: number): void {
  const k = manifold.count++;
  manifold.x[k] = x;
  manifold.y[k] = y;
  manifold.separation[k] = separation;
  manifold.id[k] = id;
}

/** Contact points between hulls `a` and `b` that are closer than `reach`; none if the surfaces are farther apart. */
export function collide(h: Hulls, a: number, b: number, reach: number): void {
  manifold.count = 0;
  if (!separateSurfaces(h, a, b) || sep.distance > reach) return;
  manifold.nx = sep.nx;
  manifold.ny = sep.ny;
  if (h.count[a]! > 1 && h.count[b]! > 1 && sep.edge >= 0) {
    if (sep.edge < STRIDE) clip(h, a, sep.edge, b, sep.nx, sep.ny, reach, false);
    else clip(h, b, sep.edge - STRIDE, a, -sep.nx, -sep.ny, reach, true);
    if (manifold.count > 0) return;
  }
  const ra = h.radius[a]!;
  const rb = h.radius[b]!;
  addPoint(
    0.5 * (sep.ax + sep.nx * ra + sep.bx - sep.nx * rb),
    0.5 * (sep.ay + sep.ny * ra + sep.by - sep.ny * rb),
    sep.distance,
    0,
  );
}

/** Clips the edge of `inc` that faces the reference edge `edge` of `ref` to that edge's width. (nx, ny) points out of `ref`. */
function clip(
  h: Hulls,
  ref: number,
  edge: number,
  inc: number,
  nx: number,
  ny: number,
  reach: number,
  refIsB: boolean,
): void {
  const rb = ref * STRIDE;
  const ib = inc * STRIDE;
  const refNext = edge + 1 === h.count[ref]! ? 0 : edge + 1;
  const x0 = h.x[rb + edge]!;
  const y0 = h.y[rb + edge]!;
  let tx = h.x[rb + refNext]! - x0;
  let ty = h.y[rb + refNext]! - y0;
  const length = Math.sqrt(tx * tx + ty * ty);
  tx /= length;
  ty /= length;

  const n = h.count[inc]!;
  let facing = 0;
  let min = Infinity;
  for (let k = 0; k < n; k++) {
    const d = nx * h.nx[ib + k]! + ny * h.ny[ib + k]!;
    if (d < min) {
      min = d;
      facing = k;
    }
  }
  let lo = facing + 1 === n ? 0 : facing + 1;
  let hi = facing;
  let loAt = (h.x[ib + lo]! - x0) * tx + (h.y[ib + lo]! - y0) * ty;
  let hiAt = (h.x[ib + hi]! - x0) * tx + (h.y[ib + hi]! - y0) * ty;
  if (loAt > hiAt) {
    [lo, hi] = [hi, lo];
    [loAt, hiAt] = [hiAt, loAt];
  }
  const loX = h.x[ib + lo]!;
  const loY = h.y[ib + lo]!;
  const dx = h.x[ib + hi]! - loX;
  const dy = h.y[ib + hi]! - loY;
  const span = hiAt - loAt;
  const refRadius = h.radius[ref]!;
  const incRadius = h.radius[inc]!;

  for (let side = 0; side < 2; side++) {
    let t = side;
    // Nearly end-on edges have no width to clip.
    if (span > 1e-9) {
      if (side === 0 && loAt < 0) t = Math.min(1, -loAt / span);
      if (side === 1 && hiAt > length) t = Math.max(0, (length - loAt) / span);
    }
    const x = loX + dx * t;
    const y = loY + dy * t;
    const core = (x - x0) * nx + (y - y0) * ny;
    const separation = core - refRadius - incRadius;
    if (separation > reach) continue;
    // Halfway between the two surfaces.
    const shift = 0.5 * (refRadius - core - incRadius);
    const refVertex = side === 0 ? edge : refNext;
    const incVertex = side === 0 ? lo : hi;
    const id = refIsB ? (incVertex << 3) | refVertex : (refVertex << 3) | incVertex;
    addPoint(x + nx * shift, y + ny * shift, separation, id);
  }
}
