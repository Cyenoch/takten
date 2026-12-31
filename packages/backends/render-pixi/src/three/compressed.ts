import type { Texture } from "three";
import type { AstcImage } from "@takten/assets";
import {
  CompressedTexture,
  SRGBColorSpace,
  RGBA_ASTC_4x4_Format,
  RGBA_ASTC_5x4_Format,
  RGBA_ASTC_5x5_Format,
  RGBA_ASTC_6x5_Format,
  RGBA_ASTC_6x6_Format,
  RGBA_ASTC_8x5_Format,
  RGBA_ASTC_8x6_Format,
  RGBA_ASTC_8x8_Format,
  RGBA_ASTC_10x5_Format,
  RGBA_ASTC_10x6_Format,
  RGBA_ASTC_10x8_Format,
  RGBA_ASTC_10x10_Format,
  RGBA_ASTC_12x10_Format,
  RGBA_ASTC_12x12_Format,
} from "three";

const formats = {
  "4x4": RGBA_ASTC_4x4_Format,
  "5x4": RGBA_ASTC_5x4_Format,
  "5x5": RGBA_ASTC_5x5_Format,
  "6x5": RGBA_ASTC_6x5_Format,
  "6x6": RGBA_ASTC_6x6_Format,
  "8x5": RGBA_ASTC_8x5_Format,
  "8x6": RGBA_ASTC_8x6_Format,
  "8x8": RGBA_ASTC_8x8_Format,
  "10x5": RGBA_ASTC_10x5_Format,
  "10x6": RGBA_ASTC_10x6_Format,
  "10x8": RGBA_ASTC_10x8_Format,
  "10x10": RGBA_ASTC_10x10_Format,
  "12x10": RGBA_ASTC_12x10_Format,
  "12x12": RGBA_ASTC_12x12_Format,
} as const;

export const compressedImages = new WeakMap<Texture, AstcImage>();

export function compressedTexture(image: AstcImage) {
  const { width, height, blockWidth, blockHeight, levels } = image;
  const format = formats[`${blockWidth}x${blockHeight}` as keyof typeof formats];
  const texture = new CompressedTexture(levels, width, height, format);
  if (image.transfer === "srgb") texture.colorSpace = SRGBColorSpace;
  compressedImages.set(texture, image);
  return texture;
}
