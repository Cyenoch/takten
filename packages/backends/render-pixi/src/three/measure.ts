import type { PhysicalResourceLedger } from "@takten/render";
import {
  CompressedTexture,
  BatchedMesh,
  DataArrayTexture,
  DataTexture,
  DepthFormat,
  DepthStencilFormat,
  DirectionalLight,
  InstancedMesh,
  InterleavedBufferAttribute,
  Mesh,
  PointLight,
  SkinnedMesh,
  SpotLight,
  Texture,
  TextureUtils,
  type BufferAttribute,
  type BufferGeometry,
  type Material,
  type Scene,
} from "three";
import { crowds } from "./crowd";
import { textureStorage } from "./modelTextures";

/** Each attachment has one physical owner, including depth shared by several passes. */
export class ViewAttachments {
  private readonly images: { owner: string; bytes: number; id?: number }[] = [];
  bytes = 0;

  add(owner: string, bytes: number) {
    this.images.push({ owner, bytes });
    this.bytes += bytes;
  }

  track(ledger: PhysicalResourceLedger) {
    for (const image of this.images) {
      if (!ledger.isLive(image.id))
        image.id = ledger.create({
          resourceClass: "target",
          owner: image.owner,
          pass: "world3D",
          bytes: image.bytes,
        });
    }
  }

  release(ledger?: PhysicalResourceLedger) {
    for (const { id } of this.images) if (id !== undefined) ledger?.release(id);
  }
}

export function bytesOf(texture: Texture, width = texture.width, height = texture.height): number {
  if (texture instanceof CompressedTexture)
    return texture.mipmaps.reduce((sum, mip) => sum + mip.data.byteLength, 0);
  const { format, type } = texture;
  // r188 shadow maps use a 32-bit comparison depth attachment on either renderer.
  if (format === DepthFormat || format === DepthStencilFormat) return width * height * 4;
  let bytes = TextureUtils.getByteLength(width, height, format, type);
  while (texture.generateMipmaps && (width > 1 || height > 1)) {
    width = Math.max(1, width >> 1);
    height = Math.max(1, height >> 1);
    bytes += TextureUtils.getByteLength(width, height, format, type);
  }
  return texture instanceof DataArrayTexture ? bytes * texture.image.depth : bytes;
}

function attributeBytes(
  attribute: BufferAttribute | InterleavedBufferAttribute,
  buffers: Set<object>,
  webGPU: boolean,
  index = false,
) {
  // Three keys the upload by attribute or interleaved buffer, even when two
  // differently typed views happen to point into the same ArrayBuffer.
  const buffer = attribute instanceof InterleavedBufferAttribute ? attribute.data : attribute;
  if (buffers.has(buffer)) return 0;
  buffers.add(buffer);
  if (!webGPU) return buffer.array.byteLength;

  // r188 WebGPUAttributeUtils widens unpacked integers on first upload. Price
  // the final layout before it mutates the array, including four-byte alignment.
  let bytes = buffer.array.byteLength;
  if (!(attribute instanceof InterleavedBufferAttribute)) {
    const width = attribute.array.BYTES_PER_ELEMENT;
    const element = attribute.normalized ? width : Math.max(width, index ? 2 : 4);
    const stride = attribute.itemSize * element;
    bytes = attribute.count * (attribute.itemSize > 1 ? Math.ceil(stride / 4) * 4 : stride);
  }
  return Math.ceil(bytes / 4) * 4;
}

// The portable single-draw path borrows packed attributes and owns a compact index.
export const packedGeometry = new WeakSet<BufferGeometry>();

// A clone reserves its CPU pose before admission. A private GPU image only
// exists once a pass uses the individual SkinnedMesh path.
export const pendingBoneImages = new WeakSet<DataTexture>();

// r188 keeps the matrix, indirection, nested pass and optional color textures on the batch.
export function* batchImages(mesh: BatchedMesh) {
  for (const value of Object.values(mesh)) {
    if (value instanceof DataTexture) yield value;
    else if (Array.isArray(value))
      for (const item of value) if (item instanceof DataTexture) yield item;
  }
}

export function geometryByteLength(
  geometry: BufferGeometry,
  webGPU: boolean,
  buffers = new Set<object>(),
) {
  let bytes = geometry.index ? attributeBytes(geometry.index, buffers, webGPU, true) : 0;
  for (const attribute of Object.values(geometry.attributes))
    bytes += attributeBytes(attribute, buffers, webGPU);
  for (const attributes of Object.values(geometry.morphAttributes))
    for (const attribute of attributes) bytes += attributeBytes(attribute, buffers, webGPU);
  return bytes;
}

