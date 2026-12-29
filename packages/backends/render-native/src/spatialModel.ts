import type { ModelAnimationData } from "@takten/animation";
import {
  modelParts3D,
  outfitFlags3D,
  prepareOutfit3D,
  type AssetsApi,
  type LoaderBinding,
  type ModelDescriptor3D,
  type ModelPart3D,
} from "@takten/assets";
import {
  NATIVE_PRIMITIVES,
  primitiveShapes,
  type NativeMaterialData,
  type NativeSceneData,
} from "@takten/assets/native-model";
import type { ModelPose3D, ModelSample3D } from "@takten/graphics3d";
import type { Affine3D } from "@takten/math";
import type { PlatformApi } from "@takten/platform";
import { Effect } from "effect";
import type { NativeSpatialGpu, SpatialMaterial } from "./spatialGpu";
import {
  readNativeModel,
  readPrimitives,
  type NativeGeometry,
  type NativePacket,
} from "./spatialModelData";
import { createModelInstance, restPalette, sceneBindings } from "./spatialModelPose";

export { nativeModelPosition } from "./spatialModelPose";

type MeshDevice = Pick<NativeSpatialGpu, "uploadMesh" | "destroyMesh">;
type ModelDevice = MeshDevice &
  Pick<NativeSpatialGpu, "uploadIndices" | "uploadTexture" | "destroyTexture">;

interface IndexView {
  readonly mesh: number;
  readonly ranges?: readonly ModelPart3D[];
  readonly geometry: NativeGeometry;
  readonly triangles: number;
}

export interface NativeOutfit {
  readonly index: number;
  readonly flags: number;
  select(outfit: number): IndexView;
}

export interface NativeModelPart extends IndexView {
  readonly primitive: number;
  readonly instance: number;
  readonly slot: string;
  readonly material: SpatialMaterial;
  /** Actor-local. For skinned parts the palette already includes the joint transforms. */
  readonly transform: Readonly<Affine3D>;
  readonly palette?: Float32Array;
}

export type NativeModelBounds = NonNullable<NativeSceneData["bounds"]>;

export interface NativeModelInstance {
  readonly parts: readonly NativeModelPart[];
  /** Return whether the placement needs new transforms and joint bounds. */
  sample(pose: ModelSample3D | ModelPose3D | undefined, outfit?: number): boolean;
  dispose(): void;
}

export interface NativeModelScene {
  readonly name: string;
  readonly bounds: NativeModelBounds | null;
  readonly hasOutfits: boolean;
  readonly parts: readonly NativeModelPart[];
  createInstance(): NativeModelInstance;
}

export interface NativeModel {
  readonly path: string;
  readonly descriptor: ModelDescriptor3D;
  readonly animation: ModelAnimationData;
  readonly geometryBytes: number;
  /** All mip levels in this packet, including images shared on the device. */
  readonly imageBytes: number;
  readonly durationOf: (clip: string) => number | undefined;
  scene(name?: string): NativeModelScene;
}

type PrimitiveShape = (typeof primitiveShapes)[number];

export interface NativePrimitives {
  readonly meshes: Readonly<Record<PrimitiveShape, number>>;
  readonly triangles: Readonly<Record<PrimitiveShape, number>>;
  dispose(): void;
}

