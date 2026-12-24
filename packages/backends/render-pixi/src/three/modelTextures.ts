import { ExternalTexture, Texture, type Material } from "three";

const owners = new WeakMap<Texture, Texture>();

export function textureStorage(texture: Texture) {
  return owners.get(texture) ?? texture;
}

/** glTF texture indices select samplers. Group the actual material bindings after
 * GLTFLoader has applied color roles, UV channels and texture transforms. */
export function shareModelTextures(materials: Iterable<Material>) {
  const images = new Map<unknown, Map<string, Texture>>();
  const bindings = new Map<Texture, Texture>();
  for (const material of materials) {
    for (const [slot, texture] of Object.entries(material)) {
      if (!(texture instanceof Texture) || !texture.image) continue;
      let binding = bindings.get(texture);
      if (!binding) {
        let roles = images.get(texture.image);
        if (!roles) images.set(texture.image, (roles = new Map()));
        const key = [
          texture.colorSpace,
          texture.type,
          texture.format,
          texture.flipY,
          texture.premultiplyAlpha,
          texture.generateMipmaps,
        ].join("/");
        const owner = roles.get(key);
        if (!owner) {
          roles.set(key, texture);
          binding = texture;
        } else {
          const alias = new ExternalTexture();
          Texture.prototype.copy.call(alias, texture);
          owners.set(alias, owner);
          binding = alias;
        }
        bindings.set(texture, binding);
      }
      if (texture !== binding) Reflect.set(material, slot, binding);
    }
  }
  return new Set(bindings.values());
}
