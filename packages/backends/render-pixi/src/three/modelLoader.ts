import type { ResidencyPolicy } from "@takten/graphics3d";
import {
  compareAssetDemand,
  AssetCapacityError,
  type AssetDemand,
  type AstcImage,
  DataReader,
  MODEL_MATERIAL_TEXTURES,
  modelColorTexture,
  modelInput3D,
  modelParts3D,
  modelPrimitive3D,
  outfitFlags3D,
  prepareOutfit3D,
  readModelDescriptor3D,
  type ModelDescriptor3D,
  type ModelPart3D,
} from "@takten/assets";
import type { LoadedImage, PlatformApi } from "@takten/platform";
import type { GpuBackend } from "@takten/render";
import { Deferred, Effect, Exit, Result, Semaphore } from "effect";
import {
  BufferAttribute,
  BufferGeometry,
  ClampToEdgeWrapping,
  CompressedTexture,
  SRGBColorSpace,
  InstancedMesh,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  Material,
  Mesh,
  MeshPhysicalMaterial,
  MirroredRepeatWrapping,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  RepeatWrapping,
  Skeleton,
  SkinnedMesh,
  Texture,
  type Object3D,
  type AnimationClip,
} from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { clone } from "three/addons/utils/SkeletonUtils.js";
import { astcFile, type AstcSupport } from "../astc";
import { compressedTexture } from "./compressed";
import { loadTextureImage } from "../textures";
import { bytesOf, geometryByteLength } from "./measure";
import { cloneModelBounds, prepareModelBounds } from "./modelBounds";
import { shareModelTextures, textureStorage } from "./modelTextures";

declare const ENGINE_SPATIAL_MESHOPT: boolean | undefined;

export type ModelFiles = Pick<
  PlatformApi,
  "fetchText" | "fetchBytes" | "loadImage" | "prepareAsset" | "compressedTexture"
>;

export interface ModelSource {
  readonly path: string;
  readonly descriptor: ModelDescriptor3D;
  readonly cloneScene: (index: number) => {
    root: Object3D;
    nodes: ReadonlyMap<number, Object3D>;
    skeletons: readonly SampledSkeleton[];
    outfits: readonly { mesh: Mesh; views: OutfitViews }[];
  };
  readonly clips: ReadonlyMap<string, AnimationClip>;
  readonly slots: ReadonlyMap<Material, string>;
  readonly bytes: number;
  readonly resources: readonly (BufferGeometry | Material | Texture)[];
  readonly geometryBytes: ReadonlyMap<BufferGeometry, number>;
  readonly retire: () => void;
  readonly dispose: () => void;
  /** One reference from the registry plus live clones and retained pictures. */
  references: number;
}

const wraps = new Map([
  [33071, ClampToEdgeWrapping],
  [33648, MirroredRepeatWrapping],
  [10497, RepeatWrapping],
] as const);
const magFilters = new Map([
  [9728, NearestFilter],
  [9729, LinearFilter],
] as const);
const minFilters = new Map([
  ...magFilters,
  [9984, NearestMipmapNearestFilter],
  [9985, LinearMipmapNearestFilter],
  [9986, NearestMipmapLinearFilter],
  [9987, LinearMipmapLinearFilter],
] as const);

function samplerValue<T extends number>(field: DataReader, choices: ReadonlyMap<number, T>): T {
  return choices.get(field.integer()) ?? field.fail("invalid glTF sampler value");
}

