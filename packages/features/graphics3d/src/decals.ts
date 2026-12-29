import type { ComponentSnapshot, EntityId } from "@takten/ecs";
import { affine3D, type Affine3D } from "@takten/math";
import { BlendMode } from "@takten/render";
import type { Decal3D } from "./components";
import { volumeInverse } from "./volumeFrustum";

export interface DecalProjection3D {
  readonly entity: EntityId;
  readonly domain: number;
  readonly data: ComponentSnapshot<typeof Decal3D.schema>;
  readonly pose: Readonly<Affine3D>;
}

export function compareDecals3D(a: DecalProjection3D, b: DecalProjection3D) {
  return a.data.order - b.data.order || a.domain - b.domain || a.entity - b.entity;
}

export const linearColorChannels3D = Float32Array.from({ length: 256 }, (_, i) => {
  const value = i / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});

/** Eight RGBA rows per projector, shared by sampled tables and native frame storage. */
export function writeDecal3D(
  out: Float32Array,
  at: number,
  { entity, pose, data }: DecalProjection3D,
  origin?: Readonly<Affine3D>,
) {
  const { width, height, depth, tint } = data;
  const box = {
    m00: pose.m00 * width,
    m01: pose.m01 * height,
    m02: pose.m02 * depth,
    m03: pose.m03,
    m10: pose.m10 * width,
    m11: pose.m11 * height,
    m12: pose.m12 * depth,
    m13: pose.m13,
    m20: pose.m20 * width,
    m21: pose.m21 * height,
    m22: pose.m22 * depth,
    m23: pose.m23,
  };
  const inverse = volumeInverse(affine3D.identity(), box);
  if (
    !inverse ||
    !(width > 0 && height > 0 && depth > 0 && data.texture && data.blend <= BlendMode.Subtract)
  )
    throw new Error(
      "entity " + entity + " Decal3D requires a texture, nonsingular box and valid blend",
    );
  if (origin) {
    const translation = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, inverse, {
      x: origin.m03,
      y: origin.m13,
      z: origin.m23,
    });
    inverse.m03 = translation.x;
    inverse.m13 = translation.y;
    inverse.m23 = translation.z;
  }
  const normal = 1 / Math.sqrt(box.m02 ** 2 + box.m12 ** 2 + box.m22 ** 2);
  const tangent = 1 / Math.sqrt(box.m00 ** 2 + box.m10 ** 2 + box.m20 ** 2);
  out.set(
    [
      inverse.m00,
      inverse.m10,
      inverse.m20,
      0,
      inverse.m01,
      inverse.m11,
      inverse.m21,
      0,
      inverse.m02,
      inverse.m12,
      inverse.m22,
      0,
      inverse.m03,
      inverse.m13,
      inverse.m23,
      1,
      box.m02 * normal,
      box.m12 * normal,
      box.m22 * normal,
      data.normalCos,
      linearColorChannels3D[(tint >>> 16) & 255]!,
      linearColorChannels3D[(tint >>> 8) & 255]!,
      linearColorChannels3D[tint & 255]!,
      data.opacity,
      data.alphaCutoff,
      data.blend,
      data.bias,
      0,
      box.m00 * tangent,
      box.m10 * tangent,
      box.m20 * tangent,
      0,
    ],
    at,
  );
  return box;
}
