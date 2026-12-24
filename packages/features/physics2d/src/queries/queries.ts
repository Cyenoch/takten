import { NULL_ENTITY, entitySlot, type EntityId, type World } from "@takten/ecs";
import type { App } from "@takten/core";
import { detCos, detSin, type Rect } from "@takten/math";
import {
  BodyType,
  Collider2D,
  Physics2DSettings,
  RigidBody2D,
  ShapeKind,
  Velocity2D,
} from "../components";
import type {
  CastFilter2D,
  CastHit2D,
  CharacterFootprint2D,
  DebugShape2D,
  MassData2D,
  Penetration2D,
  Physics2DApi,
  QueryFilter2D,
  SlideResult2D,
} from "../contract";
import { bodyOf, frame } from "../hierarchy";
import { box, circle, footOffset, type QueryShape2D, type Shape2D } from "../shapes";
import { StaticGround2D, type GroundPart2D } from "../staticGround";

import { BodyShapes, Colliders } from "./colliders";
import { debugShapes } from "./debugShapes";
import { separateSurfaces, sweepSurface } from "./edges";
import { sortFound } from "./broadphase";
import type { GroundChunk } from "./groundChunk";
import { STRIDE, type Hulls, type ShapeSource } from "./hulls";
import { BodyMass } from "./mass";
import { landsOnPlatform } from "./oneWay";
import { SWEEP_TOLERANCE, sep, separate, swept } from "./separation";
import type { StaticGround } from "./staticGround";

const NO_FILTER: CastFilter2D = {};
const EMPTY_VERTICES: readonly number[] = [];
/** Metres that a body may get farther in a step than its velocity says. */
const REACH = 0.25;
const MAX_SLIDES = 5;
const MAX_PUSH_OUTS = 8;

/** A collider, or a shape of static ground. */
interface Target {
  entity: EntityId;
  body: EntityId;
  oneWay: boolean;
  oneWayMargin: number;
  /** Null for a collider, and the index of the shape in the chunk. */
  chunk: GroundChunk | null;
  index: number;
}

/** `hit` with its `part`, if it was static ground. */
function withPart<T extends object>(hit: T, { chunk, index }: Target): T & { part?: GroundPart2D } {
  if (!chunk) return hit;
  const { cx, cy, shapes } = chunk;
  const { shape, tag } = shapes[index]!;
  return { ...hit, part: { cx, cy, index, tag, shape } };
}

/**
 * All of the contract except the step, for every backend. Reads only the components, so the answers are the same in all of
 * them, and asking changes nothing in the simulation.
 */
export class Physics2DQueries implements Physics2DApi {
  protected readonly app: App;
  protected readonly world: World;
  protected readonly colliders: Colliders;
  private readonly shapes: BodyShapes;
  protected readonly masses: BodyMass;
  protected readonly ground: StaticGround;
  private readonly settings;
  private readonly c;
  private batchDepth = 0;
  /** Slot of the collider that the running query uses, 0 if the shape was given, and its body. */
  private selfSlot = 0;
  private selfBody = NULL_ENTITY;
  private readonly place = frame();
  private readonly querySource: ShapeSource = {
    shape: 0,
    radius: 0,
    halfWidth: 0,
    halfHeight: 0,
    vertexCount: 0,
    vertices: EMPTY_VERTICES,
    base: 0,
    offsetX: 0,
    offsetY: 0,
  };
  /** What the running query found. */
  private readonly target: Target = {
    entity: NULL_ENTITY,
    body: NULL_ENTITY,
    oneWay: false,
    oneWayMargin: 0,
    chunk: null,
    index: 0,
  };
  /** Scalar scratch for the best hit of a single-hit `cast`, avoiding per-candidate object allocations. */
  private castHit = false;
  private castFraction = 1;
  private castEntity: EntityId = NULL_ENTITY;
  private castBody: EntityId = NULL_ENTITY;
  private castX = 0;
  private castY = 0;
  private castNx = 0;
  private castNy = 0;
  private castChunk: GroundChunk | null = null;
  private castIndex = 0;
  /** Scalar scratch for `slide` push-out pass. */
  private pushDepth = 0;
  private pushNx = 0;
  private pushNy = 0;
  private pushBody: EntityId = NULL_ENTITY;
  private pushOfBody = true;

  constructor(app: App) {
    this.app = app;
    this.world = app.world;
    this.colliders = new Colliders(app.world);
    this.shapes = new BodyShapes(app.world, this.colliders.frames);
    this.masses = new BodyMass(app.world, this.colliders, this.shapes);
    this.ground = app.get(StaticGround2D) as StaticGround;
    this.settings = app.world.resource(Physics2DSettings);
    this.c = app.world.readColumns(Collider2D);
  }

  batch<T>(fn: () => T): T {
    this.refresh();
    this.batchDepth++;
    try {
      return fn();
    } finally {
      this.batchDepth--;
    }
  }

  raycast(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    filter?: QueryFilter2D,
  ): CastHit2D | null {
    this.placePoint(x0, y0);
    return this.cast(x1 - x0, y1 - y0, filter ?? NO_FILTER, true, null);
  }

  raycastAll(x0: number, y0: number, x1: number, y1: number, filter?: QueryFilter2D): CastHit2D[] {
    this.placePoint(x0, y0);
    const hits: CastHit2D[] = [];
    this.cast(x1 - x0, y1 - y0, filter ?? NO_FILTER, true, hits);
    return firstPerCollider(hits);
  }

