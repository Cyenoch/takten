import {
  MathUtils,
  type Accessor,
  type Document,
  type Primitive,
  type TypedArray,
} from "@gltf-transform/core";
import { Anisotropy, Clearcoat, KHRMeshQuantization } from "@gltf-transform/extensions";
import { compactPrimitive, weldPrimitive } from "@gltf-transform/functions";
import type { MeshoptEncoder } from "meshoptimizer/encoder";
import { BufferAttribute, BufferGeometry } from "three";
import * as mikk from "three/addons/libs/mikktspace.module.js";
import { computeMikkTSpaceTangents } from "three/addons/utils/BufferGeometryUtils.js";
import { textureMapping } from "./gltfGeometry";

function attribute(accessor: Accessor) {
  return new BufferAttribute(
    accessor.getArray()! as BufferAttribute["array"],
    accessor.getElementSize(),
    accessor.getNormalized(),
  );
}

/** Three handles normalized inputs, glTF handedness and corner expansion. Weld
 * only after all skin, morph and tangent streams agree at a shared vertex. */
function addTangents(doc: Document, primitive: Primitive, field: string) {
  const material = primitive.getMaterial();
  if (!material || primitive.getAttribute("TANGENT")) return false;
  const coat = material.getExtension<Clearcoat>(Clearcoat.EXTENSION_NAME);
  const anisotropy = material.getExtension<Anisotropy>(Anisotropy.EXTENSION_NAME);
  const info =
    material.getNormalTextureInfo() ??
    coat?.getClearcoatNormalTextureInfo() ??
    anisotropy?.getAnisotropyTextureInfo();
  if (!info && !anisotropy) return false;
  const normal = primitive.getAttribute("NORMAL");
  const { uv } = textureMapping(primitive, info);
  if (!normal || !uv) {
    if (anisotropy || coat?.getClearcoatNormalTexture())
      throw new Error(field + ": tangent generation requires normals and texture coordinates");
    return false;
  }
  const position = primitive.getAttribute("POSITION")!;
  const buffer = position.getBuffer();
  const geometry = new BufferGeometry()
    .setAttribute("position", attribute(position))
    .setAttribute("normal", attribute(normal))
    .setAttribute("uv", attribute(uv));
  const indices = primitive.getIndices();
  const owners = [primitive, ...primitive.listTargets()];
  const streams = new Map<Accessor, string>([
    [position, "position"],
    [normal, "normal"],
    [uv, "uv"],
  ]);
  if (indices) {
    geometry.setIndex(attribute(indices));
    for (const owner of owners) {
      for (const accessor of owner.listAttributes()) {
        if (streams.has(accessor)) continue;
        const key = String(streams.size);
        streams.set(accessor, key);
        geometry.setAttribute(key, attribute(accessor));
      }
    }
  }
  computeMikkTSpaceTangents(geometry, mikk);
  const tangent = geometry.getAttribute("tangent");
  if (indices) {
    for (const [accessor, key] of streams) {
      const expanded = accessor.clone().setArray(geometry.getAttribute(key).array as TypedArray);
      for (const owner of owners) owner.swap(accessor, expanded);
      if (accessor.listParents().length === 1) accessor.dispose();
    }
    primitive.setIndices(null);
    if (indices.listParents().length === 1) indices.dispose();
  }
  primitive.setAttribute(
    "TANGENT",
    doc
      .createAccessor("", buffer)
      .setType("VEC4")
      .setArray(tangent.array as TypedArray)
      .setNormalized(tangent.normalized),
  );
  if (indices) weldPrimitive(primitive);
  return true;
}

export function generateModelTangents(document: Document) {
  const generated: Primitive[] = [];
  for (const [i, mesh] of document.getRoot().listMeshes().entries()) {
    for (const [j, primitive] of mesh.listPrimitives().entries()) {
      if (addTangents(document, primitive, `meshes[${i}].primitives[${j}]`))
        generated.push(primitive);
    }
  }
  return generated;
}

function reorder(primitive: Primitive, encoder: typeof MeshoptEncoder) {
  const indices = primitive.getIndices();
  if (!indices) return;
  // Named ranges and translucent draws depend on triangle order. Reordering
  // individual users of a shared vertex stream would also duplicate it.
  if (
    primitive.getExtras().taktenParts ||
    primitive.getMaterial()?.getAlphaMode() === "BLEND" ||
    primitive.listAttributes().some((a) => a.listParents().length > 2)
  ) {
    const array = indices.getArray();
    if (array instanceof Uint8Array) indices.setArray(new Uint16Array(array));
    return;
  }
  const optimized = new Uint32Array(indices.getArray()!);
  const [remap, count] = encoder.reorderMesh(optimized, true, false);
  compactPrimitive(primitive, remap as Uint32Array<ArrayBuffer>, count);
  primitive.getIndices()!.getArray()!.set(optimized);
}

/** A signed 16-bit unit coordinate has at most 0.027 mm of 3D rounding
 * error in model space. Keep wider ranges in floats so sockets, animations
 * and inverse bind matrices retain their original coordinate systems. */
export function optimizeGeometry(
  document: Document,
  generated: Primitive[],
  encoder: typeof MeshoptEncoder,
) {
  const shared = new Map<Accessor, Accessor>();
  const root = document.getRoot();
  const frames = new Set(generated);
  for (const mesh of root.listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      reorder(primitive, encoder);
      for (const semantic of primitive.listSemantics()) {
        const uv = semantic.startsWith("TEXCOORD_");
        if (
          !uv &&
          semantic !== "NORMAL" &&
          semantic !== "POSITION" &&
          !(semantic === "TANGENT" && frames.has(primitive))
        )
          continue;
        const source = primitive.getAttribute(semantic)!;
        const array = source.getArray();
        if (!(array instanceof Float32Array)) continue;
        let target = shared.get(source);
        if (!target) {
          if (array.some((value) => value < (uv ? 0 : -1) || value > 1)) continue;
          const packed = uv
            ? Uint16Array.from(array, (value) => MathUtils.encodeNormalizedInt(value, 5123))
            : Int16Array.from(array, (value) => MathUtils.encodeNormalizedInt(value, 5122));
          target = source.clone().setArray(packed).setNormalized(true).setSparse(false);
          shared.set(source, target);
        }
        primitive.setAttribute(semantic, target);
        if (source.listParents().length === 1) source.dispose();
        if (!uv) document.createExtension(KHRMeshQuantization).setRequired(true);
      }
    }
  }
}
