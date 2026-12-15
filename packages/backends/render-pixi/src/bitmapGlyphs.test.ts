import { expect, test } from "bun:test";
import type { BitmapFont, BitmapGlyph, DistanceField } from "@takten/text";

import { bitmapInk, decodeDistanceField, outlineReach } from "./bitmapGlyphs";

const CELL = 32;
const RANGE = 8;
const RADIUS = 9;
const glyph: BitmapGlyph = {
  page: 0,
  x: 0,
  y: 0,
  width: CELL,
  height: CELL,
  offsetX: 0,
  offsetY: 0,
  advance: CELL,
};
const font: BitmapFont & { readonly field: DistanceField } = {
  size: 32,
  base: 32,
  lineHeight: 32,
  pages: [1],
  glyphs: new Map([["o", glyph]]),
  kernings: new Map(),
  field: { type: "msdf", range: RANGE },
};

/** A disc in the middle of the cell. Only the median of the channels is its distance field. */
const disc = new Uint8ClampedArray(CELL * CELL * 4);
for (let i = 0; i < CELL * CELL; i++) {
  const x = (i % CELL) + 0.5 - CELL / 2;
  const y = Math.floor(i / CELL) + 0.5 - CELL / 2;
  const value = ((RADIUS - Math.hypot(x, y)) / RANGE + 0.5) * 255;
  disc.set([255, value, 0, 255], i * 4);
}

const areaOf = (pixels: number, outline: number) => {
  const box = bitmapInk(font, glyph, pixels, outline);
  const picture = decodeDistanceField(disc, glyph, font, pixels, outline, box);
  let area = 0;
  for (let i = 3; i < picture.length; i += 4) area += (picture[i] as number) / 255;
  return area;
};

test("a distance field becomes a shape of the right size at any font size, also with an outline", () => {
  for (const [pixels, outline] of [
    [16, 0],
    [32, 0],
    [128, 0],
    [32, 3],
    [128, 12],
  ] as const) {
    const radius = (RADIUS * pixels) / font.size + outline;
    const error = areaOf(pixels, outline) / (Math.PI * radius ** 2) - 1;
    expect(Math.abs(error)).toBeLessThan(0.03);
  }
});

test("an outline wider than the field knows stays inside it instead of filling the cell", () => {
  expect(outlineReach(font, 32, 20)).toBe(3.5);
  expect(areaOf(32, outlineReach(font, 32, 20))).toBeLessThan(CELL * CELL * 0.6);
});

test("mtsdf decodeDistanceField reads RGB median for fill (outline=0) and channel 3 alpha for outlines (outline>0)", () => {
  const mtsdfFont: BitmapFont & { readonly field: DistanceField } = {
    ...font,
    field: { type: "mtsdf", range: RANGE },
  };
  const mtsdfDisc = new Uint8ClampedArray(CELL * CELL * 4);
  for (let i = 0; i < CELL * CELL; i++) {
    const x = (i % CELL) + 0.5 - CELL / 2;
    const y = Math.floor(i / CELL) + 0.5 - CELL / 2;
    // Alpha encodes the full RADIUS=9 SDF; RGB is clamped/degraded to 0 outside radius 5.
    const alphaVal = ((RADIUS - Math.hypot(x, y)) / RANGE + 0.5) * 255;
    const rgbVal = ((5 - Math.hypot(x, y)) / RANGE + 0.5) * 255;
    mtsdfDisc.set([255, rgbVal, 0, alphaVal], i * 4);
  }

  const measure = (outline: number) => {
    const box = bitmapInk(mtsdfFont, glyph, 32, outline);
    const picture = decodeDistanceField(mtsdfDisc, glyph, mtsdfFont, 32, outline, box);
    let area = 0;
    for (let i = 3; i < picture.length; i += 4) area += (picture[i] as number) / 255;
    return area;
  };

  // outline=0 uses RGB median (radius 5)
  expect(Math.abs(measure(0) / (Math.PI * 5 ** 2) - 1)).toBeLessThan(0.03);
  // outline=3 uses alpha channel (radius 9 + 3 = 12)
  expect(Math.abs(measure(3) / (Math.PI * (RADIUS + 3) ** 2) - 1)).toBeLessThan(0.03);
});
