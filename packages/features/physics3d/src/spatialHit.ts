import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import { affine3D, rayCapsuleDistance3D, type Affine3D, type Vec3 } from "@takten/math";
import type { CastHit3D, HitBuffer3D, QueryShape3D } from "./queries";

interface Region<Part, Material> {
  readonly part: Part;
  readonly material: Material;
}

/** A local hit region. local maps world space to the frame containing center. */
export type HitVolume3D<Part = string, Material = string> = Region<Part, Material> &
  QueryShape3D & {
    readonly shape: "box" | "capsule" | "sphere";
    readonly center: Readonly<Vec3>;
    readonly local?: Readonly<Affine3D>;
  };

/** World-space observation. Only a surface entry has a point and an outward normal. */
export type SpatialHit3D<Part = string, Material = string> = Region<Part, Material> &
  (
    | { readonly initialOverlap: true; readonly distance: 0 }
    | {
        readonly initialOverlap: false;
        readonly distance: number;
        readonly point: Readonly<Vec3>;
        readonly normal: Readonly<Vec3>;
      }
  );

/** Retain one solver witness, including when the cast used a reusable buffer. */
export function spatialHitFromCast3D(
  hit: CastHit3D | HitBuffer3D | undefined,
): SpatialHit3D<EntityId, number> | undefined {
  if (!hit || hit.collider === NULL_ENTITY) return;
  const { collider: part, surface: material, point, normal, distance } = hit;
  if (hit.initialOverlap) return { part, material, distance: 0, initialOverlap: true };
  if (!point || !normal) throw new Error(`Missing surface witness on collider ${part}`);
  return {
    part,
    material,
    distance,
    point: { ...point },
    normal: { ...normal },
    initialOverlap: false,
  };
}

const axes = ["x", "y", "z"] as const;

// Clip the shared segment interval. A tie between edges takes the first axis.
function boxEntry(
  origin: Vec3,
  delta: Vec3,
  box: Extract<QueryShape3D, { shape: "box" }>,
  center: Readonly<Vec3>,
  normal: Vec3,
) {
  let enter = -Infinity;
  let exit = 1;
  let face: keyof Vec3 = "x";
  let boundary: keyof Vec3 | undefined;
  let sign = 0;
  for (const axis of axes) {
    const start = origin[axis];
    const speed = delta[axis];
    const extent = axis === "x" ? box.hx : axis === "y" ? box.hy : box.hz;
    // Keep the authored face coordinate. Subtracting the centre first can
    // put an exact endpoint just outside a translated decimal extent.
    const low = center[axis] - extent;
    const high = center[axis] + extent;
    if (!boundary && (start === low || start === high)) {
      boundary = axis;
      sign = start === low ? -1 : 1;
    }
    if (!speed) {
      if (start < low || start > high) return;
      continue;
    }
    const near = ((speed > 0 ? low : high) - start) / speed;
    const far = ((speed > 0 ? high : low) - start) / speed;
    if (near > enter) {
      enter = near;
      face = axis;
    }
    exit = Math.min(exit, far);
    if (exit < 0 || enter > exit) return;
  }
  normal.x = normal.y = normal.z = 0;
  if (enter <= 0) {
    if (boundary) normal[boundary] = sign;
    return 0;
  }
  normal[face] = delta[face] > 0 ? -1 : 1;
  return enter;
}

const center = { x: 0, y: 0, z: 0 };

function capsuleEntry(
  origin: Vec3,
  delta: Vec3,
  at: Readonly<Vec3>,
  radius: number,
  halfHeight: number,
  normal: Vec3,
) {
  const length = Math.sqrt(delta.x ** 2 + delta.y ** 2 + delta.z ** 2);
  const entry = rayCapsuleDistance3D(origin, delta, length, at, radius, halfHeight);
  // A decimal radius can round in either direction when added to the centre.
  // Reproject in the authored frame to distinguish a boundary from an overlap
  // without growing the volume or extending the segment by a tolerance.
  if (capsuleSurface(origin, delta, 0, at, radius, halfHeight, normal)) return 0;
  if (entry === undefined)
    return capsuleSurface(origin, delta, 1, at, radius, halfHeight, normal) ? 1 : undefined;
  if (!entry) {
    normal.x = normal.y = normal.z = 0;
    return 0;
  }
  const t = entry / length;
  capsuleNormal(origin, delta, t, at, halfHeight, normal);
  return t;
}

