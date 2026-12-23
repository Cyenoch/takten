import sharp from "sharp";
import { maxPixels } from "./frame";

const maxBytes = 4 * 1024 * 1024;

export async function readPng(png: Uint8Array, field: string) {
  if (png.byteLength > maxBytes) throw new Error(`${field}: PNG exceeds 4 MiB`);
  if (
    !Buffer.from(png.buffer, png.byteOffset, Math.min(8, png.length)).equals(
      Buffer.from("89504e470d0a1a0a", "hex"),
    )
  )
    throw new Error(`${field}: expected PNG bytes`);
  const image = sharp(png, { limitInputPixels: 4_194_304, failOn: "warning" });
  const meta = await image.metadata();
  if (meta.pages && meta.pages > 1) throw new Error(`${field}: expected a single PNG frame`);
  const { data, info } = await image
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

export async function encodePng(
  data: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4 = 4,
): Promise<Uint8Array> {
  if (width * height > maxPixels) throw new Error("images: output exceeds 1,048,576 pixels");
  const png = await sharp(data, { raw: { width, height, channels } }).png().toBuffer();
  if (png.length > maxBytes) throw new Error("images: encoded PNG exceeds 4 MiB");
  return png;
}

export function putPixel(data: Uint8Array, index: number, rgb: number) {
  const start = 4 * index;
  data[start] = rgb >>> 16;
  data[start + 1] = rgb >>> 8;
  data[start + 2] = rgb;
  data[start + 3] = 255;
}

export function sheet(
  tiles: readonly Uint8Array[],
  width: number,
  height: number,
  columns: number,
) {
  const rows = Math.ceil(tiles.length / columns);
  const pixels = new Uint8Array(width * height * columns * rows * 4);
  const stride = width * 4;
  for (const [index, tile] of tiles.entries()) {
    const top = Math.floor(index / columns) * height;
    for (let y = 0; y < height; y++) {
      pixels.set(
        tile.subarray(y * stride, (y + 1) * stride),
        ((top + y) * columns + (index % columns)) * stride,
      );
    }
  }
  return encodePng(pixels, width * columns, height * rows);
}
