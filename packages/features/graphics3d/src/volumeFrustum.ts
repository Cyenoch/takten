import { affine3D, type Affine3D, type Vec3 } from "@takten/math";
import type { View3D } from "@takten/render";

const rounded = affine3D.identity();

// Rounding can collapse two nearly parallel axes even if every entry is finite.
function representable(m: Readonly<Affine3D>) {
  rounded.m00 = Math.fround(m.m00);
  rounded.m01 = Math.fround(m.m01);
  rounded.m02 = Math.fround(m.m02);
  rounded.m10 = Math.fround(m.m10);
  rounded.m11 = Math.fround(m.m11);
  rounded.m12 = Math.fround(m.m12);
  rounded.m20 = Math.fround(m.m20);
  rounded.m21 = Math.fround(m.m21);
  rounded.m22 = Math.fround(m.m22);
  return (
    Number.isFinite(Math.fround(m.m03)) &&
    Number.isFinite(Math.fround(m.m13)) &&
    Number.isFinite(Math.fround(m.m23)) &&
    affine3D.isInvertible(rounded)
  );
}

/** Only admit boxes whose sampled basis and inverse fit the device's float32 tables. */
export function volumeInverse(out: Affine3D, matrix: Readonly<Affine3D>) {
  if (!representable(matrix) || !affine3D.tryInvert(out, matrix)) return;
  return representable(out) ? out : undefined;
}

// Half extent of the affine box along a plane normal. Retain shear and reflections.
export function extent(
  m: Readonly<Affine3D>,
  size: Readonly<Vec3>,
  x: number,
  y: number,
  z: number,
) {
  return (
    0.5 *
    (size.x * Math.abs(m.m00 * x + m.m10 * y + m.m20 * z) +
      size.y * Math.abs(m.m01 * x + m.m11 * y + m.m21 * z) +
      size.z * Math.abs(m.m02 * x + m.m12 * y + m.m22 * z))
  );
}

/** Maximum separation from a frustum plane, in metres. The box is in camera space. */
export function volumeGap(
  view: View3D,
  box: Readonly<Affine3D>,
  size: Readonly<Vec3>,
  halfHeight: number,
) {
  const depth = -box.m23;
  const dz = extent(box, size, 0, 0, 1);
  const halfWidth = (halfHeight * view.viewport.width) / view.viewport.height;
  const perspective = view.projection.kind === "perspective";
  const x = perspective ? halfWidth : 0;
  const y = perspective ? halfHeight : 0;
  const scale = perspective ? depth : 1;
  const horizontal =
    Math.max(box.m03 - extent(box, size, 1, 0, x), -box.m03 - extent(box, size, -1, 0, x)) -
    halfWidth * scale;
  const vertical =
    Math.max(box.m13 - extent(box, size, 0, 1, y), -box.m13 - extent(box, size, 0, -1, y)) -
    halfHeight * scale;
  return Math.max(
    0,
    view.projection.near - depth - dz,
    depth - view.projection.far - dz,
    horizontal / Math.sqrt(1 + x * x),
    vertical / Math.sqrt(1 + y * y),
  );
}
