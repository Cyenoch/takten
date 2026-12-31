import type { AnimationsApi, ClipData, MachineData, ModelBindingData } from "@takten/animation";
import {
  DataReader,
  validateModelSelection3D,
  type AssetsApi,
  type AssetLoader,
  type LoaderBinding,
  type ModelDescriptor3D,
} from "@takten/assets";
import type { App } from "@takten/core";
import type { GpuBackend } from "@takten/render";
import { Read, type EntityId, type World } from "@takten/ecs";
import {
  defaultResidency,
  type ResidencyPolicy,
  Model3D,
  ModelAnimation3D,
  Outline3D,
  VisibilityRange3D,
  Surface3D,
  SurfaceOverride3D,
  Foliage3D,
  TerrainSurface3D,
  sampleModelPose3D,
  type ModelPose3D,
  type ModelSample3D,
} from "@takten/graphics3d";
import {
  AnimationClip,
  AnimationMixer,
  Mesh,
  type Material,
  type Object3D,
  type AnimationAction,
} from "three";

import {
  ModelBudget,
  localResources,
  meshParts,
  type ModelFiles,
  type ModelSource,
} from "./modelLoader";

interface ModelReplacement {
  readonly clips: ReadonlyMap<string, ClipData>;
  readonly machines?: ReadonlyMap<string, MachineData>;
  readonly animations: Pick<AnimationsApi, "proposedModels"> | undefined;
}

declare module "@takten/assets" {
  interface AssetReplacementMap {
    model3d: ModelReplacement;
  }
}

const models = new WeakMap<AssetsApi, LoaderBinding<ModelSource>>();

function release(source: ModelSource) {
  if (--source.references === 0) source.dispose();
}

function retain(source: ModelSource) {
  source.references++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    release(source);
  };
}

/** Check the same glTF indices and hierarchy before publishing replacements and binding clones. */
function validatePose(
  location: string,
  path: string,
  descriptor: ModelDescriptor3D,
  scene: string,
  pose: ModelPose3D | ModelBindingData,
) {
  const selected = scene || descriptor.defaultScene;
  const sceneName = "sceneData" in pose ? pose.scene : pose.scene.name;
  if (sceneName !== selected)
    throw new Error(
      `${location} scene "${selected}" cannot display ${pose.source} scene "${sceneName}"`,
    );
  const gltf = new DataReader(descriptor.gltf, location);
  const nodes = gltf.at("nodes");
  const roots = gltf.at("scenes").item(descriptor.scenes.indexOf(selected));
  const sceneData = "sceneData" in pose ? pose.sceneData : pose.scene;
  for (const { index, parent, weights, id, translation, rotation, scale } of sceneData.nodes) {
    const container = parent === -1 ? roots : nodes.item(parent);
    const members = container.optional(
      parent === -1 ? "nodes" : "children",
      (list) => list.list(),
      [],
    );
    if (!members.some((member) => member.integer() === index))
      throw new Error(
        `${location} scene "${selected}" missing posed node ${index} under parent ${parent}`,
      );
    const node = nodes.item(index);
    if (pose.source !== path) {
      if (!node.has("mesh") && descriptor.nodeNames[index] !== id)
        node.fail("incompatible skin joint " + id);
      for (const [key, rest, defaults] of [
        ["translation", translation, [0, 0, 0]],
        ["rotation", rotation, [0, 0, 0, 1]],
        ["scale", scale, [1, 1, 1]],
      ] as const) {
        const values = node.optional(key, (field) => field.list().map((v) => v.number()), [
          ...defaults,
        ]);
        if (
          values.length !== rest.length ||
          values.some((v, i) => Math.fround(v) !== Math.fround(rest[i]!))
        )
          node.fail("incompatible skin " + id + "." + key);
      }
    }
    if (!node.has("mesh")) {
      if (weights?.length) node.fail("missing morph mesh");
      continue;
    }
    const mesh = gltf.at("meshes").item(node.at("mesh").integer());
    for (const primitive of mesh.at("primitives").list()) {
      const count = primitive.optional("targets", (list) => list.list().length, 0);
      if (count !== (weights?.length ?? 0))
        primitive.fail(`node ${index} requires ${weights?.length ?? 0} morph weights`);
    }
  }
}

