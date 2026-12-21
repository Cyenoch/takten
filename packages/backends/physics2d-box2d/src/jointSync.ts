import {
  NULL_ENTITY,
  With,
  entitySlot,
  isNullEntity,
  type EntityId,
  type SlotIndex,
  type World,
} from "@takten/ecs";
import { detCos, detSin, xxHash32Words } from "@takten/math";
import {
  BodyType,
  Joint2D,
  JointA,
  JointB,
  JointBreak2D,
  JointKind,
  bodyOf,
  frame,
} from "@takten/physics2d";
import type { Colliders } from "@takten/physics2d/queries";
import { Transform2D } from "@takten/transform";

import type { BodySync } from "./bodySync";
import { Field, SLOT_WORDS, type Native } from "./native";
import { ActiveSlots, printer, requireFinite } from "./prints";

/** Radians. Box2D counts the angle of a joint to half a turn, so wider limits are set anew in each step. */
const WIDEST_LIMIT = 3;

interface Side {
  entity: EntityId;
  /** Slot of the body it belongs to, or of the entity itself; 0 for the world. */
  owner: number;
  /** Where the joint holds on to it: relative to its body, or in the world if it has none. */
  x: number;
  y: number;
  rotation: number;
}

const side = (): Side => ({ entity: NULL_ENTITY, owner: 0, x: 0, y: 0, rotation: 0 });

interface Joint {
  slot: number;
  entity: EntityId;
  a: Side;
  b: Side;
  /** Slots of the two bodies in Box2D, 0 for the world. */
  bodyA: number;
  bodyB: number;
  collides: boolean;
}

export class JointSync {
  private count = 0;
  private readonly joints: Joint[] = [];
  /** By slot, 0 for a joint that holds nothing dynamic. */
  private readonly kindPrints: Uint32Array;
  private readonly active: ActiveSlots;
  /** Pairs of owners that ignore each other. */
  private readonly apart = new Set<number>();
  private readonly query;
  private readonly j;
  private readonly place = frame();
  private readonly kindPrinter = printer(5);
  private readonly settingsPrinter = printer(19);

  constructor(
    private readonly world: World,
    private readonly native: Native,
    private readonly colliders: Colliders,
    private readonly bodySync: BodySync,
  ) {
    const size = world.maxEntities + 1;
    this.kindPrints = new Uint32Array(size);
    this.active = new ActiveSlots(size);
    this.query = world.query(With(Joint2D));
    this.j = world.columns(Joint2D);
  }

  /** After the bodies. */
  gather(): void {
    const { apart, j, joints, kindPrints, world } = this;
    kindPrints.fill(0);
    apart.clear();
    this.count = 0;
    for (const slot of this.query.slots()) {
      const entity = world.entityAtSlot(slot as SlotIndex);
      const joint = (joints[this.count] ??= {
        slot,
        entity,
        a: side(),
        b: side(),
        bodyA: 0,
        bodyB: 0,
        collides: false,
      });
      joint.slot = slot;
      joint.entity = entity;
      this.findSide(entity, world.getTarget(entity, JointA), joint.a);
      this.findSide(entity, world.getTarget(entity, JointB), joint.b);
      const { a, b } = joint;
      if (a.owner === 0) {
        throw new Error(
          `[physics2d] joint ${entity} has no JointA relation; build it with addJoint`,
        );
      }
      if (a.owner === b.owner) {
        throw new Error(`[physics2d] joint ${entity} connects a body with itself`);
      }
      const at = world.indexOf(entity, Joint2D);
      const isApart = b.owner !== 0 && j.collide[at] === 0;
      if (isApart) apart.add(pairKey(a.owner, b.owner));

      const { kinds } = this.bodySync;
      const dynamic = BodyType.Dynamic + 1;
      if (kinds[a.owner] !== dynamic && kinds[b.owner] !== dynamic) continue;
      joint.bodyA = kinds[a.owner] === 0 ? 0 : a.owner;
      joint.bodyB = kinds[b.owner] === 0 ? 0 : b.owner;
      // The body of the world also carries all tiles.
      joint.collides = !isApart || joint.bodyA === 0 || joint.bodyB === 0;
      const { floats: f, words: w } = this.kindPrinter;
      f[0] = entity;
      f[1] = j.kind[at]!;
      f[2] = joint.bodyA === 0 ? 0 : world.entityAtSlot(joint.bodyA as SlotIndex);
      f[3] = joint.bodyB === 0 ? 0 : world.entityAtSlot(joint.bodyB as SlotIndex);
      f[4] = joint.collides ? 1 : 0;
      kindPrints[slot] = xxHash32Words(w) || 1;
      this.count++;
    }
  }

