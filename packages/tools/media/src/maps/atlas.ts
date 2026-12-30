import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { AtlasBake } from "@takten/tilemap/import";
import type { Project } from "@takten/tools-host";
import sharp from "sharp";
import { drawFrame, readAseprite } from "../aseprite/file";
import type { Output } from "../publish";

const maxPixels = 16_777_216;
const digest = (bytes: Uint8Array | string) => Bun.SHA256.hash(bytes, "hex");

/** Keep source coordinates until all maps have been decoded. Rasterization stays on the tools host. */
export function mapAtlases({ root, assetsDir }: Project, folder: string) {
  const inputs = new Map<string, string>();
  const requests = new Map<string, AtlasBake>();
  const bakeAtlas = (request: AtlasBake) => {
    const hashes = request.images.map((image) => {
      if (requests.has(image)) return image;
      if (!inputs.has(image)) inputs.set(image, digest(readFileSync(join(assetsDir, image))));
      return inputs.get(image);
    });
    const path = folder + "/atlases/" + digest(JSON.stringify([1, request, hashes])) + ".png";
    requests.set(path, request);
    return path;
  };
  const unchanged = () =>
    [...inputs].every(([path, hash]) => digest(readFileSync(join(assetsDir, path))) === hash);
  const render = async () => {
    const generated = new Map<string, Buffer>();
    const outputs: Output[] = [];
    let pixels = 0;
    for (const [path, request] of requests) {
      const { images, frames, colorKey, columns = 1 } = request;
      const first = frames?.[0];
      const tiles = images.length;
      const width = first ? first.width * columns : 0,
        height = first ? first.height * Math.ceil(tiles / columns) : 0;
      if (
        first &&
        (!Number.isSafeInteger(width) ||
          !Number.isSafeInteger(height) ||
          width < 1 ||
          height < 1 ||
          width * height > maxPixels)
      )
        throw new Error(images[0] + ": invalid or oversized map atlas");
      let atlas = first ? Buffer.alloc(width * height * 4) : undefined;
      let outputWidth = width,
        outputHeight = height;
      for (const [i, image] of images.entries()) {
        const bytes = generated.get(image) ?? readFileSync(join(assetsDir, image));
        let input: ReturnType<typeof sharp>;
        if (/\.(ase|aseprite)$/i.test(image)) {
          const drawing = readAseprite(bytes);
          if (drawing.frames.length !== 1)
            throw new Error(image + ": choose one frame and export the map atlas as PNG");
          if (drawing.width * drawing.height > maxPixels)
            throw new Error(image + ": oversized Aseprite atlas");
          const frame = drawFrame(drawing, 0);
          input = sharp(frame.data, {
            raw: { width: frame.width, height: frame.height, channels: 4 },
          });
        } else input = sharp(bytes, { limitInputPixels: maxPixels, failOn: "warning" });
        const rect = frames?.[i];
        if (rect)
          input.extract({ left: rect.x, top: rect.y, width: rect.width, height: rect.height });
        const { data, info } = await input
          .toColourspace("srgb")
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        pixels += info.width * info.height;
        if (pixels > maxPixels * 4) throw new Error(image + ": map atlas pixel budget exceeded");
        if (colorKey) {
          if (!/^#[0-9a-f]{6}$/i.test(colorKey))
            throw new Error(image + ": invalid transparent color " + colorKey);
          const key = Number.parseInt(colorKey.slice(1), 16);
          for (let n = 0; n < data.length; n += 4)
            if (data.readUIntBE(n, 3) === key) data[n + 3] = 0;
        }
        if (!atlas) {
          atlas = data;
          outputWidth = info.width;
          outputHeight = info.height;
        } else
          for (let y = 0; y < info.height; y++) {
            const row = Math.floor(i / columns) * info.height + y;
            data.copy(
              atlas,
              4 * (row * width + (i % columns) * info.width),
              y * info.width * 4,
              (y + 1) * info.width * 4,
            );
          }
      }
      const png = await sharp(atlas!, {
        raw: { width: outputWidth, height: outputHeight, channels: 4 },
      })
        .png()
        .toBuffer();
      generated.set(path, png);
      const file = join(assetsDir, path);
      const before = existsSync(file) ? readFileSync(file) : null;
      if (before && !before.equals(png))
        throw new Error(
          path + ": generated atlas changed locally. Keep a copy before regenerating it.",
        );
      outputs.push({ path: relative(root, file).replaceAll("\\", "/"), before, after: png });
    }
    return outputs;
  };
  return { bakeAtlas, unchanged, render, requests };
}
