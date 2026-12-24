import { Read, With, entitySlot, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import { detCos, detSin, xxHash32Words } from "@takten/math";
import {
  Collider2D,
  RigidBody2D,
  ShapeKind,
  SurfaceVelocity2D,
  bodyOf,
  frame,
} from "@takten/physics2d";
import { partCount, type Colliders } from "@takten/physics2d/queries";
import { Transform2D } from "@takten/transform";

import { Field, SLOT_WORDS, type Native } from "./native";
import { ActiveSlots, printer, requireFinite } from "./prints";
import { shapePoints } from "./shapePoints";

const VERTICES = Collider2D.schema.vertices.length;

/** The solid colliders: which body each belongs to, and its shapes in Box2D. Sensors have none there. */
export class ColliderSync {
  /** Slots of the colliders, sensors included, ascending. */
  slots: Uint16Array = new Uint16Array(0);
  /** By the slot of a collider: that of the entity whose body it belongs to. */
  readonly owner: Uint16Array;
  /** By the slot of an owner: the prints of its solid colliders added up. */
  readonly sums: Uint32Array;
  /** By slot, 0 without a solid collider. */
  private readonly prints: Uint32Array;
  private readonly surfacePrints: Uint32Array;
  private readonly shapeCache: Int32Array;
  private readonly shapeCacheHash: Uint32Array;
  private readonly active: ActiveSlots;
  private readonly query;
  private readonly surfaceQuery;
  private readonly c;
  private readonly place = frame();
  private readonly shape = printer(16 + VERTICES);
  private readonly surface = printer(9);
  private shapeVertsDirty = true;

  constructor(
    private readonly world: World,
    private readonly native: Native,
    private readonly colliders: Colliders,
  ) {
    const size = world.maxEntities + 1;
    this.owner = new Uint16Array(size);
    this.sums = new Uint32Array(size);
    this.prints = new Uint32Array(size);
    this.surfacePrints = new Uint32Array(size);
    // Bit-exact memo for fixed-field colliders (used === 0); 32 i32 words cover f[0..15].
    this.shapeCache = new Int32Array(size * 32);
    this.shapeCacheHash = new Uint32Array(size);
    this.active = new ActiveSlots(size);
    this.query = world.query(Read(Collider2D), With(Transform2D));
    this.surfaceQuery = world.query(With(SurfaceVelocity2D));
    this.c = world.readColumns(Collider2D);
  }

  gather(): void {
    const { c, owner, prints, sums, surfacePrints, world } = this;
    const isSensorCol = c.isSensor;
    const oneWayCol = c.oneWay;
    const radiusCol = c.radius;
    const halfWidthCol = c.halfWidth;
    const halfHeightCol = c.halfHeight;
    const offsetXCol = c.offsetX;
    const offsetYCol = c.offsetY;
    const frictionCol = c.friction;
    const restitutionCol = c.restitution;
    const densityCol = c.density;
    const layerCol = c.layer;
    const maskCol = c.mask;
    const shapeCol = c.shape;
    const vertexCountCol = c.vertexCount;
    const verticesCol = c.vertices;
    const f = this.shape.floats;
    const w = this.shape.words;
    const shapeCache = this.shapeCache;
    const shapeCacheHash = this.shapeCacheHash;
    const hasSurfaces = this.surfaceQuery.count() > 0;
    prints.fill(0);
    sums.fill(0);
    surfacePrints.fill(0);
    const slots = (this.slots = this.query.slots());
    const n = slots.length;
    const place = this.place;
    const frames = this.colliders.frames;
    let vertsDirty = this.shapeVertsDirty;
    for (let i = 0; i < n; i++) {
      const slot = slots[i]!;
      const entity = world.entityAtSlot(slot as SlotIndex);
      const body = world.has(entity, RigidBody2D) ? entity : bodyOf(world, entity);
      const bodySlot = entitySlot(body);
      owner[slot] = bodySlot;
      if (isSensorCol[slot] === 1) continue;
      if (body === entity) {
        place.x = 0;
        place.y = 0;
        place.rotation = 0;
      } else {
        frames.relative(body, entity, place);
      }
      f[0] = entity;
      f[1] = body;
      f[2] = place.x;
      f[3] = place.y;
      f[4] = place.rotation;
      f[5] = radiusCol[slot]!;
      f[6] = halfWidthCol[slot]!;
      f[7] = halfHeightCol[slot]!;
      f[8] = offsetXCol[slot]!;
      f[9] = offsetYCol[slot]!;
      f[10] = frictionCol[slot]!;
      f[11] = restitutionCol[slot]!;
      f[12] = densityCol[slot]!;
      f[13] = layerCol[slot]!;
      f[14] = maskCol[slot]!;
      const shapeKind = shapeCol[slot]!;
      const vertexCount = vertexCountCol[slot]!;
      f[15] = shapeKind + 256 * vertexCount;
      const used = shapeKind >= ShapeKind.Polygon ? 2 * vertexCount : 0;
      let p: number;
      if (used === 0) {
        const base = slot << 5;
        const cached = shapeCacheHash[slot]!;
        let same = cached !== 0;
        if (same) {
          for (let k = 0; k < 32; k++) {
            if (shapeCache[base + k] !== w[k]) {
              same = false;
              break;
            }
          }
        }
        if (same) {
          p = cached;
        } else {
          if (vertsDirty) {
            f.fill(0, 16);
            vertsDirty = false;
          }
          for (let k = 0; k < 32; k++) shapeCache[base + k] = w[k]!;
          p = xxHash32Words(w) || 1;
          shapeCacheHash[slot] = p;
        }
      } else {
        shapeCacheHash[slot] = 0;
        const first = slot * VERTICES;
        for (let k = 0; k < used; k++) f[16 + k] = verticesCol[first + k]!;
        if (used < VERTICES) f.fill(0, 16 + used);
        vertsDirty = true;
        p = xxHash32Words(w) || 1;
      }
      prints[slot] = p;
      if (hasSurfaces || oneWayCol[slot] !== 0) {
        surfacePrints[slot] = this.printSurface(slot, entity, hasSurfaces);
      }
      sums[bodySlot] = sums[bodySlot]! + p;
    }
    this.shapeVertsDirty = vertsDirty;
  }

  private printSurface(slot: number, entity: EntityId, hasSurfaces: boolean): number {
    const { c, place, world } = this;
    const belt =
      hasSurfaces && world.has(entity, SurfaceVelocity2D)
        ? world.get(entity, SurfaceVelocity2D)
        : null;
    const moves = belt !== null && (belt.vx !== 0 || belt.vy !== 0 || belt.angular !== 0);
    if (c.oneWay[slot] === 0 && !moves) return 0;
    const { floats: f, words } = this.surface;
    f[0] = c.oneWay[slot]!;
    f[1] = c.oneWayMargin[slot]!;
    f[2] = moves ? belt.vx : 0;
    f[3] = moves ? belt.vy : 0;
    f[4] = moves ? belt.angular : 0;
    f[5] = place.x;
    f[6] = place.y;
    f[7] = place.rotation;
    return xxHash32Words(words) || 1;
  }

  /** Whether the instance still has shapes of a collider that is gone or changed. */
  removeOld(fullScan = false): void {
    const { active, native, prints } = this;
    let { slotWords } = native;
    if (fullScan) {
      active.reset();
      const totalSlots = native.slots;
      for (let slot = 1; slot < totalSlots; slot++) {
        const print = slotWords[slot * SLOT_WORDS + Field.colliderPrint]!;
        if (print === 0) continue;
        if (print !== prints[slot]) {
          native.call.remove_collider(slot);
          slotWords = native.slotWords;
        } else {
          active.append(slot);
        }
      }
      return;
    }
    const list = active.slots;
    const n = active.count;
    let write = 0;
    for (let i = 0; i < n; i++) {
      const slot = list[i]!;
      const print = slotWords[slot * SLOT_WORDS + Field.colliderPrint]!;
      if (print === 0) {
        active.clear(slot);
      } else if (print !== prints[slot]) {
        native.call.remove_collider(slot);
        slotWords = native.slotWords;
        active.clear(slot);
      } else {
        list[write++] = slot;
      }
    }
    active.count = write;
  }

  /** When all bodies are there. */
  add(): void {
    const { c, native, surfacePrints, world } = this;
    const isSensorCol = c.isSensor;
    const slots = this.slots;
    const n = slots.length;
    let { slotWords } = native;
    for (let i = 0; i < n; i++) {
      const slot = slots[i]!;
      if (isSensorCol[slot] === 1) continue;
      const at = slot * SLOT_WORDS;
      const isNew = slotWords[at + Field.collider] === 0;
      if (!isNew && slotWords[at + Field.surfacePrint] === surfacePrints[slot]) continue;
      const entity = world.entityAtSlot(slot as SlotIndex);
      const body = world.entityAtSlot(this.owner[slot] as SlotIndex);
      this.colliders.frames.relative(body, entity, this.place);
      if (isNew) {
        this.addShape(slot, entity);
        slotWords = native.slotWords;
      }
      if (slotWords[at + Field.surfacePrint] !== surfacePrints[slot]) {
        this.setSurface(slot, entity);
        slotWords = native.slotWords;
      }
    }
  }

  private addShape(slot: number, entity: EntityId): void {
    const { c, colliders, native, owner, place, prints } = this;
    const source = colliders.shapeAt(slot);
    // Checks the shape, with the errors of the contract.
    const { hulls, spare } = colliders;
    for (let part = partCount(source.shape, source.vertexCount) - 1; part >= 0; part--) {
      hulls.set(spare, source, 0, 0, 0, entity, part);
    }
    const friction = c.friction[slot]!;
    const restitution = c.restitution[slot]!;
    requireFinite(entity, "Collider2D", friction, restitution, place.x, place.y, place.rotation);
    if (friction < 0 || restitution < 0) {
      throw new Error(`[physics2d-box2d] entity ${entity}: friction or restitution is negative`);
    }

    const { kind, points, radius } = shapePoints(source, place);
    native.ioFloats.set(points);
    const possible = native.call.add_collider(
      owner[slot]!,
      entity,
      prints[slot]!,
      kind,
      points.length / 2,
      radius,
      friction,
      restitution,
      c.layer[slot]!,
      c.mask[slot]!,
    );
    if (possible === 0) {
      throw new Error(
        `[physics2d-box2d] the collider of entity ${entity} is too small, too flat or too large`,
      );
    }
    this.active.add(slot);
  }

  private setSurface(slot: number, entity: EntityId): void {
    const { c, native, place, surfacePrints, world } = this;
    const { vx, vy, angular } = world.has(entity, SurfaceVelocity2D)
      ? world.get(entity, SurfaceVelocity2D)
      : { vx: 0, vy: 0, angular: 0 };
    const margin = c.oneWayMargin[slot]!;
    requireFinite(entity, "SurfaceVelocity2D or oneWayMargin", vx, vy, angular, margin);
    const cos = detCos(place.rotation);
    const sin = detSin(place.rotation);
    native.ioFloats.set([sin, -cos, cos * vx - sin * vy, sin * vx + cos * vy, place.x, place.y]);
    native.ioFloats[6] = angular;
    native.call.set_surface(slot, surfacePrints[slot]!, c.oneWay[slot]!, margin);
  }
}
