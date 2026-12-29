import { defineComponent, f64, fixedArray, u32, type EntityId, type World } from "@takten/ecs";
import {
  PoseContacts,
  type ModelContact3D,
  type ModelContactResult,
  type ResolvePartner,
} from "./modelContacts";
import type { ModelPose3D } from "@takten/graphics3d";
import { affine3D, hashString, type Affine3D } from "@takten/math";
import {
  ChannelSampler,
  identityPose,
  inverse,
  localPose,
  PoseHierarchy,
  product,
  type PoseNode,
} from "./modelCurves";
import type { LayerBlend } from "./layerPlan";
import type { ModelBindingData, ModelSceneData } from "./modelData";
import { applyModelControls, type ModelControl3D, type ModelControlResult } from "./modelIk";
import { sceneKey } from "./modelLibrary";
import { ModelRoot } from "./modelRoot";
import { advanceTime, clipTimeAt, type LoopMode } from "./time";

const CAPTURE_VALUES = 2048;
export const ModelPoseCapture = defineComponent(
  "ModelPoseCapture",
  {
    rig: u32(0),
    values: fixedArray(f64(0), CAPTURE_VALUES),
  },
  { storage: "sparse", capacity: 16 },
);

const poseFields = ["x", "y", "z", "qx", "qy", "qz", "qw", "scaleX", "scaleY", "scaleZ"] as const;
const identity = identityPose();

export interface ModelContribution {
  group?: LayerBlend | undefined;
  influence?: number;
  binding: ModelBindingData;
  phase: number;
  weight: number;
  mode: "mix" | "cover" | "add";
  interval?: ModelInterval | undefined;
  previousWeight?: number | undefined;
}

export interface ModelInterval {
  from: number;
  delta: number;
  length: number;
  loop: LoopMode;
  previousWeight?: number | undefined;
}

const rootExtractors = new WeakMap<ModelBindingData, ModelRoot>();
export function rootOf(binding: ModelBindingData): ModelRoot {
  let extractor = rootExtractors.get(binding);
  if (!extractor) rootExtractors.set(binding, (extractor = new ModelRoot(binding)));
  return extractor;
}

// Capture bytes are ordered by stable ID. A repack can reorder both the node table
// and siblings, including while a snapshot still refers to the previous generation.
const layouts = new WeakMap<ModelSceneData, { order: number[]; key: string }>();
function captureLayout(scene: ModelSceneData) {
  let layout = layouts.get(scene);
  if (layout) return layout;
  const ids = new Map(scene.nodes.map((node) => [node.index, node.id]));
  const order = scene.nodes
    .map((_, i) => i)
    .sort((a, b) => (scene.nodes[a]!.id < scene.nodes[b]!.id ? -1 : 1));
  const nodes = order.map((i) => {
    const { id, parent, translation, rotation, scale, weights } = scene.nodes[i]!;
    return [id, ids.get(parent), translation, rotation, scale, weights ?? []];
  });
  const sockets = (scene.sockets ?? [])
    .map(
      ({ id, node, translation, rotation, scale }) =>
        [id, ids.get(node), translation, rotation, scale] as const,
    )
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  layout = { order, key: JSON.stringify([scene.name, nodes, sockets]) };
  layouts.set(scene, layout);
  return layout;
}

export function modelRigKey(source: string, scene: ModelSceneData): number {
  return hashString(JSON.stringify([source, captureLayout(scene).key]));
}

export class ModelPose extends PoseHierarchy implements ModelPose3D {
  readonly scene: string;
  readonly rig: number;
  readonly sockets = new Map<string, Affine3D>();
  results: readonly ModelControlResult[] = [];
  contacts: readonly ModelContactResult[] = [];
  private solver?: PoseContacts;
  sampledChannels = 0;
  private readonly captureOrder: readonly number[];
  private readonly sample: PoseHierarchy;
  private groupPose?: PoseHierarchy;
  private readonly sampler = new ChannelSampler();
  private readonly delta = identityPose();
  private readonly weighted = identityPose();
  private readonly socketOffsets;

