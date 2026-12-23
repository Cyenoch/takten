import type { EntityId } from "@takten/ecs";
import { DET_TRIG_MAX, detCos, detSin } from "@takten/math";
import { MAX_POLYGON_VERTICES, ShapeKind } from "../components";

export const STRIDE = MAX_POLYGON_VERTICES;

/** Invalid collider or query geometry, including incomplete edits before a simulation step. */
export class InvalidGeometry2D extends Error {
  override readonly name = "InvalidGeometry2D";
}

/** How an edge of a chain continues at one of its ends. */
export const Corner = { Free: 0, Flat: 1, Convex: 2 } as const;
/** Sine of the turn up to which two edges count as one straight line; also every corner that turns inwards. */
const FLAT_CORNER = 0.01;

/** Number of hulls a shape is made of: one for each edge of a chain. */
export function partCount(shape: number, vertexCount: number): number {
  if (shape === ShapeKind.Chain) return Math.max(1, vertexCount - 3);
  return shape === ShapeKind.Loop ? Math.max(1, vertexCount) : 1;
}

/** Shape fields as they sit in `Collider2D`, or in a query argument. */
export interface ShapeSource {
  shape: number;
  radius: number;
  halfWidth: number;
  halfHeight: number;
  vertexCount: number;
  /** x0, y0, x1, y1, ... starting at `base`. */
  vertices: ArrayLike<number>;
  base: number;
  offsetX: number;
  offsetY: number;
}

/**
 * Every shape in world space as a convex hull of 1 to 8 points plus a radius: a circle is one point, a capsule two.
 * Hulls wind so that the edge from vertex k to k + 1 has its outward normal at `nx[k]`, `ny[k]`. A capsule has two edges
 * (one per side) and two more axes along its segment, which separate shapes lying end to end. A segment is the same with
 * any radius, and so is each edge of a chain, which is solid only on the side of normal 0.
 */
export class Hulls {
  capacity = 0;
  count = new Uint8Array(0);
  axes = new Uint8Array(0);
  radius = new Float64Array(0);
  /** Equal to `radius` for every collider shape; differs only for an axis-aligned query ellipse. */
  radiusY = new Float64Array(0);
  x = new Float64Array(0);
  y = new Float64Array(0);
  nx = new Float64Array(0);
  ny = new Float64Array(0);
  /** Tight bounds, radius included. */
  minX = new Float64Array(0);
  minY = new Float64Array(0);
  maxX = new Float64Array(0);
  maxY = new Float64Array(0);
  /** The side that a one-way shape is solid from. */
  upX = new Float64Array(0);
  upY = new Float64Array(0);
  /** Edge of a chain: 1. The corner kinds and the neighbours' normals at its start (2 * i) and its end (2 * i + 1). */
  isEdge = new Uint8Array(0);
  corner = new Uint8Array(0);
  cornerX = new Float64Array(0);
  cornerY = new Float64Array(0);

  constructor(capacity: number) {
    this.reserve(capacity);
  }

  /** Grows without keeping the contents. */
  reserve(capacity: number): void {
    if (capacity <= this.capacity) return;
    this.capacity = capacity;
    this.count = new Uint8Array(capacity);
    this.axes = new Uint8Array(capacity);
    this.radius = new Float64Array(capacity);
    this.radiusY = new Float64Array(capacity);
    this.x = new Float64Array(capacity * STRIDE);
    this.y = new Float64Array(capacity * STRIDE);
    this.nx = new Float64Array(capacity * STRIDE);
    this.ny = new Float64Array(capacity * STRIDE);
    this.minX = new Float64Array(capacity);
    this.minY = new Float64Array(capacity);
    this.maxX = new Float64Array(capacity);
    this.maxY = new Float64Array(capacity);
    this.upX = new Float64Array(capacity);
    this.upY = new Float64Array(capacity);
    this.isEdge = new Uint8Array(capacity);
    this.corner = new Uint8Array(capacity * 2);
    this.cornerX = new Float64Array(capacity * 2);
    this.cornerY = new Float64Array(capacity * 2);
  }

