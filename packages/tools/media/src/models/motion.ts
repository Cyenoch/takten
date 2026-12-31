import {
  Logger,
  NodeIO,
  type AnimationChannel,
  type Node,
  type GLTF,
  type Document,
} from "@gltf-transform/core";
import {
  readMotion,
  resolveMotionTargets,
  type MotionDocument,
  type MotionClip,
  type MotionInspection,
  type MotionTarget,
  type MotionTrack,
} from "@takten/animation/motion";
import {
  checkProfile,
  extensions,
  readModelDocument,
  selectors,
  validateModelBytes,
} from "./profile";
import { generateModelTangents } from "./geometryBake";

export type { MotionInspection } from "@takten/animation/motion";

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const digest = (bytes: Uint8Array | string) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export function targetIds(nodes: Node[]) {
  const counts = new Map<string, number>();
  for (const node of nodes) counts.set(node.getName(), (counts.get(node.getName()) ?? 0) + 1);
  return nodes.map((node, i) => {
    const label = node.getName();
    if (
      label &&
      counts.get(label) === 1 &&
      !Object.hasOwn(Object.prototype, label) &&
      !/\p{Cc}/u.test(label)
    )
      return label;
    let id = "node_" + i;
    while (counts.has(id)) id += "_";
    return id;
  });
}

function trackOf(channel: AnimationChannel, target: string): MotionTrack {
  const sampler = channel.getSampler()!;
  const input = sampler.getInput()!;
  const output = sampler.getOutput()!;
  const path = channel.getTargetPath()!;
  const interpolation = sampler.getInterpolation();
  const cubic = interpolation === "CUBICSPLINE";
  const stride = cubic ? 3 : 1;
  const size = output.getCount() / (stride * input.getCount());
  const read = (index: number): number[] =>
    path === "weights"
      ? Array.from({ length: size }, (_, i) => output.getScalar(index * size + i))
      : output.getElement(index, []);
  const keys = Array.from({ length: input.getCount() }, (_, i) => {
    const time = input.getScalar(i);
    return cubic
      ? { time, inTangent: read(i * 3), value: read(i * 3 + 1), outTangent: read(i * 3 + 2) }
      : { time, value: read(i) };
  });
  return { target, path, interpolation, keys };
}

// glTF Transform decomposes every matrix on read. Keep unedited matrices verbatim on output.
class MotionIO extends NodeIO {
  readonly matrices = new Map<number, number[]>();
  override async writeJSON(document: Document, options?: Parameters<NodeIO["writeJSON"]>[1]) {
    const output = await super.writeJSON(document, options);
    const nodes = document.getRoot().listNodes();
    // The glTF Transform writer indexes node references in root.listNodes() order.
    if (
      nodes.length !== (output.json.nodes?.length ?? 0) ||
      nodes.some((node, i) => node.getName() !== (output.json.nodes![i]!.name ?? ""))
    ) {
      throw new Error("GLB writer changed source node order");
    }
    for (const [index, matrix] of this.matrices) {
      const node = output.json.nodes![index]!;
      delete node.translation;
      delete node.rotation;
      delete node.scale;
      node.matrix = matrix;
    }
    return output;
  }
}

