import type { ComponentSnapshot } from "@takten/ecs";
import type { VisibilityRange3D } from "@takten/graphics3d";
import { affine3D, type Affine3D } from "@takten/math";
import { projectionSpan3D, type View3D } from "@takten/render";

import type { NativeModelBounds, NativeModelPart } from "./spatialModel";

export type VisibilityRange = ComponentSnapshot<typeof VisibilityRange3D.schema>;

/** Center and half-extents of the conservative world-space box. */
export interface Bounds {
  x: number;
  y: number;
  z: number;
  dx: number;
  dy: number;
  dz: number;
}

export const unitBox = { minX: -0.5, minY: -0.5, minZ: -0.5, maxX: 0.5, maxY: 0.5, maxZ: 0.5 };
export const unitPlane = { ...unitBox, minZ: 0, maxZ: 0 };

export function cameraPlane(
  view: Readonly<Affine3D>,
  pose: Affine3D,
  width: number,
  height: number,
  cos = 1,
  sin = 0,
): Affine3D {
  return {
    m00: (view.m00 * cos + view.m01 * sin) * width,
    m01: (view.m01 * cos - view.m00 * sin) * height,
    m02: view.m02,
    m03: pose.m03,
    m10: (view.m10 * cos + view.m11 * sin) * width,
    m11: (view.m11 * cos - view.m10 * sin) * height,
    m12: view.m12,
    m13: pose.m13,
    m20: (view.m20 * cos + view.m21 * sin) * width,
    m21: (view.m21 * cos - view.m20 * sin) * height,
    m22: view.m22,
    m23: pose.m23,
  };
}

export function worldBounds(
  m: Readonly<Affine3D>,
  box: NativeModelBounds,
  margin = 0,
  out: Bounds = { x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: 0 },
): Bounds {
  const x = (box.minX + box.maxX) * 0.5;
  const y = (box.minY + box.maxY) * 0.5;
  const z = (box.minZ + box.maxZ) * 0.5;
  const dx = (box.maxX - box.minX) * 0.5;
  const dy = (box.maxY - box.minY) * 0.5;
  const dz = (box.maxZ - box.minZ) * 0.5;
  out.x = m.m00 * x + m.m01 * y + m.m02 * z + m.m03;
  out.y = m.m10 * x + m.m11 * y + m.m12 * z + m.m13;
  out.z = m.m20 * x + m.m21 * y + m.m22 * z + m.m23;
  out.dx = Math.abs(m.m00) * dx + Math.abs(m.m01) * dy + Math.abs(m.m02) * dz + margin;
  out.dy = Math.abs(m.m10) * dx + Math.abs(m.m11) * dy + Math.abs(m.m12) * dz + margin;
  out.dz = Math.abs(m.m20) * dx + Math.abs(m.m21) * dy + Math.abs(m.m22) * dz + margin;
  return out;
}

/** Positive normalized skin weights keep every vertex inside the union's enclosing box. */
export function poseBounds(
  parts: readonly NativeModelPart[],
  transforms: readonly Affine3D[],
  margin: number,
): Bounds | undefined {
  if (!parts.length) return;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  const box = { x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: 0 };
  const bone = affine3D.identity();
  for (let i = 0; i < parts.length; i++) {
    const { geometry, palette } = parts[i]!;
    for (const bound of geometry.bounds) {
      if (palette) {
        const j = bound.joint * 12;
        bone.m00 = palette[j]!;
        bone.m01 = palette[j + 1]!;
        bone.m02 = palette[j + 2]!;
        bone.m03 = palette[j + 3]!;
        bone.m10 = palette[j + 4]!;
        bone.m11 = palette[j + 5]!;
        bone.m12 = palette[j + 6]!;
        bone.m13 = palette[j + 7]!;
        bone.m20 = palette[j + 8]!;
        bone.m21 = palette[j + 9]!;
        bone.m22 = palette[j + 10]!;
        bone.m23 = palette[j + 11]!;
        affine3D.multiply(bone, transforms[i]!, bone);
      }
      worldBounds(palette ? bone : transforms[i]!, bound, margin, box);
      minX = Math.min(minX, box.x - box.dx);
      minY = Math.min(minY, box.y - box.dy);
      minZ = Math.min(minZ, box.z - box.dz);
      maxX = Math.max(maxX, box.x + box.dx);
      maxY = Math.max(maxY, box.y + box.dy);
      maxZ = Math.max(maxZ, box.z + box.dz);
    }
  }
  return {
    x: (minX + maxX) / 2,
    y: (minY + maxY) / 2,
    z: (minZ + maxZ) / 2,
    dx: (maxX - minX) / 2,
    dy: (maxY - minY) / 2,
    dz: (maxZ - minZ) / 2,
  };
}

/** Maximum absolute row sum of the Gram matrix bounds scale even under inherited shear. */
export function scaleBound(m: Readonly<Affine3D>) {
  const xy = Math.abs(m.m00 * m.m01 + m.m10 * m.m11 + m.m20 * m.m21);
  const xz = Math.abs(m.m00 * m.m02 + m.m10 * m.m12 + m.m20 * m.m22);
  const yz = Math.abs(m.m01 * m.m02 + m.m11 * m.m12 + m.m21 * m.m22);
  return Math.sqrt(
    Math.max(
      m.m00 ** 2 + m.m10 ** 2 + m.m20 ** 2 + xy + xz,
      m.m01 ** 2 + m.m11 ** 2 + m.m21 ** 2 + xy + yz,
      m.m02 ** 2 + m.m12 ** 2 + m.m22 ** 2 + xz + yz,
    ),
  );
}