function checkBindings(gltf: DataReader) {
  const textures = gltf.optional("textures", (f) => f.list(), []);
  // Extension plugins run before our hooks and can open their own URLs.
  for (const part of textures) {
    if (part.has("extensions")) part.at("extensions").only();
  }
  // Three sets colorSpace on the shared texture object for each binding.
  const roles = new Map<number, "color" | "data">();
  function bind(parent: DataReader, key: string) {
    if (!parent.has(key)) return;
    const role = modelColorTexture(key) ? "color" : "data";
    const field = parent.at(key).at("index");
    const index = field.integer(0, textures.length - 1);
    const prior = roles.get(index);
    if (prior && prior !== role)
      field.fail(`texture ${index} requires separate color and data bindings`);
    roles.set(index, role);
  }
  for (const material of gltf.optional("materials", (f) => f.list(), [])) {
    if (material.has("pbrMetallicRoughness")) {
      const pbr = material.at("pbrMetallicRoughness");
      bind(pbr, "baseColorTexture");
      bind(pbr, "metallicRoughnessTexture");
    }
    bind(material, "emissiveTexture");
    bind(material, "normalTexture");
    bind(material, "occlusionTexture");
    if (!material.has("extensions")) continue;
    const extensions = material.at("extensions").only(...Object.keys(MODEL_MATERIAL_TEXTURES));
    for (const [name, fields] of Object.entries(MODEL_MATERIAL_TEXTURES)) {
      if (extensions.has(name)) for (const field of fields) bind(extensions.at(name), field);
    }
  }
  return roles;
}

function makeTexture(gltf: DataReader, index: number, images: (LoadedImage | AstcImage)[]) {
  const def = gltf.at("textures").item(index);
  const source = def.at("source").integer(0, images.length - 1);
  const image = images[source]!;
  const texture = "levels" in image ? compressedTexture(image) : new Texture(image.source);
  if (
    image.width <= 0 ||
    image.height <= 0 ||
    texture.width !== image.width ||
    texture.height !== image.height
  )
    gltf
      .at("images")
      .item(source)
      .fail(
        `decoded image dimensions ${image.width}x${image.height} disagree with texture ${texture.width}x${texture.height}`,
      );
  texture.flipY = false;
  // Loading precedes device selection. Only the device's trilinear sampler views
  // opt in to anisotropy, even if the host changed Three's global default.
  texture.anisotropy = 1;
  texture.wrapS = texture.wrapT = RepeatWrapping;
  if (def.has("sampler")) {
    const sampler = gltf.at("samplers").item(def.at("sampler").integer());
    texture.wrapS = sampler.optional("wrapS", (f) => samplerValue(f, wraps), RepeatWrapping);
    texture.wrapT = sampler.optional("wrapT", (f) => samplerValue(f, wraps), RepeatWrapping);
    texture.magFilter = sampler.optional(
      "magFilter",
      (f) => samplerValue(f, magFilters),
      LinearFilter,
    );
    texture.minFilter = sampler.optional(
      "minFilter",
      (f) => samplerValue(f, minFilters),
      LinearMipmapLinearFilter,
    );
  }
  const mips = texture.minFilter !== LinearFilter && texture.minFilter !== NearestFilter;
  if ("levels" in image) {
    if (!mips) texture.mipmaps = image.levels.slice(0, 1);
  } else texture.generateMipmaps = mips;
  texture.needsUpdate = true;
  return texture;
}

type Disposable = { dispose(): void };

export function localResources(root: Object3D, resources: Set<Disposable>) {
  root.traverse((node) => {
    if (node instanceof SkinnedMesh) resources.add(node.skeleton);
    resources.add(node);
  });
}

/** Part membership belongs to a mesh occurrence. Two nodes may share one geometry. */
export const meshParts = new WeakMap<Mesh, readonly ModelPart3D[]>();

type OutfitViews = ReturnType<typeof outfitViews>;

