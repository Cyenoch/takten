import {
  Logger,
  NodeIO,
  VertexLayout,
  type Document,
  type JSONDocument,
  type Node,
  type Primitive,
} from "@gltf-transform/core";
import { EXTMeshoptCompression } from "@gltf-transform/extensions";
import { imageSize, readModelDescriptor3D } from "@takten/assets";
import type { ModelLevel } from "@takten/build/model-level";

import type { AstcOptions } from "../textures/astc";
import { planModelMips, bakeModelMips, type ModelSibling } from "./imageMips";
import { animationData, type AnimationInputs } from "./animationData";
import { compileOutfits } from "./outfit";
import { generateModelTangents, optimizeGeometry } from "./geometryBake";
import {
  checkProfile,
  extensions,
  readModelDocument,
  selectors,
  splitTextureRoles,
  validateModelBytes,
} from "./profile";

function parts(path: string, source: Uint8Array, { json, resources }: JSONDocument) {
  const hash = new Bun.CryptoHasher("sha256").update(source);
  const buffers = (json.buffers ?? []).filter((buffer) => buffer.uri);
  const files = [...buffers, ...(json.images ?? [])].map((item, index) => {
    const bytes = item.uri && resources[item.uri];
    if (!bytes) throw new Error(`resources[${index}]: missing "${item.uri}"`);
    const extension = "mimeType" in item ? (item.mimeType === "image/png" ? "png" : "jpg") : "bin";
    item.uri = `${index}.${extension}`;
    hash.update(bytes);
    return { uri: item.uri, bytes };
  });
  const revision = hash.update(JSON.stringify(json)).digest("hex").slice(0, 32);
  return files.map(({ uri, bytes }) => ({ uri, path: `${path}.parts/${revision}/${uri}`, bytes }));
}

export async function openModel(bytes: Uint8Array) {
  await validateModelBytes(bytes, undefined, "source");
  const io = new NodeIO()
    .registerExtensions(extensions)
    .setLogger(new Logger(Logger.Verbosity.ERROR));
  const input = await io.binaryToJSON(bytes);
  const source = input.json;
  const checkValues = checkProfile(source);
  const scenes = selectors(source.scenes!, "scenes", "scene");
  const materials = selectors(source.materials ?? [], "materials", "material");
  const names = selectors(source.animations ?? [], "animations", "clip");
  const document = await readModelDocument(io, input);
  const root = document.getRoot();
  for (const [i, image] of root.listTextures().entries()) {
    // NodeIO also resolves the media type carried by an embedded data URI.
    if (!["image/png", "image/jpeg"].includes(image.getMimeType())) {
      throw new Error(`images[${i}].mimeType: expected embedded PNG or JPEG`);
    }
  }
  checkValues(root);
  const defaultScene = scenes[source.scene ?? 0]!;
  return { io, document, root, scenes, defaultScene, names, materials };
}

/** Produce one ordinary GLB for a selected look, retaining the rig and all animation channels. */
export async function bakeSkinnedOutfit3D(bytes: Uint8Array, outfit: number) {
  const { io, document } = await openModel(bytes);
  compileOutfits(document, outfit);
  generateModelTangents(document);
  const result = await io.writeBinary(document);
  await validateModelBytes(result);
  return result;
}

export type ModelCompression = "none" | "quantize" | "meshopt" | "auto";

function payloadBytes({ json }: JSONDocument) {
  return (
    Buffer.byteLength(JSON.stringify(json)) +
    (json.buffers ?? []).reduce((sum, buffer) => sum + (buffer.uri ? buffer.byteLength : 0), 0)
  );
}

async function encodeGeometry(
  io: NodeIO,
  document: Document,
  generated: Primitive[],
  mode: ModelCompression,
) {
  const write = async () => ({
    ...(await io.writeJSON(document)),
    generatedTangentBytes: generated.reduce(
      (sum, primitive) => sum + primitive.getAttribute("TANGENT")!.getByteLength(),
      0,
    ),
  });
  if (mode === "none" || !document.getRoot().listMeshes().length) return write();
  const { MeshoptEncoder } = await import("meshoptimizer/encoder");
  await MeshoptEncoder.ready;
  const original = mode === "auto" ? await write() : undefined;
  optimizeGeometry(document, generated, MeshoptEncoder);
  io.setVertexLayout(VertexLayout.SEPARATE);
  if (mode === "quantize") return write();
  const quantized = mode === "auto" ? await write() : undefined;
  document.createExtension(EXTMeshoptCompression).setRequired(true);
  io.registerDependencies({ "meshopt.encoder": MeshoptEncoder });
  const compressed = await write();
  if (!original || !quantized) return compressed;
  return [original, quantized, compressed].reduce((best, next) =>
    payloadBytes(next) < payloadBytes(best) ? next : best,
  );
}

