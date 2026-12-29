import {
  ModelPose,
  type ModelBindingData,
  type ModelContribution,
  type ModelTakeData,
} from "@takten/animation";
import type { NativeSceneData, NativeSkinData } from "@takten/assets/native-model";
import type { ModelPose3D, ModelSample3D } from "@takten/graphics3d";
import { affine3D, type Affine3D, type Vec3 } from "@takten/math";
import type { NativeModelInstance, NativeModelPart, NativeOutfit } from "./spatialModel";

function writeBone(target: Float32Array, i: number, matrix: Readonly<Affine3D>) {
  const offset = i * 12;
  target[offset] = matrix.m00;
  target[offset + 1] = matrix.m01;
  target[offset + 2] = matrix.m02;
  target[offset + 3] = matrix.m03;
  target[offset + 4] = matrix.m10;
  target[offset + 5] = matrix.m11;
  target[offset + 6] = matrix.m12;
  target[offset + 7] = matrix.m13;
  target[offset + 8] = matrix.m20;
  target[offset + 9] = matrix.m21;
  target[offset + 10] = matrix.m22;
  target[offset + 11] = matrix.m23;
}

export function restPalette(skin: NativeSkinData) {
  const palette = new Float32Array(skin.length * 12);
  for (let i = 0; i < skin.length; i++) writeBone(palette, i, skin[i]!.rest);
  return palette;
}

/** Positions for explicit surface queries, in the same actor space as a draw. */
export function nativeModelPosition(out: Vec3, part: NativeModelPart, vertex: number): Vec3 {
  const { geometry, transform, palette } = part;
  const { data } = geometry;
  const offset = vertex * geometry.stride;
  const x = data.getFloat32(offset, true);
  const y = data.getFloat32(offset + 4, true);
  const z = data.getFloat32(offset + 8, true);
  if (!palette) {
    out.x = x;
    out.y = y;
    out.z = z;
    return affine3D.transformPoint(out, transform, out);
  }
  out.x = out.y = out.z = 0;
  for (let i = 0; i < 4; i++) {
    const weight = data.getUint16(offset + 44 + i * 2, true) / 65535;
    if (!weight) continue;
    const j = data.getUint16(offset + 36 + i * 2, true) * 12;
    out.x +=
      weight * (x * palette[j]! + y * palette[j + 1]! + z * palette[j + 2]! + palette[j + 3]!);
    out.y +=
      weight * (x * palette[j + 4]! + y * palette[j + 5]! + z * palette[j + 6]! + palette[j + 7]!);
    out.z +=
      weight *
      (x * palette[j + 8]! + y * palette[j + 9]! + z * palette[j + 10]! + palette[j + 11]!);
  }
  return out;
}

export function sceneBindings(
  path: string,
  scene: NativeSceneData,
  clips: readonly ModelTakeData[],
) {
  const nodes = new Map(scene.nodes.map((node) => [node.index, node]));
  const bindings = new Map<string, ModelBindingData>();
  for (const take of clips)
    if (take.channels.every(({ node }) => nodes.has(node)))
      bindings.set(take.name, { source: path, scene, take });

  function lookup(name: string) {
    const binding = bindings.get(name);
    if (!binding) throw new Error(`${path}: clip "${name}" cannot target scene "${scene.name}"`);
    return binding;
  }

  const checked = new WeakSet<ModelPose3D["sceneData"]>();
  const meshNodes = new Set(scene.parts.map((part) => part.node));
  function check(pose: ModelPose3D) {
    if (pose.scene !== scene.name)
      throw new Error(`${path}: scene "${scene.name}" cannot use pose for "${pose.scene}"`);
    if (checked.has(pose.sceneData)) return;
    for (const node of pose.sceneData.nodes) {
      const target = nodes.get(node.index);
      if (!target || target.parent !== node.parent || node.weights?.length)
        throw new Error(`${path}: incompatible pose hierarchy at node ${node.index}`);
      if (pose.source === path) continue;
      if (!meshNodes.has(node.index) && node.id !== target.id)
        throw new Error(`${path}: incompatible joint ${node.id} at node ${node.index}`);
      for (const key of ["translation", "rotation", "scale"] as const)
        if (node[key].some((v, i) => Math.fround(v) !== Math.fround(target[key][i]!)))
          throw new Error(`${path}: incompatible skin at ${node.id}.${key}`);
    }
    checked.add(pose.sceneData);
  }
  return { lookup, check };
}