  /** Writes hull `i`: part `part` of the shape. `owner` names it in errors; null is a shape passed to a query. */
  set(
    i: number,
    s: Readonly<ShapeSource>,
    px: number,
    py: number,
    rotation: number,
    owner: EntityId | null,
    part = 0,
  ): void {
    this.isEdge[i] = 0;
    if (!(Math.abs(rotation) <= DET_TRIG_MAX)) {
      throw new InvalidGeometry2D(
        `[physics2d] ${describe(owner)}: rotation ${rotation} is out of range`,
      );
    }
    const c = rotation === 0 ? 1 : detCos(rotation);
    const sn = rotation === 0 ? 0 : detSin(rotation);
    this.upX[i] = sn;
    this.upY[i] = -c;
    const b = i * STRIDE;
    const cx = px + c * s.offsetX - sn * s.offsetY;
    const cy = py + sn * s.offsetX + c * s.offsetY;

    switch (s.shape) {
      case ShapeKind.Circle:
      case ShapeKind.Capsule: {
        requirePositive(s.radius, "radius", owner);
        this.radius[i] = s.radius;
        if (s.shape === ShapeKind.Circle || s.halfHeight === 0) {
          this.count[i] = 1;
          this.axes[i] = 0;
          this.x[b] = cx;
          this.y[b] = cy;
          break;
        }
        requirePositive(s.halfHeight, "halfHeight", owner);
        const ex = -sn * s.halfHeight;
        const ey = c * s.halfHeight;
        this.setLine(i, cx - ex, cy - ey, cx + ex, cy + ey, c, sn);
        break;
      }
      case ShapeKind.Box: {
        requirePositive(s.halfWidth, "halfWidth", owner);
        requirePositive(s.halfHeight, "halfHeight", owner);
        this.radius[i] = 0;
        this.count[i] = 4;
        this.axes[i] = 4;
        const ux = c * s.halfWidth;
        const uy = sn * s.halfWidth;
        const vx = -sn * s.halfHeight;
        const vy = c * s.halfHeight;
        this.x[b] = cx - ux - vx;
        this.y[b] = cy - uy - vy;
        this.x[b + 1] = cx + ux - vx;
        this.y[b + 1] = cy + uy - vy;
        this.x[b + 2] = cx + ux + vx;
        this.y[b + 2] = cy + uy + vy;
        this.x[b + 3] = cx - ux + vx;
        this.y[b + 3] = cy - uy + vy;
        this.nx[b] = sn;
        this.ny[b] = -c;
        this.nx[b + 1] = c;
        this.ny[b + 1] = sn;
        this.nx[b + 2] = -sn;
        this.ny[b + 2] = c;
        this.nx[b + 3] = -c;
        this.ny[b + 3] = -sn;
        break;
      }
      case ShapeKind.Polygon:
        this.setPolygon(i, s, cx, cy, c, sn, owner);
        break;
      case ShapeKind.Segment:
        if (!Number.isFinite(s.radius) || s.radius < 0 || s.vertexCount !== 2) {
          throw new InvalidGeometry2D(
            `[physics2d] ${describe(owner)}: a segment needs 2 vertices and a radius >= 0, got ${s.vertexCount} and ${s.radius}`,
          );
        }
        this.radius[i] = s.radius;
        this.setEdge(i, s, 0, 1, cx, cy, c, sn, owner);
        break;
      case ShapeKind.Chain:
      case ShapeKind.Loop:
        this.setChainEdge(i, s, part, cx, cy, c, sn, owner);
        break;
      default:
        throw new InvalidGeometry2D(
          `[physics2d] ${describe(owner)}: unknown Collider2D.shape ${s.shape}`,
        );
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = b, end = b + this.count[i]!; k < end; k++) {
      const x = this.x[k]!;
      const y = this.y[k]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const r = this.radius[i]!;
    this.radiusY[i] = r;
    this.minX[i] = minX - r;
    this.minY[i] = minY - r;
    this.maxX[i] = maxX + r;
    this.maxY[i] = maxY + r;
    // One NaN or Infinity makes this sum non-finite; min / max alone would skip a NaN vertex.
    if (!Number.isFinite(cx + cy + c + minX + maxX + minY + maxY)) {
      throw new InvalidGeometry2D(
        `[physics2d] ${describe(owner)}: position is not finite (x ${px}, y ${py}, rotation ${rotation})`,
      );
    }
  }

  /** Writes hull `i` as a single point, the shape of rays and point queries. */
  setPoint(i: number, x: number, y: number): void {
    if (!Number.isFinite(x + y)) {
      throw new InvalidGeometry2D(`[physics2d] query point is not finite (x ${x}, y ${y})`);
    }
    this.isEdge[i] = 0;
    this.count[i] = 1;
    this.axes[i] = 0;
    this.radius[i] = 0;
    this.radiusY[i] = 0;
    this.x[i * STRIDE] = x;
    this.y[i * STRIDE] = y;
    this.minX[i] = x;
    this.minY[i] = y;
    this.maxX[i] = x;
    this.maxY[i] = y;
  }

  /** Writes hull `i` as an axis-aligned ellipse centered at `(x, y)` with semi-axes `(rx, ry)`. */
  setEllipse(i: number, x: number, y: number, rx: number, ry: number): void {
    if (!Number.isFinite(x + y + rx + ry) || !(rx > 0) || !(ry > 0)) {
      throw new InvalidGeometry2D(
        `[physics2d] query ellipse is invalid (x ${x}, y ${y}, rx ${rx}, ry ${ry})`,
      );
    }
    this.isEdge[i] = 0;
    this.count[i] = 1;
    this.axes[i] = 0;
    this.radius[i] = rx;
    this.radiusY[i] = ry;
    this.x[i * STRIDE] = x;
    this.y[i * STRIDE] = y;
    this.minX[i] = x - rx;
    this.minY[i] = y - ry;
    this.maxX[i] = x + rx;
    this.maxY[i] = y + ry;
  }

  /** Hull `i` becomes what hull `j` of `from` is. */
  copy(i: number, from: Hulls, j: number): void {
    const isEdge = from.isEdge[j]!;
    this.isEdge[i] = isEdge;
    if (isEdge !== 0) {
      for (let end = 0; end < 2; end++) {
        this.corner[2 * i + end] = from.corner[2 * j + end]!;
        this.cornerX[2 * i + end] = from.cornerX[2 * j + end]!;
        this.cornerY[2 * i + end] = from.cornerY[2 * j + end]!;
      }
    }
    const n = from.count[j]!;
    const axes = from.axes[j]!;
    this.count[i] = n;
    this.axes[i] = axes;
    this.radius[i] = from.radius[j]!;
    this.radiusY[i] = from.radiusY[j]!;
    this.upX[i] = from.upX[j]!;
    this.upY[i] = from.upY[j]!;
    this.minX[i] = from.minX[j]!;
    this.minY[i] = from.minY[j]!;
    this.maxX[i] = from.maxX[j]!;
    this.maxY[i] = from.maxY[j]!;
    const to = i * STRIDE;
    const at = j * STRIDE;
    for (let k = 0; k < n; k++) {
      this.x[to + k] = from.x[at + k]!;
      this.y[to + k] = from.y[at + k]!;
    }
    for (let k = 0; k < axes; k++) {
      this.nx[to + k] = from.nx[at + k]!;
      this.ny[to + k] = from.ny[at + k]!;
    }
  }

  /** Two points with the normal (nx, ny) on the one side of the line between them. */
  private setLine(
    i: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    nx: number,
    ny: number,
  ): void {
    const b = i * STRIDE;
    this.count[i] = 2;
    this.axes[i] = 4;
    this.x[b] = x0;
    this.y[b] = y0;
    this.x[b + 1] = x1;
    this.y[b + 1] = y1;
    this.nx[b] = nx;
    this.ny[b] = ny;
    this.nx[b + 1] = -nx;
    this.ny[b + 1] = -ny;
    this.nx[b + 2] = ny;
    this.ny[b + 2] = -nx;
    this.nx[b + 3] = -ny;
    this.ny[b + 3] = nx;
  }

  /** The line between two of the shape's vertices. */
  private setEdge(
    i: number,
    s: Readonly<ShapeSource>,
    from: number,
    to: number,
    cx: number,
    cy: number,
    c: number,
    sn: number,
    owner: EntityId | null,
  ): void {
    const x0 = s.vertices[s.base + 2 * from]!;
    const y0 = s.vertices[s.base + 2 * from + 1]!;
    const x1 = s.vertices[s.base + 2 * to]!;
    const y1 = s.vertices[s.base + 2 * to + 1]!;
    const ex = x1 - x0;
    const ey = y1 - y0;
    const length = Math.sqrt(ex * ex + ey * ey);
    if (!(length > 0)) {
      throw new InvalidGeometry2D(
        `[physics2d] ${describe(owner)}: vertices ${from} and ${to} must be two different points, both are (${x0}, ${y0})`,
      );
    }
    this.setLine(
      i,
      cx + c * x0 - sn * y0,
      cy + sn * x0 + c * y0,
      cx + c * x1 - sn * y1,
      cy + sn * x1 + c * y1,
      (c * ey + sn * ex) / length,
      (sn * ey - c * ex) / length,
    );
  }

  private setChainEdge(
    i: number,
    s: Readonly<ShapeSource>,
    part: number,
    cx: number,
    cy: number,
    c: number,
    sn: number,
    owner: EntityId | null,
  ): void {
    const n = s.vertexCount;
    const loop = s.shape === ShapeKind.Loop;
    if (n < (loop ? 3 : 4) || n > MAX_POLYGON_VERTICES) {
      throw new InvalidGeometry2D(
        `[physics2d] ${describe(owner)}: a ${loop ? "loop needs 3" : "chain needs 4"} to ${MAX_POLYGON_VERTICES} vertices, got ${n}; build it with chain()`,
      );
    }
    if (!loop && part === 0) {
      // These two neighbours determine the end normals but never enter the solid edge bounds.
      const last = s.base + 2 * (n - 1);
      if (
        !Number.isFinite(s.vertices[s.base]) ||
        !Number.isFinite(s.vertices[s.base + 1]) ||
        !Number.isFinite(s.vertices[last]) ||
        !Number.isFinite(s.vertices[last + 1])
      ) {
        throw new InvalidGeometry2D(
          `[physics2d] ${describe(owner)}: chain neighbours must be finite`,
        );
      }
    }
    const from = loop ? part : part + 1;
    const to = (from + 1) % n;
    this.radius[i] = 0;
    this.setEdge(i, s, from, to, cx, cy, c, sn, owner);
    this.isEdge[i] = 1;
    this.setCorner(2 * i, s, (from + n - 1) % n, from, c, sn, i, 1);
    this.setCorner(2 * i + 1, s, to, (to + 1) % n, c, sn, i, -1);
  }

  /** The corner between edge `i` and its neighbour, which runs `from` one vertex `to` another. */
  private setCorner(
    at: number,
    s: Readonly<ShapeSource>,
    from: number,
    to: number,
    c: number,
    sn: number,
    i: number,
    order: 1 | -1,
  ): void {
    const ex = s.vertices[s.base + 2 * to]! - s.vertices[s.base + 2 * from]!;
    const ey = s.vertices[s.base + 2 * to + 1]! - s.vertices[s.base + 2 * from + 1]!;
    const length = Math.sqrt(ex * ex + ey * ey);
    if (length === 0) {
      this.corner[at] = Corner.Free;
      return;
    }
    const nx = (c * ey + sn * ex) / length;
    const ny = (sn * ey - c * ex) / length;
    const b = i * STRIDE;
    const turn = order * (nx * this.ny[b]! - ny * this.nx[b]!);
    this.corner[at] = turn > FLAT_CORNER ? Corner.Convex : Corner.Flat;
    this.cornerX[at] = nx;
    this.cornerY[at] = ny;
  }

  private setPolygon(
    i: number,
    s: Readonly<ShapeSource>,
    cx: number,
    cy: number,
    c: number,
    sn: number,
    owner: EntityId | null,
  ): void {
    const n = s.vertexCount;
    if (n < 3 || n > MAX_POLYGON_VERTICES) {
      throw new InvalidGeometry2D(
        `[physics2d] ${describe(owner)}: a polygon needs 3 to ${MAX_POLYGON_VERTICES} vertices, got ${n}`,
      );
    }
    const b = i * STRIDE;
    this.radius[i] = 0;
    this.count[i] = n;
    this.axes[i] = n;
    const reversed = signedArea2(s.vertices, s.base, n) < 0;
    for (let k = 0; k < n; k++) {
      const from = s.base + 2 * (reversed ? n - 1 - k : k);
      const lx = s.vertices[from]!;
      const ly = s.vertices[from + 1]!;
      this.x[b + k] = cx + c * lx - sn * ly;
      this.y[b + k] = cy + sn * lx + c * ly;
    }
    for (let k = 0; k < n; k++) {
      const k1 = k + 1 === n ? 0 : k + 1;
      const x = this.x[b + k]!;
      const y = this.y[b + k]!;
      const ex = this.x[b + k1]! - x;
      const ey = this.y[b + k1]! - y;
      // A star can turn the same way at every corner. Every other vertex must be inside this edge.
      for (let j = 0; j < n; j++) {
        if (j === k || j === k1) continue;
        const fx = this.x[b + j]! - x;
        const fy = this.y[b + j]! - y;
        if (!(ex * fy - ey * fx > 0)) {
          throw new InvalidGeometry2D(
            `[physics2d] ${describe(owner)}: polygon vertices must form a convex outline without crossings, repeated or collinear points`,
          );
        }
      }
      const length = Math.sqrt(ex * ex + ey * ey);
      this.nx[b + k] = ey / length;
      this.ny[b + k] = -ex / length;
    }
  }
}

const describe = (owner: EntityId | null): string =>
  owner === null ? "query shape" : `entity ${owner}`;

function requirePositive(value: number, field: string, owner: EntityId | null): void {
  if (!(value > 0) || !Number.isFinite(value))
    throw new InvalidGeometry2D(
      `[physics2d] ${describe(owner)}: Collider2D.${field} must be > 0, got ${value}`,
    );
}

/** Twice the area; positive when the vertices wind the way `Hulls` stores them. */
export function signedArea2(v: ArrayLike<number>, base: number, n: number): number {
  let sum = 0;
  for (let k = 0; k < n; k++) {
    const a = base + 2 * k;
    const b = base + 2 * (k + 1 === n ? 0 : k + 1);
    sum += v[a]! * v[b + 1]! - v[b]! * v[a + 1]!;
  }
  return sum;
}
