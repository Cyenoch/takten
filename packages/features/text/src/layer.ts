import { Assets, type AssetLoader, type AssetsApi } from "@takten/assets";
import { CurrentApp, type App, type AppBuilder } from "@takten/core";
import { Platform, type PlatformApi } from "@takten/platform";
import { Cache, Context, Duration, Effect, Exit, Layer, Option } from "effect";

import { parseBitmapFont, type BitmapFont } from "./bmfont";
import type { MessageSource, TextApi } from "./contract";
import type { GlyphSource } from "./faces";
import { parseFontPath } from "./fontPath";
import {
  Fonts,
  isBitmapFont,
  loadStyles,
  settings,
  siblingPath,
  SYSTEM,
  type FontPlatform,
  type LoadedFont,
} from "./fonts";
import { canvasGlyphs, fixedGlyphs } from "./glyphSources";

export class Text extends Context.Service<Text, TextApi>()("@takten/text/Text") {}

export type MessageKey = Context.Key<any, MessageSource>;

const makeFontLoader = (
  assets: AssetsApi,
  fonts: Fonts,
  platform: FontPlatform | undefined,
): Effect.Effect<AssetLoader<string, unknown>> =>
  Effect.gen(function* () {
    let nextFamily = 1;
    const fontCache = platform
      ? yield* Cache.makeWith(
          (path: string) =>
            Effect.gen(function* () {
              const font = parseFontPath(path);
              const { file, weight, style, axes, features } = font;
              // Mini games choose the name themselves, so only the returned one is right.
              return yield* platform.loadFont(file, `engine-font-${nextFamily++}`, {
                ...(weight && { weight }),
                ...(style && { style }),
                ...(axes && { variationSettings: settings(axes) }),
                ...(features && { featureSettings: settings(features) }),
              });
            }),
          {
            capacity: Infinity,
            timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
          },
        )
      : undefined;

    return {
      load: (path, needs) =>
        Effect.gen(function* () {
          const font = yield* Effect.try({
            try: () => parseFontPath(path),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          const styles = needs(() => loadStyles(assets, font));
          const { file } = font;
          const fixed = file.startsWith(SYSTEM) || isBitmapFont(file);
          if (fixed && (font.axes ?? font.features)) {
            return yield* Effect.fail(new Error("only font files have axes and features"));
          }
          if (font.filter && !isBitmapFont(file)) {
            return yield* Effect.fail(new Error("only bitmap fonts have a filter"));
          }
          let loaded: LoadedFont;
          if (file.startsWith(SYSTEM)) {
            loaded = { family: file.slice(SYSTEM.length), styles };
          } else if (!platform || !fontCache) {
            return yield* Effect.fail(
              new Error("font files need the `platform` option of textPlugin"),
            );
          } else if (isBitmapFont(file)) {
            const source = yield* platform.fetchText(file);
            const parsed = yield* Effect.try({
              try: () =>
                needs(() =>
                  parseBitmapFont(
                    source,
                    (page) => assets.byPath("texture", siblingPath(file, page)),
                    file,
                  ),
                ),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            });
            const bitmap: BitmapFont = font.filter ? { ...parsed, filter: font.filter } : parsed;
            loaded = { face: { kind: "bitmap", font: bitmap }, styles };
          } else {
            const family = yield* Cache.get(fontCache, path);
            loaded = { family: JSON.stringify(family), styles };
          }
          fonts.install(path, loaded);
          return path;
        }),
      unload: (path) => {
        fonts.uninstall(path);
      },
    };
  });

export interface ProvideTextOptions {
  readonly platform?: Pick<PlatformApi, "createCanvas" | "loadFont" | "fetchText">;
  readonly glyphs?: GlyphSource;
  readonly defaultFont?: string;
}

export function provideText(
  b: AppBuilder<any, any>,
  options: ProvideTextOptions,
  makeService: (app: App, assets: AssetsApi, fonts: Fonts) => TextApi,
): void {
  const hasExplicitPlatform = "platform" in options;
  b.provide(Text, {
    backend: "engine",
    capabilities: { deterministic: false, rollback: false, presentationOnly: true },
    layer: Layer.effect(
      Text,
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        const assets = yield* Assets;
        const ambient = Option.getOrUndefined(yield* Effect.serviceOption(Platform));
        const fontPlatform = hasExplicitPlatform ? options.platform : ambient;
        const glyphs =
          options.glyphs ??
          (options.platform
            ? canvasGlyphs(options.platform)
            : ambient && ambient.name !== "headless"
              ? canvasGlyphs(ambient)
              : fixedGlyphs);
        const fonts = new Fonts(assets, glyphs);
        const loader = yield* makeFontLoader(assets, fonts, fontPlatform);
        const binding = assets.setLoader<string>("font", loader);
        fonts.initDefaultFont(options.defaultFont);
        yield* Effect.addFinalizer(() => Effect.sync(() => binding.release()));
        return makeService(app, assets, fonts);
      }),
    ),
  });
}
