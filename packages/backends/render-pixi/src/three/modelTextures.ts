import {
  CompressedTexture,
  ExternalTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  Texture,
  type Material,
} from "three";

const owners = new WeakMap<Texture, Texture>();
const slots = new WeakMap<ExternalTexture, { material: Material; name: string }[]>();

export function textureStorage(texture: Texture) {
  return owners.get(texture) ?? texture;
}

export function trilinear(texture: Texture) {
  return (
    (texture.generateMipmaps || textureStorage(texture).mipmaps.length > 1) &&
    texture.magFilter === LinearFilter &&
    texture.minFilter === LinearMipmapLinearFilter
  );
}

/** A sampler view owns no pixels. Keep the attachment itself out of Three's external bindings. */
export function sampleView(owner: Texture) {
  const view = Object.assign(new ExternalTexture(), { source: owner.source });
  view.format = owner.format;
  view.type = owner.type;
  view.colorSpace = owner.colorSpace;
  view.flipY = owner.flipY;
  view.generateMipmaps = owner.generateMipmaps;
  view.minFilter = owner.minFilter;
  view.magFilter = owner.magFilter;
  owners.set(view, owner);
  return view;
}

/** Preserve the glTF UV channel, transform and filters on each independent sampler. */
export function modelView(source: ExternalTexture, anisotropy: number) {
  const view = source.clone();
  view.anisotropy = anisotropy;
  owners.set(view, textureStorage(source));
  return view;
}

/** The loader owns the source. Draws and frozen coverage use the selected view. */
export function selectModelView(source: ExternalTexture, view: ExternalTexture) {
  for (const { material, name } of slots.get(source)!) {
    Reflect.set(material, name, view);
    material.needsUpdate = true;
  }
}

/** glTF texture indices select samplers. Group the actual material bindings after
 * GLTFLoader has applied color roles, UV channels and texture transforms. */
export function shareModelTextures(materials: Iterable<Material>) {
  const images = new Map<unknown, Map<string, Texture>>();
  const bindings = new Map<Texture, Map<string, Texture>>();
  const resources = new Set<Texture>();
  for (const material of materials) {
    for (const [slot, texture] of Object.entries(material)) {
      if (!(texture instanceof Texture) || !texture.image) continue;
      const identity =
        texture instanceof CompressedTexture ? texture.mipmaps[0]!.data : texture.image;
      let roles = images.get(identity);
      if (!roles) images.set(identity, (roles = new Map()));
      const role = [
        texture.colorSpace,
        texture.type,
        texture.format,
        texture.flipY,
        texture.premultiplyAlpha,
        texture.generateMipmaps,
        texture.mipmaps.length,
      ].join("/");
      const owner = roles.get(role) ?? texture;
      roles.set(role, owner);
      resources.add(owner);
      let views = bindings.get(owner);
      if (!views) bindings.set(owner, (views = new Map()));
      // KHR_texture_transform can supply its own matrix with auto-update disabled.
      if (texture.matrixAutoUpdate) texture.updateMatrix();
      const key = [
        texture.mapping,
        texture.channel,
        texture.wrapS,
        texture.wrapT,
        texture.magFilter,
        texture.minFilter,
        ...texture.matrix.elements,
      ].join("/");
      let binding = views.get(key);
      if (!binding) {
        // A tier change must replace only sampler state, even for the first binding.
        if (owner !== texture || trilinear(texture)) {
          const alias = new ExternalTexture();
          Texture.prototype.copy.call(alias, texture);
          owners.set(alias, owner);
          slots.set(alias, []);
          binding = alias;
        } else binding = texture;
        resources.add(binding);
        views.set(key, binding);
      }
      if (binding instanceof ExternalTexture) slots.get(binding)!.push({ material, name: slot });
      if (texture !== binding) Reflect.set(material, slot, binding);
    }
  }
  return resources;
}
