import {
  Document,
  type Accessor,
  type Extension,
  type Node,
  type Primitive,
} from "@gltf-transform/core";
import { compactPrimitive, copyToDocument } from "@gltf-transform/functions";
import type { ModelLevel } from "@takten/build/model-level";
import { MeshoptSimplifier } from "meshoptimizer/simplifier";
import { textureMapping } from "./gltfGeometry";

function channels(attributes: readonly Accessor[], count: number) {
  const stride = attributes.reduce((sum, attribute) => sum + attribute.getElementSize(), 0);
  const data = new Float32Array(stride * count);
  let offset = 0;
  for (const attribute of attributes) {
    const value: number[] = [];
    for (let i = 0; i < count; i++) data.set(attribute.getElement(i, value), i * stride + offset);
    offset += attribute.getElementSize();
  }
  return data;
}

function replaceIndices(doc: Document, primitive: Primitive, indices: Uint32Array) {
  const previous = primitive.getIndices();
  const position = primitive.getAttribute("POSITION")!;
  const buffer = position.getBuffer();
  const index = previous?.clone() ?? doc.createAccessor("", buffer);
  primitive.setIndices(
    index.setArray(
      position.getCount() <= 65535 ? new Uint16Array(indices) : new Uint32Array(indices),
    ),
  );
  if (previous?.listParents().length === 1) previous.dispose();
  // compactPrimitive clones all attributes. Shared streams still have other users.
  let total = 0;
  let unique = 0;
  for (const attribute of primitive.listAttributes()) {
    total += attribute.getByteLength();
    if (attribute.listParents().length === 2) unique += attribute.getByteLength();
  }
  if (unique && new Set(indices).size * total < position.getCount() * unique)
    compactPrimitive(primitive);
}

function vertexLocks(primitive: Primitive, positions: Float32Array) {
  const heights = primitive.getAttribute("_TAKTEN_FOLIAGE")?.getArray();
  const uv = [primitive.getAttribute("TEXCOORD_0"), primitive.getAttribute("TEXCOORD_1")];
  const locks = new Uint8Array(positions.length / 3);
  if (!heights && !uv.some(Boolean)) return locks;
  const remap = MeshoptSimplifier.generatePositionRemap(positions, 3);
  for (let i = 0; i < locks.length; i++) {
    const j = remap[i]!;
    if (heights?.[i] === 0) locks[i] = 1;
    if (i === j) continue;
    for (const attr of uv) {
      const values = attr?.getArray();
      if (values && (values[2 * i] !== values[2 * j] || values[2 * i + 1] !== values[2 * j + 1]))
        locks[i] = locks[j] = 1;
    }
    if (heights && heights[i] !== heights[j]) locks[i] = locks[j] = 1;
  }
  return locks;
}

/** A constant UV and constant vertex alpha sample one value across a triangle.
 * Keep the cutout faces out of the simplifier, even if they share a branch vertex. */
function splitMask(primitive: Primitive, input: Uint32Array, locked: Uint8Array) {
  const color = primitive.getAttribute("COLOR_0");
  const alpha = color?.getElementSize() === 4 ? color.getArray() : null;
  const { uv } = textureMapping(primitive, primitive.getMaterial()!.getBaseColorTextureInfo());
  const coords = uv?.getArray();
  if (alpha) {
    const first = alpha[3];
    for (let i = 3; i < alpha.length; i += 4) {
      if (alpha[i] !== first) return { reduce: new Uint32Array(), cards: [] };
    }
  }
  if (!coords) return { reduce: input, cards: [] };
  const same = (a: number, b: number) =>
    coords[2 * a] === coords[2 * b] && coords[2 * a + 1] === coords[2 * b + 1];
  const solid: number[] = [];
  const cards: number[] = [];
  for (let i = 0; i < input.length; i += 3) {
    const a = input[i]!,
      b = input[i + 1]!,
      c = input[i + 2]!;
    if (same(a, b) && same(a, c)) solid.push(a, b, c);
    else {
      locked[a] = locked[b] = locked[c] = 1;
      cards.push(a, b, c);
    }
  }
  return { reduce: new Uint32Array(solid), cards };
}

