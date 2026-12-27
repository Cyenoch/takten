import { promisify } from "node:util";
import { brotliCompress, deflate } from "node:zlib";
import { materialTextureKind, type MaterialTextureKind } from "@takten/assets";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";
import sharp from "sharp";

import { AssetsServiceKey } from "./assets";

async function materialTexture(
  path: string,
  content: Blob,
  kind: MaterialTextureKind,
  compress: boolean,
) {
  try {
    const source = await content.bytes();
    const image = sharp(source, { ignoreIcc: true });
    const { format, width, height, pages = 1 } = await image.metadata();
    // IHDR must declare 8-bit truecolor with alpha. Sharp also reports four channels for RGB + tRNS.
    const rgba8 = source[24] === 8 && source[25] === 6;
    if (format !== "png" || !rgba8 || pages !== 1)
      throw new Error("expected a single RGBA8 PNG image");
    if (kind === "layers" && height % width !== 0)
      throw new Error("expected a vertical stack of square RGBA8 layers");
    const layers = kind === "layers" ? height / width : 1;
    // Flip all rows at once, then restore top-to-bottom layer order for native UVs.
    const data = await image.flip().raw().toBuffer();
    let packed: Uint8Array<ArrayBuffer> = data;
    if (layers > 1) {
      const size = width * width * 4;
      packed = new Uint8Array(data.length);
      for (let i = 0; i < layers; i++)
        packed.set(data.subarray(i * size, (i + 1) * size), (layers - 1 - i) * size);
    }
    const header = new DataView(new ArrayBuffer(8));
    header.setUint32(0, width, true);
    header.setUint32(4, kind === "layers" ? layers : height, true);
    const bytes = compress ? await promisify(deflate)(packed) : packed;
    return {
      name: path + ".bin",
      content: new Blob([header.buffer, bytes], { type: "application/octet-stream" }),
    };
  } catch (cause) {
    throw new Error(`[assets] ${path}: ${String(cause)}`, { cause });
  }
}

/** The file types the engine's own features load. */
export const builtinImporters = definePlugin({
  name: "builtin-importers",
  requires: [AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        yield* assets.importer(
          "texture",
          {
            kind: "texture",
            extensions: ["png", "jpg", "jpeg", "webp", "avif", "gif", "svg", "bmp"],
            async convert({ path, content }, { target }) {
              const kind = materialTextureKind(path);
              if (!kind) return undefined;
              return materialTexture(path, content, kind, target !== "dev");
            },
          },
          "builtin-importers",
        );
        yield* assets.importer(
          "sound",
          {
            kind: "sound",
            extensions: ["mp3", "ogg", "wav", "m4a", "aac", "flac", "webm"],
          },
          "builtin-importers",
        );
        yield* assets.importer(
          "font",
          {
            kind: "font",
            extensions: ["ttf", "otf", "woff", "woff2", "fnt"],
          },
          "builtin-importers",
        );
        /** Douyin only instantiates brotli files; its platform turns `x.wasm` into `x.wasm.br` when loading. */
        yield* assets.importer(
          "wasm",
          {
            extensions: ["wasm"],
            async convert({ path, content }, { target }) {
              if (target !== "douyin") return undefined;
              const compressed = await promisify(brotliCompress)(await content.bytes());
              return {
                name: `${path}.br`,
                loadAs: path,
                content: new Blob([new Uint8Array(compressed)]),
              };
            },
          },
          "builtin-importers",
        );
      }),
    ),
});
