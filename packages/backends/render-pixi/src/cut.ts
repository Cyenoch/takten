import { Matrix, type Container } from "pixi.js";

/**
 * A window that batched quads are cut to, without a mask and within their batch. It is upright in its container, and
 * so must be what it cuts: their angles may only differ by what both have from their parents.
 */
export interface Cut {
  readonly container: Container;
  /** In the container's units. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Cuts as well. */
  outer: Cut | undefined;
}

const toElement = new Matrix();
let positions = new Float32Array(512);
let uvs = new Float32Array(512);

/** Cuts one axis of a quad: values at its near and far edge, and the UVs that belong to them. */
function cutQuad(at: number, axis: 0 | 1, low: number, high: number): void {
  // Corners go around, so the far edge is at corner 1 along x and at corner 3 along y.
  const near = at + axis;
  const far = at + (axis === 0 ? 2 : 7);
  const p0 = positions[near] as number;
  const p1 = positions[far] as number;
  if (Math.min(p0, p1) >= low && Math.max(p0, p1) <= high) return;
  const t0 = uvs[near] as number;
  const t1 = uvs[far] as number;
  const size = p1 - p0;
  const edge = (p: number) => Math.min(high, Math.max(low, p));
  const texture = (p: number) => (size === 0 ? t0 : t0 + ((p - p0) / size) * (t1 - t0));
  const q0 = edge(p0);
  const q1 = edge(p1);
  const s0 = texture(q0);
  const s1 = texture(q1);
  const nearMate = at + (axis === 0 ? 6 : 3);
  const farMate = at + (axis === 0 ? 4 : 5);
  positions[near] = positions[nearMate] = q0;
  positions[far] = positions[farMate] = q1;
  uvs[near] = uvs[nearMate] = s0;
  uvs[far] = uvs[farMate] = s1;
}

/**
 * Cuts upright quads of four vertices each, with corners in order from their top left. Returns arrays that the next call
 * writes over.
 */
export function cutQuads(
  from: {
    readonly positions: ArrayLike<number>;
    readonly uvs: ArrayLike<number>;
    readonly start: number;
    readonly vertices: number;
  },
  cut: Cut,
  world: Matrix,
): { readonly positions: Float32Array; readonly uvs: Float32Array } {
  const { start, vertices } = from;
  if (positions.length < 2 * vertices) {
    positions = new Float32Array(4 * vertices);
    uvs = new Float32Array(4 * vertices);
  }
  for (let i = 0; i < 2 * vertices; i++) {
    positions[i] = from.positions[2 * start + i] as number;
    uvs[i] = from.uvs[2 * start + i] as number;
  }
  for (let c: Cut | undefined = cut; c; c = c.outer) {
    toElement.copyFrom(world).invert().append(c.container.worldTransform);
    const { a, b, d, tx, ty } = toElement;
    // Turned inside of the window, which only happens where all of it fits in.
    if (Math.abs(b) > 1e-3 * Math.abs(a)) continue;
    const x0 = a * c.x + tx;
    const x1 = a * (c.x + c.width) + tx;
    const y0 = d * c.y + ty;
    const y1 = d * (c.y + c.height) + ty;
    for (let at = 0; at < 2 * vertices; at += 8) {
      cutQuad(at, 0, Math.min(x0, x1), Math.max(x0, x1));
      cutQuad(at, 1, Math.min(y0, y1), Math.max(y0, y1));
    }
  }
  return { positions, uvs };
}