  castShape(
    shape: QueryShape2D | EntityId | CharacterFootprint2D,
    x: number,
    y: number,
    rotation: number,
    dx: number,
    dy: number,
    filter?: CastFilter2D,
  ): CastHit2D | null {
    const f = filter ?? NO_FILTER;
    const margin = f.margin ?? 0;
    const oneWay = f.oneWay !== false;
    if (typeof shape !== "number" && "shape" in shape) {
      this.refresh();
      this.placeSingleShape(shape, x, y, rotation);
      return this.castBest(dx, dy, margin, f, oneWay, NULL_ENTITY, false);
    }
    let best: CastHit2D | null = null;
    this.eachShape(shape, x, y, rotation, () => {
      const hit = this.castBest(dx, dy, margin, f, oneWay, NULL_ENTITY, false);
      if (hit && (!best || byHit(hit.fraction, hit.entity, best.fraction, best.entity) < 0)) {
        best = hit;
      }
    });
    return best;
  }

  castShapeAll(
    shape: QueryShape2D | EntityId,
    x: number,
    y: number,
    rotation: number,
    dx: number,
    dy: number,
    filter?: CastFilter2D,
  ): CastHit2D[] {
    const hits: CastHit2D[] = [];
    this.eachShape(shape, x, y, rotation, () => {
      this.cast(dx, dy, filter ?? NO_FILTER, false, hits);
    });
    return firstPerCollider(hits);
  }

  overlapPoint(x: number, y: number, filter?: QueryFilter2D): EntityId[] {
    this.placePoint(x, y);
    return this.collectOverlaps(filter);
  }

  overlapCircle(x: number, y: number, radius: number, filter?: QueryFilter2D): EntityId[] {
    return this.overlapShape(circle(radius), x, y, 0, filter);
  }

  overlapAabb(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    filter?: QueryFilter2D,
  ): EntityId[] {
    const shape = box((maxX - minX) / 2, (maxY - minY) / 2);
    return this.overlapShape(shape, (minX + maxX) / 2, (minY + maxY) / 2, 0, filter);
  }

  overlapShape(
    shape: QueryShape2D | EntityId,
    x: number,
    y: number,
    rotation: number,
    filter?: QueryFilter2D,
  ): EntityId[] {
    const out = new Set<EntityId>();
    let shapes = 0;
    this.eachShape(shape, x, y, rotation, () => {
      shapes++;
      for (const e of this.collectOverlaps(filter)) out.add(e);
    });
    const found = [...out];
    return shapes > 1 ? found.sort(bySlot) : found;
  }

  overlaps(
    shape: QueryShape2D | EntityId,
    x: number,
    y: number,
    rotation = 0,
    filter: QueryFilter2D = NO_FILTER,
  ): boolean {
    const oneWay = filter.oneWay !== false;
    if (typeof shape !== "number") {
      this.refresh();
      this.placeSingleShape(shape, x, y, rotation);
      return this.hasAnyOverlap(filter, oneWay);
    }
    let found = false;
    this.eachShape(shape, x, y, rotation, () => {
      if (!found && this.hasAnyOverlap(filter, oneWay)) found = true;
    });
    return found;
  }

  penetrations(
    shape: QueryShape2D | EntityId | CharacterFootprint2D,
    x: number,
    y: number,
    rotation: number,
    filter?: QueryFilter2D,
  ): Penetration2D[] {
    const out: Penetration2D[] = [];
    this.eachShape(shape, x, y, rotation, () => {
      this.eachOverlap(filter ?? NO_FILTER, true, (target) => {
        if (sep.distance >= 0) return;
        const { body, entity } = target;
        const hit = { entity, body, nx: -sep.nx, ny: -sep.ny, depth: -sep.distance };
        out.push(withPart(hit, target));
      });
    });
    return out;
  }