export async function openMotion(bytes: Uint8Array, model: string) {
  await validateModelBytes(bytes, undefined, "source");
  const io = new MotionIO()
    .registerExtensions(extensions)
    .setLogger(new Logger(Logger.Verbosity.ERROR));
  const input = await io.binaryToJSON(bytes);
  const { json } = input;
  for (const [i, node] of (json.nodes ?? []).entries())
    if (node.matrix) io.matrices.set(i, node.matrix);
  const checkValues = checkProfile(json);
  const scenes = selectors(json.scenes!, "scenes", "scene");
  const names = selectors(json.animations ?? [], "animations", "clip");
  const document = await readModelDocument(io, input);
  const root = document.getRoot();
  checkValues(root);
  const nodes = root.listNodes();
  const ids = targetIds(nodes);
  const idOf = new Map(nodes.map((node, i) => [node, ids[i]!]));
  const targets: Record<string, MotionTarget> = Object.create(null);
  const externalIds = new Map<string, MotionTarget>();
  const duplicates = new Set<string>();
  for (const [index, node] of nodes.entries()) {
    const mesh = node.getMesh();
    const count = mesh?.listPrimitives()[0]?.listTargets().length ?? 0;
    const weights = node.getWeights().length ? node.getWeights() : mesh?.getWeights();
    const parent = node.getParentNode();
    const extras = node.getExtras();
    const externalId = extras.taktenId ?? extras.id;
    targets[ids[index]!] = {
      index,
      label: node.getName(),
      role: mesh ? "mesh" : "node",
      ...(parent && { parent: idOf.get(parent)! }),
      scenes: [],
      skins: [],
      restLocal: {
        translation: [...node.getTranslation()],
        rotation: [...node.getRotation()],
        scale: [...node.getScale()],
        ...(count > 0 && {
          weights: weights?.length ? [...weights] : Array<number>(count).fill(0),
        }),
      },
    };
    if (typeof externalId === "string" && externalId) {
      if (externalIds.has(externalId)) duplicates.add(externalId);
      else externalIds.set(externalId, targets[ids[index]!]!);
    }
  }
  for (const [id, target] of externalIds) if (!duplicates.has(id)) target.externalId = id;
  for (const [skin, source] of root.listSkins().entries()) {
    const inverse = source.getInverseBindMatrices();
    for (const [slot, joint] of source.listJoints().entries()) {
      const target = targets[idOf.get(joint)!]!;
      target.role = "joint";
      target.skins.push({
        skin,
        slot,
        inverseBind: inverse ? inverse.getElement(slot, []) : [...identity],
      });
    }
  }
  for (const [i, scene] of root.listScenes().entries()) {
    const members = new Set<Node>();
    scene.traverse((node) => {
      members.add(node);
      targets[idOf.get(node)!]!.scenes.push(scenes[i]!);
    });
    for (const member of members) {
      const skin = member.getSkin();
      const skeleton = skin?.getSkeleton();
      if (
        (skeleton && !members.has(skeleton)) ||
        skin?.listJoints().some((joint) => !members.has(joint))
      ) {
        throw new Error(model + " " + scenes[i] + " " + idOf.get(member) + ": skin outside scene");
      }
    }
  }
  const clips: Record<string, MotionClip> = Object.create(null);
  const defaultScene = scenes[json.scene ?? 0]!;
  for (const [i, animation] of root.listAnimations().entries()) {
    const name = names[i]!;
    const tracks = animation
      .listChannels()
      .map((channel) => trackOf(channel, idOf.get(channel.getTargetNode()!)!));
    const scene = [defaultScene, ...scenes].find((label) =>
      tracks.every((t) => targets[t.target]!.scenes.includes(label)),
    );
    if (!scene) throw new Error(model + " " + name + ": no scene contains all channel targets");
    const duration = tracks.reduce((end, t) => Math.max(end, t.keys.at(-1)!.time), 0);
    clips[name] = {
      name,
      scene,
      duration,
      tracks,
      source: { selector: name, digest: digest(JSON.stringify(tracks)) },
    };
  }
  const hash = digest(bytes);
  const inspection: MotionInspection = {
    model,
    digest: hash,
    scenes,
    defaultScene,
    targets,
    clips,
    rig: { kind: "imported", digest: hash, supplied: names, targets },
  };
  return { inspection, io, document, aliases: names };
}

/** Original names and node indices, before compileModel assigns runtime aliases. */
export async function inspectMotion(bytes: Uint8Array, model: string): Promise<MotionInspection> {
  return (await openMotion(bytes, model)).inspection;
}

