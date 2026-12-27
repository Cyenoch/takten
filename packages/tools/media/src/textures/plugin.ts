import { deflateSync } from "node:zlib";
import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import { definePlugin, matchesAny } from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";

import { cached } from "../cache";
import { BLOCKS, toAstc } from "./astc";

const rule = Schema.Struct({
  /** Images and atlas pages, e.g. `atlas/main-*`, relative to the assets folder. */
  include: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1)),
  /** Pixels that share 16 bytes. Above 4x4 only for images that are not atlas pages, see the README. */
  block: Schema.Literals(BLOCKS).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("4x4" as const)),
  ),
});

export const name = "textures";

/** The first rule that includes an image applies. Without rules, nothing is compressed. */
export const Config = Schema.Struct({
  astc: Schema.Array(rule).check(Schema.isMinLength(1)),
});

/** Adds an ASTC form to images, which takes a quarter of the memory or less on GPUs that can read it. */
export const texturesPlugin = definePlugin({
  name,
  Config,
  requires: [AssetsServiceKey, BuildServiceKey],
  layer: ({ astc }) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        const build = yield* BuildServiceKey;

        yield* assets.importer(
          "textures",
          {
            extensions: ["png", "jpg", "jpeg", "webp", "avif"],
            async convert({ path, content }, { project, target, signal }) {
              const found = astc.find(({ include }) => matchesAny(include, path));
              if (target === "dev" || !found) return undefined;
              const { block } = found;
              const bytes = await content.bytes();
              let compressed: Uint8Array;
              try {
                compressed = await cached(
                  project,
                  "astc",
                  bytes,
                  { block },
                  async () => deflateSync(await toAstc(bytes, block), { level: 9 }),
                  signal,
                );
              } catch (cause) {
                throw new Error(`[textures] ${path}: ${(cause as Error).message}`, { cause });
              }
              return { name: path, content, compressed: new Blob([new Uint8Array(compressed)]) };
            },
          },
          name,
        );

        yield* build.check(
          "textures",
          ({ files }) => {
            // Pages of a subpackage's atlas have its folder in their name; the importer does not see it.
            const paths = files.flatMap(
              ({ asset }) => asset?.replace(/^subpackages\/[^/]+\//, "") ?? [],
            );
            return astc
              .flatMap(({ include }) => include)
              .filter((pattern) => !paths.some((path) => matchesAny([pattern], path)))
              .map((pattern) => `no image of the build matches "${pattern}" in "astc"`);
          },
          name,
        );
      }),
    ),
});

export default texturesPlugin;