  slide(
    shape: QueryShape2D | EntityId,
    x: number,
    y: number,
    dx: number,
    dy: number,
    filter: CastFilter2D = NO_FILTER,
  ): SlideResult2D {
    if (!Number.isFinite(x + y + dx + dy)) {
      throw new Error(
        `[physics2d] slide position or motion is not finite (x ${x}, y ${y}, dx ${dx}, dy ${dy})`,
      );
    }
    const skin = filter.margin ?? 2e-5 * this.settings.unitsPerMeter;
    if (!Number.isFinite(skin) || skin < 0) {
      throw new Error(`[physics2d] slide margin must be finite and >= 0, got ${skin}`);
    }
    let posX = x;
    let posY = y;
    let hit = false;
    let lastNx = 0;
    let lastNy = 0;
    const oneWay = filter.oneWay !== false;
    const isSingle = typeof shape !== "number";

    this.refresh();
    this.batchDepth++;
    try {
      let stuckIn: EntityId[] | null = null;
      for (let pass = 0; pass < MAX_PUSH_OUTS; pass++) {
        this.pushDepth = 0;
        this.pushNx = 0;
        this.pushNy = 0;
        this.pushBody = NULL_ENTITY;
        this.pushOfBody = true;
        if (isSingle) {
          this.placeSingleShape(shape, posX, posY, 0);
          this.findDeepestPush(filter, stuckIn);
        } else {
          this.eachShape(shape, posX, posY, 0, () => {
            this.findDeepestPush(filter, stuckIn);
          });
        }
        const bestDepth = this.pushDepth;
        if (bestDepth <= 0) break;
        hit = true;
        lastNx = this.pushNx;
        lastNy = this.pushNy;
        const distance = bestDepth + skin;
        const wx = this.pushNx * distance;
        const wy = this.pushNy * distance;
        if (!this.pushOfBody) {
          posX += wx;
          posY += wy;
          continue;
        }
        const bestBody = this.pushBody;
        const startX = posX;
        const startY = posY;
        let rx = wx;
        let ry = wy;
        for (let step = 0; step < 2 && (rx !== 0 || ry !== 0); step++) {
          this.castShapeRaw(shape, posX, posY, rx, ry, skin, filter, oneWay, bestBody);
          const t = this.castHit ? this.castFraction : 1;
          posX += rx * t;
          posY += ry * t;
          if (!this.castHit) break;
          const lx = rx * (1 - t);
          const ly = ry * (1 - t);
          const into = lx * this.castNx + ly * this.castNy;
          rx = into < 0 ? lx - this.castNx * into : lx;
          ry = into < 0 ? ly - this.castNy * into : ly;
        }
        const got = Math.sqrt((posX - startX) ** 2 + (posY - startY) ** 2);
        if (got < 1e-3 * distance) (stuckIn ??= []).push(bestBody);
      }

      let mx = dx;
      let my = dy;
      let hasPrevWall = false;
      let prevNx = 0;
      let prevNy = 0;
      let spareReady = isSingle && !hit;
      for (let i = 0; i < MAX_SLIDES && mx * mx + my * my > 1e-18; i++) {
        if (spareReady) {
          this.castRaw(mx, my, skin, filter, oneWay, NULL_ENTITY, false, null);
        } else {
          this.castShapeRaw(shape, posX, posY, mx, my, skin, filter, oneWay, NULL_ENTITY);
        }
        spareReady = false;
        const travelled = this.castHit ? this.castFraction : 1;
        posX += mx * travelled;
        posY += my * travelled;
        if (!this.castHit) break;
        hit = true;
        lastNx = this.castNx;
        lastNy = this.castNy;
        const lx = mx * (1 - travelled);
        const ly = my * (1 - travelled);
        const into = lx * this.castNx + ly * this.castNy;
        mx = into < 0 ? lx - this.castNx * into : lx;
        my = into < 0 ? ly - this.castNy * into : ly;
        if (mx * dx + my * dy <= 0) break;
        if (hasPrevWall && travelled < 1e-6 && mx * prevNx + my * prevNy < -1e-9) {
          break;
        }
        if (travelled < 1e-6) {
          hasPrevWall = true;
          prevNx = this.castNx;
          prevNy = this.castNy;
        } else {
          hasPrevWall = false;
        }
      }
    } finally {
      this.batchDepth--;
    }

    return { x: posX, y: posY, hit, nx: lastNx, ny: lastNy };
  }

  applyImpulse(entity: EntityId, ix: number, iy: number, atX?: number, atY?: number): void {
    const { world } = this;
    if (world.getField(entity, RigidBody2D, "type") !== BodyType.Dynamic) return;
    const { mass, inertia, x, y } = this.massOf(entity);
    const turn = ((atX ?? x) - x) * iy - ((atY ?? y) - y) * ix;
    world.mutate(entity, Velocity2D, (v) => {
      v.vx += ix / mass;
      v.vy += iy / mass;
      v.angular += turn / inertia;
    });
  }

  applyAngularImpulse(entity: EntityId, impulse: number): void {
    const { masses, world } = this;
    if (world.getField(entity, RigidBody2D, "type") !== BodyType.Dynamic) return;
    masses.of(entitySlot(entity));
    world.mutate(entity, Velocity2D, (v) => {
      v.angular += impulse * masses.invInertia;
    });
  }

  applyForce(entity: EntityId, fx: number, fy: number, atX?: number, atY?: number): void {
    const dt = this.app.stepDt;
    this.applyImpulse(entity, fx * dt, fy * dt, atX, atY);
  }

  massOf(body: EntityId): MassData2D {
    const { colliders, masses, place, world } = this;
    if (
      !world.has(body, RigidBody2D) ||
      world.getField(body, RigidBody2D, "type") !== BodyType.Dynamic
    ) {
      throw new Error(`[physics2d] massOf: entity ${body} is no dynamic body`);
    }
    masses.of(entitySlot(body));
    colliders.frames.of(body, place);
    const c = detCos(place.rotation);
    const s = detSin(place.rotation);
    const { cx, cy, invInertia, mass } = masses;
    return {
      mass,
      inertia: 1 / invInertia,
      x: place.x + c * cx - s * cy,
      y: place.y + s * cx + c * cy,
    };
  }

  sweptBounds(body: EntityId): Rect {
    const { colliders, settings, world } = this;
    colliders.frames.of(body, this.place);
    const { x, y, rotation } = this.place;
    const { vx, vy, angular } = world.get(body, Velocity2D);
    let [minX, minY, maxX, maxY] = [x, y, x, y];
    const { hulls, spare } = colliders;
    this.shapes.each(body, false, (slot, ox, oy, turn) => {
      const c = rotation === 0 ? 1 : detCos(rotation);
      const s = rotation === 0 ? 0 : detSin(rotation);
      const at = [x + c * ox - s * oy, y + s * ox + c * oy, rotation + turn] as const;
      hulls.set(spare, requireConvex(colliders.shapeAt(slot)), ...at, body);
      minX = Math.min(minX, hulls.minX[spare]!);
      minY = Math.min(minY, hulls.minY[spare]!);
      maxX = Math.max(maxX, hulls.maxX[spare]!);
      maxY = Math.max(maxY, hulls.maxY[spare]!);
    });
    if (angular !== 0) {
      const w = Math.max(x - minX, maxX - x);
      const h = Math.max(y - minY, maxY - y);
      const r = Math.sqrt(w * w + h * h);
      [minX, minY, maxX, maxY] = [x - r, y - r, x + r, y + r];
    }
    const dx = vx * this.app.stepDt;
    const dy = vy * this.app.stepDt;
    const reach = REACH * settings.unitsPerMeter;
    return {
      x: minX + Math.min(0, dx) - reach,
      y: minY + Math.min(0, dy) - reach,
      width: maxX - minX + Math.abs(dx) + 2 * reach,
      height: maxY - minY + Math.abs(dy) + 2 * reach,
    };
  }

