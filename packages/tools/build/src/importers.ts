import { promisify } from "node:util";
import { brotliCompress } from "node:zlib";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";

import { AssetsServiceKey } from "./assets";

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
