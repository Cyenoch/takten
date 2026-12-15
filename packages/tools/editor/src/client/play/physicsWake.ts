import { isNullEntity, type EntityId, type World } from "@takten/ecs";
import { mat2d } from "@takten/math";
import { BodyType, Collider2D, RigidBody2D, ShapeKind, type Physics2DApi } from "@takten/physics2d";
import { ChildOf, Transform2D, worldMatrixNow } from "@takten/transform";

export interface Aabb2D {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

const CONTACT_WAKE_PAD = 4;

function colliderLocalBounds(world: World, entity: EntityId): Aabb2D | null {
  if (!world.has(entity, Collider2D)) {
    return null;
  }
  const c = world.get(entity, Collider2D);
  const ox = c.offsetX;
  const oy = c.offsetY;
  switch (c.shape) {
    case ShapeKind.Circle:
      return {
        minX: ox - c.radius,
        minY: oy - c.radius,
        maxX: ox + c.radius,
        maxY: oy + c.radius,
      };
    case ShapeKind.Box:
      return {
        minX: ox - c.halfWidth,
        minY: oy - c.halfHeight,
        maxX: ox + c.halfWidth,
        maxY: oy + c.halfHeight,
      };
    case ShapeKind.Capsule:
      return {
        minX: ox - c.radius,
        minY: oy - c.halfHeight - c.radius,
        maxX: ox + c.radius,
        maxY: oy + c.halfHeight + c.radius,
      };
    default: {
      const count = c.vertexCount;
      if (count <= 0) {
        return {
          minX: ox - c.radius,
          minY: oy - c.radius,
          maxX: ox + c.radius,
          maxY: oy + c.radius,
        };
      }
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < count; i++) {
        const vx = c.vertices[i * 2] ?? 0;
        const vy = c.vertices[i * 2 + 1] ?? 0;
        if (vx < minX) minX = vx;
        if (vx > maxX) maxX = vx;
        if (vy < minY) minY = vy;
        if (vy > maxY) maxY = vy;
      }
      return {
        minX: ox + minX - c.radius,
        minY: oy + minY - c.radius,
        maxX: ox + maxX + c.radius,
        maxY: oy + maxY + c.radius,
      };
    }
  }
}

function transformBounds(local: Aabb2D, world: World, entity: EntityId, pad: number): Aabb2D {
  const m = worldMatrixNow(world, entity, mat2d.identity());
  const cx = (local.minX + local.maxX) * 0.5;
  const cy = (local.minY + local.maxY) * 0.5;
  const hx = (local.maxX - local.minX) * 0.5;
  const hy = (local.maxY - local.minY) * 0.5;
  const wx = m.a * cx + m.c * cy + m.tx;
  const wy = m.b * cx + m.d * cy + m.ty;
  const rx = Math.abs(m.a) * hx + Math.abs(m.c) * hy;
  const ry = Math.abs(m.b) * hx + Math.abs(m.d) * hy;
  return {
    minX: wx - rx - pad,
    minY: wy - ry - pad,
    maxX: wx + rx + pad,
    maxY: wy + ry + pad,
  };
}

function unionAabb(a: Aabb2D | null, b: Aabb2D | null): Aabb2D | null {
  if (!a) return b;
  if (!b) return a;
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

function singleEntityAabb(world: World, entity: EntityId, pad: number): Aabb2D | null {
  if (!world.has(entity, Transform2D)) return null;
  const local = colliderLocalBounds(world, entity);
  if (!local) return null;
  return transformBounds(local, world, entity, pad);
}

/** Captures an approximate padded world AABB covering the entity and any child colliders. */
export function captureEntityAabb(
  world: World,
  entity: EntityId,
  pad = CONTACT_WAKE_PAD,
): Aabb2D | null {
  if (!world.isAlive(entity)) {
    return null;
  }
  let combined = singleEntityAabb(world, entity, pad);
  world.query(Collider2D).each((child) => {
    let cursor: EntityId | null = child;
    while (cursor !== null && world.isAlive(cursor)) {
      if (cursor === entity) {
        combined = unionAabb(combined, singleEntityAabb(world, child, pad));
        break;
      }
      if (cursor !== child && world.has(cursor, RigidBody2D)) {
        break;
      }
      const parent = world.getTarget(cursor, ChildOf);
      cursor = isNullEntity(parent) ? null : parent;
    }
  });
  if (!combined && world.has(entity, Transform2D)) {
    const m = worldMatrixNow(world, entity, mat2d.identity());
    return {
      minX: m.tx - pad,
      minY: m.ty - pad,
      maxX: m.tx + pad,
      maxY: m.ty + pad,
    };
  }
  return combined;
}

function owningRigidBody(world: World, entity: EntityId): EntityId | null {
  let cursor: EntityId | null = entity;
  while (cursor !== null && world.isAlive(cursor)) {
    if (world.has(cursor, RigidBody2D)) {
      return cursor;
    }
    const parent = world.getTarget(cursor, ChildOf);
    cursor = isNullEntity(parent) ? null : parent;
  }
  return null;
}

function aabbOverlaps(a: Aabb2D, b: Aabb2D): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function wakeOwningBody(world: World, entity: EntityId): void {
  const owner = owningRigidBody(world, entity);
  if (owner !== null && world.get(owner, RigidBody2D).type === BodyType.Dynamic) {
    world.setField(owner, RigidBody2D, "sleeping", false);
  }
}

/**
 * Implements R-8 wake guarantee during pause/step edits: wakes the edited entity (if dynamic)
 * plus any dynamic RigidBody2D overlapping the pre-edit or post-edit padded AABB.
 */
export function wakeDynamicInBounds(
  world: World,
  physics: Physics2DApi | null | undefined,
  entity: EntityId,
  beforeBounds: Aabb2D | null,
): void {
  if (world.isAlive(entity)) {
    wakeOwningBody(world, entity);
  }
  const afterBounds = world.isAlive(entity) ? captureEntityAabb(world, entity) : null;
  const searchBounds: Aabb2D[] = [];
  if (beforeBounds) searchBounds.push(beforeBounds);
  if (afterBounds) searchBounds.push(afterBounds);
  if (searchBounds.length === 0) {
    return;
  }

  for (const bounds of searchBounds) {
    if (physics) {
      const hits = physics.overlapAabb(bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, {
        sensors: true,
        oneWay: true,
      });
      for (const hit of hits) {
        wakeOwningBody(world, hit);
      }
    }
    world.query(RigidBody2D).each((bodyEntity) => {
      if (world.get(bodyEntity, RigidBody2D).type !== BodyType.Dynamic) {
        return;
      }
      const bodyBounds = captureEntityAabb(world, bodyEntity);
      if (bodyBounds && aabbOverlaps(bounds, bodyBounds)) {
        world.setField(bodyEntity, RigidBody2D, "sleeping", false);
      }
    });
  }
}