  debugShapes(): DebugShape2D[] {
    this.refresh();
    return debugShapes(this.world, this.colliders, this.ground.chunks);
  }

  private refresh(): void {
    if (this.batchDepth > 0) return;
    this.colliders.refresh();
    this.ground.refresh();
  }

  /** Puts a point into the spare hull. */
  private placePoint(x: number, y: number): void {
    this.refresh();
    this.selfSlot = 0;
    this.colliders.hulls.setPoint(this.colliders.spare, x, y);
  }

  private placeSingleShape(shape: QueryShape2D, x: number, y: number, rotation: number): void {
    const { hulls, spare } = this.colliders;
    this.selfSlot = 0;
    if (shape.shape === "ellipse") {
      if (rotation !== 0) {
        throw new Error(
          `[physics2d] query ellipse is axis-aligned (expected rotation 0, got ${rotation})`,
        );
      }
      hulls.setEllipse(
        spare,
        x + (shape.offsetX ?? 0),
        y + (shape.offsetY ?? 0),
        shape.radius,
        shape.radiusY,
      );
      return;
    }
    hulls.set(spare, requireConvex(this.fillQuerySource(shape)), x, y, rotation, null);
  }

  /** Puts the shape, or one after another each shape of the entity, into the spare hull. */
  private eachShape(
    shape: QueryShape2D | EntityId | CharacterFootprint2D,
    x: number,
    y: number,
    rotation: number,
    run: () => void,
  ): void {
    this.refresh();
    const { colliders, world } = this;
    const { hulls, spare } = colliders;
    if (typeof shape !== "number" && "shape" in shape) {
      this.placeSingleShape(shape, x, y, rotation);
      run();
      return;
    }
    const entity = typeof shape === "number" ? shape : shape.entity;
    const yRatio = typeof shape === "number" ? 1 : shape.yRatio;
    const root = entitySlot(entity);
    if (
      yRatio !== 1 &&
      (!world.has(entity, Collider2D) || this.c.shape[root] !== ShapeKind.Circle)
    ) {
      throw new Error(`[physics2d] entity ${entity}: yRatio requires a Circle Collider2D`);
    }
    this.selfBody = bodyOf(world, entity);
    const c = rotation === 0 ? 1 : detCos(rotation);
    const s = rotation === 0 ? 0 : detSin(rotation);
    let shapes = 0;
    const visit = (slot: number, ox: number, oy: number, turn: number): void => {
      shapes++;
      this.selfSlot = slot;
      const source = requireConvex(colliders.shapeAt(slot));
      hulls.set(spare, source, x + c * ox - s * oy, y + s * ox + c * oy, rotation + turn, entity);
      if (slot === root && yRatio !== 1) {
        // The circle centre already includes its rotated local offset. Squash along world y.
        const at = spare * STRIDE;
        const radius = source.radius;
        hulls.setEllipse(
          spare,
          hulls.x[at]!,
          hulls.y[at]! + footOffset(radius, yRatio),
          radius,
          radius * yRatio,
        );
      }
      run();
    };
    if (world.has(entity, RigidBody2D)) this.shapes.each(entity, true, visit);
    else if (world.has(entity, Collider2D)) visit(root, 0, 0, 0);
    if (shapes === 0) {
      throw new Error(`[physics2d] query shape: entity ${entity} has no Collider2D`);
    }
  }

  private fillQuerySource(shape: Shape2D): ShapeSource {
    const s = this.querySource;
    s.shape = shape.shape;
    s.radius = shape.radius ?? 0;
    s.halfWidth = shape.halfWidth ?? 0;
    s.halfHeight = shape.halfHeight ?? 0;
    s.vertexCount = shape.vertexCount ?? 0;
    s.vertices = shape.vertices ?? EMPTY_VERTICES;
    s.base = 0;
    s.offsetX = 0;
    s.offsetY = 0;
    return s;
  }

  private passesColliderFilter(
    i: number,
    filter: QueryFilter2D,
    oneWayAllowed: boolean,
    extraExclude: EntityId,
  ): boolean {
    const { c, colliders, selfSlot } = this;
    const slot = colliders.slots[i]!;
    if (!this.acceptLayer(c.layer[slot]!, c.mask[slot]!, filter)) return false;
    if (c.isSensor[slot] === 1 && filter.sensors !== true) return false;
    if (c.oneWay[slot] === 1 && !oneWayAllowed) return false;
    const entity = colliders.entityOf(i);
    const body = bodyOf(this.world, entity);
    if (selfSlot !== 0 && body === this.selfBody) return false;
    if (extraExclude !== NULL_ENTITY && (entity === extraExclude || body === extraExclude)) {
      return false;
    }
    return !isExcluded(filter.exclude, entity, body);
  }

  private fillColliderTarget(i: number): void {
    const { c, colliders, target } = this;
    const slot = colliders.slots[i]!;
    const entity = colliders.entityOf(i);
    target.entity = entity;
    target.body = bodyOf(this.world, entity);
    target.oneWay = c.oneWay[slot] === 1;
    target.oneWayMargin = c.oneWayMargin[slot]!;
    target.chunk = null;
  }

