import { Logger, NodeIO, VertexLayout, type JSONDocument, type Node } from "@gltf-transform/core";
import { imageSize, readModelDescriptor3D } from "@takten/assets";

import { animationData, type AnimationInputs } from "./animationData";
import {
  checkInstances,
  checkProfile,
  extensions,
  selectors,
  splitTextureRoles,
  validateModelBytes,
} from "./profile";

function parts(path: string, source: Uint8Array, { json, resources }: JSONDocument) {
  const hash = new Bun.CryptoHasher("sha256").update(source);
  const files = [...(json.buffers ?? []), ...(json.images ?? [])].map((item, index) => {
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
  await validateModelBytes(bytes);
  const io = new NodeIO()
    .registerExtensions(extensions)
    .setLogger(new Logger(Logger.Verbosity.ERROR));
  const input = await io.binaryToJSON(bytes);
  const source = input.json;
  checkProfile(source);
  const checkValues = checkInstances(source);
  const scenes = selectors(source.scenes!, "scenes", "scene");
  const materials = selectors(source.materials ?? [], "materials", "material");
  const names = selectors(source.animations ?? [], "animations", "clip");
  const document = await io.readJSON(input);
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

export async function compileModel(path: string, bytes: Uint8Array, animation?: AnimationInputs) {
  const { io, document, root, scenes, defaultScene, names, materials } = await openModel(bytes);
  const modelAnimation = animation && animationData(root, scenes, defaultScene, names, animation);
  const nodeNames = root.listNodes().map((node, index) => {
    const display = node.getName();
    node.setName("node_" + index);
    return display;
  });
  const members = root.listScenes().map((scene, i) => {
    scene.setName(scenes[i]!);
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
  root.listMaterials().forEach((material, index) => material.setName(materials[index]!));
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
  const output = await io.writeJSON(document);
  const gltf = output.json;
  splitTextureRoles(gltf);
  const files = parts(path, bytes, output);
  const encoded = JSON.stringify(gltf);
  await validateModelBytes(
    Buffer.from(encoded),
    Object.fromEntries(files.map(({ uri, bytes }) => [uri, bytes])),
  );
  const descriptor = readModelDescriptor3D(path, {
    version: 1,
    gltf,
    scenes,
    defaultScene,
    materials,
    clips,
    nodeNames,
    bounds: null,
    imageBytes: files.slice(gltf.buffers?.length ?? 0).reduce((sum, file) => {
      const size = imageSize(file.bytes);
      if (!size) throw new Error(path + ": missing image dimensions for " + file.uri);
      return sum + size.width * size.height * 4;
    }, 0),
    resources: files.map(({ uri, path }) => ({ uri, path })),
  });
  return {
    descriptor,
    siblings: files.map(({ path, bytes }) => ({ path, bytes })),
    modelAnimation,
  };
}
