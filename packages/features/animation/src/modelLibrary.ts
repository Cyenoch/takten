import type { Clip } from "./clip";
import { modelLeaves, type Machine } from "./machine";
import type { ModelBindingData, ModelSceneData, ModelTakeData } from "./modelData";

const sceneKeys = new WeakMap<ModelSceneData, string>();

/** Compare authored fields in a fixed order, including target IDs and socket offsets. */
export function sceneKey(scene: ModelSceneData): string {
  let key = sceneKeys.get(scene);
  if (key === undefined) {
    key = JSON.stringify(scene, [
      "name",
      "nodes",
      "sockets",
      "id",
      "index",
      "parent",
      "node",
      "translation",
      "rotation",
      "scale",
      "weights",
    ]);
    sceneKeys.set(scene, key);
  }
  return key;
}

export function machineModel(
  machine: Machine,
  clipOf: (handle: number) => Pick<Clip, "name" | "model"> | undefined,
): ModelBindingData | null {
  let model: ModelBindingData | null = null;
  for (const state of machine.states)
    for (const leaf of modelLeaves(state.motion)) {
      const clip = leaf.take ?? clipOf(leaf.clip);
      if (!clip?.model) continue;
      const { source, scene } = clip.model;
      if (model && (model.source !== source || sceneKey(model.scene) !== sceneKey(scene))) {
        throw new Error(
          `[animation] ${machine.name} state "${state.name}" clip "${clip.name}": incompatible model or scene ${source} "${scene.name}", expected ${model.source} "${model.scene.name}"`,
        );
      }
      if (!model || clip.model.rootMotion) model = clip.model;
    }
  return model;
}

/** Separate compiled files may carry the same immutable scene and take with different masks. */
export function shareModelTables() {
  const scenes = new Map<string, ModelSceneData>();
  const takes = new Map<string, ModelTakeData>();
  return (clip: Clip): Clip => {
    const model = clip.model;
    if (!model) return clip;
    const { source, scene, take } = model;
    const sceneId = JSON.stringify([source, scene.name]);
    const takeId = JSON.stringify([source, take.name]);
    const knownScene = scenes.get(sceneId);
    const knownTake = takes.get(takeId);
    if (!knownScene || sceneKey(knownScene) !== sceneKey(scene)) scenes.set(sceneId, scene);
    if (!knownTake || (knownTake !== take && JSON.stringify(knownTake) !== JSON.stringify(take)))
      takes.set(takeId, take);
    return { ...clip, model: { ...model, scene: scenes.get(sceneId)!, take: takes.get(takeId)! } };
  };
}