  private passesGroundFilter(
    chunk: GroundChunk,
    index: number,
    filter: QueryFilter2D,
    oneWayAllowed: boolean,
  ): boolean {
    const { isSensor, layer, mask, oneWay } = chunk.shapes[index]!;
    if (!this.acceptLayer(layer, mask, filter)) return false;
    if (isSensor && filter.sensors !== true) return false;
    return !(oneWay && !oneWayAllowed);
  }

  private fillGroundTarget(chunk: GroundChunk, index: number): void {
    const { target } = this;
    const { owner } = chunk;
    const { oneWay, oneWayMargin } = chunk.shapes[index]!;
    target.entity = owner;
    target.body = owner;
    target.oneWay = oneWay;
    target.oneWayMargin = oneWayMargin;
    target.chunk = chunk;
    target.index = index;
  }

  private acceptLayer(layer: number, mask: number, filter: QueryFilter2D): boolean {
    const { c, selfSlot } = this;
    if (filter.layers !== undefined && (layer & filter.layers) === 0) return false;
    if (filter.mask !== undefined && (mask & filter.mask) === 0) return false;
    return (
      selfSlot === 0 || ((layer & c.mask[selfSlot]!) !== 0 && (c.layer[selfSlot]! & mask) !== 0)
    );
  }

  /** Collects, filters by swept AABB and filter, and sorts collider hull candidates in `colliders.grid.found`. */
  private collectColliders(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    dx: number,
    dy: number,
    sweepMinX: number,
    sweepMinY: number,
    sweepMaxX: number,
    sweepMaxY: number,
    filter: QueryFilter2D,
    oneWayAllowed: boolean,
    extraExclude: EntityId,
  ): number {
    const { colliders } = this;
    const { grid, hulls } = colliders;
    grid.collect(minX, minY, maxX, maxY, dx, dy);
    const n = grid.foundCount;
    if (n === 0) return 0;
    const found = grid.found;
    let write = 0;
    for (let k = 0; k < n; k++) {
      const i = found[k]!;
      if (hulls.minX[i]! > sweepMaxX || hulls.maxX[i]! < sweepMinX) continue;
      if (hulls.minY[i]! > sweepMaxY || hulls.maxY[i]! < sweepMinY) continue;
      if (this.passesColliderFilter(i, filter, oneWayAllowed, extraExclude)) found[write++] = i;
    }
    if (write > 1) sortFound(found, write);
    return write;
  }

  /** Collects, filters by swept AABB and filter, and sorts a chunk's hull candidates in `chunk.hulls.grid.found`. */
  private collectChunkHulls(
    chunk: GroundChunk,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    dx: number,
    dy: number,
    sweepMinX: number,
    sweepMinY: number,
    sweepMaxX: number,
    sweepMaxY: number,
    filter: QueryFilter2D,
    oneWayAllowed: boolean,
    extraExclude: EntityId,
  ): number {
    const { owner } = chunk;
    if (extraExclude !== NULL_ENTITY && owner === extraExclude) return 0;
    if (isExcluded(filter.exclude, owner, owner)) return 0;
    const { hulls: own, grid: near, shapeOf } = chunk.hulls;
    near.collect(minX, minY, maxX, maxY, dx, dy);
    const n = near.foundCount;
    if (n === 0) return 0;
    const found = near.found;
    let write = 0;
    for (let k = 0; k < n; k++) {
      const i = found[k]!;
      if (own.minX[i]! > sweepMaxX || own.maxX[i]! < sweepMinX) continue;
      if (own.minY[i]! > sweepMaxY || own.maxY[i]! < sweepMinY) continue;
      if (this.passesGroundFilter(chunk, shapeOf[i]!, filter, oneWayAllowed)) found[write++] = i;
    }
    if (write > 1) sortFound(found, write);
    return write;
  }

  private hasAnyOverlap(filter: QueryFilter2D, oneWayAllowed: boolean): boolean {
    const { colliders, ground } = this;
    const { grid, hulls, spare } = colliders;
    const minX = hulls.minX[spare]!;
    const minY = hulls.minY[spare]!;
    const maxX = hulls.maxX[spare]!;
    const maxY = hulls.maxY[spare]!;
    const cCount = this.collectColliders(
      minX,
      minY,
      maxX,
      maxY,
      0,
      0,
      minX,
      minY,
      maxX,
      maxY,
      filter,
      oneWayAllowed,
      NULL_ENTITY,
    );
    const cFound = grid.found;
    for (let k = 0; k < cCount; k++) {
      separate(hulls, spare, 0, 0, cFound[k]!);
      if (sep.distance <= 0) return true;
    }
    const chunkCount = ground.nearChunks(minX, minY, maxX, maxY, 0, 0);
    for (let ck = 0; ck < chunkCount; ck++) {
      const chunk = ground.nearChunk(ck);
      const gCount = this.collectChunkHulls(
        chunk,
        minX,
        minY,
        maxX,
        maxY,
        0,
        0,
        minX,
        minY,
        maxX,
        maxY,
        filter,
        oneWayAllowed,
        NULL_ENTITY,
      );
      if (gCount === 0) continue;
      const { hulls: own, grid: near } = chunk.hulls;
      const copy = own.capacity - 1;
      own.copy(copy, hulls, spare);
      const gFound = near.found;
      for (let k = 0; k < gCount; k++) {
        separate(own, copy, 0, 0, gFound[k]!);
        if (sep.distance <= 0) return true;
      }
    }
    return false;
  }

