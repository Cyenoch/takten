import {
  PropertyType,
  type Accessor,
  type Document,
  type Mesh,
  type Node,
  type Primitive,
  type TypedArray,
} from "@gltf-transform/core";
import {
  DataReader,
  fitsOutfitBatch3D,
  outfitFlags3D,
  readModelPartRanges3D,
  selectOutfit3D,
  type ModelPart3D,
} from "@takten/assets";
import { BufferAttribute, BufferGeometry } from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export interface SkinnedPiece3D extends Omit<ModelPart3D, "start" | "count"> {
  readonly node: string;
}

type Piece = { primitive: Primitive; parts: readonly ModelPart3D[] };

function uniqueNode(nodes: Node[], name: string, field: string) {
  const matches = nodes.filter((node) => node.getName() === name);
  const node = matches[0];
  if (
    !name.trim() ||
    matches.length !== 1 ||
    !node?.getSkin() ||
    !node.getMesh()?.listPrimitives().length
  )
    throw new Error(field + ': expected a unique skinned mesh node "' + name + '"');
  return node;
}

function elementCount(primitive: Primitive) {
  return (primitive.getIndices() ?? primitive.getAttribute("POSITION")!).getCount();
}

function partRanges(primitive: Primitive, field: string) {
  const extras = new DataReader(primitive.getExtras(), field);
  if (extras.has("taktenPart"))
    extras.at("taktenPart").fail("choose either taktenPart or taktenParts");
  return readModelPartRanges3D(extras.at("taktenParts"), elementCount(primitive));
}

/** Offline exports keep only vertices referenced by the selected triangles. */
function bakePiece(doc: Document, piece: Piece, outfit: number): Piece[] {
  const { primitive, parts } = piece;
  if (!outfitFlags3D(parts)) return [piece];
  const source =
    primitive.getIndices()?.getArray() ??
    Uint32Array.from({ length: elementCount(primitive) }, (_, i) => i);
  if (!(
    source instanceof Uint8Array ||
    source instanceof Uint16Array ||
    source instanceof Uint32Array
  ))
    throw new Error("Expected unsigned outfit indices");
  const { indices, visible } = selectOutfit3D(parts, source, outfit);
  if (!indices.length) return [];
  const extras = { ...primitive.getExtras() };
  if (visible.length) extras.taktenParts = visible;
  else delete extras.taktenParts;
  const selected = primitive.clone().setExtras(extras);
  if (indices.length !== source.length) {
    const position = primitive.getAttribute("POSITION")!;
    const used = new Uint8Array(position.getCount());
    for (const i of indices) used[i] = 1;
    const remap = new Uint32Array(used.length);
    let next = 0;
    for (let i = 0; i < used.length; i++) if (used[i]) remap[i] = next++;
    const compact = indices.map((index) => remap[index]!);
    selected.setIndices(
      doc.createAccessor().setBuffer(position.getBuffer()).setType("SCALAR").setArray(compact),
    );
    for (const name of primitive.listSemantics()) {
      const field = primitive.getAttribute(name)!;
      const width = field.getElementSize();
      const array = field.getArray()!.filter((_, i) => used[Math.floor(i / width)]);
      selected.setAttribute(name, field.clone().setArray(array));
    }
  }
  return [{ primitive: selected, parts: visible }];
}

function checkSkin(node: Node, primitive: Primitive, field: string) {
  const joints = primitive.getAttribute("JOINTS_0");
  if (
    primitive.getMode() !== 4 ||
    !joints ||
    !primitive.getAttribute("WEIGHTS_0") ||
    primitive.listTargets().length
  )
    throw new Error(field + ": expected skinned triangles without morph targets");
  const count = node.getSkin()!.listJoints().length;
  if (joints.getArray()!.some((joint) => joint >= count))
    throw new Error(field + ".JOINTS_0: joint outside the target skin");
}

function geometry(primitive: Primitive) {
  // Core glTF component types are a subset of both libraries' attribute arrays.
  const attribute = (field: Accessor) =>
    new BufferAttribute(
      field.getArray()! as BufferAttribute["array"],
      field.getElementSize(),
      field.getNormalized(),
    );
  const result = new BufferGeometry();
  for (const name of primitive.listSemantics())
    result.setAttribute(
      name === "POSITION" ? "position" : name,
      attribute(primitive.getAttribute(name)!),
    );
  const indices = primitive.getIndices();
  if (indices) result.setIndex(attribute(indices));
  else result.setIndex(Array.from({ length: elementCount(primitive) }, (_, i) => i));
  return result;
}

