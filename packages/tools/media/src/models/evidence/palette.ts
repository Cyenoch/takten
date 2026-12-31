import { voxelColor, voxelColors, reduceVoxelColors, type VoxelPalette } from "@takten/voxel";
import sharp from "sharp";
import { encodePng, readPng, sheet, putPixel } from "./image";
import type { PaletteImageOptions } from "./index";

function rgb(hex: string) {
  if (!/^#[\da-f]{6}$/i.test(hex)) throw new Error(`palette: expected #RRGGBB, received ${hex}`);
  return Number.parseInt(hex.slice(1), 16);
}
function hex(color: number) {
  return "#" + color.toString(16).padStart(6, "0").toUpperCase();
}

export async function palettePng(doc: VoxelPalette) {
  const ids = voxelColors(doc);
  if (!ids.length || ids.length > 255) throw new Error("palette: expected 1–255 swatches");
  const bytes = Buffer.alloc(ids.length * 3);
  ids.forEach((id, i) => bytes.writeUIntBE(rgb(voxelColor(doc.palette[id]!)), 3 * i, 3));
  return encodePng(bytes, ids.length, 1, 3);
}

function flatten(data: Uint8Array, background?: string) {
  const matte = background === undefined ? undefined : rgb(background);
  let partialAlpha = 0,
    samples = 0;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3]!;
    if (!alpha) continue;
    samples++;
    if (alpha === 255) continue;
    ++partialAlpha;
    if (matte === undefined) continue;
    for (let c = 0; c < 3; c++) {
      const channel = (matte >>> (16 - 8 * c)) & 255;
      data[i + c] = Math.round((data[i + c]! * alpha + channel * (255 - alpha)) / 255);
    }
    data[i + 3] = 255;
  }
  if (partialAlpha && matte === undefined)
    throw new Error(
      `palette: ${partialAlpha} pixels with partial alpha, supply a #RRGGBB background`,
    );
  if (!samples) throw new Error("palette: no visible samples");
  return { samples, partialAlpha };
}

function histogram(data: Uint8Array) {
  const seen = new Uint8Array(1 << 21);
  const counts = new Map<number, number>();
  let distinct = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    const code = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!;
    const byte = code >>> 3,
      bit = 1 << (code & 7);
    if (!(seen[byte]! & bit)) {
      distinct++;
      seen[byte] = seen[byte]! | bit;
    }
    if (distinct <= 256) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return { distinct, counts };
}

// Only accepted RGB triples enter the encoder. Padding would bias the histogram.
async function quantize(data: Uint8Array, samples: number, maxColors: number) {
  const pixels = Buffer.alloc(samples * 3);
  let next = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    pixels[next++] = data[i]!;
    pixels[next++] = data[i + 1]!;
    pixels[next++] = data[i + 2]!;
  }
  const png = await sharp(pixels, { raw: { width: samples, height: 1, channels: 3 } })
    .png({ palette: true, colours: maxColors, dither: 0 })
    .toBuffer();
  const encoded = await sharp(png).removeAlpha().raw().toBuffer();
  if (encoded.length !== pixels.length)
    throw new Error("palette: encoder changed the sample count");
  const result = new Uint8Array(data.length);
  next = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    result[i] = encoded[next++]!;
    result[i + 1] = encoded[next++]!;
    result[i + 2] = encoded[next++]!;
    result[i + 3] = 255;
  }
  return result;
}

async function comparison(before: Uint8Array, after: Uint8Array, width: number, height: number) {
  const scale = Math.min(1, 512 / width, 1024 / height);
  const w = Math.max(1, Math.floor(width * scale)),
    h = Math.max(1, Math.floor(height * scale));
  const tile = (data: Uint8Array) =>
    sharp(data, { raw: { width, height, channels: 4 } })
      .resize(w, h, { kernel: "nearest", fit: "fill" })
      .raw()
      .toBuffer();
  return sheet([await tile(before), await tile(after)], w, h, 2);
}

export async function readPalettePng(png: Uint8Array, options: PaletteImageOptions = {}) {
  const { maxColors, background } = options;
  if (maxColors !== undefined && (!Number.isInteger(maxColors) || maxColors < 2 || maxColors > 255))
    throw new Error("maxColors: expected an integer from 2 to 255");
  const { data, width, height } = await readPng(png, "palette");
  const { samples, partialAlpha } = flatten(data, background);
  if (maxColors === undefined && samples > 255)
    throw new Error(
      `palette: ${samples} swatches exceed 255, use maxColors to extract from an image`,
    );
  const colors: string[] = [];
  const frequencies: number[] = [];
  let changedPixels = 0;
  const original = histogram(data);
  const after =
    options.preview && maxColors !== undefined ? new Uint8Array(data.length) : undefined;
  if (maxColors === undefined) {
    for (let i = 0; i < data.length; i += 4)
      if (data[i + 3]) {
        colors.push(hex(data.readUIntBE(i, 3)));
        frequencies.push(1);
      }
  } else {
    const input = original.distinct > 256 ? await quantize(data, samples, maxColors) : data;
    const { counts, distinct } = input === data ? original : histogram(input);
    if (distinct > 256) throw new Error("palette: encoder exceeded 256 colors");
    const reduced = reduceVoxelColors(counts, maxColors);
    for (const [code, count] of reduced.colors) {
      colors.push(hex(code));
      frequencies.push(count);
    }
    if (colors.length > maxColors || frequencies.reduce((sum, n) => sum + n, 0) !== samples)
      throw new Error("palette: inconsistent reduction");
    for (let i = 0; i < data.length; i += 4) {
      if (!data[i + 3]) continue;
      const code = (input[i]! << 16) | (input[i + 1]! << 8) | input[i + 2]!;
      const color = reduced.mapping.get(code);
      if (color === undefined) throw new Error("palette: unmapped encoder sample");
      if (color !== data.readUIntBE(i, 3)) changedPixels++;
      if (after) putPixel(after, i / 4, color);
    }
  }
  const palette: VoxelPalette = {
    version: 1,
    palette: Object.fromEntries(
      colors.map((color, i) => ["swatch" + String(i + 1).padStart(3, "0"), color]),
    ),
  };
  return {
    palette,
    colors,
    frequencies,
    width,
    height,
    samples,
    partialAlpha,
    background,
    originalCount: original.distinct,
    changedPixels,
    png: options.preview
      ? after
        ? await comparison(data, after, width, height)
        : await palettePng(palette)
      : undefined,
  };
}
