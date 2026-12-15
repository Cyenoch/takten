import {
  With,
  entitySlot,
  isNullEntity,
  type EntityId,
  type SlotIndex,
  type World,
} from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import { BodyType, RigidBody2D, Velocity2D, frame, type Frame2D } from "@takten/physics2d";
import type { BodyMass, Colliders } from "@takten/physics2d/queries";
import { ChildOf, Transform2D } from "@takten/transform";

import type { ColliderSync } from "./colliderSync";
import { Field, SLOT_WORDS, type Native } from "./native";
import { printer, requireFinite, requirePlace } from "./prints";

/** Units. How far the place of a body with a parent may be off without counting as moved by the game. */
const NESTED_TOLERANCE = 1e-6;

/** What areas make of gravity and damping for a body, its own settings included. */
export interface BodyField {
  gravityScale: number;
  linearDamping: number;
  angularDamping: number;
  /** Units per second², beside gravity. */
  ax: number;
  ay: number;
}

/**
 * The bodies: one per `RigidBody2D`, and a static one for each collider without. Compares the components with what the
 * instance has (`Field`) and writes back what a step did.
 */
export class BodySync {
  /** Type + 1 by slot, 0 without a body. */
  readonly kinds: Uint8Array;
  private readonly slots: number[] = [];
  private readonly rigid: number[] = [];
  private readonly fixed: number[] = [];
  private readonly query;
  private readonly declared;
  private readonly t;
  private readonly v;
  private readonly b;
  private readonly place = frame();
  private readonly settings = printer(6);
  private readonly field = printer(5);

  constructor(
    private readonly world: World,
    private readonly native: Native,
    private readonly colliders: Colliders,
    private readonly colliderSync: ColliderSync,
    private readonly masses: BodyMass,
  ) {
    this.kinds = new Uint8Array(world.maxEntities + 1);
    this.declared = world.query(With(RigidBody2D));
    this.query = world.query(With(RigidBody2D), With(Velocity2D), With(Transform2D));
    this.t = world.columns(Transform2D);
    this.v = world.columns(Velocity2D);
    this.b = world.columns(RigidBody2D);
  }

  /** After that of the colliders. */
  gather(): void {
    const { b, colliderSync, kinds, rigid, world } = this;
    kinds.fill(0);
    rigid.length = 0;
    if (this.declared.count() !== this.query.count()) this.reportIncomplete();
    for (const slot of this.query.slots()) {
      if (b.type[slot]! > BodyType.Dynamic) {
        const entity = world.entityAtSlot(slot as SlotIndex);
        throw new Error(`[physics2d] entity ${entity}: unknown RigidBody2D.type ${b.type[slot]}`);
      }
      kinds[slot] = b.type[slot]! + 1;
      rigid.push(slot);
    }
    const { fixed, slots } = this;
    fixed.length = 0;
    slots.length = 0;
    for (const slot of colliderSync.slots) {
      if (colliderSync.owner[slot] !== slot || kinds[slot] !== 0) continue;
      if (colliderSync.sums[slot] === 0) continue;
      kinds[slot] = BodyType.Static + 1;
      fixed.push(slot);
    }
    for (let i = 0; i < rigid.length; i++) slots.push(rigid[i]!);
    for (let i = 0; i < fixed.length; i++) slots.push(fixed[i]!);
  }

  private reportIncomplete(): void {
    this.declared.each((entity) => {
      for (const def of [Transform2D, Velocity2D]) {
        if (!this.world.has(entity, def)) {
          throw new Error(`[physics2d] entity ${entity} has RigidBody2D but no ${def.name}`);
        }
      }
    });
  }

  removeOld(): void {
    const { kinds, native, world } = this;
    let { slotWords } = native;
    for (let slot = 1; slot < native.slots; slot++) {
      const at = slot * SLOT_WORDS;
      const entity = slotWords[at + Field.body]!;
      if (entity === 0) continue;
      const same =
        kinds[slot] === slotWords[at + Field.type]! + 1 &&
        world.entityAtSlot(slot as SlotIndex) === entity;
      if (!same) {
        native.call.remove_body(slot);
        slotWords = native.slotWords;
      }
    }
  }

  addAndPlace(sleepTime: number): void {
    for (const slot of this.slots) {
      const entity = this.world.entityAtSlot(slot as SlotIndex);
      if (this.native.slotWords[slot * SLOT_WORDS + Field.body] === 0) {
        this.add(slot, entity, sleepTime);
      } else {
        this.update(slot, entity);
      }
    }
  }

