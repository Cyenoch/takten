import { extname } from "node:path";
import { definePlugin, matchesAny } from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";
import sharp from "sharp";

import { AssetsServiceKey } from "../assets";

const rule = Schema.Struct({
  include: Schema.Array(Schema.String.check(Schema.isMinLength(1)))
    .check(Schema.isMinLength(1))
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(["**/*"]))),
  to: Schema.Literals(["png", "jpg", "webp", "avif"]),
  /** Of jpg, webp, avif, and palette png. Without it webp and avif are lossless, jpg is 90, and palette png uses sharp's default. */
  quality: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  /** Reduces a png to 256 colours. */
  palette: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Dithering level `0..1` for palette png. */
  dither: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
});
type Rule = Schema.Schema.Type<typeof rule>;

const miniGame = Schema.Array(rule).pipe(
  Schema.withDecodingDefaultKey(
    Effect.succeed([{ include: ["**/*.webp", "**/*.avif"], to: "png" as const, palette: false }]),
  ),
);

export const name = "images";

/** Per target, the first rule that includes an image applies. Images that already have the format stay as they are. */
export const Config = Schema.Struct({
  web: Schema.Array(rule).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  wechat: miniGame,
  douyin: miniGame,
  native: Schema.Array(rule).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

const formatOf = (path: string): string =>
  extname(path).slice(1).toLowerCase().replace("jpeg", "jpg");

async function encode(path: string, content: Uint8Array, { to, quality, palette, dither }: Rule) {
  const image = sharp(content).autoOrient();
  const { pages = 1 } = await image.metadata();
  if (pages > 1) throw new Error(`[images] ${path} is animated; ${to} would keep one frame of it`);
  const lossless = quality === undefined;
  switch (to) {
    case "png":
      return image
        .png({
          palette,
          compressionLevel: 9,
          ...(palette && quality !== undefined ? { quality } : {}),
          ...(palette && dither !== undefined ? { dither } : {}),
        })
        .toBuffer();
    case "jpg":
      if (!(await image.stats()).isOpaque) {
        throw new Error(`[images] ${path} has transparent pixels, which jpg cannot store`);
      }
      return image.jpeg({ quality: quality ?? 90, mozjpeg: true }).toBuffer();
    case "webp":
      return image.webp({ lossless, quality: quality ?? 100 }).toBuffer();
    case "avif":
      return image.avif({ lossless, quality: quality ?? 100 }).toBuffer();
  }
}

/** Converts images per target. Games keep loading `"hero.webp"`; the build maps it to the converted file. */
export const imagesPlugin = definePlugin({
  name,
  Config,
  requires: [AssetsServiceKey],
  layer: (config) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        yield* assets.importer(
          "images",
          {
            extensions: ["png", "jpg", "jpeg", "webp", "avif"],
            async convert({ path, content }, { target }) {
              if (target === "dev") return undefined;
              const found = config[target].find(({ include }) => matchesAny(include, path));
              if (!found) return undefined;
              const sameFormat = found.to === formatOf(path);
              if (sameFormat && !(found.to === "png" && found.palette)) return undefined;
              const bytes = await encode(path, await content.bytes(), found);
              // With both extensions: `hero.webp` must not replace the project's own `hero.png`,
              // while in-place PNG-8 quantization (`hero.png` -> `palette: true`) keeps `hero.png`.
              return {
                name: sameFormat ? path : `${path}.${found.to}`,
                content: new Blob([new Uint8Array(bytes)]),
              };
            },
          },
          name,
        );
      }),
    ),
});

export default imagesPlugin;
