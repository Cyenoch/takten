import {
  NULL_ENTITY,
  Read,
  entitySlot,
  isNullEntity,
  type ComponentSnapshot,
  type EntityId,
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
  RigidBody2D,
  bodyOf,
  frame,
  type Frames,
} from "@takten/physics2d";

import { Axes, eachJointLoad, genericJoint, type JointLoad } from "./jointRecords";
import type { Simulated } from "./simulated";
import { Has, POSE, type Slots } from "./slots";

type Joint = ComponentSnapshot<(typeof Joint2D)["schema"]>;

/** Rapier knows an angle only within half a turn. Beyond this, limits are told relative to a quarter turn near the angle. */
const FAR = 3;
const QUARTER = Math.PI / 2;
/** So strong that a motor without a limit of its own does what it is told in one step. */
const STRONG = 1e6;
const NO_LIMIT = 1e9;

interface End {
  readonly entity: EntityId;
  /** Slot of the body, or of an entity that is none; 0: the world. */
  readonly slot: number;
  x: number;
  y: number;
  angle: number;
}

const LOCKED: Readonly<Record<number, number>> = {
  [JointKind.Distance]: 0,
  [JointKind.Revolute]: Axes.X | Axes.Y,
  [JointKind.Prismatic]: Axes.Y | Axes.Angle,
  [JointKind.Weld]: Axes.X | Axes.Y | Axes.Angle,
  [JointKind.Groove]: Axes.Y,
};

const floats = new Float64Array(20);
const words = new Uint32Array(floats.buffer);

/** Keeps the joints of the simulated world as the components say, and tells what they hold. */
export class Joints {
  private readonly query;
  private readonly slots: Slots;
  private readonly loads = new Map<number, JointLoad>();
  private readonly place = frame();
  private readonly end = { a: end(), b: end() };

  constructor(
    private readonly world: World,
    private readonly simulated: Simulated,
    private readonly frames: Frames,
  ) {
    this.slots = simulated.slots;
    this.query = world.query(Read(Joint2D));
  }

  /** Slots of entities that are no moving bodies but hold a joint. */
  holders(): Set<number> {
    const { world } = this;
    const found = new Set<number>();
    this.query.each((joint) => {
      for (const relation of [JointA, JointB]) {
        const entity = world.getTarget(joint, relation);
        if (isNullEntity(entity)) continue;
        const body = bodyOf(world, entity);
        if (!isMoving(world, body)) found.add(entitySlot(body));
      }
    });
    return found;
  }

  removeGone(): void {
    const { slots, world } = this;
    for (let slot = 1; slot < slots.count; slot++) {
      if ((slots.has[slot]! & Has.Joint) === 0) continue;
      const entity = slots.jointEntity[slot]! as EntityId;
      if (!world.isAlive(entity) || !world.has(entity, Joint2D)) this.remove(slot);
    }
  }

  /** Also for the joints of a body that is made anew. */
  remove(slot: number): void {
    const { simulated, slots } = this;
    for (const body of [slots.jointA[slot]!, slots.jointB[slot]!]) simulated.wake(body);
    simulated.engine.joints.remove(slots.joint[slot]!, true);
    if (slots.has[slot]! & Has.Motor) simulated.engine.joints.remove(slots.motor[slot]!, true);
    slots.has[slot]! &= ~(Has.Joint | Has.Motor);
    slots.joint[slot] = slots.motor[slot] = 0;
    slots.jointEntity[slot] = slots.jointPrint[slot] = slots.jointShape[slot] = 0;
    slots.jointA[slot] = slots.jointB[slot] = 0;
  }

