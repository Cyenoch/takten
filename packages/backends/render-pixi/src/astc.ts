import { readAstc, type AstcImage } from "@takten/assets";
import { blockDataMap, CompressedSource, type TEXTURE_FORMATS, type TextureSource } from "pixi.js";

export type AstcSupport = boolean | "aligned";
export const spatialAstc = new WeakMap<TextureSource, AstcImage>();

/** Native sRGB blocks stay straight. Associate their linear samples in the consumer
 * so straight and associated readers can share the complete compressed mip chain. */
export function associatedRole(source: TextureSource) {
  return spatialAstc.has(source) ? "color" : "premultiplied";
}

export function astcFile(bytes: Uint8Array, path: string, support: AstcSupport) {
  const image = readAstc(bytes, path);
  const { width, height, blockWidth, blockHeight } = image;
  // Without texture-compression-unaligned, WebGPU requires whole blocks at the base level.
  if (
    image.transfer !== "premultiplied" &&
    support === "aligned" &&
    (width % blockWidth || height % blockHeight)
  )
    return;
  return image;
}

export function astcSource(image: AstcImage, label: string, scaleMode: "linear" | "nearest") {
  const { width, height, blockWidth, blockHeight, levels } = image;
  const format = `astc-${blockWidth}x${blockHeight}-unorm` as TEXTURE_FORMATS;
  // Pixi uploads the base of planar images. Three owns spatial mip chains.
  blockDataMap[format] ??= { blockBytes: 16, blockWidth, blockHeight };
  const source = new CompressedSource({
    label,
    scaleMode,
    format,
    resource: [levels[0]!.data],
    width: Math.ceil(width / blockWidth) * blockWidth,
    height: Math.ceil(height / blockHeight) * blockHeight,
    alphaMode: image.transfer === "premultiplied" ? "premultiplied-alpha" : "no-premultiply-alpha",
  });
  if (image.transfer !== "premultiplied") spatialAstc.set(source, image);
  return { source, width, height };
}
