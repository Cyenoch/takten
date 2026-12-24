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
  RigidBody2D,
  bodyOf,
  frame,
} from "@takten/physics2d";
import type { Colliders } from "@takten/physics2d/queries";

import type { Bodies } from "./bodies";
import { IMPULSES, JointConstraint } from "./jointConstraint";
import { softness } from "./softness";
import { CONTACT_STIFFNESS } from "./solver";

/** Joints are as stiff as contacts between moving bodies. Twice that makes a long taut bridge shake itself apart. */
const JOINT_DAMPING = 5;
const STATE = Joint2D.schema.state.length;

/** Everything about a joint that can disturb a sleeping body: its numbers, then kind, flags and both entities. */
const printFloats = new Float64Array(26);
const printWords = new Uint32Array(printFloats.buffer);

/** One side of a joint. */
interface Side {
  entity: EntityId;
  /** Slot of the body it belongs to, or of the entity itself; 0 for the world. */
  owner: number;
}

/** The joints of one step. `gather` first, so that the bodies can be put into islands. */
export class Joints {
  private readonly world: World;
  private readonly colliders: Colliders;
  private readonly query;
  private readonly j;
  private readonly body;
  private readonly place = frame();
  private readonly other = frame();

  /** Including the ones between sleeping bodies. */
  count = 0;
  private readonly entities: EntityId[] = [];
  readonly a: Side[] = [];
  readonly b: Side[] = [];
  private readonly constraints: JointConstraint[] = [];
  /** Indices of the joints that the solver works on. */
  private readonly active: number[] = [];
  private readonly unloaded: number[] = [];
  /** Pairs of owners that ignore each other, and the slots that occur in them. */
  private readonly apart = new Set<number>();
  private readonly hasApart: Uint8Array;
  /** Per body slot, after `sumPrints`: the prints of its joints added up. */
  readonly sums: Uint32Array;

  constructor(world: World, colliders: Colliders) {
    this.world = world;
    this.colliders = colliders;
    this.query = world.query(With(Joint2D));
    this.j = world.columns(Joint2D);
    this.body = world.readColumns(RigidBody2D);
    this.hasApart = new Uint8Array(world.maxEntities + 1);
    this.sums = new Uint32Array(world.maxEntities + 1);
  }

  gather(): void {
    const { a, apart, b, entities, hasApart, j, world } = this;
    const slots = this.query.slots();
    if (apart.size > 0) hasApart.fill(0);
    apart.clear();
    this.count = slots.length;
    for (let k = 0; k < slots.length; k++) {
      const joint = world.entityAtSlot(slots[k] as SlotIndex);
      entities[k] = joint;
      const sideA = (a[k] ??= { entity: NULL_ENTITY, owner: 0 });
      const sideB = (b[k] ??= { entity: NULL_ENTITY, owner: 0 });
      this.findSide(world.getTarget(joint, JointA), sideA);
      this.findSide(world.getTarget(joint, JointB), sideB);
      if (sideB.owner === 0 || j.collide[world.indexOf(joint, Joint2D)] === 1) continue;
      apart.add(pairKey(sideA.owner, sideB.owner));
      hasApart[sideA.owner] = 1;
      hasApart[sideB.owner] = 1;
    }
  }

  private findSide(entity: EntityId, out: Side): void {
    out.entity = entity;
    out.owner = isNullEntity(entity) ? 0 : entitySlot(bodyOf(this.world, entity));
  }

  /** Whether a joint keeps these two owners from colliding. */
  ignores(a: number, b: number): boolean {
    return this.hasApart[a] === 1 && this.hasApart[b] === 1 && this.apart.has(pairKey(a, b));
  }

  /** Whether a motor runs, or the joint broke in this step. */
  keepsAwake(k: number): boolean {
    const at = this.world.indexOf(this.entities[k]!, Joint2D);
    return at < 0 || (this.j.motorMax[at]! > 0 && this.j.motorSpeed[at] !== 0);
  }