function outfitViews(
  source: BufferGeometry,
  parts: readonly ModelPart3D[],
  resources: Set<Disposable>,
) {
  const count = source.getAttribute("position").count;
  const indices =
    source.index?.array ?? (count <= 65535 ? new Uint16Array(count) : new Uint32Array(count));
  if (!source.index) for (let i = 0; i < count; i++) indices[i] = i;
  if (!(
    indices instanceof Uint8Array ||
    indices instanceof Uint16Array ||
    indices instanceof Uint32Array
  ))
    throw new Error("Model3D.outfit: expected unsigned triangle indices");
  let bytes = 0;
  const views = prepareOutfit3D(parts, indices, (selected, visible) => {
    // A held pick may retain the previous geometry. Only the index and part offsets vary.
    const geometry = selected === indices ? source : new BufferGeometry();
    if (geometry !== source) {
      for (const [name, attribute] of Object.entries(source.attributes))
        geometry.setAttribute(name, attribute);
      geometry.morphAttributes = source.morphAttributes;
      geometry.morphTargetsRelative = source.morphTargetsRelative;
      geometry.setIndex(new BufferAttribute(selected, 1));
      bytes += selected.byteLength;
    }
    resources.add(geometry);
    return { geometry, parts: visible };
  })!;
  return { ...views, bytes };
}

function collectSource(model: GLTF, descriptor: ModelDescriptor3D, resources: Set<Disposable>) {
  const slots = new Map<Material, string>();
  const outfits = new Map<Mesh, OutfitViews>();
  const prepared = new Map<readonly ModelPart3D[], OutfitViews>();
  for (const [object, reference] of model.parser.associations) {
    if (!(object instanceof Material)) continue;
    resources.add(object);
    // A primitive without a glTF material gets a default with no association.
    if (reference?.materials !== undefined)
      slots.set(object, descriptor.materials[reference.materials]!);
  }
  for (const scene of model.scenes) {
    localResources(scene, resources);
    scene.traverse((node) => {
      if (!(node instanceof Mesh)) return;
      const { associations } = model.parser;
      for (let at: Object3D | null = node; at; at = at.parent) {
        const id = associations.get(at)?.nodes;
        if (id === undefined) continue;
        const primitive = modelPrimitive3D(
          descriptor,
          id,
          associations.get(node)?.primitives,
          node instanceof InstancedMesh ? node.parent?.children.indexOf(node) : undefined,
        );
        const ranges = modelParts3D(descriptor, id, primitive);
        if (ranges && outfitFlags3D(ranges)) {
          const views = prepared.get(ranges) ?? outfitViews(node.geometry, ranges, resources);
          prepared.set(ranges, views);
          outfits.set(node, views);
          const initial = views.select(0);
          node.geometry = initial.geometry;
          if (node.geometry.index?.count === 0) node.layers.disableAll();
          meshParts.set(node, initial.parts);
        } else if (ranges) meshParts.set(node, ranges);
        break;
      }
      resources.add(node.geometry);
      for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
        resources.add(material);
        // KHR_materials_transmission is independent of the glTF alpha mode.
        if (material instanceof MeshPhysicalMaterial && material.transmission > 0) {
          material.transparent = true;
          material.depthWrite = false;
        }
        // GLTFLoader clones textures for UV channels and KHR_texture_transform.
        for (const value of Object.values(material))
          if (value instanceof Texture) resources.add(value);
      }
    });
  }
  for (const object of resources) if (object instanceof Mesh) prepareModelBounds(object);
  let indexBytes = 0;
  for (const views of prepared.values()) indexBytes += views.bytes;
  return { slots, outfits, indexBytes };
}

// WebGL calls Skeleton.update for every render pass. The actor owns one pose
// sample, shared by its color, visibility, shadow and outline draws.
class SampledSkeleton extends Skeleton {
  dirty = true;

  override update() {
    if (!this.dirty) return;
    super.update();
    this.dirty = false;
  }
}

