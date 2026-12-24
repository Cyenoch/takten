import {
  bool,
  defineComponent,
  defineRelation,
  f32,
  f64,
  fixedArray,
  isNullEntity,
  u8,
  With,
  type ComponentInit,
  type EntityId,
  type SlotIndex,
  type World,
} from "@takten/ecs";
import { DET_TRIG_MAX, detCos, detSin } from "@takten/math";
import { Transform2D } from "@takten/transform";

import { Frames, bodyOf, frame } from "./hierarchy";

export const JointKind = {
  /** Keeps the two anchors `length` apart, or between `lower` and `upper` (a rope). */
  Distance: 0,
  /** Holds the anchors together; the bodies turn freely about them. */
  Revolute: 1,
  /** `b` slides along an axis of `a` without turning. */
  Prismatic: 2,
  /** Holds position and angle. */
  Weld: 3,
  /** `b` slides along an axis of `a` and turns freely: a pin in a slot, or a wheel with suspension. */
  Groove: 4,
} as const;

/**
 * Connects two bodies. Lives on an entity of its own, related to them by `JointA` and `JointB`; build it with `addJoint`.
 * Destroying a body destroys its joints, destroying the joint entity separates the bodies.
 *
 * Anchors belong on or near the bodies. A row of joints whose anchors are many times farther from the bodies than the
 * bodies are wide can gain speed on its own; so can bodies that slid that far apart without limits. Box2D throws when the
 * speed gets out of all bounds.
 */
export const Joint2D = defineComponent(
  "Joint2D",
  {
    kind: u8(JointKind.Revolute),
    /** Where it holds each entity, relative to it; world coordinates on a side without an entity. */
    anchorAX: f64(0),
    anchorAY: f64(0),
    anchorBX: f64(0),
    anchorBY: f64(0),
    /** Prismatic and groove: direction of the axis relative to `a`, in radians. */
    axis: f64(0),
    /** Rotation of `b` relative to `a` that counts as 0. */
    restAngle: f64(0),
    /** Distance: what the spring or the rod keeps. */
    length: f64(0),
    /**
     * Above 0 a spring with this many oscillations per second: of a distance joint around `length`, of a revolute one
     * around angle 0, of a prismatic or groove one around position 0, of a weld in both position and angle. A body that
     * turns about an anchor far from its centre of mass swings slower.
     */
    hertz: f64(0),
    /** Of that spring. 0 swings forever, 1 comes to rest without overshooting. */
    damping: f64(1),
    /** Keeps the length (distance), angle (revolute) or position on the axis (prismatic, groove) in this range. */
    limited: bool(false),
    lower: f64(0),
    upper: f64(0),
    /** Radians per second (revolute, groove) or units per second along the axis (prismatic). */
    motorSpeed: f64(0),
    /** Strongest torque (revolute, groove) or force (prismatic) of the motor; 0: no motor. */
    motorMax: f64(0),
    /** Whether the two bodies collide with each other. */
    collide: bool(false),
    /** The joint breaks, with a `JointBreak2D`, when it has to hold more than this; 0: never. */
    breakForce: f64(0),
    breakTorque: f64(0),

    // Written by physics: the strongest force and torque during the last step, then what the backend remembers.
    force: f64(0),
    torque: f64(0),
    state: fixedArray(f32(0), 8),
  },
  { storage: "sparse", capacity: 512 },
);

export const JointA = defineRelation("JointA", { onDeleteTarget: "cascade" });
/** Missing: the joint holds `a` at a fixed place in the world. */
export const JointB = defineRelation("JointB", { onDeleteTarget: "cascade" });

type JointInit = ComponentInit<(typeof Joint2D)["schema"]>;

export interface JointOptions extends Omit<
  JointInit,
  | "anchorAX"
  | "anchorAY"
  | "anchorBX"
  | "anchorBY"
  | "axis"
  | "restAngle"
  | "force"
  | "torque"
  | "state"
