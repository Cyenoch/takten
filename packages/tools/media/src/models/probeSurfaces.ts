import type { Accessor, Node, Primitive, Texture, TextureInfo } from "@gltf-transform/core";
import { EmissiveStrength, Transmission, Unlit } from "@gltf-transform/extensions";
import { affine3D, type Affine3D } from "@takten/math";
import { openModel } from "./compile";
import type { ShadowCaster3D } from "./directionalShadow";
import {
  decodeTexture,
  directions,
  gltfAffine,
  instances,
  positions,
  skinPose,
  textureMapping,
  type TextureCache,
} from "./gltfGeometry";

export interface LightProbeTexture3D {
  /** Unpremultiplied RGBA8, top row first. Color and emissive maps are sRGB. */
  readonly pixels: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** Two transformed texture coordinates per vertex. */
  readonly uv: Float32Array;
  readonly wrapU?: "clamp" | "repeat" | "mirror";
  readonly wrapV?: "clamp" | "repeat" | "mirror";
  readonly nearest?: boolean;
}

/** An sRGB integer or a linear RGB factor from a model. */
export type ProbeColor = number | readonly [number, number, number];

/** One triangle primitive. The world matrix maps it into the local coordinates of the volume. */
export interface LightProbeSurface3D extends ShadowCaster3D {
  /** The engine material selector for applying instance overrides before capture. */
  readonly slot?: string;
  /** Original UV0 for a replacement material, before any imported map transforms. */
  readonly uv?: Float32Array;
  readonly normals?: Float32Array;
  readonly tangents?: Float32Array;
  /** Linear RGBA vertex colors, multiplied by the base material and texture. */
  readonly colors?: Float32Array;
  readonly color?: ProbeColor;
  readonly emissive?: ProbeColor;
  readonly emissiveIntensity?: number;
  readonly metalness?: number;
  /** Imported physical glass needs an explicit replacement before a scene bake. */
  readonly transmission?: number;
  readonly texture?: LightProbeTexture3D;
  readonly emissiveMap?: LightProbeTexture3D;
  readonly metalnessMap?: LightProbeTexture3D;
  readonly normalMap?: LightProbeTexture3D;
  readonly normalScale?: number;
  readonly alphaMode?: "opaque" | "mask" | "blend";
  readonly alphaCutoff?: number;
  readonly opacity?: number;
  /** Effective instance shadow policy. By default opaque and masked surfaces cast, glass transmits. */
  readonly castShadow?: boolean;
  readonly doubleSided?: boolean;
  readonly unlit?: boolean;
}

function wrap(mode: number) {
  return mode === 10497 ? "repeat" : mode === 33648 ? "mirror" : "clamp";
}

async function map(
  primitive: Primitive,
  textures: TextureCache,
  texture: Texture | null,
  info: TextureInfo | null,
): Promise<LightProbeTexture3D | undefined> {
  if (!texture || !info) return;
  const { uv, sx, sy, ox, oy, cos, sin } = textureMapping(primitive, info);
  const coords = new Float32Array(uv!.getCount() * 2);
  const values = [0, 0];
  for (let i = 0; i < uv!.getCount(); i++) {
    uv!.getElement(i, values);
    const u = values[0]! * sx,
      v = values[1]! * sy;
    // Match GLTFLoader's T × R × S matrix used for Web and native model delivery.
    coords[2 * i] = ox + cos * u + sin * v;
    coords[2 * i + 1] = oy - sin * u + cos * v;
  }
  if (!textures.has(texture)) textures.set(texture, await decodeTexture(texture));
  const { data: pixels, info: image } = textures.get(texture)!;
  return {
    pixels,
    width: image.width,
    height: image.height,
    uv: coords,
    nearest: info.getMagFilter() === 9728,
    wrapU: wrap(info.getWrapS()),
    wrapV: wrap(info.getWrapT()),
  };
}

function vertexAttribute(accessor: Accessor | null, stride: 2 | 4): Float32Array | undefined {
  if (!accessor) return;
  const samples = new Float32Array(accessor.getCount() * stride);
  const element = Array<number>(stride).fill(1);
  for (let i = 0; i < accessor.getCount(); i++)
    samples.set(accessor.getElement(i, element), i * stride);
  return samples;
}

