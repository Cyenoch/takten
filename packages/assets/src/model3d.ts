import { utf8Length } from "@takten/platform";

import { DataReader } from "./dataReader";
import { modelBuffers3D } from "./modelBuffers";
import { fitsOutfitBatch3D, outfitFlags3D } from "./outfit";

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
  /** Combined bytes of the binary resources transferred by the platform. */
  readonly bufferBytes: number;
  /** Decoded vertex and index views, including interleaved padding, before backend widening. */
  readonly decodedBufferBytes: number;
  /** Total Meshopt output allocated during loading, including non-geometry streams. */
  readonly meshoptDecodedBytes?: number;
  /** Bytes of tangent attributes generated during compilation. */
  readonly generatedTangentBytes?: number;
}

export interface ModelSelection3D {
  readonly scene?: string;
  readonly outfit?: number;
  readonly part?: string;
  readonly clip?: string;
  readonly material?: string;
  readonly blend?: boolean;
  readonly uv?: boolean;
  readonly normal?: boolean;
}

/** A named span of final glTF index entries, or vertices for nonindexed triangles. */
export interface ModelPart3D {
  readonly part: string;
  readonly start: number;
  readonly count: number;
  /** Show only when every flag is selected. */
  readonly requires?: number;
  /** Hide when any of these flags is selected. */
  readonly coveredBy?: number;
}

type PrimitiveParts = readonly ModelPart3D[] | undefined;
const partTables = new WeakMap<ModelDescriptor3D, Map<number, PrimitiveParts[]>>();

function entries(parent: DataReader, key: string): DataReader[] {
  return parent.optional(key, (list) => list.list(), []);
}

function partName(field: DataReader) {
  const name = field.string();
  if (!name.trim() || utf8Length(name) > MODEL_SELECTOR_BYTES)
    field.fail(`expected a part name of 1–${MODEL_SELECTOR_BYTES} UTF-8 bytes`);
  return name;
}

function metadata(source: DataReader) {
  const extras = source.at("extras");
  const value = extras.value;
  return value && typeof value === "object" && !Array.isArray(value) ? extras : undefined;
}

function elementCount(gltf: DataReader, primitive: DataReader) {
  const field = primitive.has("indices")
    ? primitive.at("indices")
    : primitive.at("attributes").at("POSITION");
  const count = gltf.at("accessors").item(field.integer(0)).at("count").integer(3);
  if (count % 3 || primitive.optional("mode", (v) => v.integer(), 4) !== 4)
    field.fail("named parts require complete triangles");
  return count;
}

export function readModelPartRanges3D(list: DataReader, length: number): ModelPart3D[] {
  const ranges = list.list();
  if (ranges.length === 0) list.fail("expected at least one named range");
  let end = 0;
  const parts = ranges.map((range) => {
    range.only("part", "start", "count", "requires", "coveredBy");
    const part = partName(range.at("part"));
    const start = range.at("start").integer(end, length - 3);
    if (start % 3) range.at("start").fail("expected a triangle boundary");
    const count = range.at("count").integer(3, length - start);
    if (count % 3) range.at("count").fail("expected complete triangles");
    end = start + count;
    const requires = range.optional("requires", (field) => field.integer(1, 0xffffffff), 0);
    const coveredBy = range.optional("coveredBy", (field) => field.integer(1, 0xffffffff), 0);
    if (requires & coveredBy) range.at("coveredBy").fail("conflicts with required flags");
    return { part, start, count, ...(requires && { requires }), ...(coveredBy && { coveredBy }) };
  });
  if (!fitsOutfitBatch3D(outfitFlags3D(parts)))
    list.fail("expected at most three flags per outfit batch");
  return parts;
}

function primitiveParts(gltf: DataReader, primitive: DataReader): PrimitiveParts {
  const extras = metadata(primitive);
  if (!extras) return;
  if (extras.has("taktenParts")) {
    const list = extras.at("taktenParts");
    if (extras.has("taktenPart")) list.fail("choose either taktenPart or taktenParts");
    return readModelPartRanges3D(list, elementCount(gltf, primitive));
  }
  if (extras.has("taktenPart"))
    return [
      { part: partName(extras.at("taktenPart")), start: 0, count: elementCount(gltf, primitive) },
    ];
  return undefined;
}

// A descriptor identifies a validated delivery, even when an editor reuses the input JSON.
function partTable(model: ModelDescriptor3D, path: string) {
  const cached = partTables.get(model);
  if (cached) return cached;
  const gltf = new DataReader(model, path).at("gltf");
  const meshes = entries(gltf, "meshes").map((mesh) => {
    const primitives = mesh.at("primitives").list();
    const ranges = primitives.map((primitive) => primitiveParts(gltf, primitive));
    return { primitives, ranges, named: ranges.some(Boolean), outfit: ranges.some(outfitFlags3D) };
  });
  const parts = new Map<number, PrimitiveParts[]>();
  for (const [id, node] of entries(gltf, "nodes").entries()) {
    const extras = metadata(node);
    const name = extras?.optional("taktenPart", partName, undefined);
    if (!node.has("mesh")) {
      if (name) node.at("extras").at("taktenPart").fail("expected a mesh-bearing node");
      continue;
    }
    const mesh = meshes[node.at("mesh").integer(0, meshes.length - 1)]!;
    if (mesh.outfit && !node.has("skin")) node.at("skin").fail("outfit parts need a skinned node");
    if (name)
      parts.set(
        id,
        mesh.ranges.map(
          (ranges, i) =>
            ranges ?? [{ part: name, start: 0, count: elementCount(gltf, mesh.primitives[i]!) }],
        ),
      );
    else if (mesh.named) parts.set(id, mesh.ranges);
  }
  partTables.set(model, parts);
  return parts;
}

