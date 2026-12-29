import { Schema } from "effect";

/** Packed at publish time so the native game never needs a glTF or image decoder. */
export const NATIVE_PRIMITIVES = "__takten/primitives.bin";
export const NATIVE_MODEL_FORMAT = "takten.native-model/2";
export const primitiveShapes = ["box", "plane", "sphere", "cylinder"] as const;

const index = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const count = Schema.Int.check(Schema.isGreaterThan(0));
const wrap = Schema.Literals(["repeat", "mirror", "clamp"]);
const image = Schema.Struct({
  key: Schema.String,
  width: count,
  height: count,
  mipLevels: count,
  linear: Schema.Boolean,
  wrapU: wrap,
  wrapV: wrap,
});

// Texture fields are indices until the loader replaces them with device handles.
const material = Schema.Struct({
  slot: Schema.String,
  kind: Schema.Literals(["basic", "standard", "physical"]),
  color: index,
  opacity: Schema.Finite,
  alphaMode: Schema.Literals(["opaque", "mask", "blend"]),
  alphaCutoff: Schema.Finite,
  side: Schema.Literals(["front", "double"]),
  texture: Schema.optionalKey(index),
  normalMap: Schema.optionalKey(index),
  normalScale: Schema.optionalKey(Schema.Finite),
  normalScaleY: Schema.optionalKey(Schema.Finite),
  emissive: Schema.optionalKey(index),
  emissiveIntensity: Schema.optionalKey(Schema.Finite),
  emissiveMap: Schema.optionalKey(index),
  roughness: Schema.optionalKey(Schema.Finite),
  metalness: Schema.optionalKey(Schema.Finite),
  metallicRoughnessMap: Schema.optionalKey(index),
  occlusionMap: Schema.optionalKey(index),
  occlusionStrength: Schema.optionalKey(Schema.Finite),
  clearcoat: Schema.optionalKey(Schema.Finite),
  clearcoatRoughness: Schema.optionalKey(Schema.Finite),
});

const bounds = {
  minX: Schema.Finite,
  minY: Schema.Finite,
  minZ: Schema.Finite,
  maxX: Schema.Finite,
  maxY: Schema.Finite,
  maxZ: Schema.Finite,
};
const mesh = Schema.Struct({
  vertices: count,
  triangles: count,
  skinned: Schema.Boolean,
  extendedUv: Schema.Boolean,
  foliageHeight: Schema.Boolean,
  /** Preserve the source alpha of FLOAT and normalized u16 COLOR_0 attributes. */
  floatAlpha: Schema.optionalKey(Schema.Literal(true)),
  /** One box for a rigid mesh, otherwise one per joint with nonzero packed weights. */
  bounds: Schema.Array(Schema.Struct({ joint: index, ...bounds })).check(Schema.isMinLength(1)),
});

export function nativeVertexStride(
  layout: Pick<NativeMeshLayout, "skinned" | "extendedUv" | "foliageHeight" | "floatAlpha">,
): number {
  // Append optional attributes in the same order as the mesh layout bits.
  return (
    36 +
    (layout.skinned ? 16 : 0) +
    (layout.extendedUv ? 24 : 0) +
    (layout.foliageHeight ? 4 : 0) +
    (layout.floatAlpha ? 4 : 0)
  );
}

const matrix = Schema.Struct({
  m00: Schema.Finite,
  m01: Schema.Finite,
  m02: Schema.Finite,
  m03: Schema.Finite,
  m10: Schema.Finite,
  m11: Schema.Finite,
  m12: Schema.Finite,
  m13: Schema.Finite,
  m20: Schema.Finite,
  m21: Schema.Finite,
  m22: Schema.Finite,
  m23: Schema.Finite,
});

const part = Schema.Struct({
  mesh: index,
  material: index,
  primitive: index,
  /** glTF primitive within this node's mesh, independent of the scene-wide draw ordinal. */
  sourcePrimitive: index,
  instance: index,
  node: index,
  transform: matrix,
  instanceTransform: Schema.optionalKey(matrix),
  skin: Schema.optionalKey(index),
});

const skin = Schema.Array(Schema.Struct({ node: index, inverse: matrix, rest: matrix })).check(
  Schema.isMinLength(1),
);
const vector = (length: number) =>
  Schema.Array(Schema.Finite).check(Schema.isMinLength(length), Schema.isMaxLength(length));
const transform = {
  id: Schema.String,
  translation: vector(3),
  rotation: vector(4),
  scale: vector(3),
};
const scene = Schema.Struct({
  name: Schema.String,
  nodes: Schema.Array(Schema.Struct({ ...transform, index, parent: Schema.Int })),
  sockets: Schema.optionalKey(Schema.Array(Schema.Struct({ ...transform, node: index }))),
  parts: Schema.Array(part),
  bounds: Schema.NullOr(Schema.Struct(bounds)),
});

const clip = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  name: Schema.String,
  duration: Schema.Finite,
  channels: Schema.Array(
    Schema.Struct({
      node: index,
      path: Schema.Literals(["translation", "rotation", "scale"]),
      interpolation: Schema.Literals(["LINEAR", "STEP", "CUBICSPLINE"]),
      keys: count,
    }),
  ),
});

/**
 * A little-endian u32 header size, space-padded UTF-8 JSON, then contiguous, four-byte
 * aligned slices in declaration order. Each mesh has interleaved vertices and u32
 * triangles. Images contain straight RGBA8 levels from largest to smallest.
 * Each channel has f32 times then f32 values.
 */
export const nativeModelHeader = Schema.Struct({
  format: Schema.Literal(NATIVE_MODEL_FORMAT),
  meshes: Schema.Array(mesh),
  model: Schema.optionalKey(
    Schema.Struct({
      descriptor: Schema.Unknown,
      images: Schema.Array(image),
      materials: Schema.Array(material),
      skins: Schema.Array(skin),
      scenes: Schema.Array(scene),
      clips: Schema.Array(clip),
    }),
  ),
});

export type NativeModelHeader = typeof nativeModelHeader.Type;
export type NativeMeshLayout = typeof mesh.Type;
export type NativeImageData = typeof image.Type;
export type NativeMaterialData = typeof material.Type;
export type NativeSceneData = typeof scene.Type;
export type NativeSkinData = typeof skin.Type;
export type NativePartData = typeof part.Type;