  /** Fills `sums` for the sleeping bodies; it changes when one of their joints does, also when one comes or goes. */
  sumPrints(): void {
    this.sums.fill(0);
    for (let k = 0; k < this.count; k++) {
      const a = this.a[k]!;
      const b = this.b[k]!;
      const sleepsA = this.isAsleep(a.owner);
      const sleepsB = this.isAsleep(b.owner);
      if (!sleepsA && !sleepsB) continue;
      const print = this.print(k);
      if (sleepsA) this.sums[a.owner] = this.sums[a.owner]! + print;
      if (sleepsB) this.sums[b.owner] = this.sums[b.owner]! + print;
    }
  }

  private isAsleep(owner: number): boolean {
    return this.isDynamic(owner) && this.body.sleeping[owner] === 1;
  }

  private isDynamic(owner: number): boolean {
    return (
      owner !== 0 &&
      this.world.has(this.world.entityAtSlot(owner as SlotIndex), RigidBody2D) &&
      this.body.type[owner] === BodyType.Dynamic
    );
  }

  private print(k: number): number {
    const { j } = this;
    const at = this.world.indexOf(this.entities[k]!, Joint2D);
    const f = printFloats;
    f[0] = j.anchorAX[at]!;
    f[1] = j.anchorAY[at]!;
    f[2] = j.anchorBX[at]!;
    f[3] = j.anchorBY[at]!;
    f[4] = j.axis[at]!;
    f[5] = j.restAngle[at]!;
    f[6] = j.length[at]!;
    f[7] = j.hertz[at]!;
    f[8] = j.damping[at]!;
    f[9] = j.lower[at]!;
    f[10] = j.upper[at]!;
    f[11] = j.motorSpeed[at]!;
    f[12] = j.motorMax[at]!;
    f[13] = j.breakForce[at]!;
    f[14] = j.breakTorque[at]!;
    f[15] = j.kind[at]!;
    f[16] = j.limited[at]!;
    f[17] = j.collide[at]!;
    f[18] = this.a[k]!.entity;
    f[19] = this.b[k]!.entity;
    this.printPlace(this.a[k]!, 20);
    this.printPlace(this.b[k]!, 23);
    return xxHash32Words(printWords);
  }

  /** Where the side is, unless it is a dynamic body: that one sleeps as well. */
  private printPlace(side: Side, at: number): void {
    const { place } = this;
    const fixed = side.owner !== 0 && !this.isDynamic(side.owner);
    if (fixed) this.colliders.frames.of(side.entity, place);
    printFloats[at] = fixed ? place.x : 0;
    printFloats[at + 1] = fixed ? place.y : 0;
    printFloats[at + 2] = fixed ? place.rotation : 0;
  }