  private findDeepestPush(filter: QueryFilter2D, stuckIn: readonly EntityId[] | null): void {
    const { colliders, ground, world } = this;
    const { grid, hulls, spare } = colliders;
    const minX = hulls.minX[spare]!;
    const minY = hulls.minY[spare]!;
    const maxX = hulls.maxX[spare]!;
    const maxY = hulls.maxY[spare]!;
    const cCount = this.collectColliders(
      minX,
      minY,
      maxX,
      maxY,
      0,
      0,
      minX,
      minY,
      maxX,
      maxY,
      filter,
      false,
      NULL_ENTITY,
    );
    const cFound = grid.found;
    for (let k = 0; k < cCount; k++) {
      const i = cFound[k]!;
      if (!separateSurfaces(hulls, spare, i)) continue;
      const depth = -sep.distance;
      if (depth <= 0) continue;
      const body = bodyOf(world, colliders.entityOf(i));
      const nonStatic =
        world.has(body, RigidBody2D) &&
        world.getField(body, RigidBody2D, "type") !== BodyType.Static;
      if (
        this.pushDepth > 0 &&
        (nonStatic === this.pushOfBody ? depth <= this.pushDepth : nonStatic)
      ) {
        continue;
      }
      if (stuckIn !== null && stuckIn.includes(body)) continue;
      this.pushDepth = depth;
      this.pushNx = -sep.nx;
      this.pushNy = -sep.ny;
      this.pushBody = body;
      this.pushOfBody = nonStatic;
    }
    const chunkCount = ground.nearChunks(minX, minY, maxX, maxY, 0, 0);
    for (let ck = 0; ck < chunkCount; ck++) {
      const chunk = ground.nearChunk(ck);
      const gCount = this.collectChunkHulls(
        chunk,
        minX,
        minY,
        maxX,
        maxY,
        0,
        0,
        minX,
        minY,
        maxX,
        maxY,
        filter,
        false,
        NULL_ENTITY,
      );
      if (gCount === 0) continue;
      const body = chunk.owner;
      const nonStatic =
        world.has(body, RigidBody2D) &&
        world.getField(body, RigidBody2D, "type") !== BodyType.Static;
      const { hulls: own, grid: near } = chunk.hulls;
      const copy = own.capacity - 1;
      own.copy(copy, hulls, spare);
      const gFound = near.found;
      for (let k = 0; k < gCount; k++) {
        if (!separateSurfaces(own, copy, gFound[k]!)) continue;
        const depth = -sep.distance;
        if (depth <= 0) continue;
        if (
          this.pushDepth > 0 &&
          (nonStatic === this.pushOfBody ? depth <= this.pushDepth : nonStatic)
        ) {
          continue;
        }
        if (stuckIn !== null && stuckIn.includes(body)) continue;
        this.pushDepth = depth;
        this.pushNx = -sep.nx;
        this.pushNy = -sep.ny;
        this.pushBody = body;
        this.pushOfBody = nonStatic;
      }
    }
  }

  /**
   * Visits every hull that the spare one, grown by `margin`, may meet while it moves by (dx, dy): first those of the
   * colliders, then static ground, both in order. `target` says what it is. `hulls` has the spare one too, at `spare`.
   */
  private eachCandidate(
    dx: number,
    dy: number,
    margin: number,
    filter: QueryFilter2D,
    visit: (hulls: Hulls, spare: number, i: number) => void,
  ): void {
    const { colliders, ground } = this;
    const { grid, hulls, spare } = colliders;
    const minX = hulls.minX[spare]! - margin;
    const minY = hulls.minY[spare]! - margin;
    const maxX = hulls.maxX[spare]! + margin;
    const maxY = hulls.maxY[spare]! + margin;
    const sweepMinX = minX + (dx < 0 ? dx : 0);
    const sweepMaxX = maxX + (dx > 0 ? dx : 0);
    const sweepMinY = minY + (dy < 0 ? dy : 0);
    const sweepMaxY = maxY + (dy > 0 ? dy : 0);
    const oneWay = filter.oneWay !== false;
    const cCount = this.collectColliders(
      minX,
      minY,
      maxX,
      maxY,
      dx,
      dy,
      sweepMinX,
      sweepMinY,
      sweepMaxX,
      sweepMaxY,
      filter,
      oneWay,
      NULL_ENTITY,
    );
    const cFound = grid.found;
    for (let k = 0; k < cCount; k++) {
      const i = cFound[k]!;
      this.fillColliderTarget(i);
      visit(hulls, spare, i);
    }
    const chunkCount = ground.nearChunks(minX, minY, maxX, maxY, dx, dy);
    for (let ck = 0; ck < chunkCount; ck++) {
      const chunk = ground.nearChunk(ck);
      const gCount = this.collectChunkHulls(
        chunk,
        minX,
        minY,
        maxX,
        maxY,
        dx,
        dy,
        sweepMinX,
        sweepMinY,
        sweepMaxX,
        sweepMaxY,
        filter,
        oneWay,
        NULL_ENTITY,
      );
      if (gCount === 0) continue;
      const { hulls: own, grid: near, shapeOf } = chunk.hulls;
      const copy = own.capacity - 1;
      own.copy(copy, hulls, spare);
      const gFound = near.found;
      for (let k = 0; k < gCount; k++) {
        const i = gFound[k]!;
        this.fillGroundTarget(chunk, shapeOf[i]!);
        visit(own, copy, i);
      }
    }
  }