export async function compileModel(
  path: string,
  bytes: Uint8Array,
  animation?: AnimationInputs,
  level?: ModelLevel,
  astc?: AstcOptions,
  compression: ModelCompression = "none",
  signal?: AbortSignal,
) {
  const source = await openModel(bytes);
  const { io, names } = source;
  compileOutfits(source.document);
  // Assign selectors before extracting a scene, including aliases of unnamed slots.
  source.root.listScenes().forEach((scene, i) => scene.setName(source.scenes[i]!));
  source.root.listMaterials().forEach((material, i) => material.setName(source.materials[i]!));
  const { document, bindings } = level
    ? await (await import("./simplify")).simplifyModel(source.document, level)
    : { document: source.document };
  const root = document.getRoot();
  const generated = generateModelTangents(document);
  const scenes = root.listScenes().map((scene) => scene.getName());
  const defaultScene = level?.scene ?? source.defaultScene;
  const materials = root.listMaterials().map((material) => material.getName());
  const modelAnimation = animation && animationData(root, scenes, defaultScene, names, animation);
  const nodeNames = root.listNodes().map((node, index) => {
    const display = node.getName();
    node.setName("node_" + (bindings?.get(node) ?? index));
    return display;
  });
  const members = root.listScenes().map((scene, i) => {
    const nodes = new Set<Node>();
    scene.traverse((node) => nodes.add(node));
    for (const node of nodes) {
      const skin = node.getSkin();
      if (!skin) continue;
      const skeleton = skin.getSkeleton();
      if (
        (skeleton && !nodes.has(skeleton)) ||
        skin.listJoints().some((joint) => !nodes.has(joint))
      ) {
        throw new Error(`scenes[${i}] ${node.getName()}.skin: skeleton or joint outside scene`);
      }
    }
    return nodes;
  });
  const clips = root.listAnimations().map((animation, i) => {
    const name = names[i]!;
    animation.setName(name);
    const channels = animation.listChannels();
    if (
      !members.some((scene) => channels.every((channel) => scene.has(channel.getTargetNode()!)))
    ) {
      throw new Error(`animations[${i}].channels: no scene contains all targets of "${name}"`);
    }
    let duration = 0;
    for (const channel of channels) {
      const input = channel.getSampler()!.getInput()!;
      duration = Math.max(duration, input.getScalar(input.getCount() - 1));
    }
    return { name, duration };
  });
  // Three uploads an interleaved view once per component type. Even core glTF
  // can combine float positions with normalized integer colors or UVs.
  const mixed = root.listMeshes().some((mesh) =>
    mesh.listPrimitives().some((primitive) => {
      const types = primitive.listAttributes().map((attribute) => attribute.getComponentType());
      return new Set(types).size > 1;
    }),
  );
  if (mixed || document.hasExtension("KHR_mesh_quantization"))
    io.setVertexLayout(VertexLayout.SEPARATE);
  const output = await encodeGeometry(io, document, generated, compression);
  const gltf = output.json;
  splitTextureRoles(gltf);
  const plan = astc && planModelMips(gltf, astc);
  const files = parts(path, bytes, output);
  const bufferCount = files.length - (gltf.images?.length ?? 0);
  const encoded = JSON.stringify(gltf);
  const resources = Object.fromEntries(files.map(({ uri, bytes }) => [uri, bytes]));
  await validateModelBytes(Buffer.from(encoded), resources);
  if (gltf.extensionsUsed?.includes(EXTMeshoptCompression.EXTENSION_NAME)) {
    // The validator cannot inspect compressed streams. Validate a real decode too.
    const decoded = await readModelDocument(io, { json: JSON.parse(encoded), resources });
    await validateModelBytes(await io.writeBinary(decoded));
  }
  const descriptor = readModelDescriptor3D(path, {
    version: 1,
    gltf,
    scenes,
    defaultScene,
    materials,
    clips,
    nodeNames,
    bounds: null,
    ...(output.generatedTangentBytes && { generatedTangentBytes: output.generatedTangentBytes }),
    imageBytes: files.slice(bufferCount).reduce((sum, file) => {
      const size = imageSize(file.bytes);
      if (!size) throw new Error(path + ": missing image dimensions for " + file.uri);
      return sum + size.width * size.height * 4;
    }, 0),
    resources: files.map(({ uri, path }) => ({ uri, path })),
  });
  const siblings: ModelSibling[] = files.map(({ path, bytes }) => ({ path, bytes }));
  if (astc && plan) await bakeModelMips(siblings.slice(bufferCount), plan, astc, signal);
  return {
    descriptor,
    siblings,
    modelAnimation,
  };
}
