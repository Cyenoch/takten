import type { PlatformApi } from "@takten/platform";

import { isWide } from "./characters";
import { cssFont, type FaceMetrics, type GlyphSource, type OutlineFace } from "./faces";

/**
 * Made-up sizes that are the same everywhere: ideographs are as wide as the font size and everything else half of it.
 * For tests, servers and the command line.
 */
export const fixedGlyphs: GlyphSource = {
  advance: (char) => (isWide(char) ? 1 : 0.5),
  kerning: () => 0,
  metrics: () => ({ ascent: 0.88, descent: 0.12 }),
};

/** Sizes are measured once at this size and scaled, so a layout does not depend on the zoom or the pixel ratio. */
const MEASURE_PIXELS = 100;
const TYPICAL: FaceMetrics = { ascent: 0.9, descent: 0.25 };

interface FaceCache {
  readonly advances: Map<string, number>;
  readonly kernings: Map<string, number>;
  metrics?: FaceMetrics;
}

/** Real sizes from `measureText`. */
export function canvasGlyphs(platform: Pick<PlatformApi, "createCanvas">): GlyphSource {
  const caches = new WeakMap<OutlineFace, FaceCache>();
  let context: CanvasRenderingContext2D | undefined;
  let current: OutlineFace | undefined;

  const cacheOf = (face: OutlineFace): FaceCache => {
    let cache = caches.get(face);
    if (!cache) {
      cache = { advances: new Map(), kernings: new Map() };
      caches.set(face, cache);
    }
    return cache;
  };
  const measure = (text: string, face: OutlineFace): TextMetrics => {
    if (!context) {
      context = platform.createCanvas(1, 1).getContext("2d") ?? undefined;
      if (!context) throw new Error("[text] this platform has no 2D canvas to measure text with");
    }
    if (current !== face) {
      context.font = cssFont(face, MEASURE_PIXELS);
      current = face;
    }
    return context.measureText(text);
  };
  const advance = (char: string, face: OutlineFace): number => {
    const { advances } = cacheOf(face);
    let value = advances.get(char);
    if (value === undefined) {
      value = measure(char, face).width / MEASURE_PIXELS;
      advances.set(char, value);
    }
    return value;
  };

  return {
    advance,
    kerning(left, right, face) {
      // Ideographs are not kerned, and their pairs would fill the cache.
      if (isWide(left) || isWide(right)) return 0;
      const { kernings } = cacheOf(face);
      const pair = `${left}\0${right}`;
      let value = kernings.get(pair);
      if (value === undefined) {
        const together = measure(left + right, face).width / MEASURE_PIXELS;
        value = together - advance(left, face) - advance(right, face);
        kernings.set(pair, value);
      }
      return value;
    },
    metrics(face) {
      const cache = cacheOf(face);
      if (!cache.metrics) {
        const m: Partial<TextMetrics> = measure("国Ag", face);
        // Some mini-game clients only report the width.
        cache.metrics =
          m.fontBoundingBoxAscent === undefined || m.fontBoundingBoxDescent === undefined
            ? TYPICAL
            : {
                ascent: m.fontBoundingBoxAscent / MEASURE_PIXELS,
                descent: m.fontBoundingBoxDescent / MEASURE_PIXELS,
              };
      }
      return cache.metrics;
    },
  };
}
