import { bool, defineComponent, defineTag, eid, f64 } from "@takten/ecs";

const zero = f64(0);
const one = f64(1);
const pose = {
  x: zero,
  y: zero,
  z: zero,
  qx: zero,
  qy: zero,
  qz: zero,
  qw: one,
  scaleX: one,
  scaleY: one,
  scaleZ: one,
};

/** Local pose relative to the nearest spatial ancestor. Right-handed, +Y up, −Z forward, distances in meters. */
export const Transform3D = defineComponent("Transform3D", pose);

/** Marks a normally stationary spatial placement. Edits still propagate to every descendant. */
export const StaticTransform3D = defineTag("StaticTransform3D");

/** Previous local pose for interpolation before hierarchy composition. */
export const PrevTransform3D = defineComponent("PrevTransform3D", {
  ...pose,
  /** Nearest transformed parent at the previous propagation, including its generation. */
  parent: eid(),
  /** Use current ancestors too, even when only this branch has snapped. */
  snap: bool(true),
});

/** World affine matrix including inherited shear. Translation occupies the last column. */
export const GlobalTransform3D = defineComponent("GlobalTransform3D", {
  m00: one,
  m01: zero,
  m02: zero,
  m03: zero,
  m10: zero,
  m11: one,
  m12: zero,
  m13: zero,
  m20: zero,
  m21: zero,
  m22: one,
  m23: zero,
});