/** Resolve the mesh-local primitive. GLTFLoader r188 replaces instanced primitives
 * in their original mesh order, without carrying the primitive association. */
export function modelPrimitive3D(
  model: ModelDescriptor3D,
  node: number,
  association: number | undefined,
  instanceChild?: number,
): number {
  if (association !== undefined) return association;
  const gltf = new DataReader(model.gltf, "model");
  const source = gltf.at("nodes").item(node);
  if (source.has("extensions") && source.at("extensions").has("EXT_mesh_gpu_instancing")) {
    const mesh = gltf.at("meshes").item(source.at("mesh").integer(0));
    const count = mesh.at("primitives").list().length;
    if (count === 1) return 0;
    if (instanceChild !== undefined && instanceChild >= 0 && instanceChild < count)
      return instanceChild;
  }
  return source.fail("missing mesh primitive binding");
}

/** Look up validated ranges by source node and mesh-local primitive. */
export function modelParts3D(
  model: ModelDescriptor3D,
  node: number,
  primitive: number,
): readonly ModelPart3D[] | undefined {
  return partTable(model, "model").get(node)?.[primitive];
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
  const {
    physical: buffers,
    bufferBytes,
    decodedBufferBytes,
    meshoptDecodedBytes,
  } = modelBuffers3D(gltf);
  if (meshoptDecodedBytes && buffers.length !== 1)
    gltf.at("buffers").fail("a compressed model must have one physical buffer");
  if (root.has("bufferBytes")) root.at("bufferBytes").integer(bufferBytes, bufferBytes);
  if (root.has("decodedBufferBytes"))
    root.at("decodedBufferBytes").integer(decodedBufferBytes, decodedBufferBytes);
  if (root.has("meshoptDecodedBytes"))
    root.at("meshoptDecodedBytes").integer(meshoptDecodedBytes, meshoptDecodedBytes);
  const images = entries(gltf, "images");
  const parts = [...buffers, ...images];
  const resources = root.at("resources").list();
  if (parts.length !== resources.length)
    root.at("resources").fail("expected one entry per buffer and image");
  const samplers = entries(gltf, "samplers");
  for (const texture of entries(gltf, "textures")) {
    texture.at("source").integer(0, images.length - 1);
    if (texture.has("sampler")) texture.at("sampler").integer(0, samplers.length - 1);
  }
  let generation: string | undefined;
  const resolved = resources.map((resource, index) => {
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
  return {
    resources: resolved,
    bufferBytes,
    decodedBufferBytes,
    ...(meshoptDecodedBytes && { meshoptDecodedBytes }),
  };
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
  const model: ModelDescriptor3D = {
    version: 1,
    gltf: gltf.value as Record<string, unknown>,
    scenes,
    defaultScene,
    materials,
    clips,
    nodeNames,
    ...readResources(path, root, gltf),
    ...(root.has("generatedTangentBytes") && {
      generatedTangentBytes: root.at("generatedTangentBytes").integer(0, Number.MAX_SAFE_INTEGER),
    }),
    ...(root.has("imageBytes") && {
      imageBytes: root.at("imageBytes").integer(0, Number.MAX_SAFE_INTEGER),
    }),
    bounds: null,
  };
  partTable(model, path);
  return model;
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
  if (selection.outfit !== undefined)
    new DataReader(selection.outfit, path + " Model3D.outfit").integer(0, 0xffffffff);
  if (
    !selection.clip &&
    !selection.part &&
    !selection.outfit &&
    selection.material === undefined &&
    !selection.blend &&
    !selection.uv &&
    !selection.normal
  )
    return;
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
  if (selection.outfit) {
    const table = partTable(model, path);
    let flags = 0;
    for (const id of members)
      for (const parts of table.get(id) ?? []) flags |= outfitFlags3D(parts);
    const unknown = (selection.outfit & ~flags) >>> 0;
    if (unknown)
      throw new Error(`${path} Model3D.outfit: unknown flags ${unknown} in scene "${scene}"`);
  }
  if (selection.part) {
    const table = partTable(model, path);
    const found = Array.from(members).some((id) =>
      table.get(id)?.some((ranges) => ranges?.some(({ part }) => part === selection.part)),
    );
    if (!found)
      throw new Error(
        `${path} Outline3D.part: unknown part "${selection.part}" in scene "${scene}"`,
      );
  }
  if (selection.material === undefined && !selection.blend && !selection.uv && !selection.normal)
    return;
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
      if (selection.uv && !primitive.at("attributes").has("TEXCOORD_0"))
        primitive.fail(`Surface3D.slot "${selection.material}" requires TEXCOORD_0`);
      if (selection.normal && !primitive.at("attributes").has("NORMAL"))
        primitive.fail(`Surface3D.slot "${selection.material}" requires NORMAL`);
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
