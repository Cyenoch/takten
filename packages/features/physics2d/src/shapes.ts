import type { ComponentInit, EntityId, World } from "@takten/ecs";
import { polygonArea, segmentsCross, triangulate } from "@takten/math";
import { ChildOf, addTransform } from "@takten/transform";

import { Collider2D, MAX_POLYGON_VERTICES, ShapeKind } from "./components";

export type ColliderInit = ComponentInit<(typeof Collider2D)["schema"]>;

/** The shape fields of a `Collider2D`: spread it into the component, or pass it to a query. */
export type Shape2D = Pick<
  ColliderInit,
  "radius" | "halfWidth" | "halfHeight" | "vertexCount" | "vertices"
> & { readonly shape: number };

/** An axis-aligned ellipse for spatial queries and top-down character footprints. */
export interface EllipseShape2D {
  readonly shape: "ellipse";
  /** Horizontal semi-axis (> 0). */
  readonly radius: number;
  /** Vertical semi-axis (> 0). */
  readonly radiusY: number;
  readonly offsetX?: number;
  readonly offsetY?: number;
}

/** Any shape accepted by `Physics2D` queries and `slide`. */
export type QueryShape2D = Shape2D | EllipseShape2D;

export const circle = (radius: number): Shape2D => ({ shape: ShapeKind.Circle, radius });

/** Vertical centre shift `radius * (1 - yRatio)` that keeps a squashed foot ellipse's bottom edge at `y + radius`. */
export const footOffset = (radius: number, yRatio = 1): number => radius * (1 - yRatio);

/** Axis-aligned ellipse for queries and `slide`. */
export function ellipse(
  radiusX: number,
  radiusY: number,
  offset?: { readonly offsetX?: number; readonly offsetY?: number },
): EllipseShape2D {
  const offsetX = offset?.offsetX ?? 0;
  const offsetY = offset?.offsetY ?? 0;
  if (!Number.isFinite(radiusX + radiusY + offsetX + offsetY) || !(radiusX > 0) || !(radiusY > 0)) {
    throw new Error(
      `[physics2d] ellipse: radiusX and radiusY must be finite and > 0 (got ${radiusX}, ${radiusY})`,
    );
  }
  return offsetX === 0 && offsetY === 0
    ? { shape: "ellipse", radius: radiusX, radiusY }
    : { shape: "ellipse", radius: radiusX, radiusY, offsetX, offsetY };
}

/**
 * 2.5D top-down foot ellipse: horizontal radius `radius`, vertical semi-axis `radius * yRatio`, shifted by
 * `footOffset(radius, yRatio)` so its bottom edge stays at `y + radius`. With `yRatio = 1` it matches `circle(radius)`.
 */
export function footEllipse(radius: number, yRatio = 1): EllipseShape2D {
  if (!Number.isFinite(radius + yRatio) || !(radius > 0) || !(yRatio > 0)) {
    throw new Error(
      `[physics2d] footEllipse: radius and yRatio must be finite and > 0 (got ${radius}, ${yRatio})`,
    );
  }
  return ellipse(radius, radius * yRatio, { offsetY: footOffset(radius, yRatio) });
}

export const box = (halfWidth: number, halfHeight: number): Shape2D => ({
  shape: ShapeKind.Box,
  halfWidth,
  halfHeight,
});

/** Total height is `2 * (halfHeight + radius)`. */
export const capsule = (halfHeight: number, radius: number): Shape2D => ({
  shape: ShapeKind.Capsule,
  halfHeight,
  radius,
});

/** A line that blocks from both sides; `radius` makes it thicker, with round ends. Dynamic bodies need one. */
export const segment = (x0: number, y0: number, x1: number, y1: number, radius = 0): Shape2D => ({
  shape: ShapeKind.Segment,
  radius,
  vertexCount: 2,
  vertices: [x0, y0, x1, y1],
});

