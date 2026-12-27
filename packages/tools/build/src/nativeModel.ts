import { readFileSync } from "node:fs";
import type { ModelAnimationData } from "@takten/animation";
import type { DataReader } from "@takten/assets";
import {
  NATIVE_PRIMITIVES,
  primitiveShapes,
  type NativeImageData,
  type NativeMaterialData,
  type NativeModelHeader,
  type NativePartData,
  type NativeSceneData,
  type NativeSkinData,
} from "@takten/assets/native-model";
import type { Affine3D } from "@takten/math";
import sharp from "sharp";
import {
  Box3,
  BoxGeometry,
  CylinderGeometry,
  DoubleSide,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  SkinnedMesh,
  SphereGeometry,
  SRGBColorSpace,
  type Texture,
  type Object3D,
} from "three";
import type { ImportedFile } from "./assets";
import { bakeFingerprint, cachedBake, engineSourceInputs } from "./bakes";
import { openModelGeometry } from "./modelGeometry";
import { nativeBounds, packGeometry, type PackedGeometry } from "./nativeGeometry";
import { nativeMipmaps } from "./nativeMipmaps";

function pack(
  meshes: readonly PackedGeometry[],
  model?: NativeModelHeader["model"],
  payloads: ArrayBufferView[] = [],
): Uint8Array<ArrayBuffer> {
  const header: NativeModelHeader = {
    format: "takten.native-model/1",
    meshes: meshes.map(({ layout }) => layout),
    ...(model && { model }),
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const headerSize = Math.ceil(json.length / 4) * 4;
  const chunks = [...meshes.flatMap(({ vertices, indices }) => [vertices, indices]), ...payloads];
  const bytes = new Uint8Array(
    4 + headerSize + chunks.reduce((n, chunk) => n + chunk.byteLength, 0),
  );
  new DataView(bytes.buffer).setUint32(0, headerSize, true);
  bytes.set(json, 4);
  bytes.fill(32, 4 + json.length, 4 + headerSize);
  let offset = 4 + headerSize;
  for (const chunk of chunks) {
    bytes.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength), offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function nativePrimitives(): ImportedFile {
  const geometries = {
    box: new BoxGeometry(),
    plane: new PlaneGeometry(),
    sphere: new SphereGeometry(0.5),
    cylinder: new CylinderGeometry(0.5, 0.5),
  };
  const data = pack(primitiveShapes.map((shape) => packGeometry(geometries[shape])));
  return { name: NATIVE_PRIMITIVES, content: new Blob([data]) };
}

function affine({ elements: e }: Matrix4): Affine3D {
  return {
    m00: e[0],
    m01: e[4],
    m02: e[8],
    m03: e[12],
    m10: e[1],
    m11: e[5],
    m12: e[9],
    m13: e[13],
    m20: e[2],
    m21: e[6],
    m22: e[10],
    m23: e[14],
  };
}

type Surface = MeshStandardMaterial | MeshBasicMaterial;
function materialData(
  material: Surface,
  slot: string,
  image: (map: Texture) => number,
): NativeMaterialData {
  const basic = {
    slot,
    color: material.color.getHex(),
    opacity: material.opacity,
    alphaMode: material.transparent ? "blend" : material.alphaTest > 0 ? "mask" : "opaque",
    alphaCutoff: material.alphaTest,
    side: material.side === DoubleSide ? "double" : "front",
    ...(material.map && { texture: image(material.map) }),
  } as const;
  if (material instanceof MeshBasicMaterial) return { ...basic, kind: "basic" };
  const physical = material instanceof MeshPhysicalMaterial;
  if (
    physical &&
    (material.clearcoatMap || material.clearcoatRoughnessMap || material.clearcoatNormalMap)
  )
    throw new Error("material " + slot + ": native clearcoat requires constant factors");
  return {
    ...basic,
    kind: physical ? "physical" : "standard",
    roughness: material.roughness,
    metalness: material.metalness,
    emissive: material.emissive.getHex(),
    emissiveIntensity: material.emissiveIntensity,
    ...(material.metalnessMap && { metallicRoughnessMap: image(material.metalnessMap) }),
    ...(material.emissiveMap && { emissiveMap: image(material.emissiveMap) }),
    ...(material.normalMap && {
      normalMap: image(material.normalMap),
      normalScale: material.normalScale.x,
      // Native always derives tangents. GLTFLoader only flips Y if the input lacks TANGENT.
      normalScaleY: -material.normalScale.x,
    }),
    ...(material.aoMap && {
      occlusionMap: image(material.aoMap),
      occlusionStrength: material.aoMapIntensity,
    }),
    ...(physical && {
      clearcoat: material.clearcoat,
      clearcoatRoughness: material.clearcoatRoughness,
    }),
  };
}

function wrap(value: number): NativeImageData["wrapU"] {
  return value === 33071 ? "clamp" : value === 33648 ? "mirror" : "repeat";
}

function textureSource(gltf: DataReader, map: Texture) {
  const binding = gltf.at("textures").item(map.userData.index);
  const sampler = binding.optional(
    "sampler",
    (field) => gltf.at("samplers").item(field.integer()),
    undefined,
  );
  const minFilter = sampler?.has("minFilter") ? sampler.at("minFilter").integer() : 9987;
  // The device has one filter bit. Prefer explicit magnification, then the minifier's texel filter.
  const filter = sampler?.has("magFilter") ? sampler.at("magFilter").integer() : minFilter;
  return {
    source: binding.at("source").integer(),
    srgb: map.colorSpace === SRGBColorSpace,
    mipmaps: minFilter >= 9984,
    linear: filter !== 9728 && filter !== 9984 && filter !== 9986,
    wrapU: wrap(sampler?.optional("wrapS", (field) => field.integer(), 10497) ?? 10497),
    wrapV: wrap(sampler?.optional("wrapT", (field) => field.integer(), 10497) ?? 10497),
  };
}

async function packModel(path: string, file: ImportedFile, animation: ModelAnimationData) {
  const { descriptor, gltf, loader, resource } = await openModelGeometry(path, file);
  // GLTFLoader drops associations for other scenes. Load each root exactly once, then
  // visit it in the original order of each scene, including shared root skeletons.
  const roots = animation.scenes.map(({ nodes }) =>
    nodes.filter(({ parent }) => parent === -1).map(({ index }) => index),
  );
  const input = {
    ...descriptor.gltf,
    scene: 0,
    scenes: [{ nodes: [...new Set(roots.flat())] }],
    animations: [],
  };
  const { scene, parser } = await loader.parseAsync(JSON.stringify(input), "");
  scene.updateMatrixWorld(true);
  const nodeIndex = (obj: Object3D): number => {
    for (let current: Object3D | null = obj; current; current = current.parent) {
      const node = parser.associations.get(current)?.nodes;
      if (node !== undefined) return node;
    }
    throw new Error("missing glTF node for " + obj.name);
  };
  const objects = new Map(scene.children.map((obj) => [nodeIndex(obj), obj]));
  // The shared compiler splits glTF indices by sampler and color role before delivery.
  const textureIds = new Map<number, number>();
  const textures: ReturnType<typeof textureSource>[] = [];
  const image = (texture: Texture) => {
    const index = texture.userData.index;
    const known = textureIds.get(index);
    if (known !== undefined) return known;
    const id = textures.push(textureSource(gltf, texture)) - 1;
    textureIds.set(index, id);
    return id;
  };
  const meshes: PackedGeometry[] = [];
  const meshIds = new Map<string, number>();
  const materials: NativeMaterialData[] = [];
  const materialIds = new Map<string, number>();
  const skins: NativeSkinData[] = [];
  const skinIds = new Map<number, number>();
  function skinOf(mesh: SkinnedMesh, node: number) {
    const skin = gltf.at("nodes").item(node).at("skin").integer();
    const known = skinIds.get(skin);
    if (known !== undefined) return known;
    const { bones, boneInverses } = mesh.skeleton;
    const id =
      skins.push(
        bones.map((joint, i) => ({
          node: nodeIndex(joint),
          inverse: affine(boneInverses[i]!),
          rest: affine(new Matrix4().multiplyMatrices(joint.matrixWorld, boneInverses[i]!)),
        })),
      ) - 1;
    skinIds.set(skin, id);
    return id;
  }

  const scenes: NativeSceneData[] = animation.scenes.map((data, sceneIndex) => {
    const parts: NativePartData[] = [];
    const bounds = new Box3();
    const members = new Set(data.nodes.map(({ index }) => index));
    let deforming = animation.clips.some(({ channels }) =>
      channels.some(({ node }) => members.has(node)),
    );
    let primitive = 0;
    function visit(mesh: Object3D) {
      if (!(mesh instanceof Mesh)) return;
      const node = nodeIndex(mesh);
      if (mesh.morphTargetInfluences?.length)
        throw new Error("nodes[" + node + "]: native meshes require fixed vertex attributes");
      const surface = mesh.material;
      if (!(surface instanceof MeshBasicMaterial || surface instanceof MeshStandardMaterial))
        throw new Error("nodes[" + node + "]: expected a glTF surface");
      const slot = surface.name;
      let material = materialIds.get(slot);
      if (material === undefined) {
        material = materials.push(materialData(surface, slot, image)) - 1;
        materialIds.set(slot, material);
      }
      const skinned = mesh instanceof SkinnedMesh;
      const key = [mesh.geometry.id, material, skinned].join("/");
      let id = meshIds.get(key);
      if (id === undefined) {
        meshes.push(
          packGeometry(
            mesh.geometry,
            skinned,
            surface.map,
            surface instanceof MeshStandardMaterial ? surface : undefined,
          ),
        );
        id = meshes.length - 1;
        meshIds.set(key, id);
      }
      const skin = skinned ? skinOf(mesh, node) : undefined;
      if (skinned) deforming = true;
      const instances = mesh instanceof InstancedMesh ? mesh.count : 1;
      for (let instance = 0; instance < instances; instance++) {
        const local = new Matrix4();
        if (mesh instanceof InstancedMesh) mesh.getMatrixAt(instance, local);
        const world = skinned
          ? new Matrix4()
          : new Matrix4().multiplyMatrices(mesh.matrixWorld, local);
        if (!deforming) bounds.union(meshes[id]!.rigidBounds!.clone().applyMatrix4(world));
        parts.push({
          mesh: id,
          material,
          primitive,
          instance,
          node,
          transform: affine(world),
          ...(mesh instanceof InstancedMesh && { instanceTransform: affine(local) }),
          ...(skin !== undefined && { skin }),
        });
      }
      primitive++;
    }
    for (const root of roots[sceneIndex]!) objects.get(root)!.traverse(visit);
    return {
      ...data,
      parts,
      bounds: deforming || bounds.isEmpty() ? null : nativeBounds(bounds),
    };
  });

  const bufferCount = gltf.optional("buffers", (f) => f.list().length, 0);
  const images: NativeImageData[] = [];
  const payloads: ArrayBufferView[] = [];
  for (const { source, srgb, mipmaps, ...sampling } of textures) {
    // glTF defines the color space per binding. Retain unassociated, top-left-origin
    // channel values, including data textures whose channels are not colors.
    const { info, data } = await sharp(resource(bufferCount + source), { ignoreIcc: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels !== 4) throw new Error("images[" + source + "]: expected RGBA8");
    const levels = mipmaps ? nativeMipmaps(data, info.width, info.height, srgb) : [data];
    const layout = {
      ...sampling,
      width: info.width,
      height: info.height,
      mipLevels: levels.length,
    };
    const key = bakeFingerprint(JSON.stringify({ ...layout, srgb, mipmaps }), ...levels);
    images.push({ ...layout, key });
    payloads.push(...levels);
  }
  const clips = animation.clips.map((clip) => ({
    ...clip,
    channels: clip.channels.map(({ node, path, interpolation, times, values }) => {
      if (path === "weights")
        throw new Error("clip " + clip.name + ": native meshes cannot animate morph weights");
      payloads.push(Float32Array.from(times), Float32Array.from(values));
      return { node, path, interpolation, keys: times.length };
    }),
  }));
  return pack(meshes, { descriptor, images, materials, skins, scenes, clips }, payloads);
}

let compiler: string | undefined;
export async function compileNativeModel(
  root: string,
  path: string,
  file: ImportedFile,
  signal?: AbortSignal,
): Promise<ImportedFile> {
  const animation = file.modelAnimation;
  if (!animation) throw new Error("[build] " + path + ": missing compiled model animation data");
  compiler ??= bakeFingerprint(
    ...engineSourceInputs([import.meta.path]).map((entry) => readFileSync(entry)),
    readFileSync(Bun.resolveSync("three/package.json", import.meta.dir)),
    JSON.stringify(sharp.versions),
  );
  const inputs = [
    compiler,
    path,
    await file.content.bytes(),
    JSON.stringify(animation),
    ...(file.siblings ?? []).flatMap(({ path, bytes }) => [path, bytes]),
  ];
  const { outputs } = await cachedBake(root, { name: "native.model", inputs, signal }, async () => {
    try {
      return { data: await packModel(path, file, animation) };
    } catch (cause) {
      throw new Error(
        `[build] ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  });
  return { name: path + ".bin", content: new Blob([outputs.data]) };
}