  /**
   * Visits every overlap of the spare hull; `sep` describes it from the spare hull's side. `asSurface`: chains push out
   * to their open side and ignore what is behind them.
   */
  private eachOverlap(
    filter: QueryFilter2D,
    asSurface: boolean,
    visit: (target: Readonly<Target>) => void,
  ): void {
    this.eachCandidate(0, 0, 0, filter, (hulls, spare, i) => {
      if (asSurface) {
        if (!separateSurfaces(hulls, spare, i)) return;
      } else {
        separate(hulls, spare, 0, 0, i);
      }
      if (sep.distance <= 0) visit(this.target);
    });
  }

  private collectOverlaps(filter: QueryFilter2D = NO_FILTER): EntityId[] {
    const out = new Set<EntityId>();
    let hasGround = false;
    this.eachOverlap(filter, false, ({ chunk, entity }) => {
      out.add(entity);
      hasGround ||= chunk !== null;
    });
    return hasGround ? [...out].sort(bySlot) : [...out];
  }

  private castShapeRaw(
    shape: QueryShape2D | EntityId,
    x: number,
    y: number,
    dx: number,
    dy: number,
    margin: number,
    filter: CastFilter2D,
    oneWay: boolean,
    extraExclude: EntityId,
  ): void {
    if (typeof shape !== "number") {
      this.placeSingleShape(shape, x, y, 0);
      this.castRaw(dx, dy, margin, filter, oneWay, extraExclude, false, null);
      return;
    }
    let bestFraction = Infinity;
    let bestEntity: EntityId = NULL_ENTITY;
    let bestBody: EntityId = NULL_ENTITY;
    let bestX = 0;
    let bestY = 0;
    let bestNx = 0;
    let bestNy = 0;
    let bestChunk: GroundChunk | null = null;
    let bestIndex = 0;
    let any = false;
    this.eachShape(shape, x, y, 0, () => {
      this.castRaw(dx, dy, margin, filter, oneWay, extraExclude, false, null);
      if (!this.castHit) return;
      if (!any || byHit(this.castFraction, this.castEntity, bestFraction, bestEntity) < 0) {
        any = true;
        bestFraction = this.castFraction;
        bestEntity = this.castEntity;
        bestBody = this.castBody;
        bestX = this.castX;
        bestY = this.castY;
        bestNx = this.castNx;
        bestNy = this.castNy;
        bestChunk = this.castChunk;
        bestIndex = this.castIndex;
      }
    });
    this.castHit = any;
    if (any) {
      this.castFraction = bestFraction;
      this.castEntity = bestEntity;
      this.castBody = bestBody;
      this.castX = bestX;
      this.castY = bestY;
      this.castNx = bestNx;
      this.castNy = bestNy;
      this.castChunk = bestChunk;
      this.castIndex = bestIndex;
    }
  }

  private castBest(
    dx: number,
    dy: number,
    margin: number,
    filter: CastFilter2D,
    oneWay: boolean,
    extraExclude: EntityId,
    isRay: boolean,
  ): CastHit2D | null {
    this.castRaw(dx, dy, margin, filter, oneWay, extraExclude, isRay, null);
    if (!this.castHit) return null;
    const hit: CastHit2D = {
      entity: this.castEntity,
      body: this.castBody,
      x: this.castX,
      y: this.castY,
      nx: this.castNx,
      ny: this.castNy,
      fraction: this.castFraction,
    };
    const chunk = this.castChunk;
    if (!chunk) return hit;
    const { cx, cy, shapes } = chunk;
    const { shape, tag } = shapes[this.castIndex]!;
    return { ...hit, part: { cx, cy, index: this.castIndex, tag, shape } };
  }

  /** Sweeps the spare hull. Returns the first hit, or puts every hit into `all`. */
  private cast(
    dx: number,
    dy: number,
    filter: CastFilter2D,
    isRay: boolean,
    all: CastHit2D[] | null,
  ): CastHit2D | null {
    const margin = filter.margin ?? 0;
    const oneWay = filter.oneWay !== false;
    if (all === null) {
      return this.castBest(dx, dy, margin, filter, oneWay, NULL_ENTITY, isRay);
    }
    this.castRaw(dx, dy, margin, filter, oneWay, NULL_ENTITY, isRay, all);
    return null;
  }

  private recordCastHit(
    entity: EntityId,
    body: EntityId,
    x: number,
    y: number,
    nx: number,
    ny: number,
    fraction: number,
    chunk: GroundChunk | null,
    index: number,
    all: CastHit2D[] | null,
  ): void {
    if (all !== null) {
      const hit: CastHit2D = { entity, body, x, y, nx, ny, fraction };
      if (chunk !== null) {
        const { cx, cy, shapes } = chunk;
        const { shape, tag } = shapes[index]!;
        all.push({ ...hit, part: { cx, cy, index, tag, shape } });
      } else {
        all.push(hit);
      }
      return;
    }
    if (this.castHit && byHit(fraction, entity, this.castFraction, this.castEntity) >= 0) {
      return;
    }
    this.castHit = true;
    this.castFraction = fraction;
    this.castEntity = entity;
    this.castBody = body;
    this.castX = x;
    this.castY = y;
    this.castNx = nx;
    this.castNy = ny;
    this.castChunk = chunk;
    this.castIndex = index;
  }