/** Absolute components of a side plane's normal give an AABB's extent along it. */
function plane(x: number, y: number, z: number) {
  return { x: Math.abs(x), y: Math.abs(y), z: Math.abs(z) };
}

function outside(center: number, normal: ReturnType<typeof plane>, bounds: Bounds) {
  return center > 0 && center > normal.x * bounds.dx + normal.y * bounds.dy + normal.z * bounds.dz;
}

/** View-space intervals reused by clipping, LOD error, cutaway and transparent ordering. */
export class Visibility {
  private readonly horizontal: number;
  private readonly vertical: number;
  private readonly pixels: number;
  private readonly perspective: boolean;
  private readonly left;
  private readonly right;
  private readonly bottom;
  private readonly top;
  private x = 0;
  private y = 0;
  private dx = 0;
  private dy = 0;
  private dz = 0;
  depth = 0;
  distance = 0;

  constructor(
    readonly view: View3D,
    readonly width: number,
    readonly height: number,
  ) {
    const aspect = view.viewport.width / view.viewport.height;
    this.vertical = projectionSpan3D(view.projection, 1) * 0.5;
    this.horizontal = this.vertical * aspect;
    this.pixels = Math.max(height, width / aspect) / (2 * this.vertical);
    this.perspective = view.projection.kind === "perspective";
    const p = view.pose;
    const h = this.perspective ? this.horizontal : 0;
    const v = this.perspective ? this.vertical : 0;
    this.left = plane(p.m00 - h * p.m02, p.m10 - h * p.m12, p.m20 - h * p.m22);
    this.right = plane(p.m00 + h * p.m02, p.m10 + h * p.m12, p.m20 + h * p.m22);
    this.bottom = plane(p.m01 - v * p.m02, p.m11 - v * p.m12, p.m21 - v * p.m22);
    this.top = plane(p.m01 + v * p.m02, p.m11 + v * p.m12, p.m21 + v * p.m22);
  }

  visible(bounds: Bounds, range?: VisibilityRange) {
    const m = this.view.pose;
    const { dx, dy, dz } = bounds;
    const x = bounds.x - m.m03,
      y = bounds.y - m.m13,
      z = bounds.z - m.m23;
    this.distance = Math.sqrt(
      Math.max(0, Math.abs(x) - dx) ** 2 +
        Math.max(0, Math.abs(y) - dy) ** 2 +
        Math.max(0, Math.abs(z) - dz) ** 2,
    );
    this.depth = -(m.m02 * x + m.m12 * y + m.m22 * z);
    this.dz = Math.abs(m.m02) * dx + Math.abs(m.m12) * dy + Math.abs(m.m22) * dz;
    this.x = m.m00 * x + m.m10 * y + m.m20 * z;
    this.dx = Math.abs(m.m00) * dx + Math.abs(m.m10) * dy + Math.abs(m.m20) * dz;
    this.y = m.m01 * x + m.m11 * y + m.m21 * z;
    this.dy = Math.abs(m.m01) * dx + Math.abs(m.m11) * dy + Math.abs(m.m21) * dz;
    const factor = this.perspective ? this.depth : 1;
    const halfWidth = factor * this.horizontal;
    const halfHeight = factor * this.vertical;
    if (
      this.depth + this.dz < this.view.projection.near ||
      this.depth - this.dz > this.view.projection.far ||
      outside(-this.x - halfWidth, this.left, bounds) ||
      outside(this.x - halfWidth, this.right, bounds) ||
      outside(-this.y - halfHeight, this.bottom, bounds) ||
      outside(this.y - halfHeight, this.top, bounds)
    )
      return false;
    if (range?.far && this.distance > range.far) return false;
    if (
      range?.near &&
      (Math.abs(x) + dx) ** 2 + (Math.abs(y) + dy) ** 2 + (Math.abs(z) + dz) ** 2 < range.near ** 2
    )
      return false;
    return true;
  }

  projectedError(error: number, shadowOnly = false) {
    if (!this.perspective) return this.pixels * error;
    // A caster outside the color frustum can have negative camera depth.
    if (shadowOnly)
      return (this.pixels * error) / Math.max(this.view.projection.near, this.distance);
    const near = this.depth - this.dz;
    if (near <= this.view.projection.near) return Infinity;
    const side = (Math.abs(this.x) + this.dx) ** 2 + (Math.abs(this.y) + this.dy) ** 2;
    return (this.pixels * error * Math.sqrt(1 + side / (near * near))) / near;
  }

  overlaps(x: number, y: number, depth: number, radius: number) {
    const nearest = this.depth - this.dz;
    if (nearest >= depth) return false;
    if (nearest <= this.view.projection.near) return true;
    const lo = this.perspective ? 1 / (this.depth + this.dz) : 1;
    const hi = this.perspective ? 1 / nearest : 1;
    const halfX = this.width / 2,
      halfY = this.height / 2;
    const centerX = halfX + (this.x * halfX * (lo + hi)) / (2 * this.horizontal);
    const centerY = halfY - (this.y * halfY * (lo + hi)) / (2 * this.vertical);
    const extentX = ((this.dx * hi + (Math.abs(this.x) * (hi - lo)) / 2) * halfX) / this.horizontal;
    const extentY = ((this.dy * hi + (Math.abs(this.y) * (hi - lo)) / 2) * halfY) / this.vertical;
    return (
      Math.max(0, Math.abs(centerX - x) - extentX) ** 2 +
        Math.max(0, Math.abs(centerY - y) - extentY) ** 2 <=
      radius * radius
    );
  }
}