  update(): void {
    const { slots, world } = this;
    this.query.each((entity) => {
      const slot = entitySlot(entity);
      const joint = world.get(entity, Joint2D);
      const a = this.endOf(
        this.end.a,
        world.getTarget(entity, JointA),
        joint.anchorAX,
        joint.anchorAY,
      );
      const b = this.endOf(
        this.end.b,
        world.getTarget(entity, JointB),
        joint.anchorBX,
        joint.anchorBY,
      );
      const shape = shapePrint(joint, slots.body[a.slot]!, slots.body[b.slot]!);
      const turned = this.turnedBy(joint, a, b);
      const print = settingsPrint(joint, a, b, turned);
      const known = (slots.has[slot]! & Has.Joint) !== 0;
      if (known && slots.jointShape[slot] === shape && slots.jointPrint[slot] === print) return;
      if (known && slots.jointShape[slot] !== shape) this.remove(slot);
      if ((slots.has[slot]! & Has.Joint) === 0) this.add(slot, entity, joint, a, b, shape);
      slots.jointPrint[slot] = print;
      this.configure(slot, joint, a, b, turned);
      for (const { slot: body } of [a, b]) this.simulated.wake(body);
    });
  }

  /** The quarter turns that are left out of the angle of a joint. */
  private turnedBy(joint: Joint, a: End, b: End): number {
    const isFar = joint.lower < -FAR || joint.upper > FAR;
    if (joint.kind !== JointKind.Revolute || !joint.limited || !isFar) return 0;
    const rotation = ({ angle, slot }: End) => angle + this.slots.pose[POSE * slot + 2]!;
    return Math.round((rotation(b) - rotation(a) - joint.restAngle) / QUARTER) * QUARTER;
  }

  private endOf(out: End, entity: EntityId, x: number, y: number): End {
    const { frames, place, world } = this;
    const at = out as { entity: EntityId; slot: number };
    at.entity = entity;
    if (isNullEntity(entity)) {
      at.slot = 0;
      [out.x, out.y, out.angle] = [x, y, 0];
      return out;
    }
    const body = bodyOf(world, entity);
    at.slot = entitySlot(body);
    // Relative to the body, whose own place does not matter: rounding would make it another joint in every step.
    if (isMoving(world, body)) localPlace(frames, entity, body, place);
    else frames.of(entity, place);
    const c = detCos(place.rotation);
    const s = detSin(place.rotation);
    out.x = place.x + c * x - s * y;
    out.y = place.y + s * x + c * y;
    out.angle = place.rotation;
    return out;
  }

  private add(slot: number, entity: EntityId, joint: Joint, a: End, b: End, shape: number): void {
    const { rapier, engine } = this.simulated;
    const { slots } = this;
    const make = (data: ReturnType<typeof genericJoint>) => {
      const handle = engine.joints.createJoint(
        data,
        slots.body[a.slot]!,
        slots.body[b.slot]!,
        true,
      );
      data.free();
      engine.joints.jointSetContactsEnabled(handle, joint.collide);
      return handle;
    };
    const { RawGenericJoint, RawVector } = rapier.raw;
    if (joint.kind === JointKind.Distance) {
      const zero = RawVector.zero();
      const { length, hertz } = joint;
      slots.joint[slot] = make(
        hertz > 0
          ? RawGenericJoint.spring(length, 0, 0, zero, zero)
          : RawGenericJoint.rope(length, zero, zero),
      );
      zero.free();
    } else {
      const isSoft = joint.kind === JointKind.Weld && joint.hertz > 0;
      slots.joint[slot] = make(genericJoint(rapier, isSoft ? 0 : LOCKED[joint.kind]!));
    }
    slots.has[slot]! |= Has.Joint;
    if (needsMotor(joint)) {
      slots.motor[slot] = make(genericJoint(rapier, 0));
      slots.has[slot]! |= Has.Motor;
    }
    slots.jointEntity[slot] = entity;
    slots.jointShape[slot] = shape;
    slots.jointA[slot] = a.slot;
    slots.jointB[slot] = b.slot;
  }