function merge(doc: Document, pieces: Piece[]) {
  const first = pieces[0]!.primitive;
  const joined = mergeGeometries(
    pieces.map((p) => geometry(p.primitive)),
    true,
  );
  if (!joined) throw new Error("Could not merge skinned outfit geometry");
  const result = doc.createPrimitive().setMaterial(first.getMaterial());
  for (const name of first.listSemantics()) {
    const source = first.getAttribute(name)!;
    const field = joined.getAttribute(name === "POSITION" ? "position" : name);
    result.setAttribute(name, source.clone().setArray(field.array as TypedArray));
  }
  const indices = doc
    .createAccessor()
    .setBuffer(first.getAttribute("POSITION")!.getBuffer())
    .setType("SCALAR")
    .setArray(joined.index!.array as TypedArray);
  const taktenParts = pieces.flatMap(({ parts }, i) =>
    parts.map((p) => ({ ...p, start: p.start + joined.groups[i]!.start })),
  );
  result.setIndices(indices);
  if (taktenParts.length) result.setExtras({ taktenParts });
  return result;
}

function layout(primitive: Primitive) {
  return primitive
    .listSemantics()
    .sort()
    .map((name) => {
      const attr = primitive.getAttribute(name)!;
      return [name, attr.getType(), attr.getComponentType(), attr.getNormalized()].join(":");
    })
    .join("|");
}

function batches(doc: Document, pieces: Piece[]) {
  const groups: { layout: string; flags: number; pieces: Piece[] }[] = [];
  for (const piece of pieces) {
    const { primitive, parts } = piece;
    const flags = outfitFlags3D(parts);
    const key = layout(primitive);
    const material = primitive.getMaterial();
    // Preserve translucent order and unrelated primitive metadata.
    const separate =
      material?.getAlphaMode() === "BLEND" ||
      Object.keys(primitive.getExtras()).some((k) => k !== "taktenParts");
    const group =
      !separate &&
      groups.find(
        (g) =>
          g.layout === key &&
          g.pieces[0]!.primitive.getMaterial() === material &&
          fitsOutfitBatch3D(flags | g.flags),
      );
    if (group) {
      group.pieces.push(piece);
      group.flags |= flags;
    } else groups.push({ layout: separate ? "" : key, flags, pieces: [piece] });
  }
  return groups.map((group) =>
    group.pieces.length === 1 ? group.pieces[0]!.primitive : merge(doc, group.pieces),
  );
}

function disposeUnused(doc: Document, pieces: Iterable<Piece>) {
  const root = doc.getRoot();
  for (const { primitive } of pieces) {
    if (primitive.listParents().length) continue;
    const fields = [...primitive.listAttributes(), primitive.getIndices()];
    primitive.dispose();
    for (const field of fields)
      if (field && field.listParents().every((parent) => parent === root)) field.dispose();
  }
}

/** Collapse a set of sibling leaf meshes into a clothed default actor plus detached options. */
export function authorSkinnedOutfit3D(
  doc: Document,
  name: string,
  pieces: readonly SkinnedPiece3D[],
) {
  const root = doc.getRoot();
  const nodes = root.listNodes();
  const selected = new Map<Node, Piece[]>();
  const base: Piece[] = [];
  for (const { node: id, ...condition } of pieces) {
    const node = uniqueNode(nodes, id, "outfit");
    if (selected.has(node)) throw new Error(id + ": repeated outfit node");
    const mesh = node.getMesh()!;
    if (
      node.listChildren().length ||
      node.getCamera() ||
      mesh.listParents().some((parent) => parent !== root && parent !== node)
    )
      throw new Error(id + ": expected a dedicated leaf mesh");
    const entries = mesh.listPrimitives().map((primitive) => {
      checkSkin(node, primitive, id);
      if ("taktenPart" in primitive.getExtras() || "taktenParts" in primitive.getExtras())
        throw new Error(id + ": expected an untagged source piece");
      const list = [{ ...condition, start: 0, count: elementCount(primitive) }];
      const parts = readModelPartRanges3D(new DataReader(list, id), elementCount(primitive));
      return { primitive, parts };
    });
    selected.set(node, entries);
    if (!condition.requires) base.push(...entries);
  }
  const target = nodes.find(
    (node) => selected.has(node) && !selected.get(node)![0]!.parts[0]!.requires,
  );
  if (!target || !name.trim() || nodes.some((n) => n.getName() === name && !selected.has(n)))
    throw new Error("Expected a default outfit and a unique target name");
  const parents = target
    .listParents()
    .filter((p) => p.propertyType === PropertyType.NODE || p.propertyType === PropertyType.SCENE);
  const transform = target.getMatrix();
  for (const [node] of selected) {
    const links = node.listParents().filter((p) => p !== root);
    if (
      node.getSkin() !== target.getSkin() ||
      !parents.length ||
      links.length !== parents.length ||
      !parents.every((parent) => links.includes(parent)) ||
      node.getMatrix().some((n, i) => n !== transform[i])
    )
      throw new Error(node.getName() + ": expected the same skin, static parent and transform");
  }
  const body = target.setName(name).getMesh()!.setName(name);
  for (const [node, entries] of selected) {
    for (const { primitive, parts } of entries)
      primitive.setExtras({ ...primitive.getExtras(), taktenParts: parts });
    const mesh = node.getMesh()!;
    if (entries[0]!.parts[0]!.requires) mesh.setExtras({ ...mesh.getExtras(), taktenOutfit: name });
    else if (mesh !== body) mesh.dispose();
    if (node !== target) node.dispose();
  }
  for (const primitive of body.listPrimitives()) body.removePrimitive(primitive);
  for (const primitive of batches(doc, base)) body.addPrimitive(primitive);
  disposeUnused(doc, base);
}

