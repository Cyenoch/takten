import type { ResidencyPolicy } from "@takten/graphics3d";
import { DataReader, readModelDescriptor3D, type ModelDescriptor3D } from "@takten/assets";
import type { LoadedImage, PlatformApi } from "@takten/platform";
import { Effect } from "effect";
import {
  BufferGeometry,
  ClampToEdgeWrapping,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  Material,
  Mesh,
  MirroredRepeatWrapping,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  RepeatWrapping,
  SkinnedMesh,
  Texture,
  type Object3D,
  type AnimationClip,
} from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { clone } from "three/addons/utils/SkeletonUtils.js";
import { shareModelTextures } from "./modelTextures";

export type ModelFiles = Pick<
  PlatformApi,
  "fetchText" | "fetchBytes" | "loadImage" | "prepareAsset"
>;

export interface ModelSource {
  readonly path: string;
  readonly descriptor: ModelDescriptor3D;
  readonly cloneScene: (index: number) => { root: Object3D; nodes: ReadonlyMap<number, Object3D> };
  readonly clips: ReadonlyMap<string, AnimationClip>;
  readonly slots: ReadonlyMap<Material, string>;
  readonly bytes: number;
  readonly resources: readonly (BufferGeometry | Material | Texture)[];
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
  for (const part of [...textures, ...gltf.optional("bufferViews", (f) => f.list(), [])]) {
    if (part.has("extensions")) part.at("extensions").only();
  }
  // Three sets colorSpace on the shared texture object for each binding.
  const roles = new Map<number, "color" | "data">();
  function bind(parent: DataReader, key: string, role: "color" | "data") {
    if (!parent.has(key)) return;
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
      bind(pbr, "baseColorTexture", "color");
      bind(pbr, "metallicRoughnessTexture", "data");
    }
    bind(material, "emissiveTexture", "color");
    bind(material, "normalTexture", "data");
    bind(material, "occlusionTexture", "data");
    if (material.has("extensions") && material.at("extensions").has("KHR_materials_clearcoat")) {
      const coat = material.at("extensions").at("KHR_materials_clearcoat");
      bind(coat, "clearcoatTexture", "data");
      bind(coat, "clearcoatNormalTexture", "data");
      bind(coat, "clearcoatRoughnessTexture", "data");
    }
  }
}

function makeTexture(gltf: DataReader, index: number, images: LoadedImage[]) {
  const def = gltf.at("textures").item(index);
  const source = def.at("source").integer(0, images.length - 1);
  const texture = new Texture(images[source]!.source);
  texture.flipY = false;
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
  texture.generateMipmaps =
    texture.minFilter !== LinearFilter && texture.minFilter !== NearestFilter;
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

function collectSource(model: GLTF, descriptor: ModelDescriptor3D, resources: Set<Disposable>) {
  const slots = new Map<Material, string>();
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
      resources.add(node.geometry);
      for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
        resources.add(material);
        // GLTFLoader clones textures for UV channels and KHR_texture_transform.
        for (const value of Object.values(material))
          if (value instanceof Texture) resources.add(value);
      }
    });
  }
  return slots;
}

async function parseModel(
  loader: GLTFLoader,
  descriptor: ModelDescriptor3D,
  gltf: DataReader,
  resources: Set<Disposable>,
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
  const model = await loader.parseAsync(JSON.stringify(input), "");
  const slots = collectSource(model, descriptor, resources);
  const { scenes, animations } = model;
  // SkeletonUtils clones in child order. Carry GLTFLoader's actual node associations across the clone.
  function cloneWithNodes(scene: Object3D) {
    const root = clone(scene);
    const nodes = new Map<number, Object3D>();
    function bind(original: Object3D, copy: Object3D) {
      const index = model.parser.associations.get(original)?.nodes;
      if (index !== undefined) nodes.set(index, copy);
      for (let i = 0; i < original.children.length; i++)
        bind(original.children[i]!, copy.children[i]!);
    }
    bind(scene, root);
    return { root, nodes };
  }
  if (!combinedScenes)
    return { cloneScene: (index: number) => cloneWithNodes(scenes[index]!), slots, animations };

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
  return { cloneScene, slots, animations };
}