async function materialOf(primitive: Primitive, textures: TextureCache) {
  const material = primitive.getMaterial();
  if (!material) return { metalness: 1 };
  const [r, g, b, opacity] = material.getBaseColorFactor();
  const alpha = material.getAlphaMode();
  const base = {
    color: [r, g, b] as const,
    opacity,
    doubleSided: material.getDoubleSided(),
    alphaMode: alpha === "BLEND" ? "blend" : alpha === "MASK" ? "mask" : "opaque",
    alphaCutoff: material.getAlphaCutoff(),
    texture: await map(
      primitive,
      textures,
      material.getBaseColorTexture(),
      material.getBaseColorTextureInfo(),
    ),
  } as const;
  // KHR_materials_unlit keeps the base appearance and coverage. Its PBR data
  // is a fallback for importers without extension support, including emission.
  if (material.getExtension(Unlit.EXTENSION_NAME)) return { ...base, unlit: true };
  const strength = material.getExtension<EmissiveStrength>(EmissiveStrength.EXTENSION_NAME);
  const transmission = material
    .getExtension<Transmission>(Transmission.EXTENSION_NAME)
    ?.getTransmissionFactor();
  return {
    ...base,
    ...(transmission && { transmission }),
    emissive: material.getEmissiveFactor(),
    emissiveIntensity: strength?.getEmissiveStrength() ?? 1,
    metalness: material.getMetallicFactor(),
    emissiveMap: await map(
      primitive,
      textures,
      material.getEmissiveTexture(),
      material.getEmissiveTextureInfo(),
    ),
    metalnessMap: await map(
      primitive,
      textures,
      material.getMetallicRoughnessTexture(),
      material.getMetallicRoughnessTextureInfo(),
    ),
    normalMap: await map(
      primitive,
      textures,
      material.getNormalTexture(),
      material.getNormalTextureInfo(),
    ),
    normalScale: material.getNormalScale(),
  } as const;
}

/** Capture one selected GLB scene at its authored pose, including nested and instanced meshes. */
export async function lightProbeSurfaces(
  bytes: Uint8Array,
  {
    name = "model.glb",
    scene,
    world = affine3D.identity(),
    castShadow,
  }: {
    name?: string;
    scene?: string;
    world?: Readonly<Affine3D>;
    castShadow?: boolean;
  } = {},
): Promise<LightProbeSurface3D[]> {
  try {
    const { root, scenes, defaultScene, materials } = await openModel(bytes);
    const selected = scene || defaultScene;
    const source = root.listScenes()[scenes.indexOf(selected)];
    if (!source) throw new Error('unknown scene "' + selected + '"');
    const nodes: Node[] = [];
    source.traverse((node) => nodes.push(node));
    const slots = new Map(root.listMaterials().map((material, i) => [material, materials[i]!]));
    const textures: TextureCache = new Map();
    const surfaces: LightProbeSurface3D[] = [];
    for (const node of nodes) {
      const mesh = node.getMesh();
      if (!mesh) continue;
      const skin = skinPose(node, (joint) => gltfAffine(joint.getWorldMatrix()));
      // Skin matrices already take the mesh into model space.
      const local = skin ? affine3D.identity() : gltfAffine(node.getWorldMatrix());
      const placement = affine3D.multiply(affine3D.identity(), world, local);
      const weights = node.getWeights().length ? node.getWeights() : mesh.getWeights();
      for (const primitive of mesh.listPrimitives()) {
        const points = positions(primitive, affine3D.identity(), skin, weights);
        const indices = primitive.getIndices()?.getArray();
        const material = primitive.getMaterial();
        const surface = {
          ...(await materialOf(primitive, textures)),
          slot: material ? slots.get(material) : undefined,
          castShadow,
          positions: points,
          indices: indices
            ? Uint32Array.from(indices)
            : Uint32Array.from({ length: points.length / 3 }, (_, i) => i),
          colors: vertexAttribute(primitive.getAttribute("COLOR_0"), 4),
          uv: vertexAttribute(primitive.getAttribute("TEXCOORD_0"), 2),
          normals: directions(primitive, "NORMAL", skin, weights),
          tangents: directions(primitive, "TANGENT", skin, weights),
        };
        for (const matrix of instances(node, placement))
          surfaces.push({ ...surface, world: matrix });
      }
    }
    return surfaces;
  } catch (cause) {
    throw new Error("[media] " + name + ": " + String(cause), { cause });
  }
}