/** Attach optional meshes before node aliases and native mesh IDs are assigned. */
export function compileOutfits(doc: Document, outfit?: number) {
  const root = doc.getRoot();
  const nodes = root.listNodes();
  const targets = new Map<Mesh, Mesh[]>();
  for (const [i, mesh] of root.listMeshes().entries()) {
    const key = mesh.getExtras().taktenOutfit;
    if (key === undefined) {
      if (
        mesh.listPrimitives().some((p) => p.getExtras().taktenParts !== undefined) &&
        !targets.has(mesh)
      )
        targets.set(mesh, []);
      continue;
    }
    const location = `meshes[${i}].extras.taktenOutfit`;
    const field = new DataReader(key, location);
    const node = uniqueNode(nodes, field.string(), location);
    const body = node.getMesh()!;
    if (
      mesh.listParents().some((parent) => parent !== root) ||
      body.listParents().some((parent) => parent !== root && parent !== node)
    )
      field.fail("expected a detached option and one target node");
    const options = targets.get(body) ?? [];
    options.push(mesh);
    targets.set(body, options);
  }
  let flags = 0;
  for (const [body, options] of targets) {
    const node = nodes.find((n) => n.getMesh() === body);
    const inherited = node?.getExtras().taktenPart;
    const pieces = [body, ...options].flatMap((mesh) =>
      mesh.listPrimitives().map((primitive, i) => {
        const field = `${mesh.getName()}.primitives[${i}].extras`;
        const count = elementCount(primitive);
        const parts =
          primitive.getExtras().taktenParts === undefined ? [] : partRanges(primitive, field);
        if (
          !parts.length &&
          mesh === body &&
          typeof inherited === "string" &&
          primitive.getExtras().taktenPart === undefined
        )
          parts.push({ part: inherited, start: 0, count });
        if (
          mesh !== body &&
          (parts.some((p) => !p.requires) ||
            parts.reduce((total, p) => total + p.count, 0) !== count)
        )
          throw new Error(field + ": all detached outfit triangles need required flags");
        return { primitive, parts };
      }),
    );
    const used = pieces.reduce((mask, piece) => mask | outfitFlags3D(piece.parts), 0);
    if (!used) continue;
    flags |= used;
    if (!node?.getSkin()) throw new Error(body.getName() + ": outfit parts require a skin");
    for (const { primitive } of pieces) checkSkin(node, primitive, body.getName());
    const visible =
      outfit === undefined ? pieces : pieces.flatMap((piece) => bakePiece(doc, piece, outfit));
    const combined = batches(doc, visible);
    for (const option of options) option.dispose();
    for (const primitive of body.listPrimitives()) body.removePrimitive(primitive);
    for (const primitive of combined) body.addPrimitive(primitive);
    if (!combined.length) {
      for (const member of nodes) if (member.getMesh() === body) member.setMesh(null).setSkin(null);
      body.dispose();
    }
    disposeUnused(doc, visible === pieces ? pieces : new Set([...pieces, ...visible]));
  }
  if (outfit !== undefined) {
    new DataReader(outfit, "outfit").integer(0, 0xffffffff);
    if (outfit & ~flags) throw new Error("Unknown outfit flags " + ((outfit & ~flags) >>> 0));
  }
}
