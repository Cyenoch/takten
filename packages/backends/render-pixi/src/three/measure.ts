import {
  DepthFormat,
  DirectionalLight,
  InstancedMesh,
  InterleavedBufferAttribute,
  Mesh,
  SkinnedMesh,
  Texture,
  TextureUtils,
  type BufferAttribute,
  type BufferGeometry,
  type Material,
  type Scene,
} from "three";
import { textureStorage } from "./modelTextures";

export function bytesOf(texture: Texture): number {
  const { format, type } = texture;
  let { width, height } = texture;
  // r188 directional maps use a 32-bit comparison depth attachment on either renderer.
  if (format === DepthFormat) return width * height * 4;
  let bytes = TextureUtils.getByteLength(width, height, format, type);
  while (texture.generateMipmaps && (width > 1 || height > 1)) {
    width = Math.max(1, width >> 1);
    height = Math.max(1, height >> 1);
    bytes += TextureUtils.getByteLength(width, height, format, type);
  }
  return bytes;
}

/** Diagnostic only. An interleaved vertex buffer can back several attributes and several model clones. */
export function measureScene(scene: Scene, primitives: Iterable<BufferGeometry>) {
  const geometries = new Set(primitives);
  const buffers = new Set<object>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const attachments = new Set<Texture>();
  const skeletons = new Set<SkinnedMesh["skeleton"]>();
  let skeletonBytes = 0;
  let skinnedVertices = 0;
  let geometryBytes = 0;
  function count(attribute: BufferAttribute | InterleavedBufferAttribute) {
    const buffer = attribute instanceof InterleavedBufferAttribute ? attribute.data : attribute;
    if (buffers.has(buffer)) return;
    buffers.add(buffer);
    geometryBytes += buffer.array.byteLength;
  }
  scene.traverse((object) => {
    if (object instanceof DirectionalLight && object.shadow.map) {
      const { textures: colors, depthTexture } = object.shadow.map;
      for (const texture of colors) attachments.add(texture);
      if (depthTexture) attachments.add(depthTexture);
    }
    if (!(object instanceof Mesh)) return;
    geometries.add(object.geometry);
    if (object instanceof InstancedMesh) {
      count(object.instanceMatrix);
      if (object.instanceColor) count(object.instanceColor);
      if (object.morphTexture) textures.add(object.morphTexture);
    }
    if (object instanceof SkinnedMesh) {
      skinnedVertices += object.geometry.getAttribute("position").count;
      if (!skeletons.has(object.skeleton)) {
        skeletons.add(object.skeleton);
        skeletonBytes += object.skeleton.boneMatrices?.byteLength ?? 0;
      }
      if (object.skeleton.boneTexture) textures.add(object.skeleton.boneTexture);
    }
    if (Array.isArray(object.material)) {
      for (const material of object.material) materials.add(material);
    } else {
      materials.add(object.material);
    }
  });
  for (const geometry of geometries) {
    if (geometry.index) count(geometry.index);
    for (const attribute of Object.values(geometry.attributes)) count(attribute);
    for (const attributes of Object.values(geometry.morphAttributes)) {
      for (const attribute of attributes) count(attribute);
    }
  }
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value instanceof Texture) textures.add(textureStorage(value));
    }
  }
  let textureBytes = 0;
  let mipBytes = 0;
  // Converted inputs are render targets already counted by the device.
  for (const texture of textures)
    if (!texture.renderTarget) {
      const bytes = bytesOf(texture);
      textureBytes += bytes;
      if (texture.generateMipmaps)
        mipBytes +=
          bytes -
          TextureUtils.getByteLength(texture.width, texture.height, texture.format, texture.type);
    }
  let targetBytes = 0;
  for (const texture of attachments) targetBytes += bytesOf(texture);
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
