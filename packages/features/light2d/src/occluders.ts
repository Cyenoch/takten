import type { ComponentInit, EntityId, World } from "@takten/ecs";
import { detCos, detSin, gridOutlines, polygonArea } from "@takten/math";
import { Collider2D, ShapeKind } from "@takten/physics2d";
import { Transform2D } from "@takten/transform";

import { LightOccluder2D, MAX_OCCLUDER_POINTS, OccluderCull } from "./components";

type OccluderInit = ComponentInit<(typeof LightOccluder2D)["schema"]>;
type OccluderOptions = Pick<OccluderInit, "cull" | "mask">;

/** The fields of a `Collider2D` that describe its shape; a component snapshot or cursor fits. */
export interface ColliderShape {
  readonly shape: number;
  readonly radius: number;
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly vertexCount: number;
  readonly vertices: ArrayLike<number> | { get(index: number): number };
  readonly offsetX: number;
  readonly offsetY: number;
}

/** Deterministic, because the outline ends up in the World. `n` points on a circle, `from` one angle `to` another. */
function arc(out: number[], cy: number, radius: number, from: number, to: number, n: number): void {
  for (let i = 0; i < n; i++) {
    const a = from + ((to - from) * i) / (n - 1);
    out.push(detCos(a) * radius, cy + detSin(a) * radius);
  }
}

function reversePoints(points: number[]): void {
  points.reverse();
  for (let i = 0; i < points.length; i += 2) {
    [points[i], points[i + 1]] = [points[i + 1] as number, points[i] as number];
  }
}

export interface ColliderOutline {
  readonly points: number[];
  /** False for lines. Those of a `Chain` or `Loop` have their body on the right-hand side. */
  readonly closed: boolean;
}

/** Outline of a collider, relative to its transform and without the transform's scale, as colliders are. */
export function colliderOutline(c: ColliderShape): ColliderOutline {
  const points: number[] = [];
  const { halfWidth: w, halfHeight: h, radius: r, vertices } = c;
  switch (c.shape) {
    case ShapeKind.Box:
      points.push(-w, -h, w, -h, w, h, -w, h);
      break;
    case ShapeKind.Circle: {
      const n = MAX_OCCLUDER_POINTS;
      arc(points, 0, r, 0, (2 * Math.PI * (n - 1)) / n, n);
      break;
    }
    case ShapeKind.Capsule:
      arc(points, h, r, 0, Math.PI, MAX_OCCLUDER_POINTS / 2);
      arc(points, -h, r, Math.PI, 2 * Math.PI, MAX_OCCLUDER_POINTS / 2);
      break;
    case ShapeKind.Polygon:
    case ShapeKind.Segment:
    case ShapeKind.Chain:
    case ShapeKind.Loop: {
      // The ends of a chain belong to its neighbours. A loop may be solid outside, so it is a line back to its start.
      const from = c.shape === ShapeKind.Chain ? 1 : 0;
      const to = c.vertexCount + (c.shape === ShapeKind.Loop ? 1 : -from);
      for (let i = from * 2; i < to * 2; i++) {
        const at = i % (c.vertexCount * 2);
        points.push("get" in vertices ? vertices.get(at) : (vertices[at] as number));
      }
      break;
    }
    default:
      throw new Error(`[light2d] unknown collider shape ${c.shape}`);
  }
  for (let i = 0; i < points.length; i += 2) {
    points[i] = (points[i] as number) + c.offsetX;
    points[i + 1] = (points[i + 1] as number) + c.offsetY;
  }
  return { points, closed: c.shape < ShapeKind.Segment };
}

/**
 * Makes an entity cast shadows in the shape of its `Collider2D`. The outline is taken once: call it again after
 * changing the collider or the transform's scale. A `Segment` blocks light from both sides unless `cull` is given.
 */
export function addOccluderFromCollider(
  world: World,
  entity: EntityId,
  options: OccluderOptions = {},
): void {
  const collider = world.get(entity, Collider2D);
  const { points, closed } = colliderOutline(collider);
  const { scaleX, scaleY } = world.get(entity, Transform2D);
  if (scaleX === 0 || scaleY === 0) {
    throw new Error(`[light2d] entity ${entity}: cannot make an occluder at scale 0`);
  }
  // Occluders follow the scale and colliders do not, so it is taken out beforehand.
  const local = points.map((v, i) => v / (i % 2 === 0 ? scaleX : scaleY));
  // A mirrored transform turns a line's body to the other side, the collider's stays.
  if (!closed && scaleX * scaleY < 0) reversePoints(local);
  const init = {
    cull: collider.shape === ShapeKind.Segment ? OccluderCull.None : OccluderCull.Front,
    ...options,
    pointCount: local.length / 2,
    points: local,
    closed,
  };
  if (world.has(entity, LightOccluder2D)) world.set(entity, LightOccluder2D, init);
  else world.add(entity, LightOccluder2D, init);
}

/**
 * Occluders for the solid cells of a tile map, one component per result, all relative to the map's top-left corner.
 * Only the outlines of connected cells are kept, so a wall costs its corners and not its tiles.
 */
export function occludersFromGrid(
  width: number,
  height: number,
  cellSize: number,
  solid: (x: number, y: number) => boolean,
  options: OccluderOptions = {},
): OccluderInit[] {
  return gridOutlines(width, height, solid).flatMap((loop) =>
    occludersFromOutline(
      loop.map((v) => v * cellSize),
      options,
    ),
  );
}

/**
 * Occluders for a closed outline of any length: x0, y0, x1, y1, ... with the body on the right-hand side of its
 * direction, as `gridOutlines` and tile maps wind them (holes the other way round). A body of up to
 * `MAX_OCCLUDER_POINTS` is one closed occluder. Longer outlines and holes become open lines that share their end
 * points, the last one ending where the first starts, so no edge is missing and none is added.
 */
export function occludersFromOutline(
  points: readonly number[],
  options: OccluderOptions = {},
): OccluderInit[] {
  const cull = options.cull ?? OccluderCull.Front;
  const n = points.length / 2;
  // A closed occluder is solid inside whichever way it winds, so a hole cannot be one.
  if (n <= MAX_OCCLUDER_POINTS && polygonArea(points) >= 0) {
    return [{ ...options, cull, closed: true, pointCount: n, points: [...points] }];
  }
  const parts: OccluderInit[] = [];
  for (let from = 0; from < n; from += MAX_OCCLUDER_POINTS - 1) {
    const count = Math.min(MAX_OCCLUDER_POINTS, n - from + 1);
    const part = Array.from(
      { length: count * 2 },
      (_, i) => points[(from * 2 + i) % points.length] as number,
    );
    parts.push({ ...options, cull, closed: false, pointCount: count, points: part });
  }
  return parts;
}