function checkConsumers(
  world: World,
  label: string,
  assets: AssetsApi,
  components: App["components"],
) {
  const consumers = world.query(Read(Model3D));
  const indexed = components.has(VisibilityRange3D.name);
  return (
    handle: number,
    { path, descriptor }: ModelSource,
    proposed?: ReadonlyMap<EntityId, ModelBindingData>,
  ) => {
    consumers.each((entity, model) => {
      if (!model.source) return;
      const base =
        indexed && world.has(entity, VisibilityRange3D)
          ? world.getField(entity, VisibilityRange3D, "base")
          : 0;
      const location = `${path} ${label} entity ${entity}`;
      if (model.source === handle && model.skin && model.skin !== handle) {
        const pose = proposed?.get(entity);
        if (!pose || assets.status(model.skin).state !== "loaded") return;
        const skin = models.get(assets)?.get(model.skin);
        if (skin)
          validatePose(
            location + " skin " + skin.path,
            skin.path,
            skin.descriptor,
            model.scene,
            pose,
          );
        return;
      }
      if ((model.skin || model.source) !== handle && base !== handle) return;
      const animation = world.has(entity, ModelAnimation3D)
        ? world.get(entity, ModelAnimation3D)
        : undefined;
      const surface = world.has(entity, Surface3D) ? world.get(entity, Surface3D) : undefined;
      const outline =
        components.has(Outline3D.name) && world.has(entity, Outline3D)
          ? world.get(entity, Outline3D)
          : undefined;
      validateModelSelection3D(location, descriptor, {
        scene: model.scene,
        outfit: model.outfit,
        part: outline?.scope === "self" ? outline.part : undefined,
        clip: animation?.clip,
        material: surface?.slot,
        blend: surface?.alphaMode === "blend",
      });
      const checkSlot = (name: string, slot: string) => {
        if (slot)
          validateModelSelection3D(location + " " + name + ".slot", descriptor, {
            scene: model.scene,
            material: slot,
          });
      };
      if (components.has(SurfaceOverride3D.name) && world.has(entity, SurfaceOverride3D))
        checkSlot("SurfaceOverride3D", world.getField(entity, SurfaceOverride3D, "slot"));
      if (components.has(Foliage3D.name) && world.has(entity, Foliage3D))
        checkSlot("Foliage3D", world.getField(entity, Foliage3D, "slot"));
      if (components.has(TerrainSurface3D.name) && world.has(entity, TerrainSurface3D))
        checkSlot("TerrainSurface3D", world.getField(entity, TerrainSurface3D, "slot"));
      const pose = proposed?.get(entity) ?? sampleModelPose3D(world, entity, 1);
      if (pose) validatePose(location, path, descriptor, model.scene, pose);
      if (animation?.clip2)
        validateModelSelection3D(location + " ModelAnimation3D.clip2", descriptor, {
          scene: model.scene,
          clip: animation.clip2,
        });
    });
  };
}

