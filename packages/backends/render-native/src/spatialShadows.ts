import { detAtan2, detCos, detSin, type Affine3D } from "@takten/math";
import type { View3D } from "@takten/render";

import type { Lamp } from "./spatialLights";
import { Visibility, type Bounds } from "./spatialVisibility";

// Back axes for the +X, -X, +Y, -Y, +Z, -Z faces, in tkCubeFace order.
const cubeAxes = [
  [-1, 0, 0],
  [1, 0, 0],
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
] as const;

// Local lights inherit the emitter position and -Z direction. Build an
// orthonormal basis even when an ancestor contributes scale or shear.
function projector(origin: Readonly<Affine3D>, x: number, y: number, z: number): Affine3D {
  const vertical = Math.abs(y) > 0.999;
  const side = vertical ? Math.sqrt(x * x + y * y) : Math.sqrt(x * x + z * z);
  const rx = (vertical ? -y : z) / side;
  const ry = vertical ? x / side : 0;
  const rz = vertical ? 0 : -x / side;
  return {
    m00: rx,
    m01: y * rz - z * ry,
    m02: x,
    m03: origin.m03,
    m10: ry,
    m11: z * rx - x * rz,
    m12: y,
    m13: origin.m13,
    m20: rz,
    m21: x * ry - y * rx,
    m22: z,
    m23: origin.m23,
  };
}

export interface LocalProjection {
  readonly light: Lamp;
  readonly lightIndex: number;
  readonly size: number;
  readonly first: number;
  readonly count: number;
  readonly cotangent: number;
  readonly views: readonly Visibility[];
}

/** Logical face numbers in DrawSpatial are independent of the physical layer of a depth array. */
export class LocalShadows {
  readonly projections: LocalProjection[] = [];
  pointFaces = 0;
  faceCount = 0;
  /** Finest projected error among the faces selected by mask for this placement. */
  errorTexels = 0;

  constructor(
    readonly pointSize: number,
    readonly camera: number,
    readonly generation: number,
    readonly forceFull: boolean,
  ) {}

  add(view: View3D, light: Lamp, lightIndex: number) {
    const point = light.kind === "point";
    const count = point ? 6 : 1;
    const size = point ? this.pointSize : this.pointSize * 2;
    // Keep the depth projection finite and wider than even a subnormal cone.
    // Direct lighting still uses the original angle.
    const angle = Math.max(1e-6, light.angle!);
    // Enlarge the frustum by two texels on each edge for bilinear PCF.
    const cotangent = (point ? 1 : detCos(angle) / detSin(angle)) * (1 - 4 / size);
    const projection = {
      kind: "perspective" as const,
      fovY: 2 * detAtan2(1, cotangent),
      near: light.shadowNear!,
      far: light.range!,
    };
    const viewport = { x: 0, y: 0, width: size, height: size };
    const views: Visibility[] = [];
    const p = light.pose;
    for (let i = 0; i < count; i++) {
      const axis = cubeAxes[i]!;
      const pose = point
        ? projector(p, axis[0], axis[1], axis[2])
        : projector(p, p.m02, p.m12, p.m22);
      views.push(new Visibility({ ...view, projection, viewport, pose }, size, size));
    }
    this.projections.push({
      light,
      lightIndex,
      size,
      first: this.faceCount,
      count,
      cotangent,
      views,
    });
    this.faceCount += count;
    if (point) this.pointFaces += count;
  }

  mask(bounds?: Bounds, error = 0) {
    this.errorTexels = bounds ? 0 : Infinity;
    if (!bounds) return (1 << this.faceCount) - 1;
    let mask = 0;
    for (const { first, light, views } of this.projections) {
      const p = light.pose;
      const x = Math.max(0, Math.abs(bounds.x - p.m03) - bounds.dx);
      const y = Math.max(0, Math.abs(bounds.y - p.m13) - bounds.dy);
      const z = Math.max(0, Math.abs(bounds.z - p.m23) - bounds.dz);
      if (x * x + y * y + z * z > light.range! * light.range!) continue;
      for (let i = 0; i < views.length; i++) {
        const view = views[i]!;
        if (!view.visible(bounds)) continue;
        mask |= 1 << (first + i);
        if (error > 0) this.errorTexels = Math.max(this.errorTexels, view.projectedError(error));
      }
    }
    return mask;
  }
}