async function parseModel(
  loader: GLTFLoader,
  descriptor: ModelDescriptor3D,
  gltf: DataReader,
  resources: Set<Disposable>,
  binary?: Uint8Array,
) {
  const roots = gltf
    .at("scenes")
    .list()
    .map((scene) =>
      scene.optional(
        "nodes",
        (list) => list.list().map((id) => id.integer(0, descriptor.nodeNames.length - 1)),
        [],
      ),
    );
  const ids = roots.flat();
  const unique = new Set(ids);
  // GLTFLoader reduces its node associations to one scene and clones reused roots
  // individually. Parse every root once, then clone each complete scene with its skeletons.
  const combinedScenes = roots.length > 1;
  const input = combinedScenes
    ? { ...descriptor.gltf, scene: 0, scenes: [{ nodes: [...unique] }] }
    : descriptor.gltf;
  if (binary) {
    if (typeof ENGINE_SPATIAL_MESHOPT === "undefined" || ENGINE_SPATIAL_MESHOPT) {
      const { MeshoptDecoder } = await import("three/addons/libs/meshopt_decoder.module.js");
      if (!MeshoptDecoder.supported) throw new Error("Meshopt decoding requires WebAssembly");
      await MeshoptDecoder.ready;
      loader.setMeshoptDecoder(MeshoptDecoder);
    } else throw new Error("Meshopt is unavailable on this target. Rebuild with quantize or none.");
  }
  const model = await loader.parseAsync(modelInput3D(input, binary), "");
  const { slots, outfits: sourceOutfits, indexBytes } = collectSource(model, descriptor, resources);
  const { scenes, animations } = model;
  // SkeletonUtils clones in child order. Carry GLTFLoader's actual node associations across the clone.
  function cloneWithNodes(scene: Object3D) {
    const root = clone(scene);
    const nodes = new Map<number, Object3D>();
    const skeletons = new Map<Skeleton, SampledSkeleton>();
    const outfits: { mesh: Mesh; views: OutfitViews }[] = [];
    function bind(original: Object3D, copy: Object3D) {
      cloneModelBounds(original, copy);
      // SkeletonUtils clones a skeleton per mesh, even for a single multi-primitive skin.
      if (original instanceof SkinnedMesh && copy instanceof SkinnedMesh) {
        let skeleton = skeletons.get(original.skeleton);
        if (!skeleton) {
          skeleton = new SampledSkeleton(copy.skeleton.bones, copy.skeleton.boneInverses);
          skeletons.set(original.skeleton, skeleton);
        }
        copy.skeleton = skeleton;
      }
      if (original instanceof Mesh && copy instanceof Mesh) {
        const parts = meshParts.get(original);
        if (parts) meshParts.set(copy, parts);
        const views = sourceOutfits.get(original);
        if (views) outfits.push({ mesh: copy, views });
      }
      const index = model.parser.associations.get(original)?.nodes;
      if (index !== undefined) nodes.set(index, copy);
      for (let i = 0; i < original.children.length; i++)
        bind(original.children[i]!, copy.children[i]!);
    }
    bind(scene, root);
    return { root, nodes, skeletons: Array.from(skeletons.values()), outfits };
  }
  if (!combinedScenes)
    return {
      cloneScene: (index: number) => cloneWithNodes(scenes[index]!),
      slots,
      animations,
      indexBytes,
    };

  const combined = model.scene;
  const nodes = new Map<number, Object3D>();
  for (const node of combined.children) {
    const id = model.parser.associations.get(node)?.nodes;
    if (id === undefined) throw new Error(`scenes: missing glTF binding for root "${node.name}"`);
    nodes.set(id, node);
  }
  combined.clear();
  function cloneScene(index: number) {
    for (const id of roots[index]!) combined.add(nodes.get(id)!);
    try {
      return cloneWithNodes(combined);
    } finally {
      combined.clear();
    }
  }
  return { cloneScene, slots, animations, indexBytes };
}

const failure = (part: string) => (cause: unknown) =>
  cause instanceof AssetCapacityError ? cause : new Error(`${part}: ${String(cause)}`, { cause });

interface ModelRequest {
  readonly path: string;
  readonly demand: () => AssetDemand;
  readonly start: Deferred.Deferred<void>;
}

interface ModelStorage {
  readonly originals: Map<BufferAttribute, BufferAttribute["array"]>;
  readonly source: number;
  readonly textures: number;
  retiring: boolean;
}

