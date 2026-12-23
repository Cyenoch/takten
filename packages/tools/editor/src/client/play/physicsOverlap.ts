import { isNullEntity, type EntityId, type World } from "@takten/ecs";
import { DET_TRIG_MAX, detCos, detSin } from "@takten/math";
import {
  BodyType,
  box,
  capsule,
  circle,
  Collider2D,
  frame,
  Frames,
  Physics2DSettings,
  polygon,
  RigidBody2D,
  segment,
  ShapeKind,
  type Penetration2D,
  type Physics2DApi,
  type QueryShape2D,
} from "@takten/physics2d";
import { Hulls, InvalidGeometry2D, partCount } from "@takten/physics2d/queries";
import type { DebugDraw } from "@takten/render";
import { ChildOf, Transform2D } from "@takten/transform";

import { canvasColor } from "../viewport/colors";
import { captureEntityAabb, wakeDynamicInBounds, type Aabb2D } from "./physicsWake";
import type { Write } from "./timeline";

export interface EntityOverlapPreview {
  readonly entity: EntityId;
  readonly originX: number;
  readonly originY: number;
  readonly mtvX: number;
  readonly mtvY: number;
  readonly maxDepth: number;
  readonly penetrations: readonly Penetration2D[];
  readonly overlapBoxes: readonly Aabb2D[];
}

export interface PausedOverlapReport {
  readonly items: readonly EntityOverlapPreview[];
}

export interface MtvPushOutResult {
  readonly moved: boolean;
  readonly dx: number;
  readonly dy: number;
}

const EMPTY_REPORT: PausedOverlapReport = { items: [] };
const MAX_MTV_PASSES = 8;

function isValidTransformChain(world: World, entity: EntityId): boolean {
  let cursor: EntityId | null = entity;
  let hops = 0;
  while (cursor !== null && world.isAlive(cursor) && hops++ < 256) {
    if (world.has(cursor, Transform2D)) {
      const t = world.get(cursor, Transform2D);
      if (
        !Number.isFinite(t.x) ||
        !Number.isFinite(t.y) ||
        !Number.isFinite(t.scaleX) ||
        !Number.isFinite(t.scaleY) ||
        !Number.isFinite(t.rotation) ||
        Math.abs(t.rotation) > DET_TRIG_MAX
      ) {
        return false;
      }
    }
    const parent = world.getTarget(cursor, ChildOf);
    cursor = isNullEntity(parent) ? null : parent;
  }
  return true;
}

// Paused edits can temporarily produce an invalid shape. Check it with the same
// hull builder as the query before refreshing the whole world's collision index.
const previewHull = new Hulls(1);

function isValidColliderGeometry(
  world: World,
  colliderEntity: EntityId,
  allowChain: boolean,
): boolean {
  const c = world.get(colliderEntity, Collider2D);
  if (!allowChain && (c.shape === ShapeKind.Chain || c.shape === ShapeKind.Loop)) return false;
  const source = { ...c, base: 0 };
  const parts = partCount(c.shape, c.vertexCount);
  for (let part = 0; part < parts; part++) {
    try {
      previewHull.set(0, source, 0, 0, 0, colliderEntity, part);
    } catch (cause) {
      if (!(cause instanceof InvalidGeometry2D)) throw cause;
      return false;
    }
  }
  return true;
}

function isValidSolidCollider(world: World, colliderEntity: EntityId): boolean {
  if (!world.has(colliderEntity, Collider2D)) return false;
  if (world.get(colliderEntity, Collider2D).isSensor) return false;
  return isValidColliderGeometry(world, colliderEntity, false);
}

function worldCollidersReadyForQuery(world: World): boolean {
  let ok = true;
  world.query(Collider2D).each((entity) => {
    if (!ok) return;
    if (!isValidTransformChain(world, entity) || !isValidColliderGeometry(world, entity, true)) {
      ok = false;
    }
  });
  return ok;
}

function toQueryShape(
  world: World,
  entity: EntityId,
): {
  readonly shape: QueryShape2D;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly layers: number;
  readonly mask: number;
} | null {
  if (!isValidSolidCollider(world, entity)) return null;
  const c = world.get(entity, Collider2D);
  let shape: QueryShape2D;
  switch (c.shape) {
    case ShapeKind.Circle:
      shape = circle(c.radius);
      break;
    case ShapeKind.Capsule:
      shape = capsule(c.halfHeight, c.radius);
      break;
    case ShapeKind.Box:
      shape = box(c.halfWidth, c.halfHeight);
      break;
    case ShapeKind.Polygon:
      shape = polygon(c.vertices.slice(0, c.vertexCount * 2));
      break;
    case ShapeKind.Segment:
      shape = segment(c.vertices[0]!, c.vertices[1]!, c.vertices[2]!, c.vertices[3]!, c.radius);
      break;
    default:
      return null;
  }
  return { shape, offsetX: c.offsetX, offsetY: c.offsetY, layers: c.mask, mask: c.layer };
}

