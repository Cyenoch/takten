import sharp from "sharp";

import { computeOpaqueBounds, validateRgbaImage } from "./opaqueBounds";
import type {
  AtlasOutputFormat,
  DecodedRgbaImage,
  EncodeImageOptions,
  ImageBackend,
} from "./types";

export interface TrimmedImage {
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly trimX: number;
  readonly trimY: number;
  readonly trimmed: boolean;
  readonly data: Uint8Array;
}

export function formatExtension(format: AtlasOutputFormat): string {
  switch (format) {
    case "webp":
      return ".webp";
    case "png":
      return ".png";
    case "jpeg":
      return ".jpg";
    case "avif":
      return ".avif";
  }
}

export function formatContentType(format: AtlasOutputFormat): string {
  switch (format) {
    case "webp":
      return "image/webp";
    case "png":
      return "image/png";
    case "jpeg":
      return "image/jpeg";
    case "avif":
      return "image/avif";
  }
}

export interface CropRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly empty?: boolean;
}

/**
 * Extract a sub-rectangle of straight RGBA pixels into a `TrimmedImage`.
 * Empty rects produce a safe 1x1 transparent pixel while preserving `sourceWidth`/`sourceHeight`.
 */
export function cropRgba(
  image: DecodedRgbaImage,
  rect: CropRect,
  context = "cropRgba",
): TrimmedImage {
  validateRgbaImage(image, context);
  const { width, height, data } = image;
  if (rect.empty || rect.width === 0 || rect.height === 0) {
    return {
      width: 1,
      height: 1,
      sourceWidth: width,
      sourceHeight: height,
      trimX: 0,
      trimY: 0,
      trimmed: width !== 1 || height !== 1,
      data: new Uint8Array(4),
    };
  }

  const { x: minX, y: minY, width: tw, height: th } = rect;
  if (
    !Number.isInteger(minX) ||
    minX < 0 ||
    !Number.isInteger(minY) ||
    minY < 0 ||
    !Number.isInteger(tw) ||
    tw <= 0 ||
    !Number.isInteger(th) ||
    th <= 0 ||
    minX + tw > width ||
    minY + th > height
  ) {
    throw new Error(
      `[atlas] ${context}: crop rect (${String(minX)},${String(minY)} ${String(tw)}x${String(th)}) exceeds image ${width}x${height}`,
    );
  }

  if (minX === 0 && minY === 0 && tw === width && th === height) {
    return {
      width,
      height,
      sourceWidth: width,
      sourceHeight: height,
      trimX: 0,
      trimY: 0,
      trimmed: false,
      data,
    };
  }

  const out = new Uint8Array(tw * th * 4);
  const rowBytes = tw * 4;
  for (let y = 0; y < th; y++) {
    const srcStart = ((minY + y) * width + minX) * 4;
    out.set(data.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
  }
  return {
    width: tw,
    height: th,
    sourceWidth: width,
    sourceHeight: height,
    trimX: minX,
    trimY: minY,
    trimmed: true,
    data: out,
  };
}

/**
 * Compute tight non-transparent bounds and extract cropped RGBA pixels.
 * Fully transparent images preserve `sourceWidth`/`sourceHeight` with a safe 1x1 transparent pixel.
 */
export function trimRgba(image: DecodedRgbaImage, threshold = 0): TrimmedImage {
  const bounds = computeOpaqueBounds(image, { alphaThreshold: threshold, context: "trimRgba" });
  return cropRgba(image, bounds, "trimRgba");
}

/**
 * Copy a frame's RGBA pixels into a page buffer at `(dstX, dstY)` and optionally
 * extrude all 4 edges + 4 corners by `extrude` pixels to eliminate linear sampling bleed.
 */
export function blitFrameWithExtrude(
  pageBuf: Uint8Array,
  pageWidth: number,
  pageHeight: number,
  src: Uint8Array,
  width: number,
  height: number,
  dstX: number,
  dstY: number,
  extrude: number,
): void {
  if (
    dstX - extrude < 0 ||
    dstY - extrude < 0 ||
    dstX + width + extrude > pageWidth ||
    dstY + height + extrude > pageHeight
  ) {
    throw new Error(
      `[atlas] frame placement (${dstX},${dstY} ${width}x${height}, extrude=${extrude}) exceeds page ${pageWidth}x${pageHeight}`,
    );
  }

  const pageStride = pageWidth * 4;
  const srcStride = width * 4;

  // 1. Copy core frame rows
  for (let y = 0; y < height; y++) {
    const srcOff = y * srcStride;
    const dstOff = (dstY + y) * pageStride + dstX * 4;
    pageBuf.set(src.subarray(srcOff, srcOff + srcStride), dstOff);
  }

  if (extrude <= 0) return;

  // 2. Extrude left & right edges along core rows
  for (let y = 0; y < height; y++) {
    const rowBase = (dstY + y) * pageStride;
    const leftSrc = rowBase + dstX * 4;
    const rightSrc = rowBase + (dstX + width - 1) * 4;
    for (let e = 1; e <= extrude; e++) {
      const leftDst = leftSrc - e * 4;
      pageBuf[leftDst] = pageBuf[leftSrc]!;
      pageBuf[leftDst + 1] = pageBuf[leftSrc + 1]!;
      pageBuf[leftDst + 2] = pageBuf[leftSrc + 2]!;
      pageBuf[leftDst + 3] = pageBuf[leftSrc + 3]!;

      const rightDst = rightSrc + e * 4;
      pageBuf[rightDst] = pageBuf[rightSrc]!;
      pageBuf[rightDst + 1] = pageBuf[rightSrc + 1]!;
      pageBuf[rightDst + 2] = pageBuf[rightSrc + 2]!;
      pageBuf[rightDst + 3] = pageBuf[rightSrc + 3]!;
    }
  }

  // 3. Extrude top & bottom rows (including already-extruded left/right corners)
  const spanStart = (dstX - extrude) * 4;
  const spanLength = (width + extrude * 2) * 4;
  const topRowStart = dstY * pageStride + spanStart;
  const bottomRowStart = (dstY + height - 1) * pageStride + spanStart;
  const topRow = pageBuf.subarray(topRowStart, topRowStart + spanLength);
  const bottomRow = pageBuf.subarray(bottomRowStart, bottomRowStart + spanLength);

  for (let e = 1; e <= extrude; e++) {
    pageBuf.set(topRow, (dstY - e) * pageStride + spanStart);
    pageBuf.set(bottomRow, (dstY + height - 1 + e) * pageStride + spanStart);
  }
}

export interface ComposePlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export function composePageRgba(
  pageWidth: number,
  pageHeight: number,
  placements: readonly ComposePlacement[],
  extrude: number,
): Uint8Array {
  const pageBuf = new Uint8Array(pageWidth * pageHeight * 4);
  for (const item of placements) {
    blitFrameWithExtrude(
      pageBuf,
      pageWidth,
      pageHeight,
      item.data,
      item.width,
      item.height,
      item.x,
      item.y,
      extrude,
    );
  }
  return pageBuf;
}

/**
 * Default libvips/sharp image backend: fast native decoding of WebP/PNG/JPEG/AVIF
 * and high-quality encoding with lossless, quality, and PNG-8 palette controls.
 */
export const sharpImageBackend: ImageBackend = {
  name: "sharp",
  version: `sharp-${sharp.versions.sharp ?? "0"}-vips-${sharp.versions.vips ?? "0"}`,
  async decode(absPath) {
    const input = await Bun.file(absPath).bytes();
    const { data, info } = await sharp(input)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return {
      width: info.width,
      height: info.height,
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    };
  },
  async encode(rgba, width, height, options: EncodeImageOptions) {
    const pipeline = sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
      raw: { width, height, channels: 4 },
    });
    let buffer: Buffer;
    switch (options.format) {
      case "webp":
        buffer = await pipeline
          .webp({
            quality: options.quality,
            lossless: options.lossless,
            alphaQuality: 100,
            effort: 4,
          })
          .toBuffer();
        break;
      case "png":
        buffer = await pipeline
          .png({
            compressionLevel: 9,
            palette: options.palette,
            quality: options.palette ? options.quality : 100,
            ...(options.palette && options.dither !== undefined ? { dither: options.dither } : {}),
          })
          .toBuffer();
        break;
      case "jpeg":
        buffer = await pipeline
          .flatten({ background: { r: 0, g: 0, b: 0 } })
          .jpeg({ quality: options.quality, mozjpeg: true })
          .toBuffer();
        break;
      case "avif":
        buffer = await pipeline
          .avif({ quality: options.quality, lossless: options.lossless, effort: 4 })
          .toBuffer();
        break;
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  },
};
