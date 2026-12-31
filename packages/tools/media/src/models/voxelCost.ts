import { BufferUtils, NodeIO, type Accessor, type GLTF, type Root } from "@gltf-transform/core";
import { KHRMaterialsEmissiveStrength } from "@gltf-transform/extensions";
import { validateModelBytes } from "./profile";

function verifyPayload(expected: Root, actual: Root) {
  function check(field: string, source: Accessor, delivered: Accessor | null) {
    if (
      !delivered ||
      source.getComponentType() !== delivered.getComponentType() ||
      source.getNormalized() !== delivered.getNormalized() ||
      !BufferUtils.equals(
        BufferUtils.toView(source.getArray()!),
        BufferUtils.toView(delivered.getArray()!),
      )
    ) {
      throw new Error(`Voxel GLB readback mismatch at ${field}`);
    }
  }
  const meshes = actual.listMeshes();
  for (const [i, mesh] of expected.listMeshes().entries()) {
    const original = mesh.listPrimitives()[0]!;
    const read = meshes[i]!.listPrimitives()[0]!;
    check(`meshes[${i}].indices`, original.getIndices()!, read.getIndices());
    for (const name of original.listSemantics()) {
      check(`meshes[${i}].${name}`, original.getAttribute(name)!, read.getAttribute(name));
    }
  }
  const skin = expected.listSkins()[0];
  if (skin) {
    const delivered = actual.listSkins()[0]!;
    check(
      "inverseBindMatrices",
      skin.getInverseBindMatrices()!,
      delivered.getInverseBindMatrices(),
    );
    const slots = delivered.listJoints();
    if (skin.listJoints().some((joint, i) => slots[i]?.getName() !== joint.getName())) {
      throw new Error("Voxel GLB joint slot order mismatch");
    }
  }
  const images = actual.listTextures();
  if (images.length !== expected.listTextures().length)
    throw new Error("Voxel GLB texture count mismatch");
  for (const [i, texture] of expected.listTextures().entries()) {
    if (!BufferUtils.equals(texture.getImage()!, images[i]!.getImage()!))
      throw new Error(`Voxel GLB texture readback mismatch at images[${i}]`);
  }
}

/** Includes any animation channels appended after the rest mesh was built. */
export async function measureVoxelGlb(bytes: Uint8Array, expected?: Root) {
  await validateModelBytes(bytes);
  const io = new NodeIO().registerExtensions([KHRMaterialsEmissiveStrength]);
  const input = await io.binaryToJSON(bytes);
  const { json } = input;
  const root = (await io.readJSON(input)).getRoot();
  if (expected) verifyPayload(expected, root);
  const images = root.listTextures();
  const [textureWidth, textureHeight] = images[0]!.getSize()!;
  let pngBytes = 0;
  for (const [i, image] of images.entries()) {
    const [width, height] = image.getSize()!;
    if (width !== textureWidth || height !== textureHeight)
      throw new Error(`Voxel GLB atlas size mismatch at images[${i}]`);
    pngBytes += image.getImage()!.byteLength;
  }
  const bufferBytes = json.buffers![0]!.byteLength;
  const views = json.bufferViews!;
  let end = 0;
  for (const view of [...views].sort((a, b) => (a.byteOffset ?? 0) - (b.byteOffset ?? 0))) {
    const start = view.byteOffset ?? 0;
    if (start < end || view.buffer !== 0 || start + view.byteLength > bufferBytes)
      throw new Error("Voxel GLB buffer range mismatch");
    end = start + view.byteLength;
  }
  const attributes = new Set<number>(),
    indices = new Set<number>(),
    bindings = new Set<number>();
  const binds = new Set<number>(),
    animation = new Set<number>(),
    keyTimes = new Set<number>();
  let triangles = 0,
    vertices = 0,
    primitives = 0,
    indexWidth = 0;
  for (const mesh of json.meshes!)
    for (const primitive of mesh.primitives) {
      primitives++;
      const index = json.accessors![primitive.indices!]!;
      triangles += index.count / 3;
      indexWidth = Math.max(indexWidth, index.componentType === 5123 ? 16 : 32);
      indices.add(primitive.indices!);
      vertices += json.accessors![primitive.attributes.POSITION!]!.count;
      for (const [name, id] of Object.entries(primitive.attributes)) {
        attributes.add(id);
        if (name === "JOINTS_0" || name === "WEIGHTS_0") bindings.add(id);
      }
    }
  for (const skin of json.skins ?? []) binds.add(skin.inverseBindMatrices!);
  for (const clip of json.animations ?? [])
    for (const sampler of clip.samplers) {
      keyTimes.add(sampler.input);
      animation.add(sampler.input);
      animation.add(sampler.output);
    }
  const accessors = root.listAccessors();
  function payload(set: Set<number>) {
    let count = 0;
    for (const id of set) count += accessors[id]!.getByteLength();
    return count;
  }
  function ranges(set: Set<number>) {
    const unique = new Set<GLTF.IBufferView>();
    for (const id of set) unique.add(views[json.accessors![id]!.bufferView!]!);
    let count = 0;
    for (const view of unique) count += view.byteLength;
    return count;
  }
  const vertexBytes = payload(attributes),
    indexBytes = payload(indices);
  const geometryBytes = ranges(new Set([...attributes, ...indices]));
  const inverseBindBytes = payload(binds),
    animationBytes = payload(animation);
  const geometryPaddingBytes = geometryBytes - vertexBytes - indexBytes;
  const paddingBytes =
    bufferBytes - vertexBytes - indexBytes - inverseBindBytes - animationBytes - pngBytes;
  if (
    geometryPaddingBytes < 0 ||
    paddingBytes < geometryPaddingBytes ||
    accessors.length !== attributes.size + indices.size + binds.size + animation.size
  )
    throw new Error("Voxel GLB accessor accounting mismatch");
  return {
    triangles,
    vertices,
    indexWidth,
    primitives,
    materials: json.materials!.length,
    vertexBytes,
    indexBytes,
    geometryBytes,
    geometryPaddingBytes,
    bindingBytes: payload(bindings),
    joints: json.skins?.[0]?.joints.length ?? 0,
    inverseBindBytes,
    animationBytes,
    keyTimeBytes: payload(keyTimes),
    textureWidth,
    textureHeight,
    textureBytes: 4 * textureWidth * textureHeight * images.length,
    pngBytes,
    bufferBytes,
    paddingBytes,
    containerBytes: bytes.length - bufferBytes,
    glbBytes: bytes.length,
  };
}
