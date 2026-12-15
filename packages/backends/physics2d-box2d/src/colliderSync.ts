import { Read, With, entitySlot, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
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
import { printer, requireFinite } from "./prints";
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
  private readonly query;
  private readonly surfaceQuery;
  private readonly c;
  private readonly place = frame();
  private readonly shape = printer(16 + VERTICES);
  private readonly surface = printer(9);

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
    this.query = world.query(Read(Collider2D), With(Transform2D));
    this.surfaceQuery = world.query(With(SurfaceVelocity2D));
    this.c = world.columns(Collider2D);
  }

  gather(): void {
    const { c, owner, prints, sums, surfacePrints, world } = this;
    const hasSurfaces = this.surfaceQuery.count() > 0;
    prints.fill(0);
    sums.fill(0);
    surfacePrints.fill(0);
    this.slots = this.query.slots();
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]!;
      const entity = world.entityAtSlot(slot as SlotIndex);
      const body = world.has(entity, RigidBody2D) ? entity : bodyOf(world, entity);
      const bodySlot = entitySlot(body);
      owner[slot] = bodySlot;
      if (c.isSensor[slot] === 1) continue;
      if (body === entity) {
        this.place.x = 0;
        this.place.y = 0;
        this.place.rotation = 0;
      } else {
        this.colliders.frames.relative(body, entity, this.place);
      }
      prints[slot] = this.printOf(slot, entity, body);
      surfacePrints[slot] = this.printSurface(slot, entity, hasSurfaces);
      sums[bodySlot] = sums[bodySlot]! + prints[slot]!;
    }
  }

  private printOf(slot: number, entity: EntityId, body: EntityId): number {
    const { c, place } = this;
    const { floats: f, print } = this.shape;
    f[0] = entity;
    f[1] = body;
    f[2] = place.x;
    f[3] = place.y;
    f[4] = place.rotation;
    f[5] = c.radius[slot]!;
    f[6] = c.halfWidth[slot]!;
    f[7] = c.halfHeight[slot]!;
    f[8] = c.offsetX[slot]!;
    f[9] = c.offsetY[slot]!;
    f[10] = c.friction[slot]!;
    f[11] = c.restitution[slot]!;
    f[12] = c.density[slot]!;
    f[13] = c.layer[slot]!;
    f[14] = c.mask[slot]!;
    f[15] = c.shape[slot]! + 256 * c.vertexCount[slot]!;
    const first = slot * VERTICES;
    const used = c.shape[slot]! >= ShapeKind.Polygon ? 2 * c.vertexCount[slot]! : 0;
    for (let k = 0; k < VERTICES; k++) f[16 + k] = k < used ? c.vertices[first + k]! : 0;
    return print();
  }

  private printSurface(slot: number, entity: EntityId, hasSurfaces: boolean): number {
    const { c, place, world } = this;
    const belt =
      hasSurfaces && world.has(entity, SurfaceVelocity2D)
        ? world.get(entity, SurfaceVelocity2D)
        : null;
    const moves = belt !== null && (belt.vx !== 0 || belt.vy !== 0 || belt.angular !== 0);
    if (c.oneWay[slot] === 0 && !moves) return 0;
    const { floats: f, print } = this.surface;
    f[0] = c.oneWay[slot]!;
    f[1] = c.oneWayMargin[slot]!;
    f[2] = moves ? belt.vx : 0;
    f[3] = moves ? belt.vy : 0;
    f[4] = moves ? belt.angular : 0;
    f[5] = place.x;
    f[6] = place.y;
    f[7] = place.rotation;
    return print();
  }

  /** Whether the instance still has shapes of a collider that is gone or changed. */
  removeOld(): void {
    const { native, prints } = this;
    let { slotWords } = native;
    for (let slot = 1; slot < native.slots; slot++) {
      const print = slotWords[slot * SLOT_WORDS + Field.colliderPrint]!;
      if (print !== 0 && print !== prints[slot]) {
        native.call.remove_collider(slot);
        slotWords = native.slotWords;
      }
    }
  }

  /** When all bodies are there. */
  add(): void {
    const { c, native, surfacePrints, world } = this;
    for (const slot of this.slots) {
      if (c.isSensor[slot] === 1) continue;
      const at = slot * SLOT_WORDS;
      const isNew = native.slotWords[at + Field.collider] === 0;
      if (!isNew && native.slotWords[at + Field.surfacePrint] === surfacePrints[slot]) continue;
      const entity = world.entityAtSlot(slot as SlotIndex);
      const body = world.entityAtSlot(this.owner[slot] as SlotIndex);
      this.colliders.frames.relative(body, entity, this.place);
      if (isNew) this.addShape(slot, entity);
      if (native.slotWords[at + Field.surfacePrint] !== surfacePrints[slot]) {
        this.setSurface(slot, entity);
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