/** Source reservations live until the last clone or held picture retires. */
export class ModelBudget {
  private source = 0;
  private staging = 0;
  private device = 0;
  private pendingSource = 0;
  private pendingDevice = 0;
  private peakSource = 0;
  private peakStaging = 0;
  private peakDevice = 0;
  private releasedSource = 0;
  private releasedDevice = 0;
  private refused = 0;
  private cancelled = 0;
  private failed = 0;
  private active = 0;
  private peakLoads = 0;
  private readonly waiting = new Set<ModelRequest>();
  private readonly permits: Semaphore.Semaphore;
  private readonly live = new Map<Map<BufferGeometry, number>, ModelStorage>();
  private backend: GpuBackend | Deferred.Deferred<void, Error>;

  constructor(
    private readonly policy: ResidencyPolicy,
    backend: GpuBackend | "pending",
  ) {
    this.backend = backend === "pending" ? Deferred.makeUnsafe() : backend;
    this.permits = Semaphore.makeUnsafe(policy.maxLoads);
  }

  /** Reader priorities change while queued. Choose the current best only once a
   * permit is available, leaving the transfer in its original cancellable fiber. */
  private admit() {
    return Effect.gen({ self: this }, function* () {
      if (!this.waiting.size || !(yield* this.permits.takeIfAvailable(1))) return;
      let next: ModelRequest | undefined;
      for (const item of this.waiting) {
        const order = next ? compareAssetDemand(item.demand(), next.demand()) : -1;
        if (!next || order < 0 || (order === 0 && item.path < next.path)) next = item;
      }
      if (!next) {
        yield* this.permits.release(1);
        return;
      }
      this.waiting.delete(next);
      this.peakLoads = Math.max(this.peakLoads, ++this.active);
      Deferred.doneUnsafe(next.start, Effect.void);
    });
  }