  constructor(
    readonly source: string,
    scene: ModelSceneData,
  ) {
    super(scene);
    this.scene = scene.name;
    this.rig = modelRigKey(source, scene);
    this.captureOrder = captureLayout(scene).order;
    this.sample = new PoseHierarchy(scene);
    this.socketOffsets = (scene.sockets ?? []).map((socket) => {
      const matrix = affine3D.identity();
      this.sockets.set(socket.id, matrix);
      return {
        matrix,
        parent: this.byIndex.get(socket.node)!,
        offset: affine3D.fromTRS(affine3D.identity(), localPose(socket)),
      };
    });
  }

  private blend(
    node: PoseNode,
    sample: PoseNode,
    weight: number,
    mode: ModelContribution["mode"],
    reference?: PoseNode,
  ) {
    const { local, weights } = node;
    const rest = reference?.local ?? node.rest;
    const restWeights = reference?.weights ?? node.restWeights;
    const next = sample.local;
    if (mode === "add") {
      if (!rest.scaleX || !rest.scaleY || !rest.scaleZ)
        throw new Error(`[animation] ${this.source} ${node.id}: zero additive reference scale`);
      local.x += (next.x - rest.x) * weight;
      local.y += (next.y - rest.y) * weight;
      local.z += (next.z - rest.z) * weight;
      local.scaleX *= 1 + (next.scaleX / rest.scaleX - 1) * weight;
      local.scaleY *= 1 + (next.scaleY / rest.scaleY - 1) * weight;
      local.scaleZ *= 1 + (next.scaleZ / rest.scaleZ - 1) * weight;
      inverse(this.delta, rest);
      product(this.delta, this.delta, next);
      affine3D.interpolate(this.weighted, identity, this.delta, weight);
      product(local, local, this.weighted);
      for (let i = 0; i < weights.length; i++)
        weights[i] = weights[i]! + weight * (sample.weights[i]! - restWeights[i]!);
      return;
    }
    if (mode === "mix") {
      node.weight += weight;
      weight /= node.weight;
    }
    affine3D.interpolate(local, local, next, weight);
    for (let i = 0; i < weights.length; i++)
      weights[i] = weights[i]! + weight * (sample.weights[i]! - weights[i]!);
  }

  /** Sample normalized take phases without a World, clocks, captures or cue delivery. */
  preview(
    layers: readonly ModelContribution[],
    controls: readonly ModelControl3D[] = [],
    contacts: readonly ModelContact3D[] = [],
  ): void {
    for (const { binding } of layers)
      if (binding.source !== this.source || sceneKey(binding.scene) !== sceneKey(this.sceneData))
        throw new Error(
          `[animation] ${this.source} cannot preview ${binding.source} scene "${binding.scene.name}"`,
        );
    this.mix(layers, 1);
    this.complete(controls, contacts);
  }

  private mix(layers: readonly ModelContribution[], alpha: number) {
    this.reset();
    this.sampledChannels = 0;
    let active: LayerBlend | undefined;
    let influence = 1;
    const applyGroup = () => {
      if (!active) return;
      for (const [index, joint] of active.joints) {
        const sample = this.groupPose!.byIndex.get(index)!;
        if (!sample.weight || !joint) continue;
        const ref = active.reference?.byIndex.get(index);
        this.blend(this.byIndex.get(index)!, sample, joint * influence, ref ? "add" : "cover", ref);
      }
    };
    for (const {
      binding,
      group,
      influence: amount = 1,
      phase,
      weight: current,
      previousWeight = current,
      mode,
      interval,
    } of layers) {
      if (group !== active) {
        applyGroup();
        active = group;
        influence = amount;
        if (group) (this.groupPose ??= new PoseHierarchy(this.sceneData)).reset();
      }
      const weight = alpha === 1 ? current : previousWeight + (current - previousWeight) * alpha;
      if (weight <= 0 || !amount) continue;
      const { mask, take } = binding;
      let t = phase;
      if (interval && alpha < 1) {
        const { from, delta, length, loop } = interval;
        t =
          clipTimeAt(
            alpha === 0 ? from : advanceTime(from, delta * alpha, length, loop),
            length,
            loop,
          ) / length;
      }
      const seconds = t * take.duration;
      const sample = this.sample;
      sample.reset();
      // Missing channels, including whole joints omitted by a clip mask, fade to the underlying pose.
      if ((group && mode !== "add") || mode === "cover") {
        const underlying = group?.reference ?? this;
        for (const node of sample.nodes) {
          if (group && !group.joints.has(node.index)) continue;
          const basis = underlying.byIndex.get(node.index)!;
          Object.assign(node.local, basis.local);
          for (let i = 0; i < node.weights.length; i++) node.weights[i] = basis.weights[i]!;
        }
      }
      for (const channel of take.channels) {
        if (group && !group.joints.get(channel.node)) continue;
        if (mask && !mask.includes(channel.node) && !binding.rootMotion) continue;
        this.sampler.sample(sample.byIndex.get(channel.node)!, channel, seconds);
        this.sampledChannels++;
      }
      if (binding.rootMotion) rootOf(binding).strip(sample);
      if (group) {
        for (const index of group.joints.keys())
          this.blend(this.groupPose!.byIndex.get(index)!, sample.byIndex.get(index)!, weight, mode);
      } else if (mask) {
        for (const index of mask)
          this.blend(this.byIndex.get(index)!, sample.byIndex.get(index)!, weight, mode);
      } else {
        for (let i = 0; i < this.nodes.length; i++)
          this.blend(this.nodes[i]!, sample.nodes[i]!, weight, mode);
      }
    }
    applyGroup();
  }

