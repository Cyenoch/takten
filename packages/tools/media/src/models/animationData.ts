import type { Accessor, Node, Root } from "@gltf-transform/core";
import type { ModelAnimationData, ModelNodeData } from "@takten/animation/documents";
import type { MotionDocument } from "@takten/animation/motion";

import { targetIds } from "./motion";

export interface AnimationInputs {
  readonly takes?: MotionDocument["clips"];
  readonly targets?: Readonly<Record<string, number>>;
  readonly sockets?: MotionDocument["sockets"];
}

function values(accessor: Accessor): number[] {
  if (!accessor.getNormalized()) return Array.from(accessor.getArray()!);
  const values: number[] = [];
  const element: number[] = [];
  for (let i = 0; i < accessor.getCount(); i++) {
    values.push(...accessor.getElement(i, element));
  }
  return values;
}

/** Resolve the gameplay pose against the actual delivered accessors before assigning render aliases. */
export function animationData(
  root: Root,
  scenes: readonly string[],
  defaultScene: string,
  clips: readonly string[],
  { targets = {}, sockets = {}, takes = {} }: AnimationInputs,
): ModelAnimationData {
  const nodes = root.listNodes();
  const indices = new Map(nodes.map((node, index) => [node, index]));
  const ids = targetIds(nodes);
  const resolved = new Map<number, string>();
  for (const [id, index] of Object.entries(targets)) resolved.set(index, id);
  const reserved = new Set(resolved.values());
  for (let i = 0; i < nodes.length; i++) {
    const id = resolved.get(i);
    if (id) ids[i] = id;
    else if (reserved.has(ids[i]!)) {
      throw new Error(
        `nodes[${i}] conflicts with remapped target "${ids[i]}". Remap it explicitly.`,
      );
    }
  }
  const pose = (node: Node): ModelNodeData => {
    const index = indices.get(node)!;
    const parent = node.getParentNode();
    const mesh = node.getMesh();
    const count = mesh?.listPrimitives()[0]?.listTargets().length ?? 0;
    const weights = node.getWeights().length ? node.getWeights() : mesh?.getWeights();
    return {
      id: ids[index]!,
      index,
      parent: parent ? indices.get(parent)! : -1,
      translation: [...node.getTranslation()],
      scale: [...node.getScale()],
      rotation: [...node.getRotation()],
      ...(count && { weights: weights?.length ? [...weights] : Array<number>(count).fill(0) }),
    };
  };
  return {
    defaultScene,
    scenes: root.listScenes().map((scene, i) => {
      const members: ModelNodeData[] = [];
      scene.traverse((node) => members.push(pose(node)));
      const included = new Set(members.map(({ index }) => index));
      const attachments = Object.entries(sockets).flatMap(([id, socket]) => {
        const node = targets[socket.target];
        if (node === undefined) throw new Error(`sockets.${id}: missing target ${socket.target}`);
        if (!included.has(node)) return [];
        return [
          {
            id,
            node,
            translation: socket.translation,
            rotation: socket.rotation ?? [0, 0, 0, 1],
            scale: [1, 1, 1],
          },
        ];
      });
      return {
        name: scenes[i]!,
        nodes: members,
        ...(attachments.length && { sockets: attachments }),
      };
    }),
    clips: root.listAnimations().map((animation, i) => {
      let duration = 0;
      const channels = animation.listChannels().map((channel) => {
        const sampler = channel.getSampler()!;
        const times = values(sampler.getInput()!);
        duration = Math.max(duration, times.at(-1)!);
        return {
          node: indices.get(channel.getTargetNode()!)!,
          path: channel.getTargetPath()!,
          interpolation: sampler.getInterpolation(),
          times,
          values: values(sampler.getOutput()!),
        };
      });
      const id = Object.keys(takes).find((key) => takes[key]!.name === clips[i]);
      return { ...(id && { id }), name: clips[i]!, duration, channels };
    }),
  };
}