export function registerModels(
  assets: AssetsApi,
  files: ModelFiles,
  app: App,
  policy: ResidencyPolicy = defaultResidency,
  backend: GpuBackend | "pending" = "webgl2",
  stageReplacement?: AssetLoader<ModelSource>["stageReplacement"],
) {
  const simulation = app.components.has(Model3D.name)
    ? checkConsumers(app.world, "world", assets, app.components)
    : undefined;
  const presentation =
    app.hasPresentation && app.presentationComponents.has(Model3D.name)
      ? checkConsumers(app.presentation, "presentation", assets, app.presentationComponents)
      : undefined;
  const budget = new ModelBudget(policy, backend);
  const binding = assets.setLoader("model3d", {
    load: (path, _needs, demand) => budget.load(files, path, demand),
    stageReplacement,
    retire: (source) => source.retire(),
    unload: release,
    inUse: (source) => source.references > 1,
    byteSize: (source) => source.bytes,
    fileChanged() {},
    interruptibleReload: true,
    validateReplacement(handle, source, related) {
      if (!related?.clips.size && !related?.machines?.size) {
        simulation?.(handle, source);
        presentation?.(handle, source);
        return;
      }
      const { path, descriptor } = source;
      for (const [file, { model }] of related.clips) {
        if (!model || model.source !== path) continue;
        const location = `${path} clip "${file}"`;
        validateModelSelection3D(location, descriptor, {
          scene: model.scene.name,
          clip: model.take.name,
        });
        validatePose(location, path, descriptor, model.scene.name, model);
      }
      const actors = new Map<EntityId, ModelBindingData>();
      const portraits = new Map<EntityId, ModelBindingData>();
      related.animations?.proposedModels(
        related.clips,
        (world, entity, model) => {
          (world === app.world ? actors : portraits).set(entity, model);
        },
        related.machines,
      );
      simulation?.(handle, source, actors);
      presentation?.(handle, source, portraits);
    },
  });
  models.set(assets, binding);
  return { ...binding, budget };
}

export function modelDescriptor(assets: AssetsApi, handle: number): ModelDescriptor3D | undefined {
  return models.get(assets)?.get(handle)?.descriptor;
}

export interface ModelInstance {
  readonly resources: ModelSource["resources"];
  readonly geometryBytes: ModelSource["geometryBytes"];
  readonly path: string;
  readonly root: Object3D;
  slot(material: Material): string | undefined;
  validatePart(part: string, entity: EntityId): void;
  durationOf(clip: string): number;
  selectOutfit(outfit: number): void;
  sample(pose: ModelSample3D | ModelPose3D | undefined): void;
  /** Checks the installed generation and records use of this handle for the current frame. */
  current(): boolean;
  retain(): () => void;
  dispose(): void;
}

export function modelInstance(
  assets: AssetsApi,
  handle: number,
  scene: string,
): ModelInstance | undefined {
  const binding = models.get(assets);
  const source = binding?.get(handle);
  if (!source) return undefined;
  return instantiateModel(source, scene, () => binding?.get(handle) === source);
}