const failure = (part: string) => (cause: unknown) =>
  new Error(`${part}: ${String(cause)}`, { cause });

/** Source reservations live until the last clone or held picture retires. */
export class ModelBudget {
  private source = 0;
  private staging = 0;
  private device = 0;
  constructor(private readonly policy: ResidencyPolicy) {}
  reserve(path: string, bytes: number, deviceBytes: number) {
    for (const [domain, required, available] of [
      ["source", bytes, this.policy.maxSourceBytes - this.source],
      ["staging", bytes, this.policy.maxStagingBytes - this.staging],
      ["estimated device", deviceBytes, this.policy.maxDeviceBytes - this.device],
    ] as const) {
      if (!Number.isSafeInteger(required) || required > available)
        throw new Error(
          path + " " + domain + " requires " + required + " bytes, available " + available,
        );
    }
    this.source += bytes;
    this.staging += bytes;
    this.device += deviceBytes;
    let state: "loading" | "resident" | "released" = "loading";
    const publish = () => {
      if (state === "loading") {
        this.staging -= bytes;
        state = "resident";
      }
    };
    return {
      publish,
      release: () => {
        if (state === "released") return;
        publish();
        state = "released";
        this.source -= bytes;
        this.device -= deviceBytes;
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
  const descriptor = yield* Effect.try({
    try: () => {
      const descriptor = readModelDescriptor3D(path, JSON.parse(text));
      checkBindings(new DataReader(descriptor.gltf, path));
      return descriptor;
    },
    catch: failure(path),
  });
  const gltf = new DataReader(descriptor.gltf, path);
  const bufferBytes = gltf.optional(
    "buffers",
    (f) => f.list().reduce((sum, buffer) => sum + buffer.at("byteLength").integer(), 0),
    0,
  );
  if (descriptor.imageBytes === undefined && gltf.optional("images", (f) => f.list().length, 0))
    return yield* Effect.fail(
      new Error(path + ": missing decoded image budget, rebuild the model"),
    );
  const imageBytes = descriptor.imageBytes ?? 0;
  const textureCount = gltf.optional("textures", (f) => f.list().length, 0);
  const reservation = yield* Effect.try({
    try: () =>
      budget.reserve(path, bufferBytes + imageBytes, bufferBytes + 2 * imageBytes * textureCount),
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
      gltf.optional("buffers", (f) => f.list(), []),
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
    const images = yield* Effect.forEach(
      descriptor.resources.slice(buffers.length),
      ({ path: part }) =>
        files.loadImage(part).pipe(
          Effect.mapError(failure(part)),
          Effect.tap(({ source }) => Effect.sync(() => sources.add(source))),
          // A host decode can complete after cancellation. Take ownership before delivering it.
          Effect.uninterruptible,
        ),
      { concurrency: "unbounded" },
    );
    const decoded = images.reduce((sum, image) => sum + image.width * image.height * 4, 0);
    if (descriptor.imageBytes !== undefined && decoded !== descriptor.imageBytes)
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
        parser.associations.set(texture, { textures: index });
        return texture;
      },
    }));
    // Parsing has no host I/O. Collect its allocations before an interruption can retire them.
    const model = yield* Effect.tryPromise({
      try: async () => {
        const { cloneScene, slots, animations } = await parseModel(
          loader,
          descriptor,
          gltf,
          resources,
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
        return { cloneScene, slots, clips };
      },
      catch: failure(path),
    }).pipe(Effect.uninterruptible);
    const bytes = bufferBytes + decoded;
    const shared = [...resources].filter(
      (item): item is BufferGeometry | Material =>
        item instanceof BufferGeometry || item instanceof Material,
    );
    const textures = shareModelTextures(shared.filter((item) => item instanceof Material));
    for (const texture of textures) resources.add(texture);
    reservation.publish();
    return {
      path,
      descriptor,
      ...model,
      bytes,
      resources: [...shared, ...textures],
      dispose,
      references: 1,
    } satisfies ModelSource;
  }).pipe(Effect.onError(() => Effect.sync(dispose)));
});
