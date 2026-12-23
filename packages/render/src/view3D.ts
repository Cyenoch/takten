import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { affine3D, detCos, detSin, rectContains, type Vec3 } from "@takten/math";
import type { Projection3D, View3D } from "./view";

export interface View3DInit extends Pick<
  View3D,
  "viewport" | "clearColor" | "pose" | "projection"
> {
  readonly camera?: EntityId;
  readonly seat?: number;
  readonly cameraWorld?: World;
  readonly layerMask?: number;
}

export function view3D(init: View3DInit): View3D {
  const { camera = NULL_ENTITY, layerMask = 0xffffffff, pose, projection, viewport } = init;
  const invalid = (field: string, expected: string, cause?: unknown): never => {
    throw new Error(`[render] camera ${camera}: ${field} must be ${expected}`, { cause });
  };
  const positive = (field: string, value: number) => {
    if (!(value > 0 && Number.isFinite(value))) invalid(field, "finite and > 0");
  };
  if (!Number.isFinite(viewport.x)) invalid("viewport.x", "finite");
  if (!Number.isFinite(viewport.y)) invalid("viewport.y", "finite");
  positive("viewport.width", viewport.width);
  positive("viewport.height", viewport.height);
  positive("near", projection.near);
  if (!(projection.far > projection.near && Number.isFinite(projection.far))) {
    invalid("far", "finite and > near");
  }
  if (projection.kind === "perspective") {
    if (!(projection.fovY > 0 && projection.fovY < Math.PI)) invalid("fovY", "in (0, π) radians");
  } else if (projection.kind === "orthographic") {
    positive("height", projection.height);
  } else {
    invalid("projection.kind", "perspective or orthographic");
  }
  let basis;
  try {
    basis = affine3D.decompose(pose);
  } catch (cause) {
    return invalid("pose", "finite with a rigid basis", cause);
  }
  if ([basis.scaleX, basis.scaleY, basis.scaleZ].some((scale) => Math.abs(scale - 1) > 1e-9)) {
    invalid("pose", "a rigid right-handed basis with unit scale");
  }
  return { ...init, camera, layerMask, kind: "3d" };
}

export type Projected3D =
  | { readonly kind: "visible"; readonly x: number; readonly y: number; readonly depth: number }
  | { readonly kind: "clipped" };

/** World units across the viewport vertically at a given forward depth. */
export function projectionSpan3D(projection: Projection3D, depth: number): number {
  if (projection.kind === "orthographic") return projection.height;
  // Projected points and picking rays can become recorded gameplay inputs.
  const half = projection.fovY / 2;
  return 2 * depth * (detSin(half) / detCos(half));
}

/** Logical canvas pixels and forward depth in world units. */
export function project3D(
  { pose: m, projection, viewport }: View3D,
  point: Readonly<Vec3>,
): Projected3D {
  // The inverse of a rigid basis is its transpose.
  const x = point.x - m.m03;
  const y = point.y - m.m13;
  const z = point.z - m.m23;
  const depth = -(m.m02 * x + m.m12 * y + m.m22 * z);
  if (!(depth >= projection.near && depth <= projection.far)) return { kind: "clipped" };
  const scale = viewport.height / projectionSpan3D(projection, depth);
  const sx = viewport.x + viewport.width / 2 + (m.m00 * x + m.m10 * y + m.m20 * z) * scale;
  const sy = viewport.y + viewport.height / 2 - (m.m01 * x + m.m11 * y + m.m21 * z) * scale;
  return rectContains(viewport, sx, sy)
    ? { kind: "visible", x: sx, y: sy, depth }
    : { kind: "clipped" };
}

export interface ScreenRay3D {
  readonly origin: Readonly<Vec3>;
  readonly direction: Readonly<Vec3>;
  /** Inclusive distances along the unit ray, measured from the eye plane. */
  readonly near: number;
  readonly far: number;
}

export function screenRay3D(
  { pose: m, projection, viewport }: View3D,
  x: number,
  y: number,
): ScreenRay3D | undefined {
  if (!rectContains(viewport, x, y)) return undefined;
  const units = projectionSpan3D(projection, 1) / viewport.height;
  const dx = (x - viewport.x - viewport.width / 2) * units;
  const dy = (viewport.y + viewport.height / 2 - y) * units;
  const origin = { x: m.m03, y: m.m13, z: m.m23 };
  const direction = { x: -m.m02, y: -m.m12, z: -m.m22 };
  if (projection.kind === "orthographic") {
    affine3D.transformPoint(origin, m, { x: dx, y: dy, z: 0 });
  } else {
    direction.x += m.m00 * dx + m.m01 * dy;
    direction.y += m.m10 * dx + m.m11 * dy;
    direction.z += m.m20 * dx + m.m21 * dy;
  }
  const length = Math.sqrt(
    direction.x * direction.x + direction.y * direction.y + direction.z * direction.z,
  );
  direction.x /= length;
  direction.y /= length;
  direction.z /= length;
  const cosine = -(direction.x * m.m02 + direction.y * m.m12 + direction.z * m.m22);
  return { origin, direction, near: projection.near / cosine, far: projection.far / cosine };
}

/** Intersection with a plane through `point`. Parallel rays and hits outside the clip interval miss. */
export function intersectPlane3D(
  { origin, direction, near, far }: ScreenRay3D,
  point: Readonly<Vec3>,
  normal: Readonly<Vec3>,
): Vec3 | undefined {
  const denominator = normal.x * direction.x + normal.y * direction.y + normal.z * direction.z;
  if (denominator === 0) return undefined;
  const distance =
    ((point.x - origin.x) * normal.x +
      (point.y - origin.y) * normal.y +
      (point.z - origin.z) * normal.z) /
    denominator;
  if (!(distance >= near && distance <= far)) return undefined;
  return {
    x: origin.x + distance * direction.x,
    y: origin.y + distance * direction.y,
    z: origin.z + distance * direction.z,
  };
}