  load(
    files: ModelFiles,
    path: string,
    demand: () => AssetDemand = () => ({ priority: "required" }),
  ) {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const item = { path, demand, start: Deferred.makeUnsafe<void>() };
        this.waiting.add(item);
        return item;
      }),
      // The registry starts a frame's requests together. Collect this turn's
      // readers before granting even the first permit, without another timer.
      ({ start }) =>
        Effect.promise(() => Promise.resolve()).pipe(
          Effect.andThen(Effect.uninterruptible(this.admit())),
          Effect.andThen(Deferred.await(start)),
          Effect.andThen(loadModel(files, path, this)),
        ),
      (item, exit) =>
        Effect.gen({ self: this }, function* () {
          if (Exit.hasInterrupts(exit)) this.cancelled++;
          else if (Exit.isFailure(exit)) this.failed++;
          if (this.waiting.delete(item)) return;
          this.active--;
          yield* this.permits.release(1);
          yield* this.admit();
        }),
    );
  }

  measure() {
    let sourceRetiring = 0;
    let deviceRetiring = 0;
    for (const [sizes, owner] of this.live) {
      if (!owner.retiring) continue;
      sourceRetiring += owner.source;
      deviceRetiring += owner.textures;
      for (const size of sizes.values()) deviceRetiring += size;
    }
    const queued = { required: 0, preparation: 0, detail: 0, speculative: 0 };
    for (const item of this.waiting) queued[item.demand().priority]++;
    return {
      maxLoads: this.policy.maxLoads,
      activeLoads: this.active,
      peakLoads: this.peakLoads,
      queuedLoads: this.waiting.size,
      queued,
      cancelledLoads: this.cancelled,
      failedLoads: this.failed,
      refusals: this.refused,
      source: {
        limit: this.policy.maxSourceBytes,
        peak: this.peakSource,
        reserved: this.pendingSource,
        resident: this.source - this.pendingSource - sourceRetiring,
        retiring: sourceRetiring,
        released: this.releasedSource,
      },
      staging: {
        limit: this.policy.maxStagingBytes,
        peak: this.peakStaging,
        reserved: this.staging,
      },
      estimatedDevice: {
        limit: this.policy.maxDeviceBytes,
        peak: this.peakDevice,
        reserved: this.pendingDevice,
        resident: this.device - this.pendingDevice - deviceRetiring,
        retiring: deviceRetiring,
        released: this.releasedDevice,
      },
    };
  }

  private check(
    domain: "source" | "staging" | "estimated device",
    required: number,
    credit = 0,
    previous = 0,
  ) {
    const remaining = () => {
      if (domain === "source") return this.policy.maxSourceBytes - this.source;
      if (domain === "staging") return this.policy.maxStagingBytes - this.staging;
      return this.policy.maxDeviceBytes - this.device;
    };
    const available = remaining() + credit;
    if (!Number.isSafeInteger(required) || required > available) {
      this.refused++;
      throw new AssetCapacityError(
        domain + " requires " + required + " bytes, available " + available,
        () => required + previous <= remaining(),
      );
    }
  }

  private recordPeak() {
    this.peakSource = Math.max(this.peakSource, this.source);
    this.peakStaging = Math.max(this.peakStaging, this.staging);
    this.peakDevice = Math.max(this.peakDevice, this.device);
  }

  disconnect() {
    this.backend = Deferred.makeUnsafe();
  }

  astc: AstcSupport = false;

  connect(backend: GpuBackend, astc: AstcSupport = false) {
    this.astc = astc;
    if (this.live.size) {
      const next = new Map<BufferGeometry, number>();
      let delta = 0;
      for (const [sizes, { originals }] of this.live) {
        // WebGL binds widened joints as integer inputs, but skinIndex is a vec4.
        if (backend === "webgl2") {
          for (const [attribute, array] of originals) attribute.array = array;
        }
        const buffers = new Set<object>();
        for (const [geometry, prior] of sizes) {
          const size = geometryByteLength(geometry, backend === "webgpu", buffers);
          next.set(geometry, size);
          delta += size - prior;
        }
      }
      this.check("estimated device", this.device + delta, this.device);
      for (const sizes of this.live.keys()) {
        for (const geometry of sizes.keys()) sizes.set(geometry, next.get(geometry)!);
      }
      this.device += delta;
      this.recordPeak();
    }
    const pending = this.backend;
    this.backend = backend;
    if (typeof pending !== "string") Deferred.doneUnsafe(pending, Effect.void);
  }

  failRecovery(error: Error) {
    if (typeof this.backend !== "string") Deferred.doneUnsafe(this.backend, Effect.fail(error));
  }

  withBackend<A>(use: (backend: GpuBackend) => A) {
    return Effect.gen({ self: this }, function* () {
      while (typeof this.backend !== "string") yield* Deferred.await(this.backend);
      // Select the layout and charge the revision in the same synchronous turn.
      const backend = this.backend;
      return yield* Effect.fromResult(Result.try(() => use(backend)));
    });
  }

  reserve(bytes: number, decoded: number, geometry: number) {
    const staging = bytes + decoded;
    this.check("source", bytes);
    this.check("staging", staging);
    this.check("estimated device", geometry);
    this.source += bytes;
    this.staging += staging;
    this.device += geometry;
    this.pendingSource += bytes;
    this.pendingDevice += geometry;
    this.recordPeak();
    const geometryBytes = new Map<BufferGeometry, number>();
    let textureBytes = 0;
    let state: "loading" | "resident" | "released" = "loading";
    return {
      publish: (resources: ModelSource["resources"], textures: number, indexBytes: number) =>
        this.withBackend((backend) => {
          if (state !== "loading") return geometryBytes;
          this.check("source", indexBytes, 0, bytes);
          this.check("staging", indexBytes, 0, staging);
          const buffers = new Set<object>();
          let required = textures;
          for (const resource of resources) {
            if (!(resource instanceof BufferGeometry)) continue;
            const size = geometryByteLength(resource, backend === "webgpu", buffers);
            geometryBytes.set(resource, size);
            required += size;
          }
          this.check("estimated device", required, geometry);
          this.device += required - geometry;
          textureBytes = textures;
          // Three replaces unnormalized narrow integer arrays on WebGPU upload.
          // Keep the original views once per shared attribute without copying data.
          const originals = new Map<BufferAttribute, BufferAttribute["array"]>();
          for (const buffer of buffers) {
            if (
              buffer instanceof BufferAttribute &&
              !buffer.normalized &&
              buffer.array.BYTES_PER_ELEMENT < 4
            )
              originals.set(buffer, buffer.array);
          }
          this.pendingSource -= bytes;
          this.pendingDevice -= geometry;
          this.staging += indexBytes;
          this.source += indexBytes;
          bytes += indexBytes;
          this.recordPeak();
          this.staging -= staging + indexBytes;
          this.live.set(geometryBytes, { originals, source: bytes, textures, retiring: false });
          state = "resident";
          return geometryBytes;
        }),
      retire: () => {
        const storage = this.live.get(geometryBytes);
        if (storage) storage.retiring = true;
      },
      release: () => {
        if (state === "released") return;
        if (state === "loading") {
          this.pendingSource -= bytes;
          this.pendingDevice -= geometry;
          this.staging -= staging;
          this.device -= geometry;
        } else {
          this.live.delete(geometryBytes);
          let released = textureBytes;
          for (const size of geometryBytes.values()) released += size;
          this.device -= released;
          this.releasedDevice += released;
          this.releasedSource += bytes;
        }
        state = "released";
        this.source -= bytes;
      },
    };
  }
}

