import { entitySlot, isNullEntity, type EntityId, type World } from "@takten/ecs";
import { angleDelta, detCos, detSin } from "@takten/math";
import {
  BodyType,
  Collider2D,
  Frames,
  JointKind,
  RigidBody2D,
  Velocity2D,
  addJoint,
  box,
  frame,
  type ColliderInit,
} from "@takten/physics2d";
import { ChildOf, Transform2D } from "@takten/transform";

import { PhysicalBone2D, PhysicalBoneMotion2D } from "./physicalBone";
import { Bone2D } from "./skeleton";

export interface PhysicalBoneOptions extends Pick<
  ColliderInit,
  "density" | "friction" | "restitution" | "layer" | "mask"
> {
  /** Half the thickness of the bone, in world units. */
  readonly radius: number;
  /** `PhysicalBone2D.follow`. */
  readonly follow?: number;
}

/**
 * Gives a bone a body as long as the bone, and joins it to the physical bone above it, if there is one, with the limits
 * of its `Bone2D`. Call it from the top of the skeleton down. Needs the physics plugin.
 */
export function addPhysicalBone(
  world: World,
  bone: EntityId,
  { radius, follow = 0, ...collider }: PhysicalBoneOptions,
): void {
  world.add(bone, PhysicalBone2D, { radius, follow });
  buildBody(world, bone, collider);
}

/** A `Collider2D` the bone already has keeps all but its shape. */
function buildBody(world: World, bone: EntityId, collider: ColliderInit = {}): void {
  const { length, restRotation, minAngle, maxAngle } = world.get(bone, Bone2D);
  if (!(length > 0)) throw new Error(`[animation] bone ${bone} needs a length to be physical`);
  const { radius, active } = world.get(bone, PhysicalBone2D);
  const at = frame();
  new Frames(world).of(bone, at);
  // Shapes ignore the scale of their entity.
  const half = (length * at.scaleX) / 2;
  const shape = { ...box(Math.abs(half), radius), offsetX: half };
  if (world.has(bone, Collider2D)) world.set(bone, Collider2D, shape);
  else world.add(bone, Collider2D, { ...collider, ...shape });
  world.add(bone, RigidBody2D, { type: active ? BodyType.Dynamic : BodyType.Kinematic });
  world.add(bone, Velocity2D);
  world.add(bone, PhysicalBoneMotion2D);

  let above = world.getTarget(bone, ChildOf);
  while (!isNullEntity(above) && !world.has(above, PhysicalBone2D)) {
    above = world.getTarget(above, ChildOf);
  }
  if (isNullEntity(above)) return;
  const parent = frame();
  new Frames(world).of(above, parent);
  // Joints measure from the pose they are made in, and the other way round in a mirrored skeleton.
  const mirrored = parent.scaleX * parent.scaleY < 0;
  const turned = at.rotation - parent.rotation;
  const now = angleDelta(restRotation, mirrored ? -turned : turned);
  const [lower, upper] = [minAngle - now, maxAngle - now];
  addJoint(world, above, bone, {
    kind: JointKind.Revolute,
    x: at.x,
    y: at.y,
    limited: maxAngle - minAngle < 2 * Math.PI,
    lower: mirrored ? -upper : lower,
    upper: mirrored ? -lower : upper,
  });
}

function eachPhysical(world: World, root: EntityId, visit: (bone: EntityId) => void): void {
  if (world.has(root, PhysicalBone2D)) visit(root);
  world.eachSource(root, ChildOf, (child) => eachPhysical(world, child, visit));
}

/**
 * Lets physics move `root` and every physical bone below it, or gives them back to the animation. They fall with the
 * speed the animation gave them. To get up again, play a clip with `capture`.
 */