  /** The place in the world. Returns whether it has a parent. */
  private placeOf(slot: number, entity: EntityId, out: Frame2D): boolean {
    const { t } = this;
    if (!isNullEntity(this.colliders.frames.parentOf(entity))) {
      this.colliders.frames.of(entity, out);
      return true;
    }
    out.x = t.x[slot]!;
    out.y = t.y[slot]!;
    out.rotation = t.rotation[slot]!;
    return false;
  }

  private isMoving(slot: number): boolean {
    return this.kinds[slot]! > BodyType.Static + 1;
  }

  private turns(slot: number): boolean {
    return this.kinds[slot] !== BodyType.Dynamic + 1 || this.b.fixedRotation[slot] === 0;
  }

  private add(slot: number, entity: EntityId, sleepTime: number): void {
    const { b, native, place, v } = this;
    const nested = this.placeOf(slot, entity, place);
    requirePlace(entity, place);
    let [vx, vy, angular] = [0, 0, 0];
    let asleep = false;
    if (this.isMoving(slot)) {
      if (nested) this.requireMovable(entity);
      vx = v.vx[slot]!;
      vy = v.vy[slot]!;
      angular = this.turns(slot) ? v.angular[slot]! : 0;
      requireFinite(entity, "Velocity2D", vx, vy, angular);
      const wants = this.kinds[slot] === BodyType.Kinematic + 1 || b.sleeping[slot] === 1;
      const rests = vx === 0 && vy === 0 && angular === 0;
      asleep = wants && rests && b.canSleep[slot] === 1 && sleepTime > 0;
    }
    native.call.add_body(
      entity,
      this.kinds[slot]! - 1,
      place.x,
      place.y,
      place.rotation,
      detCos(place.rotation),
      detSin(place.rotation),
      vx,
      vy,
      angular,
      asleep ? 1 : 0,
    );
  }

  private requireMovable(entity: EntityId): void {
    if (this.colliders.frames.canMove(entity)) return;
    throw new Error(`[physics2d] entity ${entity}: cannot move it inside a parent of scale 0`);
  }

  private update(slot: number, entity: EntityId): void {
    const { b, native, place, v } = this;
    let { slotFloats, slotWords } = native;
    const at = slot * SLOT_WORDS;
    const nested = this.placeOf(slot, entity, place);
    const moving = this.isMoving(slot);
    if (nested && moving) this.requireMovable(entity);
    const isDynamic = this.kinds[slot] === BodyType.Dynamic + 1;
    const wasAsleep = slotWords[at + Field.isAsleep]!;
    const pose = at + Field.pose;
    if (
      differs(place.x, slotFloats[pose]!, nested) ||
      differs(place.y, slotFloats[pose + 1]!, nested) ||
      differs(place.rotation, slotFloats[pose + 2]!, nested)
    ) {
      requirePlace(entity, place);
      const { rotation, x, y } = place;
      native.call.set_transform(slot, x, y, rotation, detCos(rotation), detSin(rotation));
      slotFloats = native.slotFloats;
    }
    if (!moving) return;
    const vx = v.vx[slot]!;
    const vy = v.vy[slot]!;
    const angular = this.turns(slot) ? v.angular[slot]! : 0;
    if (
      Math.fround(vx) !== slotFloats[pose + 3] ||
      Math.fround(vy) !== slotFloats[pose + 4] ||
      Math.fround(angular) !== slotFloats[pose + 5]
    ) {
      requireFinite(entity, "Velocity2D", vx, vy, angular);
      native.call.set_velocity(slot, vx, vy, angular);
    }
    if (!isDynamic || b.sleeping[slot] === wasAsleep) return;
    if (wasAsleep === 1) native.call.wake_body(slot);
    else native.call.sleep_body(slot);
  }

  private isElsewhere(at: number, place: Readonly<Frame2D>, nested: boolean): boolean {
    const pose = at + Field.pose;
    const { slotFloats } = this.native;
    return (
      differs(place.x, slotFloats[pose]!, nested) ||
      differs(place.y, slotFloats[pose + 1]!, nested) ||
      differs(place.rotation, slotFloats[pose + 2]!, nested)
    );
  }

