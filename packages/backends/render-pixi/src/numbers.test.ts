import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Text, textPlugin, type OutlineFace, type TextApi } from "@takten/text";
import { Effect } from "effect";
import type { Mesh, MeshGeometry } from "pixi.js";

import type { PageImage } from "./bitmapGlyphs";
import { GlyphAtlas } from "./glyphAtlas";
import { createNumberFont } from "./numbers";

const face: OutlineFace = { kind: "outline", family: "x", bold: false, italic: false };

test("200 damage numbers change every frame without layout, without new glyphs, and from one page", () => {
  let painted = 0;
  const context = {
    measureText: () => ({ width: 20 }),
    fillText: () => painted++,
    strokeText() {},
    clearRect() {},
  };
  const platform = {
    createCanvas: (width: number, height: number) =>
      ({ width, height, getContext: () => context }) as unknown as HTMLCanvasElement,
  };
  const atlas = new GlyphAtlas(platform, () => undefined);
  const real = buildTestApp(createApp().use(assetsPlugin).use(textPlugin())).get(Text);
  let layouts = 0;
  const text: TextApi = {
    ...real,
    layout: (...args) => {
      layouts++;
      return real.layout(...args);
    },
  };
  const font = createNumberFont(
    atlas,
    text,
    { font: 0, size: 18 },
    { outlineWidth: 2 },
    "0123456789-",
    2,
  );
  if (!font) throw new Error("a scalable font has no page to wait for");
  const labels = Array.from({ length: 200 }, () => font.label());
  const before = { layouts, painted };
  for (let frame = 0; frame < 60; frame++) {
    atlas.beginFrame();
    labels.forEach((label, i) => label.set(String(-(frame * 997 + i * 31))));
    // Other text passing through.
    for (let i = 0; i < 24; i++)
      atlas.get(face, String.fromCharCode(0x4e00 + frame * 24 + i), 40, 0);
  }
  expect(layouts).toBe(before.layouts);
  expect(painted - before.painted).toBe(60 * 24);
  const textures = new Set(
    labels.flatMap((l) =>
      l.container.children.map((m) => (m as Mesh<MeshGeometry>).texture.source),
    ),
  );
  expect(textures.size).toBe(1);
  const [label] = labels;
  label?.set("-12");
  expect(label?.width).toBeGreaterThan(0);
  expect(() => label?.set("12a")).toThrow('no "a"');
});

test("number fonts made again and again do not keep pages once disposed", () => {
  let canvases = 0;
  const context = {
    measureText: () => ({ width: 20 }),
    fillText() {},
    strokeText() {},
    clearRect() {},
  };
  const platform = {
    createCanvas: (width: number, height: number) => {
      canvases++;
      return { width, height, getContext: () => context } as unknown as HTMLCanvasElement;
    },
  };
  const atlas = new GlyphAtlas(platform, () => undefined);
  const text = buildTestApp(createApp().use(assetsPlugin).use(textPlugin())).get(Text);
  for (let i = 0; i < 100; i++) {
    atlas.beginFrame();
    atlas.beginFrame();
    createNumberFont(atlas, text, { font: 0, size: 18 }, {}, "0123456789", 2)?.dispose();
    // Text that needs a page of its own takes the old ones.
    atlas.get(face, String.fromCharCode(0x4e00 + i), 200, 0);
  }
  expect(canvases).toBeLessThanOrEqual(14);
});

const DIGITS = `info face="d" size=10
common lineHeight=10 base=8 scaleW=32 scaleH=16 pages=1
page id=0 file="digits.png"
${[..."0123456789"].map((c, i) => `char id=${c.charCodeAt(0)} x=${i * 3} y=0 width=3 height=8 xoffset=0 yoffset=0 xadvance=4 page=0`).join("\n")}`;

test("a bitmap font gives numbers once its page is there, takes no atlas page before, and borrows what it lacks", async () => {
  let canvases = 0;
  const context = {
    measureText: () => ({ width: 20 }),
    fillText() {},
    strokeText() {},
    clearRect() {},
    fillRect() {},
    drawImage() {},
  };
  const platform = {
    createCanvas: (width: number, height: number) => {
      canvases++;
      return { width, height, getContext: () => context } as unknown as HTMLCanvasElement;
    },
    loadFont: () => Effect.succeed(""),
    fetchText: () => Effect.succeed(DIGITS),
  };
  const app = buildTestApp(createApp().use(assetsPlugin).use(textPlugin({ platform })));
  app.get(Assets).setLoader("texture", { load: (path) => Effect.succeed(path), unload() {} });
  const text = app.get(Text);
  const font = app.get(Assets).byPath("font", "digits.fnt");
  await runTest(app.get(Assets).whenLoaded());

  let page: PageImage | undefined;
  const atlas = new GlyphAtlas(platform, () => page);
  const numbers = () => createNumberFont(atlas, text, { font, size: 20 }, {}, "0123456789×", 1);
  // The text plugin measures "×" on a canvas of its own.
  text.layout("×", { font, size: 20 });
  const before = canvases;
  for (let frame = 0; frame < 20; frame++) expect(numbers()).toBeUndefined();
  expect(canvases).toBe(before);

  page = { image: {} as CanvasImageSource, x: 0, y: 0 };
  const label = numbers()?.label();
  label?.set("12");
  expect(label?.width).toBe(16);
  expect(() => label?.set("×2")).not.toThrow();
});