function simplify(doc: Document, primitive: Primitive, level: ModelLevel) {
  const mode = primitive.getMaterial()?.getAlphaMode();
  if (mode === "BLEND" || primitive.getExtras().taktenParts !== undefined) return false;
  const position = primitive.getAttribute("POSITION")!;
  const count = position.getCount();
  const indices = primitive.getIndices()?.getArray();
  const input = indices
    ? new Uint32Array(indices)
    : Uint32Array.from({ length: count }, (_, i) => i);
  const positions = channels([position], count);
  const locked = vertexLocks(primitive, positions);
  const { reduce, cards } =
    mode === "MASK" ? splitMask(primitive, input, locked) : { reduce: input, cards: [] };
  const target = 3 * Math.max(1, Math.floor((reduce.length / 3) * (level.ratio ?? 0.5)));
  if (target >= reduce.length || reduce.every((i) => locked[i])) return false;
  const attributes = primitive.listAttributes().filter((a) => a !== position);
  const weights = attributes.flatMap((attribute) =>
    Array<number>(attribute.getElementSize()).fill(
      attribute === primitive.getAttribute("NORMAL") ? 0.1 : 1,
    ),
  );
  const [output] = MeshoptSimplifier.simplifyWithAttributes(
    reduce,
    positions,
    3,
    channels(attributes, count),
    weights.length,
    weights,
    locked,
    target,
    level.error,
    ["LockBorder", "ErrorAbsolute", "Permissive"],
  );
  if (!output.length || output.length === reduce.length) return false;
  const indicesOut = new Uint32Array(output.length + cards.length);
  indicesOut.set(output);
  indicesOut.set(cards, output.length);
  replaceIndices(doc, primitive, indicesOut);
  return true;
}

function selectScene(source: Document, level: ModelLevel) {
  if (!level.scene) return { document: source };
  const root = source.getRoot();
  const scene = root.listScenes().find((scene) => scene.getName() === level.scene);
  if (!scene) throw new Error(`${level.source}: unknown scene "${level.scene}"`);
  const output = new Document().setLogger(source.getLogger());
  for (const extension of root.listExtensionsUsed()) {
    const ctor = extension.constructor as new (doc: Document) => Extension;
    output.createExtension(ctor).setRequired(extension.isRequired());
  }
  // Copy the reachable graph so removed scenes cannot retain instance or image buffers.
  const copied = copyToDocument(output, source, [scene]);
  const selected = output.getRoot();
  // Quantization is declared by accessor types, with no extension properties.
  for (const extension of selected.listExtensionsUsed()) {
    if (extension.extensionName !== "KHR_mesh_quantization" && !extension.listProperties().length)
      extension.dispose();
  }
  selected.setExtras(root.getExtras()).setDefaultScene(selected.listScenes()[0]!);
  const bindings = new Map<Node, number>();
  for (const [i, node] of root.listNodes().entries()) {
    const copy = copied.get(node);
    if (copy) bindings.set(copy as Node, i);
  }
  return { document: output, bindings };
}

export async function simplifyModel(source: Document, level: ModelLevel) {
  if (source.getRoot().listSkins().length || source.getRoot().listAnimations().length)
    throw new Error(`${level.source}: a level requires a rigid, unanimated model`);
  const selected = selectScene(source, level);
  const { document } = selected;
  const root = document.getRoot();
  await MeshoptSimplifier.ready;
  let changed = false;
  for (const [i, mesh] of root.listMeshes().entries()) {
    for (const [j, primitive] of mesh.listPrimitives().entries()) {
      if (primitive.listTargets().length)
        throw new Error(
          `${level.source} meshes[${i}].primitives[${j}]: a level cannot use morph targets`,
        );
      if (simplify(document, primitive, level)) changed = true;
    }
  }
  if (!changed)
    throw new Error(`${level.source}: no reducible triangles within the requested error`);
  return selected;
}