export function setPhysicalBones(world: World, root: EntityId, active: boolean): void {
  eachPhysical(world, root, (bone) => {
    if (world.getField(bone, PhysicalBone2D, "active") === active) return;
    world.setField(bone, PhysicalBone2D, "active", active);
    world.setField(bone, RigidBody2D, "type", active ? BodyType.Dynamic : BodyType.Kinematic);
    const { vx, vy, angular } = world.get(bone, PhysicalBoneMotion2D);
    world.setField(bone, PhysicalBoneMotion2D, "tracked", false);
    world.set(bone, Velocity2D, active ? { vx, vy, angular } : { vx: 0, vy: 0, angular: 0 });
  });
}

const depthOf = (world: World, e: EntityId): number => {
  let depth = 0;
  for (let up = world.getTarget(e, ChildOf); !isNullEntity(up); up = world.getTarget(up, ChildOf)) {
    depth++;
  }
  return depth;
};

/** Parents before children. */
function byDepth(world: World, bones: { bone: EntityId; depth: number }[]): void {
  for (const b of bones) b.depth = depthOf(world, b.bone);
  bones.sort((x, y) => x.depth - y.depth || entitySlot(x.bone) - entitySlot(y.bone));
}

/**
 * Before physics: turns each falling bone with a `follow` towards the angle the animation gives it relative to its
 * parent, on top of how fast the parent turns.
 */
export function createBoneDrive(world: World): (dt: number) => void {
  const q = world.query(PhysicalBone2D);
  const [b] = q.cursors;
  const frames = new Frames(world);
  const parent = frame();
  const driven: { bone: EntityId; depth: number }[] = [];
  return (dt) => {
    driven.length = 0;
    for (let i = 0, n = q.count(); i < n; i++) {
      const bone = q.seek(i);
      if (b.active && b.follow > 0 && world.has(bone, PhysicalBoneMotion2D)) {
        driven.push({ bone, depth: 0 });
      }
    }
    byDepth(world, driven);
    for (const { bone } of driven) {
      const follow = world.getField(bone, PhysicalBone2D, "follow");
      const pose = world.getField(bone, PhysicalBoneMotion2D, "pose");
      const turn = angleDelta(world.getField(bone, Transform2D, "rotation"), pose);
      const above = world.getTarget(bone, ChildOf);
      let base = 0;
      let sign = 1;
      if (!isNullEntity(above)) {
        frames.of(above, parent);
        if (parent.scaleX * parent.scaleY < 0) sign = -1;
        if (world.has(above, Velocity2D)) base = world.getField(above, Velocity2D, "angular");
      }
      world.setField(bone, Velocity2D, "angular", base + (sign * turn * follow) / dt);
    }
  };
}

/**
 * Builds the bodies of physical bones that have none yet, and remembers how fast the animation moves the bones that
 * physics does not move.
 */
export function createBoneTracking(world: World): (dt: number) => void {
  const q = world.query(PhysicalBone2D);
  const m = world.query(PhysicalBoneMotion2D);
  const [motion] = m.cursors;
  const frames = new Frames(world);
  const at = frame();
  const unbuilt: { bone: EntityId; depth: number }[] = [];
  return (dt) => {
    unbuilt.length = 0;
    for (let i = 0, n = q.count(); i < n; i++) {
      const bone = q.seek(i);
      if (!world.has(bone, PhysicalBoneMotion2D)) unbuilt.push({ bone, depth: 0 });
    }
    // Joints go to the physical bone above, which has to be built first.
    byDepth(world, unbuilt);
    for (const { bone } of unbuilt) buildBody(world, bone);
    for (let i = 0, n = m.count(); i < n; i++) {
      const bone = m.seek(i);
      if (world.getField(bone, PhysicalBone2D, "active")) continue;
      frames.of(bone, at);
      const offset = world.getField(bone, Collider2D, "offsetX");
      const x = at.x + detCos(at.rotation) * offset;
      const y = at.y + detSin(at.rotation) * offset;
      motion.vx = motion.tracked ? (x - motion.x) / dt : 0;
      motion.vy = motion.tracked ? (y - motion.y) / dt : 0;
      motion.angular = motion.tracked ? angleDelta(motion.rotation, at.rotation) / dt : 0;
      motion.x = x;
      motion.y = y;
      motion.rotation = at.rotation;
      motion.tracked = true;
    }
  };
}