function load<T>(
  platform: Pick<PlatformApi, "fetchBytes">,
  path: string,
  upload: (bytes: Uint8Array) => T,
) {
  return Effect.flatMap(platform.fetchBytes(path), (bytes) =>
    Effect.try({
      try: () => upload(bytes),
      catch: (cause) =>
        new Error(
          `[render-native] ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        ),
    }),
  );
}

export function loadNativePrimitives(platform: Pick<PlatformApi, "fetchBytes">, gpu: MeshDevice) {
  return load(platform, NATIVE_PRIMITIVES, (bytes): NativePrimitives => {
    const meshes = readPrimitives(bytes);
    const ids = {} as Record<PrimitiveShape, number>;
    const triangles = {} as Record<PrimitiveShape, number>;
    const dispose = () => {
      for (const shape of primitiveShapes) {
        if (ids[shape] === undefined) continue;
        gpu.destroyMesh(ids[shape]);
        delete ids[shape];
      }
    };
    try {
      for (const [i, shape] of primitiveShapes.entries()) {
        const mesh = meshes[i]!;
        ids[shape] = gpu.uploadMesh(mesh);
        triangles[shape] = mesh.indices.length / 3;
      }
      return { meshes: ids, triangles, dispose };
    } catch (cause) {
      dispose();
      throw cause;
    }
  });
}

/** Resolve the baked texture indices exactly once. A material object is also a GPU batch key. */
function bindMaterial(
  data: NativeMaterialData,
  textures: readonly ResidentImage[],
): SpatialMaterial {
  const resolve = (index?: number) => (index === undefined ? undefined : textures[index]!.id);
  return {
    ...data,
    texture: resolve(data.texture),
    normalMap: resolve(data.normalMap),
    metallicRoughnessMap: resolve(data.metallicRoughnessMap),
    emissiveMap: resolve(data.emissiveMap),
    occlusionMap: resolve(data.occlusionMap),
  };
}

interface ResidentImage {
  readonly id: number;
  /** Only the first resident model counts this allocation toward retainedBytes(). */
  readonly owners: Set<{ imageBytes: number }>;
}

/** The first non-empty selection uploads the vertices. All other selections share them. */
function bindGeometry(
  source: NativeGeometry,
  gpu: ModelDevice,
  meshes: number[],
  storage: { geometryBytes: number },
) {
  let first: number | undefined;
  let full: number | undefined;
  let prepared: Map<readonly ModelPart3D[], Omit<NativeOutfit, "index">> | undefined;
  function view(indices: Uint32Array, ranges?: readonly ModelPart3D[]): IndexView {
    const geometry = indices === source.indices ? source : { ...source, indices };
    let mesh = geometry === source ? full : undefined;
    if (indices.length && mesh === undefined) {
      if (first === undefined) {
        mesh = gpu.uploadMesh(geometry);
        first = mesh;
        storage.geometryBytes += source.vertices.byteLength;
      } else mesh = gpu.uploadIndices(first, indices);
      meshes.push(mesh);
      storage.geometryBytes += indices.byteLength;
      if (geometry === source) full = mesh;
    }
    return { mesh: mesh ?? 0, geometry, triangles: indices.length / 3, ranges };
  }
  return (ranges: readonly ModelPart3D[] | undefined, index: number, outfits: NativeOutfit[]) => {
    if (!ranges || !outfitFlags3D(ranges)) return view(source.indices, ranges);
    prepared ??= new Map();
    let views = prepared.get(ranges);
    if (!views) {
      views = prepareOutfit3D(ranges, source.indices, view)!;
      prepared.set(ranges, views);
    }
    outfits.push({ index, ...views });
    return views.select(0);
  };
}

function uploadModel(
  path: string,
  packet: NativePacket,
  gpu: ModelDevice,
  resident: Map<string, ResidentImage>,
) {
  const meshes: number[] = [];
  const textures: ResidentImage[] = [];
  const storage = { imageBytes: 0, geometryBytes: 0 };
  let references = 1;
  const release = () => {
    if (--references) return;
    for (const id of meshes) gpu.destroyMesh(id);
    for (let i = 0; i < textures.length; i++) {
      const image = textures[i]!;
      const charged = image.owners.values().next().value === storage;
      image.owners.delete(storage);
      if (!charged) continue;
      const { key, pixels } = packet.images[i]!;
      const next = image.owners.values().next().value;
      if (next) next.imageBytes += pixels.byteLength;
      else {
        resident.delete(key);
        gpu.destroyTexture(image.id);
      }
    }
  };
  try {
    let imageBytes = 0;
    for (const { key, pixels, width, height, ...sampling } of packet.images) {
      // Near/far models often share a texture. The build key covers pixels and sampling.
      let image = resident.get(key);
      if (!image) {
        image = { id: gpu.uploadTexture(pixels, width, height, sampling), owners: new Set() };
        resident.set(key, image);
        storage.imageBytes += pixels.byteLength;
      }
      image.owners.add(storage);
      textures.push(image);
      imageBytes += pixels.byteLength;
    }
    const geometry = packet.meshes.map((source) => bindGeometry(source, gpu, meshes, storage));
    const materials = packet.materials.map((data) => bindMaterial(data, textures));
    const { descriptor, animation, skins } = packet;
    const palettes = skins.map(restPalette);
    const durations = descriptor.clips.length
      ? new Map(descriptor.clips.map((clip) => [clip.name, clip.duration]))
      : undefined;
    const scenes = new Map<string, NativeModelScene>();
    for (const scene of packet.scenes) {
      let bindings: ReturnType<typeof sceneBindings> | undefined;
      const outfits: NativeOutfit[] = [];
      const parts = scene.parts.map((part, index): NativeModelPart => {
        const ranges = modelParts3D(descriptor, part.node, part.sourcePrimitive);
        return {
          ...geometry[part.mesh]!(ranges, index, outfits),
          primitive: part.primitive,
          instance: part.instance,
          slot: packet.materials[part.material]!.slot,
          material: materials[part.material]!,
          transform: part.transform,
          ...(part.skin !== undefined && { palette: palettes[part.skin]! }),
        };
      });
      scenes.set(scene.name, {
        name: scene.name,
        bounds: scene.bounds,
        hasOutfits: outfits.length > 0,
        parts,
        createInstance() {
          if (!references) throw new Error(path + ": model already released");
          bindings ??= sceneBindings(path, scene, animation.clips);
          const instance = createModelInstance(
            path,
            scene,
            skins,
            parts,
            outfits,
            bindings,
            release,
          );
          references++;
          return instance;
        },
      });
    }
    return {
      path,
      descriptor,
      animation,
      geometryBytes: storage.geometryBytes,
      imageBytes,
      storage,
      release,
      get inUse() {
        return references > 1;
      },
      durationOf: (clip: string) => durations?.get(clip),
      scene(name?: string) {
        const scene = scenes.get(name || descriptor.defaultScene);
        if (!scene) throw new Error(`${path} Model3D.scene: unknown scene "${name}"`);
        return scene;
      },
    };
  } catch (cause) {
    release();
    throw cause;
  }
}

export function registerNativeModels(
  assets: Pick<AssetsApi, "setLoader">,
  platform: Pick<PlatformApi, "fetchBytes">,
  gpu: ModelDevice,
): LoaderBinding<NativeModel> {
  const resident = new Map<string, ResidentImage>();
  return assets.setLoader("model3d", {
    load: (path) =>
      load(platform, path, (bytes) =>
        uploadModel(path, readNativeModel(path, bytes), gpu, resident),
      ),
    unload: (model) => model.release(),
    inUse: (model) => model.inUse,
    byteSize: (model) => model.geometryBytes + model.storage.imageBytes,
  });
}