/** A staged candidate has the same meshes and pose bindings as an installed model. */
export function instantiateModel(
  source: ModelSource,
  scene: string,
  current: () => boolean,
): ModelInstance {
  const { path, descriptor, clips } = source;
  validateModelSelection3D(path, descriptor, { scene });
  const selected = scene || descriptor.defaultScene;
  const { root, nodes, skeletons, outfits } = source.cloneScene(
    descriptor.scenes.indexOf(selected),
  );
  const flags = outfits.reduce((mask, piece) => mask | piece.views.flags, 0);
  let equipped = 0;
  let validatedPart: string | undefined;
  const resources = new Set<{ dispose(): void }>();
  localResources(root, resources);
  const detach = retain(source);
  const mixer = new AnimationMixer(root);
  const actions = new Map<string, AnimationAction>();
  const duplicates = new Map<string, AnimationAction>();
  function action(name: string, duplicate = false) {
    const cache = duplicate ? duplicates : actions;
    let result = cache.get(name);
    if (!result) {
      validateModelSelection3D(path, descriptor, { scene, clip: name });
      const clip = clips.get(name)!;
      // clipAction caches by UUID. The second playhead can share tracks but needs a new UUID.
      result = mixer.clipAction(
        duplicate ? new AnimationClip(name, clip.duration, clip.tracks) : clip,
      );
      cache.set(name, result);
    }
    return result;
  }
  let first: AnimationAction | undefined;
  let second: AnimationAction | undefined;
  // Morph weights on a multi-primitive glTF mesh live on its primitive children.
  const morphs = new Map<number, number[][]>();
  const restore: (() => void)[] = [];
  let bound: ModelPose3D["sceneData"] | undefined;
  function resetPose() {
    for (const reset of restore) reset();
    restore.length = 0;
    morphs.clear();
    bound = undefined;
  }
  function bindPose(pose: ModelPose3D) {
    validatePose(path, path, descriptor, selected, pose);
    if (bound) resetPose();
    for (const { index, weights } of pose.nodes) {
      const node = nodes.get(index);
      if (!node) throw new Error(`${path} scene "${selected}" missing posed node ${index}`);
      const targets: number[][] = [];
      if (weights.length) {
        const parts = node instanceof Mesh ? [node] : node.children;
        for (const part of parts)
          if (part instanceof Mesh && part.morphTargetInfluences)
            targets.push(part.morphTargetInfluences);
        if (!targets.length || targets.some((target) => target.length !== weights.length))
          throw new Error(`${path} node ${index}: expected ${weights.length} morph weights`);
      }
      morphs.set(index, targets);
    }
    for (const { index } of pose.nodes) {
      const node = nodes.get(index)!;
      const position = node.position.clone();
      const rotation = node.quaternion.clone();
      const scale = node.scale.clone();
      restore.push(() => {
        node.position.copy(position);
        node.quaternion.copy(rotation);
        node.scale.copy(scale);
      });
      for (const target of morphs.get(index)!) {
        const original = target.slice();
        restore.push(() => {
          for (let i = 0; i < original.length; i++) target[i] = original[i]!;
        });
      }
    }
  }
  function applyPose(pose: ModelPose3D) {
    if (bound !== pose.sceneData) {
      bindPose(pose);
      bound = pose.sceneData;
    }
    for (const { index, local, weights } of pose.nodes) {
      const node = nodes.get(index)!;
      node.position.set(local.x, local.y, local.z);
      node.quaternion.set(local.qx, local.qy, local.qz, local.qw);
      node.scale.set(local.scaleX, local.scaleY, local.scaleZ);
      for (const target of morphs.get(index)!)
        for (let i = 0; i < weights.length; i++) target[i] = weights[i]!;
    }
  }
  let disposed = false;
  return {
    root,
    path,
    resources: source.resources,
    geometryBytes: source.geometryBytes,
    slot: (material) => source.slots.get(material),
    validatePart(part, entity) {
      if (validatedPart === part) return;
      validateModelSelection3D(`${path} entity ${entity}`, descriptor, { scene, part });
      validatedPart = part;
    },
    current,
    retain: () => retain(source),
    durationOf: (name) => {
      const clip = clips.get(name);
      if (!clip) throw new Error(`${path} clip: unknown clip "${name}"`);
      return clip.duration;
    },
    selectOutfit(outfit) {
      if (outfit === equipped) return;
      const unknown = (outfit & ~flags) >>> 0;
      if (unknown)
        throw new Error(`${path} Model3D.outfit: unknown flags ${unknown} in scene "${selected}"`);
      for (const { mesh, views } of outfits) {
        const { geometry, parts } = views.select(outfit);
        mesh.geometry = geometry;
        if (geometry.index?.count === 0) mesh.layers.disableAll();
        else mesh.layers.set(0);
        meshParts.set(mesh, parts);
      }
      equipped = outfit;
    },
    sample(pose) {
      for (const skeleton of skeletons) skeleton.dirty = true;
      if (pose && "nodes" in pose) {
        if (first || second) {
          mixer.stopAllAction();
          first = second = undefined;
        }
        applyPose(pose);
        return;
      }
      if (bound) resetPose();
      const a = pose?.clip ? action(pose.clip) : undefined;
      const b = pose?.clip && pose.clip2 ? action(pose.clip2, pose.clip === pose.clip2) : undefined;
      if (first !== a || second !== b) {
        mixer.stopAllAction();
        first = a;
        second = b;
        first?.play();
        second?.play();
      }
      if (!pose || !first) return;
      first.time = pose.seconds;
      first.paused = true;
      first.setEffectiveWeight(second ? 1 - pose.weight : 1);
      if (second) {
        second.time = pose.seconds2;
        second.paused = true;
        second.setEffectiveWeight(pose.weight);
      }
      mixer.update(0);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
      root.removeFromParent();
      for (const object of resources) object.dispose();
      detach();
    },
  };
}