/** Convex polygon from x0, y0, x1, y1, ... in either winding. */
export function polygon(vertices: readonly number[]): Shape2D {
  const count = pointCount("polygon", vertices, 3);
  if (count > MAX_POLYGON_VERTICES) {
    throw new Error(
      `polygon: expected 3 to ${MAX_POLYGON_VERTICES} x, y pairs, got ${vertices.length} numbers; use convexPieces`,
    );
  }
  return { shape: ShapeKind.Polygon, vertexCount: count, vertices };
}

function pointCount(what: string, points: readonly number[], min: number): number {
  const count = points.length / 2;
  if (!Number.isInteger(count) || count < min) {
    throw new Error(
      `${what}: expected at least ${min} x, y pairs (3 to ${MAX_POLYGON_VERTICES} for a polygon), got ${points.length} numbers`,
    );
  }
  return count;
}

/** Edges of one piece of a long chain: two of the vertices are its neighbours' points. */
const EDGES_PER_PIECE = MAX_POLYGON_VERTICES - 3;

/**
 * Level geometry: a line of edges through x0, y0, x1, y1, ... that is solid on its right-hand side (walking along the
 * points) and open on its left. So a ground line runs left to right, a solid island clockwise on screen and the walls
 * around a room counter-clockwise, which is how `gridOutlines` winds its loops.
 *
 * Nothing catches on the joints, also not between the pieces. A chain has no inside: what got behind the line stays
 * there. For static and kinematic colliders only.
 *
 * Returns one shape for up to 8 points (closed) or 6 (open), and more for longer lines: each needs a `Collider2D` of
 * its own at the same transform, see `attachColliders`.
 */
export function chain(
  points: readonly number[],
  { closed = false }: { readonly closed?: boolean } = {},
): Shape2D[] {
  const n = pointCount("chain", points, closed ? 3 : 2);
  const edges = closed ? n : n - 1;
  for (let k = 0; k < edges; k++) {
    const next = (k + 1) % n;
    if (points[2 * k] === points[2 * next] && points[2 * k + 1] === points[2 * next + 1]) {
      throw new Error(
        `chain: points ${k} and ${next} are the same (${points[2 * k]}, ${points[2 * k + 1]})`,
      );
    }
  }
  if (closed && n <= MAX_POLYGON_VERTICES) {
    return [{ shape: ShapeKind.Loop, vertexCount: n, vertices: points }];
  }
  const pieces: Shape2D[] = [];
  for (let from = 0; from < edges; from += EDGES_PER_PIECE) {
    const count = Math.min(EDGES_PER_PIECE, edges - from);
    const vertices: number[] = [];
    for (let k = from - 1; k <= from + count + 1; k++) {
      // An end without a neighbour repeats its own point.
      const at = closed ? (k + n) % n : Math.min(Math.max(k, 0), n - 1);
      vertices.push(points[2 * at]!, points[2 * at + 1]!);
    }
    pieces.push({ shape: ShapeKind.Chain, vertexCount: count + 3, vertices });
  }
  return pieces;
}

/** Twice the signed area. Even a very shallow turn can enclose a large part of a long collider. */
function turn(v: readonly number[], a: number, b: number, c: number): number {
  const ex = v[2 * b]! - v[2 * a]!;
  const ey = v[2 * b + 1]! - v[2 * a + 1]!;
  const fx = v[2 * c]! - v[2 * a]!;
  const fy = v[2 * c + 1]! - v[2 * a + 1]!;
  return ex * fy - ey * fx;
}