  private findSide(joint: EntityId, entity: EntityId, out: Side): void {
    const { place, world } = this;
    const { frames } = this.colliders;
    out.entity = entity;
    out.owner = 0;
    out.x = 0;
    out.y = 0;
    out.rotation = 0;
    if (isNullEntity(entity)) return;
    if (!world.has(entity, Transform2D)) {
      throw new Error(`[physics2d] joint ${joint}: entity ${entity} has no Transform2D`);
    }
    const body = bodyOf(world, entity);
    out.owner = entitySlot(body);
    if (this.bodySync.kinds[out.owner] === 0) frames.of(entity, place);
    else frames.relative(body, entity, place);
    out.x = place.x;
    out.y = place.y;
    out.rotation = place.rotation;
  }

  /** Whether a joint keeps the bodies of these two owners from meeting. */
  keepsApart(a: number, b: number): boolean {
    return this.apart.size > 0 && this.apart.has(pairKey(a, b));
  }

  removeOld(fullScan = false): void {
    const { active, kindPrints, native } = this;
    let { slotWords } = native;
    if (fullScan) {
      active.reset();
      const totalSlots = native.slots;
      for (let slot = 1; slot < totalSlots; slot++) {
        const print = slotWords[slot * SLOT_WORDS + Field.jointKindPrint]!;
        if (print === 0) continue;
        if (print !== kindPrints[slot]) {
          native.call.remove_joint(slot);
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
      const print = slotWords[slot * SLOT_WORDS + Field.jointKindPrint]!;
      if (print === 0) {
        active.clear(slot);
      } else if (print !== kindPrints[slot]) {
        native.call.remove_joint(slot);
        slotWords = native.slotWords;
        active.clear(slot);
      } else {
        list[write++] = slot;
      }
    }
    active.count = write;
  }

  /** When all bodies are there. */
  addAndUpdate(): void {
    const { active, j, native, world } = this;
    const count = this.count;
    if (count === 0) return;
    let { slotWords } = native;
    for (let k = 0; k < count; k++) {
      const joint = this.joints[k]!;
      const { entity, slot } = joint;
      const at = world.indexOf(entity, Joint2D);
      const kind = j.kind[at]!;
      const limited = j.limited[at] === 1;
      const has = slot * SLOT_WORDS;
      if (slotWords[has + Field.joint] === 0) {
        const { bodyA, bodyB, collides } = joint;
        const kindPrint = this.kindPrints[slot]!;
        native.call.add_joint(entity, kindPrint, kind, bodyA, bodyB, collides ? 1 : 0);
        slotWords = native.slotWords;
        active.add(slot);
      }
      const print = this.printOf(joint, at);
      const isWide =
        kind === JointKind.Revolute &&
        limited &&
        (j.lower[at]! < -WIDEST_LIMIT || j.upper[at]! > WIDEST_LIMIT);
      const isNew = slotWords[has + Field.jointPrint] !== print;
      if (!isNew && !isWide) continue;
      this.writeInput(joint, at, isWide ? this.angleOf(joint, at) : 0);
      if (isNew) native.call.set_joint(slot, print, kind);
      else native.call.turn_joint(slot);
      slotWords = native.slotWords;
    }
  }

  private printOf({ a, b }: Joint, at: number): number {
    const { j } = this;
    const { floats: f, words: w } = this.settingsPrinter;
    f[0] = a.x;
    f[1] = a.y;
    f[2] = a.rotation;
    f[3] = b.x;
    f[4] = b.y;
    f[5] = b.rotation;
    f[6] = j.anchorAX[at]!;
    f[7] = j.anchorAY[at]!;
    f[8] = j.anchorBX[at]!;
    f[9] = j.anchorBY[at]!;
    f[10] = j.axis[at]!;
    f[11] = j.restAngle[at]!;
    f[12] = j.length[at]!;
    f[13] = j.hertz[at]!;
    f[14] = j.damping[at]!;
    f[15] = j.limited[at] === 1 ? j.lower[at]! : Infinity;
    f[16] = j.limited[at] === 1 ? j.upper[at]! : Infinity;
    f[17] = j.motorSpeed[at]!;
    f[18] = j.motorMax[at]!;
    return xxHash32Words(w) || 1;
  }

  /** Of `b` relative to `a` without `restAngle`, with all its turns. */
  private angleOf({ a, b }: Joint, at: number): number {
    const { frames } = this.colliders;
    const rotationOf = (entity: EntityId) => {
      if (isNullEntity(entity)) return 0;
      frames.of(entity, this.place);
      return this.place.rotation;
    };
    return rotationOf(b.entity) - rotationOf(a.entity) - this.j.restAngle[at]!;
  }

  /** The `JointInput` of `native/joints.h`. `turn`: the angle that Box2D shall take for 0. */
  private writeInput({ a, b, entity }: Joint, at: number, turn: number): void {
    const { j, native } = this;
    const kind = j.kind[at]!;
    const limited = j.limited[at] === 1;
    const slides = kind === JointKind.Prismatic || kind === JointKind.Groove;
    const zero = slides ? j.axis[at]! : j.restAngle[at]! + turn;
    const own = slides ? j.axis[at]! - j.restAngle[at]! : 0;
    const inRange = (angle: number) =>
      kind === JointKind.Revolute ? Math.min(3.1, Math.max(-3.1, angle - turn)) : angle;
    const numbers = [
      ...held(a, j.anchorAX[at]!, j.anchorAY[at]!, zero),
      ...held(b, j.anchorBX[at]!, j.anchorBY[at]!, own),
      j.length[at]!,
      j.hertz[at]!,
      j.damping[at]!,
      limited ? inRange(j.lower[at]!) : 0,
      limited ? inRange(j.upper[at]!) : 0,
      j.motorSpeed[at]!,
      j.motorMax[at]!,
      inRange(0),
    ];
    requireFinite(entity, "Joint2D", ...numbers);
    native.ioFloats.set(numbers);
    native.ioWords[numbers.length] = limited ? 1 : 0;
  }

  /** `from`: where `output_ptr` has the forces of `count` joints. Breaks what had to hold too much. */
  finish(from: number, count: number): void {
    if (count === 0) return;
    const { j, native, world } = this;
    const { floats, words } = native;
    let broken: number[] | null = null;
    for (let k = 0; k < count; k++) {
      const slot = words[from + 3 * k]!;
      const at = world.indexOf(world.entityAtSlot(slot as SlotIndex), Joint2D);
      const force = floats[from + 3 * k + 1]!;
      const torque = floats[from + 3 * k + 2]!;
      j.force[at] = force;
      j.torque[at] = torque;
      const { breakForce, breakTorque } = j;
      if (
        (breakForce[at]! > 0 && force > breakForce[at]!) ||
        (breakTorque[at]! > 0 && torque > breakTorque[at]!)
      ) {
        (broken ??= []).push(slot);
      }
    }
    if (broken === null) return;
    for (const slot of broken.sort((p, q) => p - q)) {
      this.break(world.entityAtSlot(slot as SlotIndex));
    }
  }

  private break(joint: EntityId): void {
    const { j, place, world } = this;
    const at = world.indexOf(joint, Joint2D);
    const a = world.getTarget(joint, JointA);
    this.colliders.frames.of(a, place);
    const c = detCos(place.rotation);
    const s = detSin(place.rotation);
    const ev = world.events.alloc(JointBreak2D);
    ev.joint = joint;
    ev.a = a;
    ev.b = world.getTarget(joint, JointB);
    ev.force = j.force[at]!;
    ev.torque = j.torque[at]!;
    ev.x = place.x + c * j.anchorAX[at]! - s * j.anchorAY[at]!;
    ev.y = place.y + s * j.anchorAX[at]! + c * j.anchorAY[at]!;
    world.destroyImmediate(joint);
  }
}

/** Position, cosine and sine of the frame at an anchor. */
function held(on: Readonly<Side>, x: number, y: number, angle: number): number[] {
  const turned = on.rotation + angle;
  const c = detCos(on.rotation);
  const s = detSin(on.rotation);
  return [on.x + c * x - s * y, on.y + s * x + c * y, detCos(turned), detSin(turned)];
}

const pairKey = (a: number, b: number): number => (a < b ? a * 0x10000 + b : b * 0x10000 + a);
