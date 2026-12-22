import { affine3D, type Affine3D, type Pose3D, type Vec3 } from "@takten/math";
import { project3D, type View3D } from "@takten/render";
import { Quaternion, Vector3, type Object3D } from "three";
import type { TransformControlsMode } from "three/addons/controls/TransformControls.js";

export type Space = "local" | "world";

export const rotationOf = ({ qx, qy, qz, qw }: Pose3D) =>
  new Quaternion(qx, qy, qz, qw).normalize();

export function placeProxy(
  proxy: Object3D,
  local: Pose3D,
  parent: Affine3D,
  space: Space,
  parentRotation = new Quaternion(),
) {
  const pose = affine3D.fromTRS(affine3D.identity(), local);
  const world = affine3D.multiply(pose, parent, pose);
  proxy.position.set(world.m03, world.m13, world.m23);
  // TransformControls always scales on local axes. A neutral proxy gives it true world axes.
  proxy.quaternion.identity();
  if (space === "local") proxy.quaternion.copy(parentRotation).multiply(rotationOf(local));
  proxy.scale.setScalar(1);
  proxy.updateMatrixWorld();
  return {
    local,
    parent,
    world,
    space,
    parentRotation,
    origin: proxy.position.clone(),
    orientation: proxy.quaternion.clone(),
  };
}

export type TransformStart3D = ReturnType<typeof placeProxy>;

export function poseFromProxy(
  start: TransformStart3D,
  proxy: Object3D,
  mode: TransformControlsMode,
): Pose3D {
  const { parent, world, local, space } = start;
  if (mode === "translate") {
    const point = affine3D.transformPoint(
      new Vector3(),
      affine3D.invert(affine3D.identity(), parent),
      proxy.position,
    );
    return { ...local, x: point.x, y: point.y, z: point.z };
  }
  const { quaternion: q, scale } = proxy;
  if (space === "local") {
    if (mode === "scale")
      return {
        ...local,
        scaleX: local.scaleX * scale.x,
        scaleY: local.scaleY * scale.y,
        scaleZ: local.scaleZ * scale.z,
      };
    const next = start.parentRotation.clone().invert().multiply(q).normalize();
    return { ...local, qx: next.x, qy: next.y, qz: next.z, qw: next.w };
  }
  const change = affine3D.fromTRS(affine3D.identity(), {
    x: 0,
    y: 0,
    z: 0,
    qx: q.x,
    qy: q.y,
    qz: q.z,
    qw: q.w,
    scaleX: scale.x,
    scaleY: scale.y,
    scaleZ: scale.z,
  });
  const edited = affine3D.multiply(change, change, world);
  edited.m03 = world.m03;
  edited.m13 = world.m13;
  edited.m23 = world.m23;
  const inverse = affine3D.invert(affine3D.identity(), parent);
  return affine3D.decompose(affine3D.multiply(edited, inverse, edited));
}

export function snapPosition(view: View3D, raw: Vec3, candidate: Vec3): Vec3 {
  const a = project3D(view, raw);
  const b = project3D(view, candidate);
  return a.kind === "visible" && b.kind === "visible" && Math.hypot(a.x - b.x, a.y - b.y) <= 5
    ? candidate
    : raw;
}

/** Compare the projected handle tip to its candidate, never a device-pixel distance. */
export function snapProxy(
  view: View3D,
  start: TransformStart3D,
  proxy: Object3D,
  mode: TransformControlsMode,
  axis: string,
  radius: number,
) {
  const { origin, orientation } = start;
  if (mode === "translate") {
    const next = proxy.position.clone().sub(origin).applyQuaternion(orientation.clone().invert());
    for (const key of ["x", "y", "z"] as const) {
      if (!axis.includes(key.toUpperCase())) continue;
      const base = start.space === "world" ? origin[key] : 0;
      next[key] = Math.round(base + next[key]) - base;
    }
    next.applyQuaternion(orientation).add(origin);
    if (snapPosition(view, proxy.position, next) === next) proxy.position.copy(next);
    return;
  }
  if (mode === "rotate") {
    const delta = proxy.quaternion.clone().multiply(orientation.clone().invert()).normalize();
    const direction = new Vector3(delta.x, delta.y, delta.z);
    if (!direction.lengthSq()) return;
    const angle = 2 * Math.atan2(direction.length(), delta.w);
    const step = Math.PI / 12;
    const snapped = new Quaternion()
      .setFromAxisAngle(direction.normalize(), Math.round(angle / step) * step)
      .multiply(orientation);
    const tip = new Vector3(axis === "X" ? 0 : radius, axis === "X" ? radius : 0, 0);
    const raw = tip.clone().applyQuaternion(proxy.quaternion).add(origin);
    const next = tip.applyQuaternion(snapped).add(origin);
    if (snapPosition(view, raw, next) === next) proxy.quaternion.copy(snapped);
    return;
  }
  const nearest = proxy.scale.clone().multiplyScalar(4).round().multiplyScalar(0.25);
  const tip = new Vector3(
    Number(axis.includes("X")),
    Number(axis.includes("Y")),
    Number(axis.includes("Z")),
  )
    .normalize()
    .multiplyScalar(radius);
  const raw = tip.clone().multiply(proxy.scale).applyQuaternion(orientation).add(origin);
  const next = tip.multiply(nearest).applyQuaternion(orientation).add(origin);
  if (snapPosition(view, raw, next) === next) proxy.scale.copy(nearest);
}
