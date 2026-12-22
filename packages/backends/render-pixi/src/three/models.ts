import {
  validateModelSelection3D,
  type AssetsApi,
  type LoaderBinding,
  type ModelDescriptor3D,
} from "@takten/assets";
import type { App } from "@takten/core";
import { Read, type World } from "@takten/ecs";
import { Model3D, ModelAnimation3D, Surface3D, type ModelSample3D } from "@takten/graphics3d";
import {
  AnimationClip,
  AnimationMixer,
  type Material,
  type Object3D,
  type AnimationAction,
} from "three";

import { loadModel, localResources, type ModelFiles, type ModelSource } from "./modelLoader";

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

function checkConsumers(world: World, label: string) {
  const models = world.query(Read(Model3D));
  return (handle: number, { path, descriptor }: ModelSource) => {
    models.each((entity, model) => {
      if (model.source !== handle) return;
      const location = `${path} ${label} entity ${entity}`;
      const animation = world.has(entity, ModelAnimation3D)
        ? world.get(entity, ModelAnimation3D)
        : undefined;
      const surface = world.has(entity, Surface3D) ? world.get(entity, Surface3D) : undefined;
      validateModelSelection3D(location, descriptor, {
        scene: model.scene,
        clip: animation?.clip,
        material: surface?.slot,
        blend: surface?.alphaMode === "blend",
      });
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
): LoaderBinding<ModelSource> {
  const simulation = app.components.has(Model3D.name)
    ? checkConsumers(app.world, "world")
    : undefined;
  const presentation =
    app.hasPresentation && app.presentationComponents.has(Model3D.name)
      ? checkConsumers(app.presentation, "presentation")
      : undefined;
  const binding = assets.setLoader<ModelSource>("model3d", {
    load: (path) => loadModel(files, path),
    unload: release,
    inUse: (source) => source.references > 1,
    byteSize: (source) => source.bytes,
    fileChanged() {},
    validateReplacement(handle, source) {
      simulation?.(handle, source);
      presentation?.(handle, source);
    },
  });
  models.set(assets, binding);
  return binding;
}

export function modelDescriptor(assets: AssetsApi, handle: number): ModelDescriptor3D | undefined {
  return models.get(assets)?.get(handle)?.descriptor;
}

export interface ModelInstance {
  readonly root: Object3D;
  slot(material: Material): string | undefined;
  durationOf(clip: string): number;
  sample(pose: ModelSample3D | undefined): void;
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
  const { path, descriptor, clips } = source;
  validateModelSelection3D(path, descriptor, { scene });
  const root = source.cloneScene(descriptor.scenes.indexOf(scene || descriptor.defaultScene));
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
  let disposed = false;
  return {
    root,
    slot: (material) => source.slots.get(material),
    current: () => binding?.get(handle) === source,
    retain: () => retain(source),
    durationOf: (name) => {
      const clip = clips.get(name);
      if (!clip) throw new Error(`${path} clip: unknown clip "${name}"`);
      return clip.duration;
    },
    sample(pose) {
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