> {
  readonly kind: number;
  /** World position that the joint holds on to. */
  readonly x: number;
  readonly y: number;
  /** Distance: world position of the other end, on `b`. */
  readonly endX?: number;
  readonly endY?: number;
  /** Prismatic and groove: world direction of the axis in radians. Default 0, to the right. */
  readonly axis?: number;
}

/**
 * Connects `a` and `b` as they are placed now; `b` null holds `a` in the world. Either can be a body, one of its
 * children, or an entity that is no body and never gives way. `length` defaults to the distance of the two ends.
 */
export function addJoint(
  world: World,
  a: EntityId,
  b: EntityId | null,
  { x, y, endX = x, endY = y, axis = 0, ...options }: JointOptions,
): EntityId {
  const frames = new Frames(world);
  const fa = frame();
  const fb = frame();
  frames.of(a, fa);
  if (b !== null) frames.of(b, fb);
  const local = (f: Readonly<typeof fa>, px: number, py: number) => {
    const c = detCos(f.rotation);
    const s = detSin(f.rotation);
    return { x: c * (px - f.x) + s * (py - f.y), y: c * (py - f.y) - s * (px - f.x) };
  };
  const onA = local(fa, x, y);
  const onB = local(fb, endX, endY);
  const joint = world.spawn();
  world.add(joint, Joint2D, {
    length: Math.sqrt((endX - x) * (endX - x) + (endY - y) * (endY - y)),
    ...options,
    anchorAX: onA.x,
    anchorAY: onA.y,
    anchorBX: onB.x,
    anchorBY: onB.y,
    axis: axis - fa.rotation,
    restAngle: fb.rotation - fa.rotation,
  });
  world.relate(joint, JointA, a);
  if (b !== null) world.relate(joint, JointB, b);
  return joint;
}

/** Radians, of `axis` and `restAngle`: backends add them to each other and to rotations. */
const MAX_ANGLE = DET_TRIG_MAX / 4;

function jointBody(world: World, joint: EntityId, entity: EntityId): EntityId {
  if (!world.has(entity, Transform2D)) {
    throw new Error(`[physics2d] joint ${joint}: entity ${entity} has no Transform2D`);
  }
  return bodyOf(world, entity);
}

/** Returns what refuses values that no backend can use, before one takes a step with them. @internal */
export function jointChecker(world: World): () => void {
  const query = world.query(With(Joint2D));
  const j = world.readColumns(Joint2D);
  return () => {
    for (const slot of query.slots()) {
      const joint = world.entityAtSlot(slot as SlotIndex);
      const a = world.getTarget(joint, JointA);
      const b = world.getTarget(joint, JointB);
      if (isNullEntity(a)) {
        throw new Error(
          `[physics2d] joint ${joint} has no JointA relation; build it with addJoint`,
        );
      }
      const owner = jointBody(world, joint, a);
      if (!isNullEntity(b) && owner === jointBody(world, joint, b)) {
        throw new Error(`[physics2d] joint ${joint} connects a body with itself`);
      }
      const at = world.indexOf(joint, Joint2D);
      const fail = (what: string) => {
        throw new Error(`[physics2d] joint ${joint}: ${what}`);
      };
      const [kind, hertz, damping] = [j.kind[at]!, j.hertz[at]!, j.damping[at]!];
      const [lower, upper] = [j.lower[at]!, j.upper[at]!];
      const [axis, restAngle] = [j.axis[at]!, j.restAngle[at]!];
      if (kind > JointKind.Groove) fail(`unknown kind ${kind}`);
      if (j.limited[at] === 1 && !(lower <= upper)) fail(`lower ${lower} > upper ${upper}`);
      if (!(hertz >= 0 && damping >= 0)) {
        fail(`hertz and damping cannot be negative, got ${hertz} and ${damping}`);
      }
      if (!(Math.abs(axis) <= MAX_ANGLE && Math.abs(restAngle) <= MAX_ANGLE)) {
        fail(`axis or restAngle is out of range, got ${axis} and ${restAngle}`);
      }
    }
  };
}
