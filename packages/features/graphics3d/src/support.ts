import {
  affine3D,
  heightfieldRayDistance,
  heightfieldWorldY,
  type Affine3D,
  type Heightfield3D,
  type Vec3,
} from "@takten/math";
import type { ScreenRay3D } from "@takten/render";

interface SupportSource3D {
  readonly id: string;
  readonly material: string;
  readonly floor: number;
  readonly building?: string;
}

/** A bounded surface. Its footprint is tested in world X/Z, including any openings. */
export interface SupportPlane3D extends SupportSource3D {
  readonly kind: "floor" | "board" | "bridge" | "water" | "stairs";
  /** World to local. Without a transform, height is a world Y. */
  readonly local?: Readonly<Affine3D>;
  readonly height: number;
  readonly contains: (x: number, z: number) => boolean;
}

/** A full-resolution sheet with an optional world X/Z mask. */
export interface SupportTerrain3D extends SupportSource3D {
  readonly kind: "terrain";
  readonly field: Heightfield3D;
  readonly local: Readonly<Affine3D>;
  readonly contains?: (x: number, z: number) => boolean;
}

export type Support3D = SupportPlane3D | SupportTerrain3D;

export interface SupportFilter3D {
  readonly floor?: number;
  /** Include water as a possible contact. Defaults to solids only. */
  readonly water?: boolean;
}

/** The source of a contact and the world point and unit normal of its face. */
export interface SupportHit3D extends SupportSource3D {
  readonly kind: Support3D["kind"];
  readonly point: Vec3;
  readonly normal: Vec3;
}

/** Intersect a world vertical with a bounded plane. A vertical face cannot support a foot. */
export function supportPlaneY(plane: SupportPlane3D, x: number, z: number): number | undefined {
  if (!plane.contains(x, z)) return undefined;
  return supportHeight3D(plane.local, plane.height, x, z);
}

/** World Y on a local horizontal plane, before clipping it to a footprint. */
export function supportHeight3D(
  local: Readonly<Affine3D> | undefined,
  height: number,
  x: number,
  z: number,
): number | undefined {
  if (!local) return height;
  if (vertical(local)) return undefined;
  return (height - (local.m10 * x + local.m12 * z + local.m13)) / local.m11;
}

function vertical(local: Readonly<Affine3D>) {
  return (
    Math.abs(local.m11) <= 32 * Number.EPSILON * Math.max(Math.abs(local.m10), Math.abs(local.m12))
  );
}

function eligible(surface: Support3D, filter?: SupportFilter3D) {
  return (
    (filter?.floor === undefined || surface.floor === filter.floor) &&
    (surface.kind !== "water" || filter?.water)
  );
}

function contact(surface: Support3D, point: Vec3, normal = { x: 0, y: 1, z: 0 }): SupportHit3D {
  const { id, kind, material, floor, building } = surface;
  if (kind !== "terrain" && surface.local) {
    normal.y = Math.sign(surface.local.m11);
    affine3D.transformNormal(normal, surface.local, normal);
  }
  const hit = { id, kind, material, floor, point, normal };
  return building === undefined ? hit : { ...hit, building };
}

/** Highest permitted support. Equal heights retain the first supplied surface. */
export function supportAt3D(
  surfaces: readonly Support3D[],
  x: number,
  z: number,
  options?: SupportFilter3D & { readonly maxY?: number },
): SupportHit3D | undefined {
  const ceiling = options?.maxY ?? Infinity;
  let top = -Infinity;
  let source: Support3D | undefined;
  let normal: Vec3 | undefined;
  for (const surface of surfaces) {
    if (!eligible(surface, options)) continue;
    if (surface.kind === "terrain") {
      if (surface.contains && !surface.contains(x, z)) continue;
      const face = { x: 0, y: 0, z: 0 };
      const y = heightfieldWorldY(surface.field, surface.local, x, z, ceiling, face);
      if (y === undefined || y <= top) continue;
      top = y;
      normal = face;
    } else {
      if (!surface.local && (surface.height > ceiling || surface.height <= top)) continue;
      const y = supportPlaneY(surface, x, z);
      if (y === undefined || y > ceiling || y <= top) continue;
      top = y;
      normal = undefined;
    }
    source = surface;
    if (top === ceiling) break;
  }
  return source && contact(source, { x, y: top, z }, normal);
}

function planeDistance(surface: SupportPlane3D, ray: ScreenRay3D) {
  const { local, height } = surface;
  const { origin, direction } = ray;
  if (local && vertical(local)) return;
  const y = local
    ? local.m10 * origin.x + local.m11 * origin.y + local.m12 * origin.z + local.m13
    : origin.y;
  const dy = local
    ? local.m10 * direction.x + local.m11 * direction.y + local.m12 * direction.z
    : direction.y;
  if (dy === 0) return;
  const t = (height - y) / dy;
  if (t < ray.near || t > ray.far) return;
  return surface.contains(origin.x + direction.x * t, origin.z + direction.z * t) ? t : undefined;
}

/** First contact along the clipped world ray. Equal distances follow input order. */
export function supportRay3D(
  surfaces: readonly Support3D[],
  ray: ScreenRay3D,
  options?: SupportFilter3D & {
    /** Reject a contact without stopping the traversal of that surface. */
    readonly accept?: (surface: Support3D, x: number, y: number, z: number) => boolean;
  },
): SupportHit3D | undefined {
  const { origin, direction, near, far } = ray;
  const filter = options?.accept;
  if (!(near >= 0 && near <= far && Number.isFinite(far))) return;
  let first = Infinity;
  let source: Support3D | undefined;
  let normal: Vec3 | undefined;
  for (const surface of surfaces) {
    if (!eligible(surface, options)) continue;
    if (surface.kind === "terrain") {
      const face = { x: 0, y: 0, z: 0 };
      const { contains } = surface;
      const accept =
        contains || filter
          ? (t: number) => {
              const x = origin.x + t * direction.x;
              const z = origin.z + t * direction.z;
              return (
                (!contains || contains(x, z)) &&
                (!filter || filter(surface, x, origin.y + t * direction.y, z))
              );
            }
          : undefined;
      const t = heightfieldRayDistance(surface.field, surface.local, ray, accept, face);
      if (t === undefined || t >= first) continue;
      first = t;
      normal = face;
    } else {
      const t = planeDistance(surface, ray);
      if (t === undefined || t >= first) continue;
      if (
        filter &&
        !filter(
          surface,
          origin.x + t * direction.x,
          origin.y + t * direction.y,
          origin.z + t * direction.z,
        )
      )
        continue;
      first = t;
      normal = undefined;
    }
    source = surface;
    if (first === near) break;
  }
  if (!source) return;
  const point = {
    x: origin.x + first * direction.x,
    y: origin.y + first * direction.y,
    z: origin.z + first * direction.z,
  };
  return contact(source, point, normal);
}
