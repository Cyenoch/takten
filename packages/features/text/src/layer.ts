import { Assets, type AssetLoader, type AssetsApi } from "@takten/assets";
import { CurrentApp, type App, type AppBuilder } from "@takten/core";
import { Platform, type PlatformApi } from "@takten/platform";
import { Cache, Context, Duration, Effect, Exit, Layer, Option } from "effect";

import { parseBitmapFont, type BitmapFont } from "./bmfont";
import type { MessageSource, TextApi } from "./contract";
import type { GlyphSource, OutlineFace } from "./faces";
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

interface NativeMeasureHost {
  measureText(
    family: string,
    weight: number,
    italic: boolean,
    sizePx: number,
    text: string,
  ): { readonly advance: number; readonly ascent: number; readonly descent: number } | undefined;
}

const NATIVE_HOST_SERVICE = Context.Service<NativeMeasureHost>("@takten/platform/NativeHost");

function nativeGlyphs(host: NativeMeasureHost): GlyphSource {
  const MEASURE_PX = 100;
  const caches = new WeakMap<
    OutlineFace,
    {
      readonly advances: Map<string, number>;
      readonly kernings: Map<string, number>;
      metrics?: { readonly ascent: number; readonly descent: number };
    }
  >();
  const cacheOf = (face: OutlineFace) => {
    let c = caches.get(face);
    if (!c) {
      c = { advances: new Map(), kernings: new Map() };
      caches.set(face, c);
    }
    return c;
  };
  const weightOf = (face: OutlineFace): number => (face.bold ? 700 : 400);
  const italicOf = (face: OutlineFace): boolean => face.italic;
  const advance = (char: string, face: OutlineFace): number => {
    const cache = cacheOf(face);
    let value = cache.advances.get(char);
    if (value === undefined) {
      const m = host.measureText(face.family, weightOf(face), italicOf(face), MEASURE_PX, char);
      value = m ? m.advance / MEASURE_PX : fixedGlyphs.advance(char, face);
      cache.advances.set(char, value);
    }
    return value;
  };
  return {
    advance,
    kerning(left, right, face) {
      const cache = cacheOf(face);
      const pair = `${left}\0${right}`;
      let value = cache.kernings.get(pair);
      if (value === undefined) {
        const m = host.measureText(
          face.family,
          weightOf(face),
          italicOf(face),
          MEASURE_PX,
          left + right,
        );
        value = m ? m.advance / MEASURE_PX - advance(left, face) - advance(right, face) : 0;
        cache.kernings.set(pair, value);
      }
      return value;
    },
    metrics(face) {
      const cache = cacheOf(face);
      if (!cache.metrics) {
        const m = host.measureText(face.family, weightOf(face), italicOf(face), MEASURE_PX, "国Ag");
        cache.metrics = m
          ? { ascent: m.ascent / MEASURE_PX, descent: m.descent / MEASURE_PX }
          : { ascent: 0.88, descent: 0.12 };
      }
      return cache.metrics;
    },
  };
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
        const nativeHost = Option.getOrUndefined(yield* Effect.serviceOption(NATIVE_HOST_SERVICE));
        const fontPlatform = hasExplicitPlatform ? options.platform : ambient;
        const platformName =
          (options.platform as { readonly name?: string } | undefined)?.name ?? ambient?.name;
        const canMeasureCanvas = platformName !== "headless" && platformName !== "native";
        const glyphs =
          options.glyphs ??
          (platformName === "native" && nativeHost
            ? nativeGlyphs(nativeHost)
            : options.platform
              ? canMeasureCanvas
                ? canvasGlyphs(options.platform)
                : fixedGlyphs
              : ambient && canMeasureCanvas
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