/** Joins two clockwise rings along a common edge; null if they have none or the result is not a valid polygon. */
function merge(v: readonly number[], p: readonly number[], q: readonly number[]): number[] | null {
  for (let i = 0; i < p.length; i++) {
    const a = p[i]!;
    const b = p[(i + 1) % p.length]!;
    const j = q.findIndex((c, k) => c === b && q[(k + 1) % q.length] === a);
    if (j < 0) continue;
    const ring: number[] = [];
    for (let k = 1; k <= p.length; k++) ring.push(p[(i + k) % p.length]!);
    for (let k = 2; k < q.length; k++) ring.push(q[(j + k) % q.length]!);
    // A side with a point in the middle is shared in two halves: the second one goes there and back.
    for (let k = 0; k < ring.length; k++) {
      if (ring[k] !== ring[(k + 2) % ring.length]) continue;
      const tip = ring[(k + 1) % ring.length]!;
      const back = ring[k]!;
      ring.splice(ring.indexOf(tip), 1);
      ring.splice(ring.indexOf(back), 1);
      k = -1;
    }
    const n = ring.length;
    const turns = ring.map((_, k) => turn(v, ring[(k + n - 1) % n]!, ring[k]!, ring[(k + 1) % n]!));
    if (turns.some((s) => s < 0)) return null;
    // Points on a straight side stay until the end: a neighbour may still share one half of it.
    const corners = turns.filter((s) => s > 0).length;
    return corners <= MAX_POLYGON_VERTICES ? ring : null;
  }
  return null;
}

/** Ear clipping can find valid ears in an outline that crosses itself and leave part of it unfilled. */
function colliderOutline(points: readonly number[]): number[] {
  const n = pointCount("convexPieces", points, 3);
  const v = points.map(Math.fround);
  for (let i = 0; i < n; i++) {
    const a = 2 * i;
    const b = 2 * ((i + 1) % n);
    if (points[a] === points[b] && points[a + 1] === points[b + 1]) continue;
    if (v[a] === v[b] && v[a + 1] === v[b + 1]) {
      throw new Error(`convexPieces: outline edge ${i} collapses at collider precision`);
    }
    for (let j = i + 2; j < n; j++) {
      const c = 2 * j;
      const d = 2 * ((j + 1) % n);
      if (segmentsCross(v[a]!, v[a + 1]!, v[b]!, v[b + 1]!, v[c]!, v[c + 1]!, v[d]!, v[d + 1]!)) {
        throw new Error(`convexPieces: outline edges ${i} and ${j} cross`);
      }
    }
  }
  if (polygonArea(v) === 0)
    throw new Error("convexPieces: outline has zero area at collider precision");
  return v;
}

/**
 * Splits any simple polygon, concave or not and with holes, into convex ones. Give each a `Collider2D` of its own, see
 * `attachColliders`. Throws when an outline crosses itself.
 */
export function convexPieces(
  outline: readonly number[],
  holes: readonly (readonly number[])[] = [],
): Shape2D[] {
  // What the component stores, so a piece that is convex here is convex there.
  const outer = colliderOutline(outline);
  const inner = holes.map(colliderOutline);
  const indices = triangulate(outer, inner);
  const v = [outer, ...inner].flat();
  const rings: number[][] = [];
  for (let k = 0; k < indices.length; k += 3) {
    rings.push(indices.slice(k, k + 3));
  }
  for (let i = 0; i < rings.length; i++) {
    for (let j = i + 1; j < rings.length; j++) {
      const merged = merge(v, rings[i]!, rings[j]!);
      if (!merged) continue;
      rings[i] = merged;
      rings.splice(j, 1);
      // The larger ring may now fit one that did not fit before.
      j = i;
    }
  }
  return rings.map((ring) => {
    const n = ring.length;
    const corners = ring.filter(
      (b, k) => turn(v, ring[(k + n - 1) % n]!, b, ring[(k + 1) % n]!) > 0,
    );
    return polygon(corners.flatMap((k) => [v[2 * k]!, v[2 * k + 1]!]));
  });
}

/**
 * Gives `owner` one collider per shape, each on a child entity at the owner's transform; `init` holds the other
 * `Collider2D` fields. With a `RigidBody2D` on the owner they are one body, without they are static.
 */
export function attachColliders(
  world: World,
  owner: EntityId,
  shapes: readonly Shape2D[],
  init?: ColliderInit,
): EntityId[] {
  return shapes.map((shape) => {
    const e = world.spawn();
    addTransform(world, e);
    world.relate(e, ChildOf, owner);
    world.add(e, Collider2D, { ...init, ...shape });
    return e;
  });
}