  /** Sets up the joints that hold an awake body. */
  begin(bodies: Bodies, h: number): void {
    const { active, constraints, j, other, place } = this;
    const stiff = softness(CONTACT_STIFFNESS / h, JOINT_DAMPING, h);
    active.length = 0;
    this.unloaded.length = 0;
    for (let k = 0; k < this.count; k++) {
      const a = bodies.ofSlot[this.a[k]!.owner]!;
      const b = bodies.ofSlot[this.b[k]!.owner]!;
      if (bodies.dynamic[a]! + bodies.dynamic[b]! === 0) {
        // A sleeping dynamic body still carries its load and needs its warm-start impulses.
        if (!this.isDynamic(this.a[k]!.owner) && !this.isDynamic(this.b[k]!.owner)) {
          this.unloaded.push(this.world.indexOf(this.entities[k]!, Joint2D));
        }
        continue;
      }
      active.push(k);
      const at = this.world.indexOf(this.entities[k]!, Joint2D);
      const kind = j.kind[at]!;
      this.placeOf(this.a[k]!.entity, place);
      this.placeOf(this.b[k]!.entity, other);
      const ca = detCos(place.rotation);
      const sa = detSin(place.rotation);
      const cb = detCos(other.rotation);
      const sb = detSin(other.rotation);
      const constraint = (constraints[k] ??= new JointConstraint());
      for (let i = 0; i < IMPULSES; i++) constraint.impulse[i] = j.state[at * STATE + i]!;
      constraint.begin(
        bodies,
        {
          kind,
          a,
          b,
          ax: place.x + ca * j.anchorAX[at]! - sa * j.anchorAY[at]!,
          ay: place.y + sa * j.anchorAX[at]! + ca * j.anchorAY[at]!,
          bx: other.x + cb * j.anchorBX[at]! - sb * j.anchorBY[at]!,
          by: other.y + sb * j.anchorBX[at]! + cb * j.anchorBY[at]!,
          axisX: detCos(place.rotation + j.axis[at]!),
          axisY: detSin(place.rotation + j.axis[at]!),
          angle: other.rotation - place.rotation - j.restAngle[at]!,
          length: j.length[at]!,
          limited: j.limited[at] === 1,
          lower: j.lower[at]!,
          upper: j.upper[at]!,
          motorSpeed: j.motorSpeed[at]!,
          motorImpulse: j.motorMax[at]! * h,
          spring: j.hertz[at]! > 0 ? softness(j.hertz[at]!, j.damping[at]!, h) : null,
        },
        h,
        stiff,
      );
    }
  }

  private placeOf(entity: EntityId, out: ReturnType<typeof frame>): void {
    if (!isNullEntity(entity)) {
      this.colliders.frames.of(entity, out);
      return;
    }
    out.x = 0;
    out.y = 0;
    out.rotation = 0;
  }

  warmStart(bodies: Bodies): void {
    for (const k of this.active) this.constraints[k]!.warmStart(bodies);
  }

  solve(bodies: Bodies, push: boolean): void {
    for (const k of this.active) this.constraints[k]!.solve(bodies, push);
  }

  /** Remembers the impulses and breaks what had to hold too much. The bodies are in their new places. */
  finish(): void {
    const { active, constraints, j, world } = this;
    if (this.unloaded.length || active.length) world.markMutated();
    for (const at of this.unloaded) {
      j.force[at] = j.torque[at] = 0;
      j.state.fill(0, at * STATE, (at + 1) * STATE);
    }
    const broken: number[] = [];
    for (const k of active) {
      const constraint = constraints[k]!;
      const at = world.indexOf(this.entities[k]!, Joint2D);
      for (let i = 0; i < IMPULSES; i++) j.state[at * STATE + i] = constraint.impulse[i]!;
      const { peakForce, peakTorque } = constraint;
      j.force[at] = peakForce;
      j.torque[at] = peakTorque;
      const { breakForce, breakTorque } = j;
      if (
        (breakForce[at]! > 0 && peakForce > breakForce[at]!) ||
        (breakTorque[at]! > 0 && peakTorque > breakTorque[at]!)
      ) {
        broken.push(k);
      }
    }
    for (const k of broken) this.break(k);
  }

  private break(k: number): void {
    const { j, place, world } = this;
    const joint = this.entities[k]!;
    const at = world.indexOf(joint, Joint2D);
    const a = this.a[k]!.entity;
    this.colliders.frames.of(a, place);
    const c = detCos(place.rotation);
    const s = detSin(place.rotation);
    const ev = world.events.alloc(JointBreak2D);
    ev.joint = joint;
    ev.a = a;
    ev.b = this.b[k]!.entity;
    ev.force = j.force[at]!;
    ev.torque = j.torque[at]!;
    ev.x = place.x + c * j.anchorAX[at]! - s * j.anchorAY[at]!;
    ev.y = place.y + s * j.anchorAX[at]! + c * j.anchorAY[at]!;
    world.destroyImmediate(joint);
  }
}

const pairKey = (a: number, b: number): number => (a < b ? a * 0x10000 + b : b * 0x10000 + a);
