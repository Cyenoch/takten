import { affine3D, detCos, detSin, type Pose3D, type Vec3 } from "@takten/math";

/**
 * Centre a Decal3D volume on a world-space contact. The projector looks along
 * local -Z. Positive roll turns the image about the outward normal, in radians.
 */
export function decalPose3D(
  { point, normal }: { readonly point: Readonly<Vec3>; readonly normal: Readonly<Vec3> },
  depth: number,
  roll = 0,
): Pose3D {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z))
    throw new RangeError("Decal3D contact point must be finite");
  if (!(depth > 0 && Number.isFinite(depth)))
    throw new RangeError("Decal3D depth must be finite and positive");
  if (!Number.isFinite(roll)) throw new RangeError("Decal3D roll must be finite");
  const scale = Math.max(Math.abs(normal.x), Math.abs(normal.y), Math.abs(normal.z));
  if (!scale || !Number.isFinite(scale))
    throw new RangeError("Decal3D contact normal must be finite and nonzero");

  const x = normal.x / scale,
    y = normal.y / scale,
    z = normal.z / scale;
  const length = Math.sqrt(x * x + y * y + z * z);
  const nx = x / length,
    ny = y / length,
    nz = z / length;
  // Project north onto walkable slopes and up onto steep faces. Both choices
  // leave enough cross product length for a well-conditioned tangent frame.
  const level = Math.abs(ny) >= 0.5;
  const rx = level ? ny : nz,
    ry = level ? -nx : 0,
    rz = level ? 0 : -nx;
  const width = Math.sqrt(rx * rx + ry * ry + rz * rz);
  const ux = ny * rz - nz * ry,
    uy = nz * rx - nx * rz,
    uz = nx * ry - ny * rx;
  const angle = roll % (2 * Math.PI);
  const c = detCos(angle) / width,
    s = detSin(angle) / width;
  return affine3D.decompose({
    m00: rx * c + ux * s,
    m01: ux * c - rx * s,
    m02: nx,
    m03: point.x + (nx * depth) / 2,
    m10: ry * c + uy * s,
    m11: uy * c - ry * s,
    m12: ny,
    m13: point.y + (ny * depth) / 2,
    m20: rz * c + uz * s,
    m21: uz * c - rz * s,
    m22: nz,
    m23: point.z + (nz * depth) / 2,
  });
}
