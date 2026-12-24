import { ChannelSampler, PoseHierarchy } from "./modelCurves";
import type { MachineLayerDoc } from "./layerSource";
import type { ModelBindingData, ModelTakeData } from "./modelData";
import { validateModelBinding } from "./modelValidation";
import { modelLeaves, type Machine } from "./machine";
import type { Clip } from "./clip";
import { sceneKey } from "./modelLibrary";

export interface LayerBlend {
  readonly joints: ReadonlyMap<number, number>;
  readonly reference?: PoseHierarchy;
}

/** Resolve stable IDs afresh for each delivery. Node indices are local to a generation. */
export function resolveLayerBlend(
  layer: MachineLayerDoc,
  model: ModelBindingData,
  take: ModelTakeData | undefined,
  fail: (key: string, reason: string) => never,
): LayerBlend {
  const { scene } = model;
  const { mask } = layer;
  const nodes = new Map(scene.nodes.map((node) => [node.id, node.index]));
  const index = (id: string, key: string) =>
    nodes.get(id) ?? fail("mask/" + key, "unknown target " + id);
  const joints = new Map<number, number>();
  if (!mask) for (const node of scene.nodes) joints.set(node.index, 1);
  else {
    for (const id of mask.include) joints.set(index(id, "include"), 1);
    if (mask.descendants)
      for (const node of scene.nodes) if (joints.has(node.parent)) joints.set(node.index, 1);
    for (const id of mask.exclude ?? []) joints.delete(index(id, "exclude"));
    for (const [id, weight] of Object.entries(mask.weights ?? {})) {
      const target = index(id, "weights");
      if (!joints.has(target)) fail("mask/weights", id + " is outside the selected joints");
      joints.set(target, weight);
    }
    if (!joints.size) fail("mask", "empty joint selection");
  }
  if (layer.mode === "override") return { joints };
  const reference = new PoseHierarchy(scene);
  if (layer.reference !== "rest") {
    const { time } = layer.reference;
    if (!take) fail("reference/take", "missing take " + layer.reference.take);
    if (time > take.duration) fail("reference/time", "time exceeds take duration " + take.duration);
    validateModelBinding({ source: model.source, scene, take }, (_, reason) =>
      fail("reference/take", reason),
    );
    const sampler = new ChannelSampler();
    for (const channel of take.channels)
      sampler.sample(reference.byIndex.get(channel.node)!, channel, time);
  }
  for (const i of joints.keys()) {
    const node = reference.byIndex.get(i)!;
    const { scaleX, scaleY, scaleZ } = node.local;
    if (!scaleX || !scaleY || !scaleZ) fail("reference", node.id + " has zero reference scale");
  }
  return { joints, reference };
}

export interface LayerPlan {
  readonly source: MachineLayerDoc;
  readonly handle: number;
  readonly machine: Machine;
  readonly parameter: number;
  readonly sync: number;
  readonly blend: LayerBlend;
}

/** During asynchronous loading only check dependencies already present. Activation requires all of them. */
export function planLayers(
  base: Machine,
  machineOf: (id: number) => Machine | undefined,
  clipOf: (id: number) => Pick<Clip, "name" | "model"> | undefined,
  complete: boolean,
): LayerPlan[] {
  if (!base.layers?.length) return [];
  let binding: ModelBindingData | undefined;
  const result: LayerPlan[] = [];
  const takes = new Map<string, ModelBindingData>();
  const accept = (machine: Machine, location: string, overlay: boolean) => {
    for (const state of machine.states)
      for (const leaf of modelLeaves(state.motion)) {
        const clip = leaf.take ?? clipOf(leaf.clip);
        const where = location + " " + machine.name + "/states/" + state.name + "/clip";
        if (!clip && !complete) continue;
        if (!clip?.model)
          throw new Error(where + ": expected loaded model clip " + (clip?.name ?? leaf.clip));
        if (overlay && clip.model.rootMotion)
          throw new Error(where + ": only base may extract rootMotion");
        if (
          binding &&
          (binding.source !== clip.model.source ||
            sceneKey(binding.scene) !== sceneKey(clip.model.scene))
        )
          throw new Error(where + ": incompatible model " + clip.model.source);
        binding ??= clip.model;
        takes.set(clip.model.take.name, clip.model);
        if (clip.model.take.id) takes.set(clip.model.take.id, clip.model);
      }
  };
  accept(base, "[animation]", false);
  for (const [i, source] of base.layers.entries()) {
    const fail = (key: string, reason: string): never => {
      throw new Error(
        "[animation] " + base.name + "/layers/" + i + "/" + key + " (" + source.id + "): " + reason,
      );
    };
    const handle = base.handles![i]!;
    const machine = machineOf(handle);
    if (!machine) {
      if (complete) fail("machine", "missing " + source.machine);
      continue;
    }
    if (machine.layers?.length) fail("machine", "nested parallel machine " + machine.name);
    accept(machine, base.name + "/layers/" + i, true);
    if (!binding) continue;
    let reference =
      base.references && Object.hasOwn(base.references, source.id)
        ? base.references[source.id]
        : undefined;
    if (source.mode === "additive" && source.reference !== "rest" && !reference) {
      const { take } = source.reference;
      reference =
        takes.get(take) ??
        base.modelTake?.({
          library: binding.source,
          binding: binding.scene.name,
          take,
          loop: "hold",
        });
      if (!reference && !complete) continue;
    }
    if (
      reference &&
      source.mode === "additive" &&
      source.reference !== "rest" &&
      reference.take.id !== source.reference.take &&
      reference.take.name !== source.reference.take
    )
      fail("reference/take", "unexpected take " + reference.take.name);
    if (
      reference &&
      (reference.source !== binding.source || sceneKey(reference.scene) !== sceneKey(binding.scene))
    )
      fail("reference", "incompatible model revision");
    const blend = resolveLayerBlend(source, binding, reference?.take, fail);
    result.push({
      source,
      handle,
      machine,
      parameter:
        typeof source.weight === "string" ? base.parameterNames.indexOf(source.weight) : -1,
      sync:
        source.sync === undefined
          ? -1
          : source.sync === "base"
            ? 0
            : base.layers.findIndex((layer) => layer.id === source.sync) + 1,
      blend,
    });
  }
  return result;
}
