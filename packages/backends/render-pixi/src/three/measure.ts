import {
  DataArrayTexture,
  DepthFormat,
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
import { textureStorage } from "./modelTextures";

export function bytesOf(texture: Texture, width = texture.width, height = texture.height): number {
  const { format, type } = texture;
  // r188 shadow maps use a 32-bit comparison depth attachment on either renderer.
  if (format === DepthFormat) return width * height * 4;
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
  let targetBytes = 0;
  const skeletons = new Set<SkinnedMesh["skeleton"]>();
  let skeletonBytes = 0;
  let skinnedVertices = 0;
  let geometryBytes = 0;
  function countResident(mesh: Mesh) {
    geometries.add(mesh.geometry);
    if (mesh instanceof InstancedMesh) {
      geometryBytes += attributeBytes(mesh.instanceMatrix, buffers, webGPU);
      if (mesh.instanceColor) geometryBytes += attributeBytes(mesh.instanceColor, buffers, webGPU);
      if (mesh.morphTexture) textures.add(mesh.morphTexture);
    }
    if (mesh instanceof SkinnedMesh && mesh.skeleton.boneTexture)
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
      object.shadow.map
    ) {
      // Cube textures report zero width and height. The render target owns the face size.
      const { textures, depthTexture, width, height } = object.shadow.map;
      const faces = object instanceof PointLight ? 6 : object.shadow.map.depth;
      for (const texture of textures) targetBytes += faces * bytesOf(texture, width, height);
      if (depthTexture) targetBytes += faces * bytesOf(depthTexture, width, height);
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
  for (const geometry of geometries) geometryBytes += geometryByteLength(geometry, webGPU, buffers);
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
      if (texture.generateMipmaps)
        mipBytes +=
          bytes -
          TextureUtils.getByteLength(texture.width, texture.height, texture.format, texture.type);
    }
  return {
    geometryBytes,
    textureBytes,
    mipBytes,
    targetBytes,
    skeletonBytes,
    skinnedVertices,
    skeletons: skeletons.size,
  };
}