  private castRaw(
    dx: number,
    dy: number,
    margin: number,
    filter: CastFilter2D,
    oneWayAllowed: boolean,
    extraExclude: EntityId,
    isRay: boolean,
    all: CastHit2D[] | null,
  ): void {
    if (!Number.isFinite(dx + dy)) {
      throw new Error(`[physics2d] cast motion is not finite (dx ${dx}, dy ${dy})`);
    }
    const tolerance = SWEEP_TOLERANCE * this.settings.unitsPerMeter;
    const { colliders, ground } = this;
    const { grid, hulls, spare } = colliders;
    const minX = hulls.minX[spare]! - margin;
    const minY = hulls.minY[spare]! - margin;
    const maxX = hulls.maxX[spare]! + margin;
    const maxY = hulls.maxY[spare]! + margin;
    const sweepMinX = minX + (dx < 0 ? dx : 0);
    const sweepMaxX = maxX + (dx > 0 ? dx : 0);
    const sweepMinY = minY + (dy < 0 ? dy : 0);
    const sweepMaxY = maxY + (dy > 0 ? dy : 0);

    this.castHit = false;
    this.castFraction = Infinity;
    this.castEntity = NULL_ENTITY;
    this.castChunk = null;

    const rayLen = isRay ? Math.sqrt(dx * dx + dy * dy) || 1 : 0;
    const rayNx = isRay ? -dx / rayLen : 0;
    const rayNy = isRay ? -dy / rayLen : 0;
    const { c } = this;

    const cCount = this.collectColliders(
      minX,
      minY,
      maxX,
      maxY,
      dx,
      dy,
      sweepMinX,
      sweepMinY,
      sweepMaxX,
      sweepMaxY,
      filter,
      oneWayAllowed,
      extraExclude,
    );
    const cFound = grid.found;
    for (let k = 0; k < cCount; k++) {
      const i = cFound[k]!;
      const slot = colliders.slots[i]!;
      const isOneWay = c.oneWay[slot] === 1;
      if (isRay && !isOneWay) {
        separate(hulls, spare, 0, 0, i);
        if (sep.distance < -tolerance) {
          const entity = colliders.entityOf(i);
          const at = spare * STRIDE;
          this.recordCastHit(
            entity,
            bodyOf(this.world, entity),
            hulls.x[at]!,
            hulls.y[at]!,
            rayNx,
            rayNy,
            0,
            null,
            0,
            all,
          );
          continue;
        }
      }
      if (!sweepSurface(hulls, spare, dx, dy, i, margin, tolerance, isRay)) continue;
      if (isOneWay && !landsOnPlatform(hulls, spare, i, tolerance + c.oneWayMargin[slot]!)) {
        continue;
      }
      const entity = colliders.entityOf(i);
      this.recordCastHit(
        entity,
        bodyOf(this.world, entity),
        swept.x,
        swept.y,
        swept.nx,
        swept.ny,
        swept.fraction,
        null,
        0,
        all,
      );
    }

    const chunkCount = ground.nearChunks(minX, minY, maxX, maxY, dx, dy);
    for (let ck = 0; ck < chunkCount; ck++) {
      const chunk = ground.nearChunk(ck);
      const gCount = this.collectChunkHulls(
        chunk,
        minX,
        minY,
        maxX,
        maxY,
        dx,
        dy,
        sweepMinX,
        sweepMinY,
        sweepMaxX,
        sweepMaxY,
        filter,
        oneWayAllowed,
        extraExclude,
      );
      if (gCount === 0) continue;
      const { owner, shapes } = chunk;
      const { hulls: own, grid: near, shapeOf } = chunk.hulls;
      const copy = own.capacity - 1;
      own.copy(copy, hulls, spare);
      const gFound = near.found;
      for (let k = 0; k < gCount; k++) {
        const i = gFound[k]!;
        const index = shapeOf[i]!;
        const { oneWay: isOneWay, oneWayMargin } = shapes[index]!;
        if (isRay && !isOneWay) {
          separate(own, copy, 0, 0, i);
          if (sep.distance < -tolerance) {
            const at = copy * STRIDE;
            this.recordCastHit(
              owner,
              owner,
              own.x[at]!,
              own.y[at]!,
              rayNx,
              rayNy,
              0,
              chunk,
              index,
              all,
            );
            continue;
          }
        }
        if (!sweepSurface(own, copy, dx, dy, i, margin, tolerance, isRay)) continue;
        if (isOneWay && !landsOnPlatform(own, copy, i, tolerance + oneWayMargin)) continue;
        this.recordCastHit(
          owner,
          owner,
          swept.x,
          swept.y,
          swept.nx,
          swept.ny,
          swept.fraction,
          chunk,
          index,
          all,
        );
      }
    }
  }
}

const bySlot = (p: EntityId, q: EntityId): number => entitySlot(p) - entitySlot(q);
const byHit = (fraction: number, entity: EntityId, other: number, otherEntity: EntityId): number =>
  fraction - other || bySlot(entity, otherEntity);

function isExcluded(
  exclude: EntityId | readonly EntityId[] | undefined,
  a: EntityId,
  b: EntityId,
): boolean {
  if (exclude === undefined) return false;
  if (typeof exclude === "number") return a === exclude || b === exclude;
  return exclude.includes(a) || exclude.includes(b);
}

/** Hits in the order they come, only the first one of each collider and of each tag of static ground. */
function firstPerCollider(hits: CastHit2D[]): CastHit2D[] {
  hits.sort((p, q) => byHit(p.fraction, p.entity, q.fraction, q.entity));
  const seen = new Set<number>();
  return hits.filter(({ entity, part }) => {
    const key = entity * 257 + (part ? part.tag + 1 : 0);
    return !seen.has(key) && seen.add(key);
  });
}

function requireConvex(source: ShapeSource): ShapeSource {
  if (source.shape >= ShapeKind.Chain) {
    throw new Error("[physics2d] query shape: a chain cannot be used as the shape of a query");
  }
  return source;
}