function writeTrack(
  document: Document,
  animation: ReturnType<Document["createAnimation"]>,
  node: Node,
  track: MotionTrack,
  end?: number,
) {
  const buffer = document.getRoot().listBuffers()[0] ?? document.createBuffer();
  const cubic = track.interpolation === "CUBICSPLINE";
  const times = track.keys.map((key) => key.time);
  const values = track.keys.flatMap((key) =>
    cubic ? [...key.inTangent!, ...key.value, ...key.outTangent!] : key.value,
  );
  if (end !== undefined) {
    const last = track.keys.at(-1)!.value;
    times.push(end);
    if (cubic) {
      values.fill(0, values.length - last.length);
      const zeros = last.map(() => 0);
      values.push(...zeros, ...last, ...zeros);
    } else values.push(...last);
  }
  const type: GLTF.AccessorType =
    track.path === "weights" ? "SCALAR" : track.path === "rotation" ? "VEC4" : "VEC3";
  const input = document
    .createAccessor()
    .setType("SCALAR")
    .setArray(new Float32Array(times))
    .setBuffer(buffer);
  const output = document
    .createAccessor()
    .setType(type)
    .setArray(new Float32Array(values))
    .setBuffer(buffer);
  const sampler = document
    .createAnimationSampler()
    .setInput(input)
    .setOutput(output)
    .setInterpolation(track.interpolation);
  animation
    .addSampler(sampler)
    .addChannel(
      document
        .createAnimationChannel()
        .setSampler(sampler)
        .setTargetNode(node)
        .setTargetPath(track.path),
    );
}

export async function applyMotion(
  bytes: Uint8Array,
  motion: MotionDocument,
): Promise<{ bytes: Uint8Array; targets: Record<string, number> }> {
  const { model, rig, clips } = readMotion(motion, motion.model);
  const { document, inspection, io, aliases } = await openMotion(bytes, model);
  const root = document.getRoot();
  const nodes = root.listNodes();
  let resolved: Record<string, number>;
  try {
    resolved = resolveMotionTargets(rig, inspection);
  } catch (error) {
    const users = Object.entries(clips).flatMap(([id, clip]) =>
      clip.tracks.map((t) => id + "." + t.target + "." + t.path),
    );
    throw new Error(model + ": " + String(error) + " (tracks: " + users.join(", ") + ")", {
      cause: error,
    });
  }
  // Freeze original selectors before a new name can change an unnamed clip's alias.
  root.listAnimations().forEach((animation, i) => animation.setName(aliases[i]!));
  for (const [id, clip] of Object.entries(clips)) {
    const where = model + " clips." + id;
    if (Object.hasOwn(inspection.clips, clip.name))
      throw new Error(where + ": duplicate supplied selector " + clip.name);
    if (!clip.tracks.length) throw new Error(where + ": delivery requires at least one key");
    const animation = document.createAnimation(clip.name);
    const extend = !clip.tracks.some((t) => t.keys.at(-1)!.time === clip.duration);
    for (const [i, track] of clip.tracks.entries()) {
      const index = resolved[track.target]!;
      const node = nodes[index]!;
      const at = where + " " + track.target + "." + track.path;
      if (!inspection.scenes.includes(clip.scene))
        throw new Error(at + ": missing scene " + clip.scene);
      const matrix = io.matrices.get(index);
      if (matrix && track.path !== "weights") {
        const check = node.getMatrix();
        if (
          node.getScale().some((s) => !(s > 0)) ||
          matrix.some(
            (v, i) =>
              !Number.isFinite(check[i]) ||
              Math.abs(v - check[i]!) > 1e-6 * Math.max(1, Math.abs(v)),
          )
        ) {
          throw new Error(
            at + ": reflected, singular or sheared matrix; supply an explicit local TRS",
          );
        }
        io.matrices.delete(index);
      }
      writeTrack(document, animation, node, track, extend && i === 0 ? clip.duration : undefined);
    }
  }
  generateModelTangents(document);
  const encoded = await io.writeBinary(document);
  await validateModelBytes(encoded);
  return { bytes: encoded, targets: resolved };
}