function isStaticPhysicsBody(world: World, entity: EntityId): boolean {
  let cursor: EntityId | null = entity;
  let hops = 0;
  while (cursor !== null && world.isAlive(cursor) && hops++ < 256) {
    if (world.has(cursor, RigidBody2D)) {
      return world.getField(cursor, RigidBody2D, "type") === BodyType.Static;
    }
    const parent = world.getTarget(cursor, ChildOf);
    cursor = isNullEntity(parent) ? null : parent;
  }
  return true;
}

interface BodyColliderPlan {
  readonly canUseWholeBody: boolean;
  readonly hasOwnSolid: boolean;
  readonly childParts: readonly {
    readonly entity: EntityId;
    readonly baseX: number;
    readonly baseY: number;
    readonly rotation: number;
  }[];
}

function buildBodyColliderPlan(world: World, entity: EntityId): BodyColliderPlan | null {
  if (!isValidTransformChain(world, entity)) return null;

  const hasBody = world.has(entity, RigidBody2D);
  const hasOwnCol = world.has(entity, Collider2D);
  const ownIsSensor = hasOwnCol && world.get(entity, Collider2D).isSensor;
  const ownIsValidSolid = hasOwnCol && !ownIsSensor && isValidSolidCollider(world, entity);
  const ownIsInvalidSolid = hasOwnCol && !ownIsSensor && !ownIsValidSolid;

  if (!hasBody) {
    if (!ownIsValidSolid) return null;
    return { canUseWholeBody: true, hasOwnSolid: true, childParts: [] };
  }

  const childParts: {
    readonly entity: EntityId;
    readonly baseX: number;
    readonly baseY: number;
    readonly rotation: number;
  }[] = [];
  let hasInvalidChild = false;

  const visitChildren = (parent: EntityId): void => {
    world.eachSource(parent, ChildOf, (child) => {
      if (
        !world.isAlive(child) ||
        !world.has(child, Transform2D) ||
        world.has(child, RigidBody2D)
      ) {
        return;
      }
      if (world.has(child, Collider2D) && !world.get(child, Collider2D).isSensor) {
        if (!isValidTransformChain(world, child) || !isValidSolidCollider(world, child)) {
          hasInvalidChild = true;
        } else {
          const childPose = worldPose(world, child);
          childParts.push({
            entity: child,
            baseX: childPose.x,
            baseY: childPose.y,
            rotation: childPose.rotation,
          });
        }
      }
      visitChildren(child);
    });
  };
  visitChildren(entity);

  if (ownIsInvalidSolid && childParts.length === 0) return null;
  if (!ownIsValidSolid && childParts.length === 0) return null;

  const canUseWholeBody = !ownIsSensor && !ownIsInvalidSolid && !hasInvalidChild;
  return { canUseWholeBody, hasOwnSolid: ownIsValidSolid, childParts };
}

function intersectAabb(a: Aabb2D, b: Aabb2D): Aabb2D | null {
  const minX = Math.max(a.minX, b.minX);
  const minY = Math.max(a.minY, b.minY);
  const maxX = Math.min(a.maxX, b.maxX);
  const maxY = Math.min(a.maxY, b.maxY);
  if (minX >= maxX || minY >= maxY) return null;
  return { minX, minY, maxX, maxY };
}

function worldPose(world: World, entity: EntityId) {
  const pose = frame();
  new Frames(world).of(entity, pose);
  return pose;
}

function defaultOverlapSlop(world: World): number {
  if (!world.hasResource(Physics2DSettings)) return 0.25;
  return Math.max(0.05, 0.0025 * world.resource(Physics2DSettings).unitsPerMeter);
}