  private configure(slot: number, joint: Joint, a: End, b: End, turned: number): void {
    const { raw } = this.simulated.rapier;
    const { joints } = this.simulated.engine;
    const { slots } = this;
    const { kind } = joint;
    const handle = slots.joint[slot]!;
    // Both frames have the axis as x, and are parallel when the angle is 0.
    const axis = kind === JointKind.Prismatic || kind === JointKind.Groove ? joint.axis : 0;
    const handles = slots.has[slot]! & Has.Motor ? [handle, slots.motor[slot]!] : [handle];
    for (const each of handles) {
      for (const [at, angle, set] of [
        [a, a.angle + axis, joints.jointSetLocalFrame1],
        [b, b.angle + axis - joint.restAngle - turned, joints.jointSetLocalFrame2],
      ] as const) {
        const anchor = new raw.RawVector(at.x, at.y);
        const turn = raw.RawRotation.fromAngle(angle);
        set.call(joints, each, anchor, turn);
        anchor.free();
        turn.free();
      }
    }
    const { AngX, LinX, LinY } = raw.RawJointAxis;
    const main = kind === JointKind.Revolute ? AngX : LinX;
    if (kind === JointKind.Distance && joint.hertz === 0 && !joint.limited) {
      joints.jointSetLimits(handle, main, joint.length, joint.length);
    } else if (joint.limited && kind !== JointKind.Weld) {
      const [lower, upper] = [joint.lower - turned, joint.upper - turned];
      const isAngle = kind === JointKind.Revolute;
      // Half a turn is no limit for Rapier, which compares the sines of half the angles.
      const from = isAngle && lower < -FAR ? -Math.PI : lower;
      joints.jointSetLimits(handle, main, from, isAngle && upper > FAR ? Math.PI : upper);
    }
    if (joint.hertz > 0) {
      const speed = 2 * Math.PI * joint.hertz;
      const springs = kind === JointKind.Weld ? [LinX, LinY, AngX] : [main];
      for (const each of springs) {
        joints.jointConfigureMotorModel(handle, each, raw.RawMotorModel.AccelerationBased);
        const target = kind === JointKind.Distance ? joint.length : -turned;
        joints.jointConfigureMotorPosition(
          handle,
          each,
          target,
          speed * speed,
          2 * joint.damping * speed,
        );
        joints.jointSetMotorMaxForce(handle, each, NO_LIMIT * NO_LIMIT);
      }
    }
    if (!hasMotor(joint)) return;
    const motor = slots.has[slot]! & Has.Motor ? slots.motor[slot]! : handle;
    const driven = kind === JointKind.Prismatic ? LinX : AngX;
    joints.jointConfigureMotorModel(motor, driven, raw.RawMotorModel.AccelerationBased);
    joints.jointConfigureMotorVelocity(motor, driven, joint.motorSpeed, STRONG);
    joints.jointSetMotorMaxForce(motor, driven, joint.motorMax);
  }

  /** Whether a joint drives its bodies, so that they cannot rest. */
  drives(slot: number): boolean {
    const joint = this.slots.jointEntity[slot]! as EntityId;
    const { motorMax, motorSpeed } = this.world.get(joint, Joint2D);
    return motorMax > 0 && motorSpeed !== 0;
  }

  /** Whether a joint can break. */
  canBreak(): boolean {
    let can = false;
    this.query.each((entity) => {
      const { breakForce, breakTorque } = this.world.get(entity, Joint2D);
      can ||= breakForce > 0 || breakTorque > 0;
    });
    return can;
  }

  /** At the start of a step. */
  begin(): void {
    this.loads.clear();
  }

  /** Remembers what the joints held in the last substep, if it is more than before. */
  measure(): void {
    const { loads, simulated } = this;
    const count = simulated.engine.joints.len();
    if (count === 0) return;
    simulated.engine.saveJoints((bytes) =>
      eachJointLoad(bytes, count, (handle, { angular, linear }) => {
        const most = loads.get(handle);
        loads.set(handle, {
          linear: Math.max(linear, most?.linear ?? 0),
          angular: Math.max(angular, most?.angular ?? 0),
        });
      }),
    );
  }