function capsuleNormal(
  origin: Vec3,
  delta: Vec3,
  t: number,
  at: Readonly<Vec3>,
  halfHeight: number,
  normal: Vec3,
) {
  const y = origin.y + delta.y * t;
  const axisY = Math.min(at.y + halfHeight, Math.max(at.y - halfHeight, y));
  normal.x = origin.x + delta.x * t - at.x;
  normal.y = y - axisY;
  normal.z = origin.z + delta.z * t - at.z;
  return axisY;
}

function capsuleSurface(
  origin: Vec3,
  delta: Vec3,
  t: number,
  at: Readonly<Vec3>,
  radius: number,
  halfHeight: number,
  normal: Vec3,
) {
  const axisY = capsuleNormal(origin, delta, t, at, halfHeight, normal);
  const distance = Math.sqrt(normal.x ** 2 + normal.y ** 2 + normal.z ** 2);
  if (!distance) return false;
  const scale = radius / distance;
  return (
    at.x + normal.x * scale === origin.x + delta.x * t &&
    axisY + normal.y * scale === origin.y + delta.y * t &&
    at.z + normal.z * scale === origin.z + delta.z * t
  );
}

function finite(v: Readonly<Vec3>) {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

/** First contact on [from, to]. Exact ties keep the first declared volume. */
export function resolveSpatialHit3D<Part, Material>(
  from: Readonly<Vec3>,
  to: Readonly<Vec3>,
  volumes: readonly HitVolume3D<Part, Material>[],
): SpatialHit3D<Part, Material> | undefined {
  const dx = to.x - from.x,
    dy = to.y - from.y,
    dz = to.z - from.z;
  const metres = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(metres > 0 && Number.isFinite(metres)))
    throw new RangeError("A hit segment needs finite, distinct endpoints");
  const origin = { ...center };
  const delta = { ...center };
  const face = { ...center };
  const normal = { ...center };
  let best = Infinity;
  let selected: HitVolume3D<Part, Material> | undefined;
  for (const volume of volumes) {
    const { local, center: at } = volume;
    if (!finite(at) || (local && !affine3D.isInvertible(local)))
      throw new RangeError("Invalid hit frame for part " + volume.part);
    if (local) {
      affine3D.transformPoint(origin, local, from);
      delta.x = local.m00 * dx + local.m01 * dy + local.m02 * dz;
      delta.y = local.m10 * dx + local.m11 * dy + local.m12 * dz;
      delta.z = local.m20 * dx + local.m21 * dy + local.m22 * dz;
    } else {
      origin.x = from.x;
      origin.y = from.y;
      origin.z = from.z;
      delta.x = dx;
      delta.y = dy;
      delta.z = dz;
    }
    if (!finite(origin) || !finite(delta))
      throw new RangeError("Invalid local segment for part " + volume.part);
    let fraction: number | undefined;
    if (volume.shape === "box") {
      if (!(
        volume.hx > 0 &&
        volume.hy > 0 &&
        volume.hz > 0 &&
        Number.isFinite(volume.hx + volume.hy + volume.hz)
      ))
        throw new RangeError("Invalid box extents for part " + volume.part);
      fraction = boxEntry(origin, delta, volume, at, face);
    } else {
      fraction = capsuleEntry(
        origin,
        delta,
        at,
        volume.radius,
        volume.shape === "sphere" ? 0 : volume.halfHeight,
        face,
      );
    }
    if (fraction === undefined || fraction >= best) continue;
    best = fraction;
    selected = volume;
    normal.x = face.x;
    normal.y = face.y;
    normal.z = face.z;
  }
  if (!selected) return;
  const { part, material, local } = selected;
  if (!normal.x && !normal.y && !normal.z)
    return { part, material, distance: 0, initialOverlap: true };
  affine3D.transformNormal(normal, local ?? identity, normal);
  const point = { x: from.x + dx * best, y: from.y + dy * best, z: from.z + dz * best };
  return { part, material, distance: metres * best, point, normal, initialOverlap: false };
}

const identity = affine3D.identity();
