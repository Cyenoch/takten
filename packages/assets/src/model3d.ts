import { utf8Length } from "@takten/platform";

import { DataReader } from "./dataReader";

export const MODEL_SELECTOR_BYTES = 255;

/** Published under the original logical .glb path. Indices match the emitted glTF arrays. */
export interface ModelDescriptor3D {
  readonly version: 1;
  readonly gltf: Readonly<Record<string, unknown>>;
  readonly resources: readonly { readonly uri: string; readonly path: string }[];
  readonly scenes: readonly string[];
  readonly defaultScene: string;
  readonly materials: readonly string[];
  readonly clips: readonly { readonly name: string; readonly duration: number }[];
  /** Original display names. The glTF nodes use unique binding names. */
  readonly nodeNames: readonly string[];
  /** Unknown bounds must disable bounds-based rejection. */
  readonly bounds: null;
  /** Peak decoded image bytes, one RGBA8 allocation per source. */
  readonly imageBytes?: number;
}

export interface ModelSelection3D {
  readonly scene?: string;
  readonly clip?: string;
  readonly material?: string;
  readonly blend?: boolean;
}

function entries(parent: DataReader, key: string): DataReader[] {
  return parent.optional(key, (list) => list.list(), []);
}

function readSelectors(root: DataReader, key: string, definitions: DataReader[]): string[] {
  const names = new Set<string>();
  const items = root.at(key).list();
  if (definitions.length !== items.length) root.at(key).fail("selector count differs from glTF");
  return items.map((item, index) => {
    const field = key === "clips" ? item.at("name") : item;
    const name = field.string();
    if (!name || utf8Length(name) > MODEL_SELECTOR_BYTES) {
      field.fail(`expected 1–${MODEL_SELECTOR_BYTES} UTF-8 bytes`);
    }
    if (names.has(name)) field.fail(`duplicate selector "${name}"`);
    names.add(name);
    if (definitions[index]!.at("name").string() !== name) field.fail("selector differs from glTF");
    return name;
  });
}

function readResources(path: string, root: DataReader, gltf: DataReader) {
  const buffers = entries(gltf, "buffers");
  const images = entries(gltf, "images");
  const parts = [...buffers, ...images];
  const resources = root.at("resources").list();
  if (parts.length !== resources.length)
    root.at("resources").fail("expected one entry per buffer and image");
  const lengths = buffers.map((buffer) =>
    buffer.at("byteLength").integer(1, Number.MAX_SAFE_INTEGER),
  );
  for (const view of entries(gltf, "bufferViews")) {
    const buffer = view.at("buffer").integer(0, lengths.length - 1);
    const offset = view.optional("byteOffset", (field) => field.integer(0), 0);
    view.at("byteLength").integer(1, lengths[buffer]! - offset);
  }
  const samplers = entries(gltf, "samplers");
  for (const texture of entries(gltf, "textures")) {
    texture.at("source").integer(0, images.length - 1);
    if (texture.has("sampler")) texture.at("sampler").integer(0, samplers.length - 1);
  }
  let generation: string | undefined;
  return resources.map((resource, index) => {
    const part = parts[index]!;
    const uri = resource.at("uri").string();
    const image = index >= buffers.length;
    if (image && part.has("bufferView")) part.at("bufferView").fail("expected a standalone image");
    if (
      uri !== part.at("uri").string() ||
      !(image ? /^\d+\.(png|jpg)$/ : /^\d+\.bin$/).test(uri) ||
      !uri.startsWith(index + ".")
    ) {
      resource.at("uri").fail("expected the matching indexed glTF resource");
    }
    const key = resource.at("path").string();
    const revision = key.split("/").at(-2) ?? "";
    generation ??= revision;
    if (!/^[a-f0-9]+$/.test(revision) || key !== `${path}.parts/${generation}/${uri}`) {
      resource.at("path").fail("resource outside the model generation");
    }
    return { uri, path: key };
  });
}