  evaluate(
    layers: readonly ModelContribution[],
    alpha: number,
    controls: readonly ModelControl3D[],
    world: World,
    entity: EntityId,
    share: number,
    contacts: readonly ModelContact3D[] = [],
    resolve?: ResolvePartner,
  ) {
    this.mix(layers, alpha);
    if (share < 1 && world.has(entity, ModelPoseCapture)) {
      world.read(entity, ModelPoseCapture, (capture) => {
        if (capture.rig !== this.rig)
          throw new Error(`[animation] entity ${entity} captured another rig`);
        let offset = 0;
        for (const index of this.captureOrder) {
          const node = this.nodes[index]!;
          for (const field of poseFields) this.weighted[field] = capture.values.get(offset++);
          affine3D.interpolate(node.local, this.weighted, node.local, share);
          for (let i = 0; i < node.weights.length; i++) {
            const previous = capture.values.get(offset++);
            node.weights[i] = previous + (node.weights[i]! - previous) * share;
          }
        }
      });
    }
    this.complete(controls, contacts, resolve);
  }

  private complete(
    controls: readonly ModelControl3D[],
    contacts: readonly ModelContact3D[],
    resolve?: ResolvePartner,
  ) {
    this.compose();
    // Keep the blended, root-stripped pose in the sampling scratch space. A capture
    // fades between these locals before applying the current controls once.
    if (controls.length || contacts.length)
      for (let i = 0; i < this.nodes.length; i++)
        Object.assign(this.sample.nodes[i]!.local, this.nodes[i]!.local);
    this.results = controls.length ? applyModelControls(this, controls) : [];
    if (contacts.length || this.solver)
      this.contacts = (this.solver ??= new PoseContacts(this)).solve(contacts, resolve);
    for (const { matrix, parent, offset } of this.socketOffsets)
      affine3D.multiply(matrix, parent.global, offset);
  }

  capture(world: World, entity: EntityId) {
    const count = this.nodes.reduce(
      (sum, node) => sum + poseFields.length + node.weights.length,
      0,
    );
    if (count > CAPTURE_VALUES)
      throw new Error(
        `[animation] entity ${entity} capture needs ${count} values, maximum ${CAPTURE_VALUES}`,
      );
    if (!world.has(entity, ModelPoseCapture)) world.add(entity, ModelPoseCapture);
    world.mutate(entity, ModelPoseCapture, (capture) => {
      capture.rig = this.rig;
      capture.values.fill(0);
      let offset = 0;
      for (const i of this.captureOrder) {
        const node = this.nodes[i]!;
        const local =
          this.results.length || this.contacts.length ? this.sample.nodes[i]!.local : node.local;
        for (const field of poseFields) capture.values.set(offset++, local[field]);
        for (const weight of node.weights) capture.values.set(offset++, weight);
      }
    });
  }
}