function querySolidPenetrations(
  world: World,
  physics: Physics2DApi,
  entity: EntityId,
  plan: BodyColliderPlan,
  basePose: { readonly x: number; readonly y: number; readonly rotation: number },
  candX: number,
  candY: number,
  minDepth: number,
  entityIsStatic: boolean,
): readonly Penetration2D[] {
  const hits: Penetration2D[] = [];
  const pushFiltered = (raw: readonly Penetration2D[]): void => {
    for (const hit of raw) {
      if (hit.depth <= minDepth) continue;
      if (entityIsStatic && isStaticPhysicsBody(world, hit.body)) continue;
      hits.push(hit);
    }
  };

  if (plan.canUseWholeBody) {
    pushFiltered(physics.penetrations(entity, candX, candY, basePose.rotation, { sensors: false }));
    return hits;
  }

  const dx = candX - basePose.x;
  const dy = candY - basePose.y;
  if (plan.hasOwnSolid) {
    const ownQuery = toQueryShape(world, entity);
    if (ownQuery) {
      const cos = basePose.rotation === 0 ? 1 : detCos(basePose.rotation);
      const sin = basePose.rotation === 0 ? 0 : detSin(basePose.rotation);
      const qx = candX + cos * ownQuery.offsetX - sin * ownQuery.offsetY;
      const qy = candY + sin * ownQuery.offsetX + cos * ownQuery.offsetY;
      pushFiltered(
        physics.penetrations(ownQuery.shape, qx, qy, basePose.rotation, {
          sensors: false,
          exclude: entity,
          layers: ownQuery.layers,
          mask: ownQuery.mask,
        }),
      );
    }
  }
  for (const part of plan.childParts) {
    pushFiltered(
      physics.penetrations(part.entity, part.baseX + dx, part.baseY + dy, part.rotation, {
        sensors: false,
      }),
    );
  }
  return hits;
}

function inspectEntityOverlap(
  world: World,
  physics: Physics2DApi,
  entity: EntityId,
  minDepth: number,
  precomputedPlan?: BodyColliderPlan,
): EntityOverlapPreview | null {
  if (!world.isAlive(entity) || !world.has(entity, Transform2D)) {
    return null;
  }
  const plan = precomputedPlan ?? buildBodyColliderPlan(world, entity);
  if (!plan) return null;

  const pose = worldPose(world, entity);
  if (
    !Number.isFinite(pose.x) ||
    !Number.isFinite(pose.y) ||
    !Number.isFinite(pose.rotation) ||
    Math.abs(pose.rotation) > DET_TRIG_MAX
  ) {
    return null;
  }

  const entityIsStatic = isStaticPhysicsBody(world, entity);
  const initialHits = querySolidPenetrations(
    world,
    physics,
    entity,
    plan,
    pose,
    pose.x,
    pose.y,
    minDepth,
    entityIsStatic,
  );
  if (initialHits.length === 0) return null;

  let firstDeepest = initialHits[0]!;
  for (const hit of initialHits) {
    if (hit.depth > firstDeepest.depth) firstDeepest = hit;
  }

  // Compute rotation-preserving iterative MTV strictly at `pose.rotation` (never calling unrotated `physics.slide(..., 0, 0)`).
  let curX = pose.x;
  let curY = pose.y;
  for (let pass = 0; pass < MAX_MTV_PASSES; pass++) {
    const passHits =
      pass === 0
        ? initialHits
        : querySolidPenetrations(
            world,
            physics,
            entity,
            plan,
            pose,
            curX,
            curY,
            minDepth,
            entityIsStatic,
          );
    if (passHits.length === 0) break;
    let deepest = passHits[0]!;
    for (const hit of passHits) {
      if (hit.depth > deepest.depth) deepest = hit;
    }
    const nextX = curX + deepest.nx * deepest.depth;
    const nextY = curY + deepest.ny * deepest.depth;
    if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) break;
    curX = nextX;
    curY = nextY;
  }

  let mtvX = curX - pose.x;
  let mtvY = curY - pose.y;
  if (mtvX === 0 && mtvY === 0) {
    mtvX = firstDeepest.nx * firstDeepest.depth;
    mtvY = firstDeepest.ny * firstDeepest.depth;
  }

  const selfBox = captureEntityAabb(world, entity, 0);
  const overlapBoxes: Aabb2D[] = [];
  const seenOthers = new Set<EntityId>();
  for (const hit of initialHits) {
    if (seenOthers.has(hit.entity)) continue;
    seenOthers.add(hit.entity);
    const otherBox = isValidTransformChain(world, hit.entity)
      ? captureEntityAabb(world, hit.entity, 0)
      : null;
    const intersection = selfBox && otherBox ? intersectAabb(selfBox, otherBox) : null;
    if (intersection) overlapBoxes.push(intersection);
    else if (selfBox) overlapBoxes.push(selfBox);
  }

  return {
    entity,
    originX: pose.x,
    originY: pose.y,
    mtvX,
    mtvY,
    maxDepth: firstDeepest.depth,
    penetrations: initialHits,
    overlapBoxes,
  };
}

/**
 * Queries pure-ECS geometric penetrations for `entities` without stepping WASM physics.
 */