  /** Writes what each joint held, and breaks what had to hold too much. `h` is the time of a substep. */
  finish(h: number): void {
    const { loads, slots, world } = this;
    if (loads.size === 0) return;
    const broken: EntityId[] = [];
    for (let slot = 1; slot < slots.count; slot++) {
      if ((slots.has[slot]! & Has.Joint) === 0) continue;
      const entity = slots.jointEntity[slot]! as EntityId;
      let [force, torque] = [0, 0];
      const handles =
        slots.has[slot]! & Has.Motor
          ? [slots.joint[slot]!, slots.motor[slot]!]
          : [slots.joint[slot]!];
      for (const handle of handles) {
        const load = loads.get(handle);
        if (!load)
          throw new Error(
            "[physics2d-rapier] this version of Rapier is unknown: a joint is not in its place",
          );
        force += load.linear / h;
        torque += load.angular / h;
      }
      const { breakForce, breakTorque } = world.get(entity, Joint2D);
      world.set(entity, Joint2D, { force, torque });
      if ((breakForce > 0 && force > breakForce) || (breakTorque > 0 && torque > breakTorque))
        broken.push(entity);
    }
    for (const entity of broken) this.break(entity);
  }

  private break(entity: EntityId): void {
    const { place, world } = this;
    const { anchorAX, anchorAY, force, torque } = world.get(entity, Joint2D);
    const a = world.getTarget(entity, JointA);
    const b = world.getTarget(entity, JointB);
    this.frames.of(a, place);
    const c = detCos(place.rotation);
    const s = detSin(place.rotation);
    const event = world.events.alloc(JointBreak2D);
    event.joint = entity;
    event.a = a;
    event.b = isNullEntity(b) ? NULL_ENTITY : b;
    event.force = force;
    event.torque = torque;
    event.x = place.x + c * anchorAX - s * anchorAY;
    event.y = place.y + s * anchorAX + c * anchorAY;
    world.destroyImmediate(entity);
  }
}

function end(): End {
  return { entity: NULL_ENTITY, slot: 0, x: 0, y: 0, angle: 0 };
}

export const isMoving = (world: World, body: EntityId): boolean =>
  world.has(body, RigidBody2D) && world.getField(body, RigidBody2D, "type") !== BodyType.Static;

/** The place of an entity relative to the body above it. Does not depend on where the body is. */
export function localPlace(
  frames: Frames,
  entity: EntityId,
  body: EntityId,
  out: ReturnType<typeof frame>,
): void {
  const way: number[] = [];
  for (let e = entity; e !== body; e = frames.parentOf(e)) way.push(entitySlot(e));
  if (way.length === 0) {
    Object.assign(out, frame());
    return;
  }
  frames.of(body, out);
  out.x = out.y = out.rotation = 0;
  for (const slot of way.reverse()) frames.enter(out, slot);
}

const hasMotor = ({ kind, motorMax }: Joint) =>
  motorMax > 0 &&
  (kind === JointKind.Revolute || kind === JointKind.Prismatic || kind === JointKind.Groove);

/** One axis of a joint can have a spring or a motor, not both. */
const needsMotor = (joint: Joint) =>
  hasMotor(joint) && joint.hertz > 0 && joint.kind !== JointKind.Groove;

function shapePrint(joint: Joint, bodyA: number, bodyB: number): number {
  floats.fill(0);
  floats[0] = joint.kind;
  floats[1] = joint.hertz > 0 ? 1 : 0;
  floats[2] = joint.limited ? 1 : 0;
  floats[3] = hasMotor(joint) ? 1 : 0;
  floats[4] = joint.collide ? 1 : 0;
  floats[5] = bodyA;
  floats[6] = bodyB;
  return xxHash32Words(words) || 1;
}

function settingsPrint(joint: Joint, a: End, b: End, turned: number): number {
  floats[0] = a.x;
  floats[1] = a.y;
  floats[2] = a.angle;
  floats[3] = b.x;
  floats[4] = b.y;
  floats[5] = b.angle;
  floats[6] = joint.axis;
  floats[7] = joint.restAngle;
  floats[8] = joint.length;
  floats[9] = joint.hertz;
  floats[10] = joint.damping;
  floats[11] = joint.lower;
  floats[12] = joint.upper;
  floats[13] = joint.motorSpeed;
  floats[14] = joint.motorMax;
  floats[15] = turned;
  floats[16] = floats[17] = floats[18] = floats[19] = 0;
  return xxHash32Words(words) || 1;
}
