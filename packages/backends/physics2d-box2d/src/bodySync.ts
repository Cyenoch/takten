import {
  With,
  entitySlot,
  isNullEntity,
  type EntityId,
  type SlotIndex,
  type World,
} from "@takten/ecs";
import { detCos, detSin, xxHash32Words } from "@takten/math";
import { BodyType, RigidBody2D, Velocity2D, frame, type Frame2D } from "@takten/physics2d";
import type { BodyMass, Colliders } from "@takten/physics2d/queries";
import { ChildOf, Transform2D } from "@takten/transform";

import type { ColliderSync } from "./colliderSync";
import { Field, SLOT_WORDS, type Native } from "./native";
import { ActiveSlots, printer, requireFinite, requirePlace } from "./prints";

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
  private readonly slots: Uint16Array;
  private slotCount = 0;
  private readonly rigid: Uint16Array;
  private rigidCount = 0;
  private readonly fixed: Uint16Array;
  private readonly active: ActiveSlots;
  private readonly nested: EntityId[] = [];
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
    const size = world.maxEntities + 1;
    this.kinds = new Uint8Array(size);
    this.slots = new Uint16Array(size);
    this.rigid = new Uint16Array(size);
    this.fixed = new Uint16Array(size);
    this.active = new ActiveSlots(size);
    this.declared = world.query(With(RigidBody2D));
    this.query = world.query(With(RigidBody2D), With(Velocity2D), With(Transform2D));
    this.t = world.columns(Transform2D);
    this.v = world.columns(Velocity2D);
    this.b = world.columns(RigidBody2D);
  }

  /** After that of the colliders. */
  gather(): void {
    const { b, colliderSync, fixed, kinds, rigid, slots, world } = this;
    const typeCol = b.type;
    const ownerCol = colliderSync.owner;
    const sumsCol = colliderSync.sums;
    kinds.fill(0);
    let rigidCount = 0;
    if (this.declared.count() !== this.query.count()) this.reportIncomplete();
    const querySlots = this.query.slots();
    for (let i = 0; i < querySlots.length; i++) {
      const slot = querySlots[i]!;
      const bodyType = typeCol[slot]!;
      if (bodyType > BodyType.Dynamic) {
        const entity = world.entityAtSlot(slot as SlotIndex);
        throw new Error(`[physics2d] entity ${entity}: unknown RigidBody2D.type ${bodyType}`);
      }
      kinds[slot] = bodyType + 1;
      rigid[rigidCount++] = slot;
    }
    this.rigidCount = rigidCount;
    let fixedCount = 0;
    const colSlots = colliderSync.slots;
    for (let i = 0; i < colSlots.length; i++) {
      const slot = colSlots[i]!;
      if (ownerCol[slot] !== slot || kinds[slot] !== 0) continue;
      if (sumsCol[slot] === 0) continue;
      kinds[slot] = BodyType.Static + 1;
      fixed[fixedCount++] = slot;
    }
    let slotCount = 0;
    for (let i = 0; i < rigidCount; i++) slots[slotCount++] = rigid[i]!;
    for (let i = 0; i < fixedCount; i++) slots[slotCount++] = fixed[i]!;
    this.slotCount = slotCount;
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

  removeOld(fullScan = false): void {
    const { active, kinds, native, world } = this;
    let { slotWords } = native;
    if (fullScan) {
      active.reset();
      const totalSlots = native.slots;
      for (let slot = 1; slot < totalSlots; slot++) {
        const at = slot * SLOT_WORDS;
        const entity = slotWords[at + Field.body]!;
        if (entity === 0) continue;
        const same =
          kinds[slot] === slotWords[at + Field.type]! + 1 &&
          world.entityAtSlot(slot as SlotIndex) === entity;
        if (!same) {
          native.call.remove_body(slot);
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
      const at = slot * SLOT_WORDS;
      const entity = slotWords[at + Field.body]!;
      if (entity === 0) {
        active.clear(slot);
        continue;
      }
      const same =
        kinds[slot] === slotWords[at + Field.type]! + 1 &&
        world.entityAtSlot(slot as SlotIndex) === entity;
      if (!same) {
        native.call.remove_body(slot);
        slotWords = native.slotWords;
        active.clear(slot);
      } else {
        list[write++] = slot;
      }
    }
    active.count = write;
  }

  addAndPlace(sleepTime: number): void {
    const { b, kinds, native, place, slots, slotCount, t, v, world } = this;
    const frames = this.colliders.frames;
    const tx = t.x;
    const ty = t.y;
    const trot = t.rotation;
    const vxCol = v.vx;
    const vyCol = v.vy;
    const angCol = v.angular;
    const fixedRotCol = b.fixedRotation;
    const sleepingCol = b.sleeping;
    const dynamicKind = BodyType.Dynamic + 1;
    const staticKind = BodyType.Static + 1;
    let { slotWords, slotFloats } = native;
    for (let i = 0; i < slotCount; i++) {
      const slot = slots[i]!;
      const entity = world.entityAtSlot(slot as SlotIndex);
      const at = slot * SLOT_WORDS;
      if (slotWords[at + Field.body] === 0) {
        this.add(slot, entity, sleepTime);
        slotWords = native.slotWords;
        slotFloats = native.slotFloats;
        continue;
      }
      const nested = !isNullEntity(frames.parentOf(entity));
      let px: number;
      let py: number;
      let prot: number;
      if (nested) {
        frames.of(entity, place);
        px = place.x;
        py = place.y;
        prot = place.rotation;
      } else {
        px = tx[slot]!;
        py = ty[slot]!;
        prot = trot[slot]!;
      }
      const kind = kinds[slot]!;
      const moving = kind > staticKind;
      if (nested && moving) this.requireMovable(entity);
      const pose = at + Field.pose;
      if (
        differs(px, slotFloats[pose]!, nested) ||
        differs(py, slotFloats[pose + 1]!, nested) ||
        differs(prot, slotFloats[pose + 2]!, nested)
      ) {
        place.x = px;
        place.y = py;
        place.rotation = prot;
        requirePlace(entity, place);
        native.call.set_transform(slot, px, py, prot, detCos(prot), detSin(prot));
        slotWords = native.slotWords;
        slotFloats = native.slotFloats;
      }
      if (!moving) continue;
      const vx = vxCol[slot]!;
      const vy = vyCol[slot]!;
      const angular = kind !== dynamicKind || fixedRotCol[slot] === 0 ? angCol[slot]! : 0;
      if (
        Math.fround(vx) !== slotFloats[pose + 3] ||
        Math.fround(vy) !== slotFloats[pose + 4] ||
        Math.fround(angular) !== slotFloats[pose + 5]
      ) {
        requireFinite(entity, "Velocity2D", vx, vy, angular);
        native.call.set_velocity(slot, vx, vy, angular);
        slotWords = native.slotWords;
        slotFloats = native.slotFloats;
      }
      if (kind !== dynamicKind) continue;
      const wasAsleep = slotWords[at + Field.isAsleep]!;
      if (sleepingCol[slot] === wasAsleep) continue;
      if (wasAsleep === 1) native.call.wake_body(slot);
      else native.call.sleep_body(slot);
      slotWords = native.slotWords;
      slotFloats = native.slotFloats;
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
    let vx = 0;
    let vy = 0;
    let angular = 0;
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
    this.active.add(slot);
  }

  private requireMovable(entity: EntityId): void {
    if (this.colliders.frames.canMove(entity)) return;
    throw new Error(`[physics2d] entity ${entity}: cannot move it inside a parent of scale 0`);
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
    const { b, colliderSync, masses, native, rigid, rigidCount, settings } = this;
    const sums = colliderSync.sums;
    const kinds = this.kinds;
    const massCol = b.mass;
    const fixedRotCol = b.fixedRotation;
    const bulletCol = b.bullet;
    const canSleepCol = b.canSleep;
    let { slotWords } = native;
    const f = settings.floats;
    const w = settings.words;
    for (let i = 0; i < rigidCount; i++) {
      const slot = rigid[i]!;
      const kind = kinds[slot]!;
      if (kind <= BodyType.Static + 1) continue;
      const at = slot * SLOT_WORDS;
      f[0] = sums[slot]!;
      f[1] = massCol[slot]!;
      f[2] = fixedRotCol[slot]!;
      f[3] = bulletCol[slot]!;
      f[4] = canSleepCol[slot]!;
      const isDynamic = kind === BodyType.Dynamic + 1;
      const print = xxHash32Words(w) || 1;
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
          bulletCol[slot]!,
          canSleepCol[slot]!,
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
    const { floats: f, words: w } = this.field;
    f[0] = field ? field.gravityScale : b.gravityScale[slot]!;
    f[1] = field ? field.linearDamping : b.linearDamping[slot]!;
    f[2] = field ? field.angularDamping : b.angularDamping[slot]!;
    f[3] = field ? field.ax : 0;
    f[4] = field ? field.ay : 0;
    const now = xxHash32Words(w) || 1;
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
    const { b, kinds, native, t, v, world } = this;
    const { slotFloats, slotWords } = native;
    const { frames } = this.colliders;
    const n = moved.length;
    if (n > 0) world.markMutated();
    for (let i = 0; i < n; i++) {
      const slot = moved[i]!;
      const at = slot * SLOT_WORDS;
      const pose = at + Field.pose;
      keep(v.vx, slot, slotFloats[pose + 3]!);
      keep(v.vy, slot, slotFloats[pose + 4]!);
      keep(v.angular, slot, slotFloats[pose + 5]!);
      if (kinds[slot] === BodyType.Dynamic + 1) {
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
    const { kinds, native, nested, place, rigid, rigidCount, world } = this;
    const { frames } = this.colliders;
    nested.length = 0;
    for (let i = 0; i < rigidCount; i++) {
      const slot = rigid[i]!;
      if (kinds[slot]! <= BodyType.Static + 1) continue;
      const entity = world.entityAtSlot(slot as SlotIndex);
      if (!isNullEntity(frames.parentOf(entity))) nested.push(entity);
    }
    const count = nested.length;
    if (count === 0) return;
    if (count > 1) {
      nested.sort((p, q) => world.getDepth(p, ChildOf) - world.getDepth(q, ChildOf));
    }
    const { slotFloats } = native;
    for (let i = 0; i < count; i++) {
      const entity = nested[i]!;
      const at = entitySlot(entity) * SLOT_WORDS;
      frames.of(entity, place);
      if (!this.isElsewhere(at, place, true)) continue;
      const p = at + Field.pose;
      frames.moveTo(entity, slotFloats[p]!, slotFloats[p + 1]!, slotFloats[p + 2]!);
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
