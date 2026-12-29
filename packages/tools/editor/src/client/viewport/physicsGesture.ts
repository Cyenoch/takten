import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { affine3D, type Pose3D } from "@takten/math";
import { Collider3D, Joint3D, JointBodyA3D, JointBodyB3D, RigidBody3D } from "@takten/physics3d";
import { applyPreviewOffset3D, ChildOf, currentTransform3D, Transform3D } from "@takten/transform";
import type { Object3D } from "three";
import type { TransformControlsMode } from "three/addons/controls/TransformControls.js";

import { placeProxy, poseFromProxy, rotationOf, type Space } from "./spatialTransform";
import type { Shape } from "./physicsShapes";

const unit = { scaleX: 1, scaleY: 1, scaleZ: 1 };
export type Anchor = "a" | "b";

function colliderFrame(world: World, entity: EntityId) {
  for (let parent = entity; parent !== NULL_ENTITY; parent = world.getTarget(parent, ChildOf)) {
    if (world.has(parent, Transform3D))
      return applyPreviewOffset3D(world, entity, currentTransform3D(world, parent));
  }
  throw new Error(`Collider3D on ${entity} has no spatial frame`);
}

export function colliderPose(world: World, entity: EntityId, shape: Shape) {
  const frame = colliderFrame(world, entity);
  const local = affine3D.fromTRS(affine3D.identity(), { ...shape, ...unit });
  return affine3D.decompose(affine3D.multiply(local, frame, local));
}

export function jointAnchor(world: World, entity: EntityId, side: Anchor) {
  const body = world.getTarget(entity, side === "a" ? JointBodyA3D : JointBodyB3D);
  const joint = world.get(entity, Joint3D);
  const frame = applyPreviewOffset3D(world, body, currentTransform3D(world, body));
  const local = {
    x: joint[`${side}x`],
    y: joint[`${side}y`],
    z: joint[`${side}z`],
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    ...unit,
  };
  return { frame, local, point: affine3D.transformPoint({ x: 0, y: 0, z: 0 }, frame, local) };
}

function resize(c: Shape, { scaleX: x, scaleY: y, scaleZ: z }: Pose3D, axis: string) {
  const radial = axis.includes("X") ? x : z;
  switch (c.shape) {
    case "box":
      return { hx: c.hx * x, hy: c.hy * y, hz: c.hz * z };
    case "sphere":
      return { radius: c.radius * (axis === "Y" ? y : radial) };
    case "cylinder":
    case "capsule":
      return { radius: c.radius * radial, halfHeight: c.halfHeight * y };
    default:
      throw new Error(`${c.shape} uses catalog dimensions`);
  }
}

/** Null disables the tool for this shape. Undefined keeps the entity's normal transform handle. */
export function physicsHandle(
  world: World,
  entity: EntityId,
  mode: TransformControlsMode,
  anchor: Anchor,
  editShape: boolean,
) {
  if (world.has(entity, Joint3D)) {
    if (mode !== "translate") return null;
    const { frame, local } = jointAnchor(world, entity, anchor);
    return {
      def: Joint3D,
      frame,
      local,
      fields: (p: Pose3D) => ({
        [`${anchor}x`]: p.x,
        [`${anchor}y`]: p.y,
        [`${anchor}z`]: p.z,
      }),
    };
  }
  if (!world.has(entity, Collider3D))
    return mode === "scale" && world.has(entity, RigidBody3D) ? null : undefined;
  if (mode !== "scale" && !editShape && world.has(entity, Transform3D)) return;
  const shape = world.get(entity, Collider3D);
  if (mode === "scale" && ["hull", "trimesh", "heightfield", "compound"].includes(shape.shape))
    return null;
  return {
    def: Collider3D,
    frame: colliderFrame(world, entity),
    local: { ...shape, ...unit },
    fields: (p: Pose3D, axis: string) => {
      if (mode === "scale") return resize(shape, p, axis);
      if (mode === "translate") return { x: p.x, y: p.y, z: p.z };
      return { qx: p.qx, qy: p.qy, qz: p.qz, qw: p.qw };
    },
  };
}

export function bindPhysics(
  proxy: Object3D,
  handle: NonNullable<ReturnType<typeof physicsHandle>>,
  mode: TransformControlsMode,
  space: Space,
) {
  const { local, frame, def } = handle;
  const start = placeProxy(
    proxy,
    local,
    frame,
    mode === "scale" ? "local" : space,
    rotationOf(affine3D.decompose(frame)),
  );
  return {
    start,
    def,
    update: (axis: string) => handle.fields(poseFromProxy(start, proxy, mode), axis),
  };
}
