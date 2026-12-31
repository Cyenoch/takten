import { deflateSync } from "node:zlib";
import type { GLTF } from "@gltf-transform/core";
import { modelColorTexture } from "@takten/assets";
import { pixels, toAstc, type AstcOptions, type Pixels } from "../textures/astc";
import { varianceMips } from "../textures/variance";
import { textures } from "./profile";

function coordinates(info: GLTF.ITextureInfo) {
  const transform = info.extensions?.KHR_texture_transform as
    { texCoord?: number; scale?: number[]; offset?: number[]; rotation?: number } | undefined;
  return JSON.stringify([
    transform?.texCoord ?? info.texCoord ?? 0,
    transform?.scale ?? [1, 1],
    transform?.offset ?? [0, 0],
    transform?.rotation ?? 0,
  ]);
}

/** A variant belongs to an image. A numeric binding must never inherit another slot's color transfer or variance. */
export function planModelMips(gltf: GLTF.IGLTF, options: AstcOptions) {
  const images = gltf.images ?? [],
    bindings = gltf.textures ?? [];
  const slots = new Map<number, Map<string, number>>();
  const copies = new Map<string, number>();
  const colors = new Set<number>();
  const pairs = new Map<number, number>();
  function bind(info: GLTF.ITextureInfo, role: string) {
    const index = info.index;
    const texture = bindings[index]!;
    const original = texture.source!;
    let roles = slots.get(original);
    if (!roles) slots.set(original, (roles = new Map()));
    if (!roles.has(role))
      roles.set(role, roles.size ? images.push({ ...images[original]! }) - 1 : original);
    const image = roles.get(role)!;
    if (image !== original) {
      const key = index + "/" + image;
      const copy = copies.get(key) ?? bindings.push({ ...texture, source: image }) - 1;
      copies.set(key, copy);
      info.index = copy;
    }
    return image;
  }
  for (const [i, material] of (gltf.materials ?? []).entries()) {
    const maps = textures(material);
    const { normalTexture: normal, metallicRoughnessTexture: roughness } = maps;
    const paired = options.normalVariance && normal && roughness;
    if (paired) {
      if (coordinates(normal) !== coordinates(roughness))
        throw new Error(`materials[${i}]: normal variance requires matching UV coordinates`);
      const n = bind(normal, "normal");
      const r = bind(roughness, "roughness/" + n);
      pairs.set(r, n);
    }
    for (const [slot, info] of Object.entries(maps)) {
      if (!info || (paired && (info === normal || info === roughness))) continue;
      const color = modelColorTexture(slot);
      const image = bind(info, color ? "color" : "data");
      if (color) colors.add(image);
    }
  }
  return { colors, pairs };
}

export interface ModelSibling {
  path: string;
  bytes: Uint8Array;
  compressed?: Uint8Array;
}

export async function bakeModelMips(
  images: ModelSibling[],
  plan: ReturnType<typeof planModelMips>,
  options: AstcOptions,
  signal?: AbortSignal,
) {
  async function compress(file: ModelSibling, baked?: Pixels[]) {
    const settings: AstcOptions = baked
      ? { block: "4x4", role: "data", mipmaps: true, model: true }
      : { ...options, model: true };
    file.compressed = deflateSync(await toAstc(file.bytes, settings, baked, signal), { level: 9 });
  }
  for (const index of plan.colors) await compress(images[index]!);
  for (const [roughness, normal] of plan.pairs) {
    const n = images[normal]!,
      r = images[roughness]!;
    const levels = varianceMips(await pixels(n.bytes), await pixels(r.bytes));
    if (!n.compressed) await compress(n, levels.normals);
    await compress(r, levels.roughness);
  }
}