export const loadModel = Effect.fn("Render.loadModel")(function* (
  files: ModelFiles,
  path: string,
  budget: ModelBudget,
) {
  if (files.prepareAsset) yield* files.prepareAsset(path);
  const text = yield* files.fetchText(path);
  const { descriptor, roles } = yield* Effect.try({
    try: () => {
      const descriptor = readModelDescriptor3D(path, JSON.parse(text));
      const roles = checkBindings(new DataReader(descriptor.gltf, path));
      return { descriptor, roles };
    },
    catch: failure(path),
  });
  const gltf = new DataReader(descriptor.gltf, path);
  if (descriptor.imageBytes === undefined && gltf.optional("images", (f) => f.list().length, 0))
    return yield* Effect.fail(
      new Error(path + ": missing decoded image budget, rebuild the model"),
    );
  const bytes = descriptor.bufferBytes + (descriptor.imageBytes ?? 0);
  const decoded = descriptor.meshoptDecodedBytes ?? 0;
  const reservation = yield* Effect.try({
    try: () => budget.reserve(bytes, decoded, decoded ? descriptor.decodedBufferBytes : 0),
    catch: failure(path),
  });
  const resources = new Set<Disposable>();
  const sources = new Set<TexImageSource>();
  const dispose = () => {
    reservation.release();
    for (const resource of resources) resource.dispose();
    for (const image of sources) if ("close" in image) image.close();
  };
  return yield* Effect.gen(function* () {
    const buffers = yield* Effect.forEach(
      gltf.optional("buffers", (f) => f.list().filter((buffer) => buffer.has("uri")), []),
      (def, index) => {
        const part = descriptor.resources[index]!.path;
        const expected = def.at("byteLength").integer();
        return files.fetchBytes(part).pipe(
          Effect.mapError(failure(part)),
          Effect.filterOrFail(
            (bytes) => bytes.byteLength === expected,
            (bytes) =>
              new Error(`${part}: expected ${expected} bytes, received ${bytes.byteLength}`),
          ),
        );
      },
      { concurrency: "unbounded" },
    );
    const webGPU = yield* budget
      .withBackend((backend) => backend === "webgpu")
      .pipe(Effect.mapError(failure(path)));
    const images = yield* Effect.forEach(
      descriptor.resources.slice(buffers.length),
      ({ path: part }) =>
        Effect.gen(function* () {
          const support = budget.astc;
          const variant = support && files.compressedTexture?.(part);
          if (variant) {
            const bytes = yield* variant;
            const image = yield* Effect.try({
              try: () => astcFile(bytes, part, support),
              catch: failure(part),
            });
            if (image && image.transfer !== "premultiplied") return image;
          }
          return yield* loadTextureImage(files, part, "no-premultiply-alpha", webGPU).pipe(
            Effect.mapError(failure(part)),
            Effect.tap(({ source }) => Effect.sync(() => sources.add(source))),
            // A host decode can complete after cancellation. Take ownership before delivering it.
            Effect.uninterruptible,
          );
        }),
      { concurrency: "unbounded" },
    );
    const imageBytes = images.reduce((sum, image) => sum + image.width * image.height * 4, 0);
    if (descriptor.imageBytes !== undefined && imageBytes !== descriptor.imageBytes)
      return yield* Effect.fail(
        new Error(path + ": decoded image byte count differs from descriptor"),
      );
    const loader = new GLTFLoader();
    loader.register((parser) => ({
      name: "TAKTEN_platform",
      async loadBufferView(index) {
        const view = gltf.at("bufferViews").item(index);
        const bytes = buffers[view.at("buffer").integer()]!;
        const start = bytes.byteOffset + view.optional("byteOffset", (f) => f.integer(), 0);
        return bytes.buffer.slice(start, start + view.at("byteLength").integer());
      },
      async loadTexture(index) {
        const texture = makeTexture(gltf, index, images);
        resources.add(texture);
        if (
          texture instanceof CompressedTexture &&
          roles.has(index) &&
          (texture.colorSpace === SRGBColorSpace) !== (roles.get(index) === "color")
        ) {
          throw new Error(
            `${path}: textures[${index}] ASTC transfer conflicts with its material role`,
          );
        }
        parser.associations.set(texture, { textures: index });
        return texture;
      },
    }));
    // Parsing has no host I/O. Collect its allocations before an interruption can retire them.
    const model = yield* Effect.tryPromise({
      try: async () => {
        const { cloneScene, slots, animations, indexBytes } = await parseModel(
          loader,
          descriptor,
          gltf,
          resources,
          decoded ? buffers[0] : undefined,
        );
        const clips = new Map<string, AnimationClip>();
        for (const [index, clip] of animations.entries()) {
          if (clip.duration !== descriptor.clips[index]!.duration) {
            throw new Error(
              `clips[${index}].duration differs from the track data for "${clip.name}"`,
            );
          }
          clips.set(clip.name, clip);
        }
        const shared = [...resources].filter(
          (item): item is BufferGeometry | Material =>
            item instanceof BufferGeometry || item instanceof Material,
        );
        // Only resolved material bindings distinguish sampler views from separate storage.
        const textures = shareModelTextures(shared.filter((item) => item instanceof Material));
        let textureBytes = 0;
        for (const texture of textures) {
          resources.add(texture);
          if (textureStorage(texture) === texture) textureBytes += bytesOf(texture);
        }
        return {
          cloneScene,
          slots,
          clips,
          textureBytes,
          indexBytes,
          resources: [...shared, ...textures],
        };
      },
      catch: failure(path),
    }).pipe(Effect.uninterruptible);
    const { textureBytes, indexBytes, ...shared } = model;
    const geometryBytes = yield* reservation
      .publish(shared.resources, textureBytes, indexBytes)
      .pipe(Effect.mapError(failure(path)));
    return {
      path,
      descriptor,
      ...shared,
      geometryBytes,
      bytes: bytes + indexBytes,
      retire: reservation.retire,
      dispose,
      references: 1,
    } satisfies ModelSource;
  }).pipe(Effect.onError(() => Effect.sync(dispose)));
});
