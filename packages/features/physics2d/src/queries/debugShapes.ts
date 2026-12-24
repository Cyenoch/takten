import type { World } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import { BodyType, Collider2D, RigidBody2D, ShapeKind } from "../components";
import type { DebugShape2D } from "../contract";
import { bodyOf } from "../hierarchy";

import type { Colliders } from "./colliders";
import type { GroundChunk } from "./groundChunk";
import { STRIDE, type Hulls } from "./hulls";

const BODY_NAMES = {
  [BodyType.Static]: "static",
  [BodyType.Kinematic]: "kinematic",
  [BodyType.Dynamic]: "dynamic",
} as const;
/** Segments per capsule end in the debug outline. */
const CAP_SEGMENTS = 8;

/** The outlines of all colliders and loaded static ground. Both must be up to date. */
export function debugShapes(
  world: World,
  colliders: Colliders,
  ground: readonly GroundChunk[],
): DebugShape2D[] {
  const c = world.readColumns(Collider2D);
  const { hulls, parts, slots } = colliders;
  const out: DebugShape2D[] = [];
  for (let i = 0; i < colliders.count; i++) {
    const slot = slots[i]!;
    const entity = colliders.entityOf(i);
    const body = bodyOf(world, entity);
    const type = world.has(body, RigidBody2D)
      ? world.getField(body, RigidBody2D, "type")
      : BodyType.Static;
    const base = {
      entity,
      type: BODY_NAMES[type as keyof typeof BODY_NAMES],
      isSensor: c.isSensor[slot] === 1,
    };
    const at = i * STRIDE;
    if (parts[i] !== 0) {
      const first = i;
      while (i + 1 < colliders.count && slots[i + 1] === slot) i++;
      const closed = c.shape[slot] === ShapeKind.Loop;
      out.push({ ...base, kind: "path", points: line(hulls, first, i + 1, closed), closed });
    } else if (hulls.count[i] === 1) {
      out.push({
        ...base,
        kind: "circle",
        x: hulls.x[at]!,
        y: hulls.y[at]!,
        radius: hulls.radius[i]!,
      });
    } else {
      out.push({ ...base, kind: "path", points: outline(hulls, i), closed: true });
    }
  }
  for (const chunk of ground) {
    chunk.shapes.forEach(({ isSensor, source }, index) => {
      const base = { entity: chunk.owner, type: "static", isSensor } as const;
      if (source.shape !== ShapeKind.Circle) {
        out.push({ ...base, kind: "path", ...groundOutline(chunk, index) });
        return;
      }
      const { hulls } = chunk.hulls;
      const i = chunk.firstHull[index]!;
      const [x, y] = [hulls.x[i * STRIDE]!, hulls.y[i * STRIDE]!];
      out.push({ ...base, kind: "circle", x, y, radius: hulls.radius[i]! });
    });
  }
  return out;
}

/** Of a shape of static ground, as a line with corners. */
export function groundOutline(
  chunk: GroundChunk,
  index: number,
): { readonly points: number[]; readonly closed: boolean } {
  const { hulls } = chunk.hulls;
  const first = chunk.firstHull[index]!;
  if (hulls.isEdge[first] === 0) return { points: outline(hulls, first), closed: true };
  const closed = chunk.shapes[index]!.source.shape === ShapeKind.Loop;
  return { points: line(hulls, first, chunk.firstHull[index + 1]!, closed), closed };
}

/** The points along the edges of a chain. */
function line(hulls: Hulls, first: number, end: number, closed: boolean): number[] {
  const points = [hulls.x[first * STRIDE]!, hulls.y[first * STRIDE]!];
  for (let i = first; i < end; i++) {
    points.push(hulls.x[i * STRIDE + 1]!, hulls.y[i * STRIDE + 1]!);
  }
  if (closed) points.length -= 2;
  return points;
}

function outline(hulls: Hulls, i: number): number[] {
  const at = i * STRIDE;
  const n = hulls.count[i]!;
  const points: number[] = [];
  if (n === 1) {
    const r = hulls.radius[i]!;
    for (let s = 0; s < 2 * CAP_SEGMENTS; s++) {
      const angle = (Math.PI * s) / CAP_SEGMENTS;
      points.push(hulls.x[at]! + detCos(angle) * r, hulls.y[at]! + detSin(angle) * r);
    }
    return points;
  }
  for (let k = at; k < at + n; k++) {
    if (n > 2 || hulls.radius[i] === 0) {
      points.push(hulls.x[k]!, hulls.y[k]!);
      continue;
    }
    // The half circle around an end starts at the normal of the side that leads to it.
    const from = k === at ? at + 1 : at;
    for (let s = 0; s <= CAP_SEGMENTS; s++) {
      const angle = (Math.PI * s) / CAP_SEGMENTS;
      const cos = detCos(angle) * hulls.radius[i]!;
      const sin = detSin(angle) * hulls.radius[i]!;
      const nx = hulls.nx[from]!;
      const ny = hulls.ny[from]!;
      points.push(hulls.x[k]! + nx * cos - ny * sin, hulls.y[k]! + ny * cos + nx * sin);
    }
  }
  return points;
}
