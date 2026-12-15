import { defineComponent, f64, type EntityId, type World } from "@takten/ecs";
import { ChildOf, Transform2D, addTransform } from "@takten/transform";

import { AnimationPart, partId } from "./parts";

/**
 * A joint. It starts at its `Transform2D` and runs `length` along its own x axis; its children are `ChildOf` it.
 * The rest pose is the one skins are bound to and limits are measured from.
 */
export const Bone2D = defineComponent(
  "Bone2D",
  {
    length: f64(0),
    restX: f64(0),
    restY: f64(0),
    restRotation: f64(0),
    restScaleX: f64(1),
    restScaleY: f64(1),
    /** How far the `ccd` solver may turn it from its rest rotation, in radians. The defaults do not limit it. */
    minAngle: f64(-Math.PI),
    maxAngle: f64(Math.PI),
  },
  { storage: "sparse", capacity: 4096 },
);

export interface BoneOptions {
  /** Part name that clips and skins use. */
  readonly name: string;
  readonly parent: EntityId;
  readonly length?: number;
  readonly x?: number;
  readonly y?: number;
  readonly rotation?: number;
  readonly minAngle?: number;
  readonly maxAngle?: number;
}

/** Creates a bone in its rest pose. */
export function spawnBone(world: World, options: BoneOptions): EntityId {
  const { name, parent, length = 0, x = 0, y = 0, rotation = 0 } = options;
  const { minAngle = -Math.PI, maxAngle = Math.PI } = options;
  const e = world.spawn();
  addTransform(world, e, { x, y, rotation });
  world.add(e, AnimationPart, { id: partId(name) });
  world.add(e, Bone2D, { length, restX: x, restY: y, restRotation: rotation, minAngle, maxAngle });
  world.relate(e, ChildOf, parent);
  return e;
}

function eachBone(world: World, root: EntityId, visit: (bone: EntityId) => void): void {
  if (world.has(root, Bone2D)) visit(root);
  world.eachSource(root, ChildOf, (child) => eachBone(world, child, visit));
}

/** Puts `root` and every bone below it into the rest pose. */
export function applyRestPose(world: World, root: EntityId): void {
  eachBone(world, root, (e) => {
    const { restX, restY, restRotation, restScaleX, restScaleY } = world.get(e, Bone2D);
    world.set(e, Transform2D, {
      x: restX,
      y: restY,
      rotation: restRotation,
      scaleX: restScaleX,
      scaleY: restScaleY,
    });
  });
}

/** Makes the current pose of `root` and every bone below it the rest pose. */
export function captureRestPose(world: World, root: EntityId): void {
  eachBone(world, root, (e) => {
    const { x, y, rotation, scaleX, scaleY } = world.get(e, Transform2D);
    world.set(e, Bone2D, {
      restX: x,
      restY: y,
      restRotation: rotation,
      restScaleX: scaleX,
      restScaleY: scaleY,
    });
  });
}