  /** When all colliders are there: they decide about the mass. `fieldOf` returns null for a body outside of all areas. */
  setUp(fieldOf: (slot: number) => Readonly<BodyField> | null, hasFields: boolean): void {
    const { b, colliderSync, masses, native, settings } = this;
    let { slotWords } = native;
    const f = settings.floats;
    for (let i = 0; i < this.rigid.length; i++) {
      const slot = this.rigid[i]!;
      if (!this.isMoving(slot)) continue;
      const at = slot * SLOT_WORDS;
      f[0] = colliderSync.sums[slot]!;
      f[1] = b.mass[slot]!;
      f[2] = b.fixedRotation[slot]!;
      f[3] = b.bullet[slot]!;
      f[4] = b.canSleep[slot]!;
      const isDynamic = this.kinds[slot] === BodyType.Dynamic + 1;
      const print = settings.print();
      if (slotWords[at + Field.bodyPrint] !== print) {
        if (isDynamic) masses.of(slot);
        const entity = this.world.entityAtSlot(slot as SlotIndex);
        const { cx, cy, invInertia, mass } = masses;
        const inertia = invInertia === 0 ? 0 : 1 / invInertia;
        // The inverse too: what is too small for 32 bits would weigh nothing.
        if (isDynamic) requireFinite(entity, "mass", mass, 1 / Math.fround(mass), inertia, cx, cy);
        native.call.set_body(
          slot,
          print,
          b.bullet[slot]!,
          b.canSleep[slot]!,
          mass,
          inertia,
          cx,
          cy,
        );
        slotWords = native.slotWords;
      }
      if (isDynamic) slotWords = this.setField(slot, hasFields ? fieldOf(slot) : null, slotWords);
    }
  }

  private setField(
    slot: number,
    field: Readonly<BodyField> | null,
    slotWords: Uint32Array,
  ): Uint32Array {
    const { b, native } = this;
    const { floats: f, print } = this.field;
    f[0] = field ? field.gravityScale : b.gravityScale[slot]!;
    f[1] = field ? field.linearDamping : b.linearDamping[slot]!;
    f[2] = field ? field.angularDamping : b.angularDamping[slot]!;
    f[3] = field ? field.ax : 0;
    f[4] = field ? field.ay : 0;
    const now = print();
    if (slotWords[slot * SLOT_WORDS + Field.fieldPrint] !== now) {
      const entity = this.world.entityAtSlot(slot as SlotIndex);
      requireFinite(entity, "gravity or damping", f[0], f[1], f[2], f[3], f[4]);
      native.call.set_field(slot, now, f[0], f[1], f[2]);
      slotWords = native.slotWords;
    }
    if (field) {
      native.call.accelerate(slot, field.ax, field.ay);
      slotWords = native.slotWords;
    }
    return slotWords;
  }

  /** `moved`: slots of the bodies that the step moved, put to sleep or woke. */
  writeBack(moved: Uint32Array): void {
    const { b, native, t, v, world } = this;
    const { slotFloats, slotWords } = native;
    const { frames } = this.colliders;
    for (const slot of moved) {
      const at = slot * SLOT_WORDS;
      const pose = at + Field.pose;
      keep(v.vx, slot, slotFloats[pose + 3]!);
      keep(v.vy, slot, slotFloats[pose + 4]!);
      keep(v.angular, slot, slotFloats[pose + 5]!);
      if (this.kinds[slot] === BodyType.Dynamic + 1) {
        b.sleeping[slot] = slotWords[at + Field.isAsleep]!;
      }
      if (!isNullEntity(frames.parentOf(world.entityAtSlot(slot as SlotIndex)))) continue;
      keep(t.x, slot, slotFloats[pose]!);
      keep(t.y, slot, slotFloats[pose + 1]!);
      keep(t.rotation, slot, slotFloats[pose + 2]!);
    }
    this.placeNested();
  }

  /** The ones with a parent, also if only that one moved: outermost first, since each depends on those above it. */
  private placeNested(): void {
    const { native, place, world } = this;
    const { frames } = this.colliders;
    const nested: EntityId[] = [];
    for (const slot of this.rigid) {
      if (!this.isMoving(slot)) continue;
      const entity = world.entityAtSlot(slot as SlotIndex);
      if (!isNullEntity(frames.parentOf(entity))) nested.push(entity);
    }
    if (nested.length > 1) {
      nested.sort((p, q) => world.getDepth(p, ChildOf) - world.getDepth(q, ChildOf));
    }
    for (const entity of nested) {
      const at = entitySlot(entity) * SLOT_WORDS;
      frames.of(entity, place);
      if (!this.isElsewhere(at, place, true)) continue;
      const [x, y, rotation] = native.slotFloats.subarray(at + Field.pose);
      frames.moveTo(entity, x!, y!, rotation!);
    }
  }
}

function differs(value: number, has: number, nested: boolean): boolean {
  if (Math.fround(value) === has) return false;
  return !nested || !(Math.abs(value - has) <= NESTED_TOLERANCE + 1e-7 * Math.abs(has));
}

/** What the game wrote stays in full precision unless the step changed it. */
function keep(column: Float64Array, slot: number, value: number): void {
  if (Math.fround(column[slot]!) !== value) column[slot] = value;
}