/** Validate metadata and resource closure before any platform I/O. */
export function readModelDescriptor3D(path: string, value: unknown): ModelDescriptor3D {
  const root = new DataReader(value, path);
  root.at("version").integer(1, 1);
  const gltf = root.at("gltf");
  gltf.at("asset").at("version").oneOf(["2.0"]);
  const scenes = readSelectors(root, "scenes", gltf.at("scenes").list());
  const defaultScene = root.at("defaultScene").oneOf(scenes);
  const scene = gltf.optional("scene", (field) => field.integer(0, scenes.length - 1), 0);
  if (defaultScene !== scenes[scene]) root.at("defaultScene").fail("default differs from glTF");
  const materials = readSelectors(root, "materials", entries(gltf, "materials"));
  const clips = readSelectors(root, "clips", entries(gltf, "animations")).map((name, index) => ({
    name,
    duration: root.at("clips").item(index).at("duration").number(0),
  }));
  const nodeNames = root
    .at("nodeNames")
    .list()
    .map((name) => name.string());
  const nodes = entries(gltf, "nodes");
  if (nodeNames.length !== nodes.length) root.at("nodeNames").fail("node count differs from glTF");
  const bindings = new Set<string>();
  for (const node of nodes) {
    const name = node.at("name").string();
    if (!name || bindings.has(name)) node.at("name").fail("expected a unique animation binding");
    bindings.add(name);
  }
  if (root.at("bounds").value !== null) root.at("bounds").fail("expected null for unknown bounds");
  return {
    version: 1,
    gltf: gltf.value as Record<string, unknown>,
    scenes,
    defaultScene,
    materials,
    clips,
    nodeNames,
    resources: readResources(path, root, gltf),
    ...(root.has("imageBytes") && {
      imageBytes: root.at("imageBytes").integer(0, Number.MAX_SAFE_INTEGER),
    }),
    bounds: null,
  };
}

/** Check the selected clone before binding a clip or overriding a material. */
export function validateModelSelection3D(
  path: string,
  model: ModelDescriptor3D,
  selection: ModelSelection3D,
): void {
  const scene = selection.scene || model.defaultScene;
  const index = model.scenes.indexOf(scene);
  if (index < 0) throw new Error(`${path} Model3D.scene: unknown scene "${scene}"`);
  if (!selection.clip && selection.material === undefined && !selection.blend) return;
  const gltf = new DataReader(model.gltf, path);
  const nodes = entries(gltf, "nodes");
  const members = new Set<number>();
  const pending = entries(gltf.at("scenes").item(index), "nodes");
  while (pending.length) {
    const id = pending.pop()!.integer(0, nodes.length - 1);
    if (members.has(id)) continue;
    members.add(id);
    for (const child of entries(nodes[id]!, "children")) pending.push(child);
  }
  if (selection.clip) {
    const clip = model.clips.findIndex(({ name }) => name === selection.clip);
    if (clip < 0)
      throw new Error(`${path} clip: unknown ModelAnimation3D.clip "${selection.clip}"`);
    for (const channel of gltf.at("animations").item(clip).at("channels").list()) {
      const target = channel.at("target").at("node");
      if (!members.has(target.integer()))
        target.fail(`clip "${selection.clip}" targets a node outside scene "${scene}"`);
    }
  }
  if (selection.material === undefined && !selection.blend) return;
  const slot =
    selection.material === undefined ? undefined : model.materials.indexOf(selection.material);
  let found = false;
  for (const id of members) {
    const node = nodes[id]!;
    if (!node.has("mesh")) continue;
    const mesh = gltf.at("meshes").item(node.at("mesh").integer(0));
    for (const primitive of mesh.at("primitives").list()) {
      if (slot !== undefined && primitive.at("material").value !== slot) continue;
      found = true;
      if (
        selection.blend &&
        node.has("extensions") &&
        node.at("extensions").has("EXT_mesh_gpu_instancing")
      ) {
        node
          .at("mesh")
          .fail(
            `Surface3D.alphaMode: instanced material "${selection.material ?? "*"}" cannot use blending`,
          );
      }
    }
  }
  if (!found)
    throw new Error(
      `${path} material: no Surface3D.slot "${selection.material ?? "*"}" in scene "${scene}"`,
    );
}
