import type { ModelAnimationData } from "@takten/animation";
import {
  DataReader,
  modelParts3D,
  outfitFlags3D,
  readModelDescriptor3D,
  type ModelDescriptor3D,
} from "@takten/assets";
import {
  nativeModelHeader,
  nativeVertexStride,
  primitiveShapes,
  type NativeImageData,
  type NativeMeshLayout,
  type NativeModelHeader,
} from "@takten/assets/native-model";
import { Schema } from "effect";
import type { SpatialMeshData } from "./spatialGpu";

export interface NativeGeometry extends SpatialMeshData {
  readonly bounds: NativeMeshLayout["bounds"];
  readonly stride: number;
  readonly data: DataView;
}

function readHeader(bytes: Uint8Array) {
  if (bytes.byteLength < 4) throw new Error("truncated native model header");
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (!size || size % 4 || size > bytes.byteLength - 4)
    throw new Error("invalid native model header size");
  const header: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(4, 4 + size)),
  );
  Schema.asserts(nativeModelHeader, header);
  return { header, offset: 4 + size };
}

/** Read the whole packet before allocating any device handles. Payloads share the fetched buffer. */
function readNativePacket(source: Uint8Array) {
  const bytes = source.byteOffset % 4 ? Uint8Array.from(source) : source;
  const { header, offset } = readHeader(bytes);
  let cursor = offset;
  function take(length: number) {
    const start = cursor;
    cursor += length;
    if (cursor > bytes.length) throw new Error("truncated native model payload at byte " + start);
    return bytes.subarray(start, cursor);
  }
  const meshes: NativeGeometry[] = header.meshes.map((layout) => {
    const stride = nativeVertexStride(layout);
    const vertices = take(layout.vertices * stride);
    const indices = take(layout.triangles * 12);
    return {
      vertices,
      stride,
      bounds: layout.bounds,
      skinned: layout.skinned,
      extendedUv: layout.extendedUv,
      foliageHeight: layout.foliageHeight,
      floatAlpha: layout.floatAlpha,
      data: new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength),
      indices: new Uint32Array(indices.buffer, indices.byteOffset, layout.triangles * 3),
    };
  });
  const finish = () => {
    if (cursor !== bytes.length) throw new Error("unexpected data after native model payload");
  };
  return { meshes, model: header.model, take, finish };
}

export function readPrimitives(bytes: Uint8Array) {
  const packet = readNativePacket(bytes);
  if (packet.model || packet.meshes.length !== primitiveShapes.length)
    throw new Error("expected the built-in primitive meshes");
  packet.finish();
  return packet.meshes;
}

function imageBytes({ width, height, mipLevels }: NativeImageData) {
  let bytes = width * height * 4;
  for (let i = 1; i < mipLevels; i++) {
    if (width === 1 && height === 1) throw new Error("too many native model mip levels");
    width = Math.max(1, Math.floor(width / 2));
    height = Math.max(1, Math.floor(height / 2));
    bytes += width * height * 4;
  }
  if (mipLevels > 1 && (width > 1 || height > 1))
    throw new Error("incomplete native model mip chain");
  return bytes;
}

type ModelData = NonNullable<NativeModelHeader["model"]>;
function checkReferences(
  path: string,
  descriptor: ModelDescriptor3D,
  model: ModelData,
  meshes: readonly NativeGeometry[],
) {
  const gltf = new DataReader(descriptor.gltf, path);
  const counts = gltf.optional(
    "meshes",
    (list) => list.list().map((mesh) => mesh.at("primitives").list().length),
    [],
  );
  const primitives = gltf.optional(
    "nodes",
    (list) =>
      list.list().map((node) => node.optional("mesh", (field) => counts[field.integer(0)]!, 0)),
    [],
  );
  for (const material of model.materials) {
    for (const image of [
      material.texture,
      material.normalMap,
      material.emissiveMap,
      material.metallicRoughnessMap,
      material.occlusionMap,
    ]) {
      if (image !== undefined && !model.images[image])
        throw new Error("missing texture " + image + " for " + material.slot);
    }
  }
  for (const scene of model.scenes) {
    const nodes = new Set<number>();
    for (const { index, parent } of scene.nodes) {
      if (nodes.has(index) || (parent !== -1 && !nodes.has(parent)))
        throw new Error(scene.name + ": invalid hierarchy at node " + index);
      nodes.add(index);
    }
    for (const socket of scene.sockets ?? [])
      if (!nodes.has(socket.node)) throw new Error(scene.name + ": invalid socket " + socket.id);
    for (const part of scene.parts) {
      const mesh = meshes[part.mesh];
      if (
        !mesh ||
        !model.materials[part.material] ||
        !nodes.has(part.node) ||
        mesh.skinned !== (part.skin !== undefined)
      )
        throw new Error(scene.name + ": invalid primitive " + part.primitive);
      const ranges = modelParts3D(descriptor, part.node, part.sourcePrimitive);
      if (!mesh.skinned && outfitFlags3D(ranges))
        throw new Error(
          `${path} ${scene.name}: outfit primitive ${part.primitive} requires a skin`,
        );
      const last = ranges?.at(-1);
      if (
        part.sourcePrimitive >= (primitives[part.node] ?? 0) ||
        (last && last.start + last.count > mesh.indices.length)
      )
        throw new Error(
          `${path} ${scene.name}: invalid sourcePrimitive ${part.sourcePrimitive} for node ${part.node}`,
        );
      if (part.skin !== undefined) {
        const skin = model.skins[part.skin];
        if (
          !skin?.every(({ node }) => nodes.has(node)) ||
          mesh.bounds.some(({ joint }) => joint >= skin.length)
        )
          throw new Error(scene.name + ": invalid skin " + part.skin);
      }
    }
  }
}

export function readNativeModel(path: string, bytes: Uint8Array) {
  const { model, meshes, take, finish } = readNativePacket(bytes);
  if (!model) throw new Error("expected a native model");
  const descriptor = readModelDescriptor3D(path, model.descriptor);
  if (
    model.scenes.length !== descriptor.scenes.length ||
    model.scenes.some((scene, i) => scene.name !== descriptor.scenes[i]) ||
    model.clips.length !== descriptor.clips.length ||
    model.clips.some(
      (clip, i) =>
        clip.name !== descriptor.clips[i]!.name || clip.duration !== descriptor.clips[i]!.duration,
    )
  )
    throw new Error("native model scenes or clips differ from the descriptor");
  checkReferences(path, descriptor, model, meshes);
  const images = model.images.map((image) => ({
    ...image,
    pixels: take(imageBytes(image)),
  }));
  const floats = (count: number) => {
    const data = take(count * 4);
    return new Float32Array(data.buffer, data.byteOffset, count);
  };
  const animation: ModelAnimationData = {
    defaultScene: descriptor.defaultScene,
    scenes: model.scenes,
    clips: model.clips.map((clip) => ({
      ...clip,
      channels: clip.channels.map(({ node, path, interpolation, keys }) => ({
        node,
        path,
        interpolation,
        times: floats(keys),
        values: floats(
          keys * (path === "rotation" ? 4 : 3) * (interpolation === "CUBICSPLINE" ? 3 : 1),
        ),
      })),
    })),
  };
  finish();
  return {
    descriptor,
    animation,
    meshes,
    images,
    materials: model.materials,
    skins: model.skins,
    scenes: model.scenes,
  };
}

export type NativePacket = ReturnType<typeof readNativeModel>;
