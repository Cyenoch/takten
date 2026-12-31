import type { Accessor, Node, Primitive, Texture, TextureInfo } from "@gltf-transform/core";
import { InstancedMesh, Transform } from "@gltf-transform/extensions";
import type { MotionVector } from "@takten/animation/motion";
import { affine3D, detSin, detCos, type Affine3D } from "@takten/math";
import sharp from "sharp";

export function gltfAffine(m: number[]): Affine3D {
  return {
    m00: m[0]!,
    m01: m[4]!,
    m02: m[8]!,
    m03: m[12]!,
    m10: m[1]!,
    m11: m[5]!,
    m12: m[9]!,
    m13: m[13]!,
    m20: m[2]!,
    m21: m[6]!,
    m22: m[10]!,
    m23: m[14]!,
  };
}

export function skinPose(node: Node, worldOf: (joint: Node) => Affine3D) {
  const skin = node.getSkin();
  if (!skin) return;
  const inverse = skin.getInverseBindMatrices();
  return skin.listJoints().map((joint, index) => {
    const matrix = worldOf(joint);
    return inverse
      ? affine3D.multiply(affine3D.identity(), matrix, gltfAffine(inverse.getElement(index, [])))
      : matrix;
  });
}

export function* instances(node: Node, world: Affine3D) {
  const instanced = node.getExtension<InstancedMesh>(InstancedMesh.EXTENSION_NAME);
  if (!instanced) {
    yield world;
    return;
  }
  const translation = instanced.getAttribute("TRANSLATION"),
    rotation = instanced.getAttribute("ROTATION"),
    scale = instanced.getAttribute("SCALE");
  const count = instanced.listAttributes()[0]!.getCount();
  for (let i = 0; i < count; i++) {
    const [x, y, z] = translation?.getElement(i, [0, 0, 0] as MotionVector) ?? [0, 0, 0];
    const [scaleX, scaleY, scaleZ] = scale?.getElement(i, [1, 1, 1] as MotionVector) ?? [1, 1, 1];
    const [qx, qy, qz, qw] = rotation?.getElement(i, [0, 0, 0, 1] as [
      number,
      number,
      number,
      number,
    ]) ?? [0, 0, 0, 1];
    const matrix = affine3D.fromTRS(affine3D.identity(), {
      x,
      y,
      z,
      scaleX,
      scaleY,
      scaleZ,
      qx,
      qy,
      qz,
      qw,
    });
    yield affine3D.multiply(matrix, world, matrix);
  }
}

export function positions(
  primitive: Primitive,
  world: Affine3D,
  skin: Affine3D[] | undefined,
  weights: number[] | undefined,
) {
  const attr = primitive.getAttribute("POSITION")!;
  const points = new Float64Array(attr.getCount() * 3);
  poseVectors(points, primitive, "POSITION", attr, world, skin, weights);
  return points;
}

/** Morph before skinning, using only the linear parts of joint transforms for directions. */
export function directions(
  primitive: Primitive,
  name: "NORMAL" | "TANGENT",
  skin: Affine3D[] | undefined,
  weights: number[],
) {
  const attr = primitive.getAttribute(name);
  if (!attr) return;
  const values = new Float32Array(attr.getCount() * attr.getElementSize());
  const linear = skin?.map((m) => ({ ...m, m03: 0, m13: 0, m23: 0 }));
  poseVectors(values, primitive, name, attr, affine3D.identity(), linear, weights);
  return values;
}

function poseVectors(
  output: Float64Array | Float32Array,
  primitive: Primitive,
  name: "POSITION" | "NORMAL" | "TANGENT",
  attr: Accessor,
  world: Affine3D,
  skin: Affine3D[] | undefined,
  weights: number[] | undefined,
) {
  const morphs = primitive.listTargets().map((target) => target.getAttribute(name));
  const stride = attr.getElementSize();
  const slots = primitive.getAttribute("JOINTS_0"),
    influences = primitive.getAttribute("WEIGHTS_0");
  const local = { x: 0, y: 0, z: 0 },
    point = { ...local };
  const value = [0, 0, 0, 1],
    delta: MotionVector = [0, 0, 0],
    joints: number[] = [],
    factors: number[] = [];
  for (let i = 0; i < attr.getCount(); i++) {
    attr.getElement(i, value);
    for (let j = 0; j < morphs.length; j++) {
      const weight = weights?.[j],
        morph = morphs[j];
      if (!morph || !weight) continue;
      morph.getElement(i, delta);
      value[0]! += delta[0] * weight;
      value[1]! += delta[1] * weight;
      value[2]! += delta[2] * weight;
    }
    const offset = i * stride;
    if (stride === 4) output[offset + 3] = value[3]!;
    local.x = value[0]!;
    local.y = value[1]!;
    local.z = value[2]!;
    if (!skin) {
      affine3D.transformPoint(point, world, local);
      output[offset] = point.x;
      output[offset + 1] = point.y;
      output[offset + 2] = point.z;
      continue;
    }
    slots!.getElement(i, joints);
    influences!.getElement(i, factors);
    for (let j = 0; j < 4; j++) {
      const weight = factors[j]!;
      if (!weight) continue;
      affine3D.transformPoint(point, skin[joints[j]!]!, local);
      output[offset]! += weight * point.x;
      output[offset + 1]! += weight * point.y;
      output[offset + 2]! += weight * point.z;
    }
  }
}

export function decodeTexture(texture: Texture | Uint8Array) {
  return sharp(texture instanceof Uint8Array ? texture : texture.getImage()!)
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
}
export type TextureCache = Map<Texture, Awaited<ReturnType<typeof decodeTexture>>>;

export function textureMapping(primitive: Primitive, info?: TextureInfo | null) {
  const transform = info?.getExtension<Transform>(Transform.EXTENSION_NAME);
  const [sx, sy] = transform?.getScale() ?? [1, 1];
  const [ox, oy] = transform?.getOffset() ?? [0, 0];
  const angle = transform?.getRotation() ?? 0;
  const cos = detCos(angle),
    sin = detSin(angle);
  const uv = primitive.getAttribute(
    "TEXCOORD_" + (transform?.getTexCoord() ?? info?.getTexCoord() ?? 0),
  );
  return { uv, sx, sy, ox, oy, cos, sin };
}