export function createModelInstance(
  path: string,
  scene: NativeSceneData,
  skins: readonly NativeSkinData[],
  rest: readonly NativeModelPart[],
  outfits: readonly NativeOutfit[],
  bindings: ReturnType<typeof sceneBindings>,
  release: () => void,
): NativeModelInstance {
  const palettes = new Map<number, Float32Array>();
  const parts = rest.map((part, i) => {
    const { skin } = scene.parts[i]!;
    if (skin === undefined) return { ...part, transform: { ...part.transform } };
    let palette = palettes.get(skin);
    if (!palette) palettes.set(skin, (palette = part.palette!.slice()));
    return { ...part, palette };
  });
  const scratch = affine3D.identity();
  let owned: ModelPose | undefined;
  const layers: ModelContribution[] = [];
  function contribution(i: number, name: string, seconds: number, weight: number) {
    const binding = bindings.lookup(name);
    const layer = (layers[i] ??= { binding, phase: 0, weight, mode: "mix" });
    layer.binding = binding;
    layer.phase = binding.take.duration ? seconds / binding.take.duration : 0;
    layer.weight = weight;
  }
  function sample(input: ModelSample3D | ModelPose3D) {
    if ("nodes" in input) {
      bindings.check(input);
      // The animation plugin has already composed the skin and applied IK for this frame.
      if (input instanceof ModelPose && input.nodes.length === scene.nodes.length) return input;
      const pose = (owned ??= new ModelPose(path, scene));
      pose.reset();
      for (const node of input.nodes)
        Object.assign(pose.byIndex.get(node.index)!.local, node.local);
      pose.compose();
      return pose;
    }
    const pose = (owned ??= new ModelPose(path, scene));
    contribution(0, input.clip, input.seconds, input.clip2 ? 1 - input.weight : 1);
    if (input.clip2) contribution(1, input.clip2, input.seconds2, input.weight);
    else if (layers[1]) layers[1].weight = 0;
    pose.preview(layers);
    return pose;
  }

  const flags = outfits.reduce((mask, piece) => mask | piece.flags, 0);
  let equipped = 0;
  let state: "rest" | "posed" | "disposed" = "rest";
  return {
    parts,
    sample(input, outfit = 0) {
      if (state === "disposed") throw new Error(path + ": model instance already disposed");
      if (outfit !== equipped) {
        const unknown = (outfit & ~flags) >>> 0;
        if (unknown)
          throw new Error(
            `${path} Model3D.outfit: unknown flags ${unknown} in scene "${scene.name}"`,
          );
        for (const piece of outfits) Object.assign(parts[piece.index]!, piece.select(outfit));
        equipped = outfit;
      }
      if (!input || ("clip" in input && !input.clip)) {
        if (state === "rest") return false;
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i]!;
          if (part.palette) part.palette.set(rest[i]!.palette!);
          else Object.assign(part.transform, rest[i]!.transform);
        }
        state = "rest";
        return true;
      }
      const pose = sample(input);
      for (const [id, palette] of palettes) {
        const skin = skins[id]!;
        for (let i = 0; i < skin.length; i++) {
          const { node, inverse } = skin[i]!;
          affine3D.multiply(scratch, pose.byIndex.get(node)!.global, inverse);
          writeBone(palette, i, scratch);
        }
      }
      for (let i = 0; i < parts.length; i++) {
        const { node, skin, instanceTransform } = scene.parts[i]!;
        if (skin !== undefined) continue;
        const matrix = pose.byIndex.get(node)!.global;
        const target = parts[i]!.transform;
        if (instanceTransform) affine3D.multiply(target, matrix, instanceTransform);
        else Object.assign(target, matrix);
      }
      state = "posed";
      return true;
    },
    dispose() {
      if (state === "disposed") return;
      state = "disposed";
      release();
    },
  };
}
