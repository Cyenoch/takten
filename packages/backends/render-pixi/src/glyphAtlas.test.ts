import { describe, expect, test } from "bun:test";
import type { OutlineFace } from "@takten/text";
import type { GlTexture, TextureSource } from "pixi.js";

import { GlyphAtlas, pageUploader, type AtlasGlyph, type AtlasPage } from "./glyphAtlas";

const face: OutlineFace = { kind: "outline", family: "x", bold: false, italic: false };
const PAGE_BYTES = 512 * 512 * 4;

/** Every character is a 100 pixel square, so a page holds 16. */
function createAtlas() {
  let canvases = 0;
  const context = {
    measureText: () => ({
      width: 100,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: 100,
      actualBoundingBoxAscent: 100,
      actualBoundingBoxDescent: 0,
    }),
    fillText() {},
    strokeText() {},
    clearRect() {},
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4),
    }),
  };
  const platform = {
    createCanvas: (width: number, height: number) => {
      canvases++;
      return { width, height, getContext: () => context } as unknown as HTMLCanvasElement;
    },
  };
  const atlas = new GlyphAtlas(platform, () => undefined);
  const get = (code: number) => atlas.get(face, String.fromCharCode(0x4e00 + code), 100, 0);
  const draw = (code: number): AtlasGlyph => {
    const glyph = get(code);
    if (!glyph) throw new Error(`character ${code} was not drawn`);
    return glyph;
  };
  return { atlas, get, draw, pages: () => canvases };
}

/** Bytes sent to the GPU for one page, through the uploader Pixi calls. */
function uploads() {
  let bytes = 0;
  const gl = {
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    getParameter: () => true,
    pixelStorei() {},
    texImage2D: () => (bytes += PAGE_BYTES),
    texSubImage2D: (...args: number[]) => (bytes += (args[4] as number) * (args[5] as number) * 4),
  } as unknown as WebGL2RenderingContext;
  const texture = { width: 0, height: 0, target: 1, format: 2, type: 3 } as unknown as GlTexture;
  return (page: AtlasPage): number => {
    bytes = 0;
    pageUploader.upload(page.texture.source as TextureSource, texture, gl, 2);
    return bytes;
  };
}

describe("GlyphAtlas", () => {
  test("a page on screen keeps its characters while thousands of others pass by in bounded memory", () => {
    const { atlas, draw, pages } = createAtlas();
    const label = draw(0);
    for (let i = 1; i < 3000; i++) {
      atlas.beginFrame();
      atlas.touch(label.page);
      draw(i);
    }
    expect(label.page.generation).toBe(0);
    expect(draw(0)).toBe(label);
    expect(pages()).toBeLessThanOrEqual(12);
  });

  test("text that was off screen can tell that its page was cleared", () => {
    const { atlas, draw } = createAtlas();
    const label = draw(0);
    for (let i = 1; i < 3000; i++) {
      atlas.beginFrame();
      draw(i);
    }
    expect(label.page.generation).toBeGreaterThan(0);
    expect(draw(0)).not.toBe(label);
  });

  test("more text on screen than the budget holds adds pages and clears none", () => {
    const { atlas, get } = createAtlas();
    const used = new Set<AtlasPage>();
    for (let drawn = 0; drawn < 400;) {
      atlas.beginFrame();
      for (const page of used) atlas.touch(page);
      for (let glyph = get(drawn); glyph; glyph = get(drawn)) {
        used.add(glyph.page);
        if (++drawn === 400) break;
      }
    }
    expect(used.size).toBe(25);
    expect([...used].every((page) => page.generation === 0)).toBe(true);
  });

  test("a burst of new characters is spread over frames", () => {
    const { atlas, get } = createAtlas();
    const ready = () => Array.from({ length: 300 }, (_, i) => get(i)).filter(Boolean).length;
    expect(ready()).toBe(24);
    let frames = 1;
    while (ready() < 300) {
      atlas.beginFrame();
      frames++;
    }
    expect(frames).toBeLessThanOrEqual(13);
  });

  test("pinned characters keep their page while thousands of others pass by", () => {
    const { atlas, draw } = createAtlas();
    const pinned = atlas.pin(
      new Map([
        ["1", face],
        ["2", face],
      ]),
      100,
      [0, 2],
    );
    const pages = new Set(
      [...(pinned?.values() ?? [])].flatMap((glyphs) => [...glyphs.values()].map((g) => g.page)),
    );
    expect(pages.size).toBe(1);
    for (let i = 0; i < 3000; i++) {
      atlas.beginFrame();
      draw(i);
    }
    expect([...pages][0]?.generation).toBe(0);
  });

  test("one new character per frame uploads a small part of its page", () => {
    const { atlas, draw } = createAtlas();
    const upload = uploads();
    const first = draw(0);
    expect(upload(first.page)).toBe(PAGE_BYTES);
    for (let i = 1; i < 16; i++) {
      atlas.beginFrame();
      const glyph = draw(i);
      expect(glyph.page).toBe(first.page);
      expect(upload(glyph.page)).toBeLessThanOrEqual(PAGE_BYTES * 0.05);
    }
    atlas.beginFrame();
    expect(upload(first.page)).toBe(0);
  });
});
