import { join } from "node:path";
import { createAtlasClient, cropRgba, packAtlases, sharpImageBackend } from "@takten/atlas/plugin";
import { sha256Hex, temporaryFolder } from "@takten/tools-host";
import sharp from "sharp";

interface Sequence {
  readonly times: readonly number[];
  readonly width: number;
  readonly height: number;
  readonly maxPageSize: number;
  readonly maxPages: number;
  readonly compareIndex: number;
}

export const maxReadback = 32 * 1024 * 1024;

export function checkFrameBudget({
  width,
  height,
  times,
}: Pick<Sequence, "width" | "height" | "times">) {
  if (!times.length || times.length > 120) throw new Error("vfx-bake: expected 1..120 samples");
  const bytes = width * height * times.length * 4;
  if (bytes > maxReadback)
    throw new Error("vfx-bake: " + bytes + " readback bytes exceed " + maxReadback);
  return bytes;
}

/** Evaluate the actual decoded page at every logical frame, including deduplicated
 * frames. Compare straight sRGB over black and white at one output pixel per texel. */
export async function packVfxFrames(
  frames: readonly { time: number; png?: string }[],
  options: Sequence,
  signal: AbortSignal,
) {
  const { times, width, height, maxPageSize, maxPages, compareIndex } = options;
  checkFrameBudget(options);
  if (frames.length !== times.length) throw new Error("vfx-bake: incomplete capture");
  await using temp = await temporaryFolder("takten-vfx-");
  const paths: string[] = [];
  let encoded = 0;
  for (const [i, frame] of frames.entries()) {
    signal.throwIfAborted();
    if (frame.time !== times[i] || !frame.png || (i > 0 && frame.time <= times[i - 1]!))
      throw new Error("vfx-bake: missing or mistimed capture at frame " + i);
    const bytes = Buffer.from(frame.png, "base64");
    encoded += bytes.length;
    if (encoded > maxReadback) throw new Error("vfx-bake: encoded capture exceeds 32 MiB");
    const path = i + ".png";
    await Bun.write(join(temp.path, path), bytes);
    paths.push(path);
  }
  const packed = await packAtlases({
    rootDir: temp.path,
    cacheDir: null,
    config: { effect: paths },
    defaults: { maxSize: maxPageSize, trim: false, format: "png", palette: false, extrude: 1 },
    resolvePageUrl: (page) => page.id + ".png",
  });
  if (packed.pages.length > maxPages)
    throw new Error("vfx-bake: " + packed.pages.length + " atlas pages exceed limit " + maxPages);
  const bytes = packed.pages.reduce((total, page) => total + page.bytes.length, 0);
  if (bytes > maxReadback) throw new Error("vfx-bake: encoded atlas exceeds 32 MiB");
  const pages: Record<string, string> = {};
  const decoded = new Map<string, { width: number; height: number; data: Uint8Array }>();
  for (const page of packed.pages) {
    signal.throwIfAborted();
    const { data, info } = await sharp(page.bytes)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (
      info.width !== page.width ||
      info.height !== page.height ||
      info.width > maxPageSize ||
      info.height > maxPageSize
    )
      throw new Error("vfx-bake: invalid page dimensions for " + page.id);
    decoded.set(page.id, { data, width: info.width, height: info.height });
    pages[page.url] = Buffer.from(page.bytes).toString("base64");
  }
  const atlas = createAtlasClient(packed.manifest);
  const samples = [];
  let visible = false;
  let transparent = false;
  const proof = Buffer.alloc(2 * width * 2 * height * 3);
  const error = [0, 0];
  for (const [index, time] of times.entries()) {
    signal.throwIfAborted();
    const rect = atlas.frame(`effect#${index}`);
    if (
      rect.width !== width ||
      rect.height !== height ||
      rect.trimmed ||
      rect.sourceWidth !== width ||
      rect.sourceHeight !== height
    )
      throw new Error("vfx-bake: frame " + index + " changed bounds");
    const source = await sharpImageBackend.decode(join(temp.path, paths[index]!));
    const playback = cropRgba(decoded.get(rect.page)!, rect).data;
    samples.push({ time, frame: rect.id, digest: sha256Hex(source.data) });
    for (let i = 0; i < playback.length; i += 4) {
      const alpha = source.data[i + 3]!;
      visible ||= alpha > 0;
      transparent ||= alpha < 255;
      for (let row = 0; row < 2; row++) {
        const background = row * 255;
        const pixel = i / 4;
        const offset =
          ((Math.floor(pixel / width) + row * height) * width * 2 + (pixel % width)) * 3;
        for (let c = 0; c < 3; c++) {
          const live = background + Math.round(((source.data[i + c]! - background) * alpha) / 255);
          const baked =
            background + Math.round(((playback[i + c]! - background) * playback[i + 3]!) / 255);
          error[row] = Math.max(error[row]!, Math.abs(live - baked));
          if (index === compareIndex) {
            proof[offset + c] = live;
            proof[offset + c + width * 3] = baked;
          }
        }
      }
    }
  }
  if (!visible || !transparent)
    throw new Error("vfx-bake: expected a visible effect on transparent canvas");
  if (error.some((value) => value !== 0))
    throw new Error("vfx-bake: packed playback differs from source");
  const png = await sharp(proof, { raw: { width: width * 2, height: height * 2, channels: 3 } })
    .png()
    .toBuffer();
  signal.throwIfAborted();
  return {
    sequence: { atlas: packed.manifest, pages, samples, encoder: sharpImageBackend.version },
    bytes,
    pageCount: packed.pages.length,
    comparison: {
      time: times[compareIndex]!,
      maxDarkDelta: error[0]!,
      maxLightDelta: error[1]!,
      png: png.toString("base64"),
    },
  };
}