/** Diagnostic only. An interleaved vertex buffer can back several attributes and several model clones. */
export function measureScene(
  scene: Scene,
  primitives: Iterable<BufferGeometry>,
  dormant: Iterable<Mesh> = [],
  ownsTexture?: (texture: Texture) => boolean,
  webGPU = false,
) {
  const geometries = new Set(primitives);
  const buffers = new Set<object>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const shadowTargets = new Set<object>();
  let directionalShadowBytes = 0;
  let localShadowBytes = 0;
  const batchGeometries = new Set<BufferGeometry>();
  const batchTextures = new Set<DataTexture>();
  const skeletons = new Set<SkinnedMesh["skeleton"]>();
  let skeletonBytes = 0;
  let skinnedVertices = 0;
  let batchBytes = 0;
  let geometryBytes = 0;
  function countResident(mesh: Mesh) {
    geometries.add(mesh.geometry);
    if (mesh instanceof BatchedMesh) {
      batchGeometries.add(mesh.geometry);
      for (const texture of batchImages(mesh)) batchTextures.add(texture);
    } else if (packedGeometry.has(mesh.geometry)) batchGeometries.add(mesh.geometry);
    if (mesh instanceof InstancedMesh) {
      const crowd = crowds.get(mesh);
      if (crowd) {
        batchTextures.add(crowd.texture);
        batchBytes += mesh.instanceMatrix.array.byteLength + crowd.rows.array.byteLength;
      }
      geometryBytes += attributeBytes(mesh.instanceMatrix, buffers, webGPU);
      if (mesh.instanceColor) geometryBytes += attributeBytes(mesh.instanceColor, buffers, webGPU);
      if (mesh.morphTexture) textures.add(mesh.morphTexture);
    }
    if (
      mesh instanceof SkinnedMesh &&
      mesh.skeleton.boneTexture &&
      !pendingBoneImages.has(mesh.skeleton.boneTexture)
    )
      textures.add(mesh.skeleton.boneTexture);
    if (Array.isArray(mesh.material)) {
      for (const material of mesh.material) materials.add(material);
    } else {
      materials.add(mesh.material);
    }
  }
  scene.traverse((object) => {
    if (
      (object instanceof DirectionalLight ||
        object instanceof PointLight ||
        object instanceof SpotLight) &&
      object.shadow.map &&
      !shadowTargets.has(object.shadow.map)
    ) {
      // Cube textures report zero width and height. The render target owns the face size.
      shadowTargets.add(object.shadow.map);
      const { textures, depthTexture, width, height } = object.shadow.map;
      const faces = object instanceof PointLight ? 6 : object.shadow.map.depth;
      let bytes = 0;
      for (const texture of textures)
        bytes +=
          (texture instanceof DataArrayTexture ? 1 : faces) * bytesOf(texture, width, height);
      if (depthTexture) bytes += faces * bytesOf(depthTexture, width, height);
      if (object instanceof DirectionalLight) directionalShadowBytes += bytes;
      else localShadowBytes += bytes;
    }
    if (object instanceof Mesh) countResident(object);
    if (object instanceof SkinnedMesh) {
      skinnedVertices += object.geometry.getAttribute("position").count;
      if (!skeletons.has(object.skeleton)) {
        skeletons.add(object.skeleton);
        skeletonBytes += object.skeleton.boneMatrices?.byteLength ?? 0;
      }
    }
  });
  for (const mesh of dormant) countResident(mesh);
  for (const geometry of geometries) {
    const size = geometryByteLength(geometry, webGPU, buffers);
    geometryBytes += size;
    if (batchGeometries.has(geometry)) batchBytes += size;
  }
  for (const texture of batchTextures) {
    textures.add(texture);
    batchBytes += bytesOf(texture);
  }
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value instanceof Texture) textures.add(textureStorage(value));
    }
  }
  let textureBytes = 0;
  let mipBytes = 0;
  // The device counts both its render targets and directly uploaded material textures.
  for (const texture of textures)
    if (!texture.renderTarget && !ownsTexture?.(texture)) {
      const bytes = bytesOf(texture);
      textureBytes += bytes;
      if (texture instanceof CompressedTexture)
        mipBytes += bytes - texture.mipmaps[0]!.data.byteLength;
      else if (texture.generateMipmaps)
        mipBytes +=
          bytes -
          TextureUtils.getByteLength(texture.width, texture.height, texture.format, texture.type);
    }
  return {
    geometryBytes,
    textureBytes,
    mipBytes,
    batchBytes,
    directionalShadowBytes,
    localShadowBytes,
    targetBytes: directionalShadowBytes + localShadowBytes,
    skeletonBytes,
    skinnedVertices,
    skeletons: skeletons.size,
  };
}