export function detectPausedOverlaps(
  world: World,
  physics: Physics2DApi | null | undefined,
  entities: readonly EntityId[],
  options?: { readonly minDepth?: number },
): PausedOverlapReport {
  if (!physics || entities.length === 0) return EMPTY_REPORT;
  const plans: { readonly entity: EntityId; readonly plan: BodyColliderPlan }[] = [];
  for (const entity of entities) {
    if (!world.isAlive(entity) || !world.has(entity, Transform2D)) continue;
    const plan = buildBodyColliderPlan(world, entity);
    if (plan) plans.push({ entity, plan });
  }
  if (plans.length === 0 || !worldCollidersReadyForQuery(world)) {
    return EMPTY_REPORT;
  }
  const minDepth = options?.minDepth ?? defaultOverlapSlop(world);
  return physics.batch(() => {
    const items: EntityOverlapPreview[] = [];
    for (const { entity, plan } of plans) {
      const preview = inspectEntityOverlap(world, physics, entity, minDepth, plan);
      if (preview) items.push(preview);
    }
    return { items };
  });
}

/** Draws red overlap rectangles and penetration/MTV vectors in the Play viewport overlay. */
export function drawPhysicsOverlaps(
  debug: DebugDraw,
  report: PausedOverlapReport,
  pixel: number,
): void {
  if (report.items.length === 0) return;
  const px = Number.isFinite(pixel) && pixel > 0 ? pixel : 1;

  for (const item of report.items) {
    for (const box of item.overlapBoxes) {
      const w = Math.max(2 * px, box.maxX - box.minX);
      const h = Math.max(2 * px, box.maxY - box.minY);
      debug.rect(box.minX, box.minY, w, h, {
        color: canvasColor.danger,
        alpha: 0.28,
        fill: true,
      });
      debug.rect(box.minX, box.minY, w, h, {
        color: canvasColor.danger,
        alpha: 0.95,
        width: 2,
      });
    }

    const endX = item.originX + item.mtvX;
    const endY = item.originY + item.mtvY;
    const len = Math.hypot(item.mtvX, item.mtvY);
    if (len > 0) {
      debug.line(item.originX, item.originY, endX, endY, {
        color: canvasColor.danger,
        alpha: 0.95,
        width: 2,
      });
      debug.circle(endX, endY, 3.5 * px, {
        color: canvasColor.danger,
        alpha: 0.95,
        fill: true,
      });
      debug.text(endX + 6 * px, endY - 6 * px, `${item.maxDepth.toFixed(1)}px`, {
        color: canvasColor.danger,
        alpha: 0.95,
        size: 11,
      });
    }
  }
}

/**
 * Pushes an overlapping entity out to a flush surface along its Minimum Translation Vector (MTV)
 * and wakes nearby dynamic rigid bodies so resuming never triggers Baumgarte blowups or floating sleep.
 */
export function pushOutEntityByMtv(
  world: World,
  physics: Physics2DApi | null | undefined,
  entity: EntityId,
  applyWrites?: (writes: readonly Write[]) => void,
): MtvPushOutResult {
  if (!physics || !world.isAlive(entity) || !world.has(entity, Transform2D)) {
    return { moved: false, dx: 0, dy: 0 };
  }
  const plan = buildBodyColliderPlan(world, entity);
  if (!plan || !worldCollidersReadyForQuery(world)) {
    return { moved: false, dx: 0, dy: 0 };
  }
  const minDepth = defaultOverlapSlop(world);
  const preview = physics.batch(() => inspectEntityOverlap(world, physics, entity, minDepth, plan));
  if (!preview || (preview.mtvX === 0 && preview.mtvY === 0)) {
    return { moved: false, dx: 0, dy: 0 };
  }

  const localTarget = frame();
  const movable = new Frames(world).localPose(
    entity,
    preview.originX + preview.mtvX,
    preview.originY + preview.mtvY,
    0,
    localTarget,
  );
  if (!movable) return { moved: false, dx: 0, dy: 0 };
  const beforeBounds = captureEntityAabb(world, entity);
  if (applyWrites) {
    applyWrites([
      {
        entity,
        component: Transform2D as unknown as Write["component"],
        field: "x",
        value: localTarget.x,
      },
      {
        entity,
        component: Transform2D as unknown as Write["component"],
        field: "y",
        value: localTarget.y,
      },
    ]);
  } else {
    world.setField(entity, Transform2D, "x", localTarget.x);
    world.setField(entity, Transform2D, "y", localTarget.y);
  }

  wakeDynamicInBounds(world, physics, entity, beforeBounds);
  return { moved: true, dx: preview.mtvX, dy: preview.mtvY };
}
