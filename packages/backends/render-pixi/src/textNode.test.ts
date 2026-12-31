import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineI18n, i18nPlugin } from "@takten/i18n";
import {
  compileCatalog,
  messageTextsFromEffective,
  resolveEffectiveLocales,
} from "@takten/i18n/compiler";
import { screenCharacters } from "@takten/media/fonts";
import { systemFont, Text, textPlugin, type GlyphFace } from "@takten/text";
import { Effect } from "effect";
import { Texture, type Mesh, type MeshGeometry, type WebGLRenderer } from "pixi.js";

import type { FontPages } from "./fontPages";
import { GlyphAtlas, type AtlasGlyph } from "./glyphAtlas";
import { EVERYWHERE } from "./text";
import { MeshTextNode } from "./textNode";

const PIXEL_RATIO = 2;
const layout = buildTestApp(createApp().use(assetsPlugin).use(textPlugin()))
  .get(Text)
  .layout("甲a乙", { font: 0, size: 13 });

/** A node whose atlas draws every character as a 10 x 12 pixel picture. */
function createNode() {
  const sizes: number[] = [];
  const page = { texture: Texture.WHITE, generation: 0, usedAt: 0 };
  const atlas: Pick<GlyphAtlas, "touch"> & { get: unknown } = {
    touch: () => {},
    get: (_face: GlyphFace, _char: string, pixels: number): AtlasGlyph => {
      sizes.push(pixels);
      const part = { left: 1 / pixels, top: -9 / pixels, width: 10 / pixels, height: 12 / pixels };
      return { page, u0: 0, v0: 0, u1: 1, v1: 1, colored: false, ...part };
    },
  };
  const node = new MeshTextNode(
    atlas as GlyphAtlas,
    {} as FontPages,
    () => undefined,
    () => PIXEL_RATIO,
  );
  const draw = (zoom: number) => node.draw(layout, { color: 0xffffff }, zoom, 0);
  return { node, sizes, draw };
}

test("at any scale characters are drawn at their size on screen, one texel per device pixel", () => {
  for (const zoom of [0.75, 1, 1.1, 1.25, 1.5, 3]) {
    const { node, sizes, draw } = createNode();
    draw(zoom);
    for (const pixels of sizes) {
      expect(Math.abs(pixels - 13 * zoom * PIXEL_RATIO)).toBeLessThanOrEqual(0.125);
    }
    const { positions } = (node.container.children[0] as Mesh<MeshGeometry>).geometry;
    const corners = Array.from(positions, (v) => v * zoom * PIXEL_RATIO);
    expect(corners).toHaveLength(3 * 8);
    for (const v of corners) expect(Math.abs(v - Math.round(v))).toBeLessThan(1e-3);
    expect((corners[2] as number) - (corners[0] as number)).toBeCloseTo(10, 3);
  }
});

test("a moving zoom draws few sizes, and the exact one once it stands still", () => {
  const { sizes, draw } = createNode();
  for (let i = 0; i <= 200; i++) draw(1 + i / 100);
  expect(new Set(sizes).size).toBeLessThan(8);
  for (let i = 0; i < 10; i++) draw(3);
  expect(sizes.at(-1)).toBe(13 * 3 * PIXEL_RATIO);
  const { length } = sizes;
  for (let i = 0; i < 10; i++) draw(3);
  expect(sizes).toHaveLength(length);
});

test("warmed characters need no new paint or upload even after another font loads", async () => {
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
  const node = () =>
    new MeshTextNode(
      atlas,
      {} as FontPages,
      () => undefined,
      () => PIXEL_RATIO,
    );
  const app = buildTestApp(createApp().use(assetsPlugin).use(textPlugin()));
  const text = app.get(Text);
  const style = { font: 0, size: 16 };
  const screen = [
    "开始游戏",
    "设置与帮助",
    "排行榜：第一名到第十名",
    "退出游戏回到主菜单",
    "蛋蛋的羁绊继续冒险",
  ];
  // Pages that go to the GPU. Pixi sends them late if they are only drawn into.
  let sent = 0;
  const renderer = { texture: { initSource: () => sent++ } } as unknown as WebGLRenderer;
  const warm = node();
  const characters = [...new Set(screen.join(""))].join("");
  let frames = 0;
  do {
    atlas.beginFrame();
    warm.draw(text.layout(characters, style), { color: 0xffffff, outlineWidth: 2 }, 1, 0);
    atlas.upload(renderer);
    frames++;
  } while (!warm.ready);
  expect(frames).toBeGreaterThan(1);
  expect(sent).toBe(frames);
  const before = painted;
  const assets = app.get(Assets);
  assets.byPath("font", systemFont("Georgia, serif"));
  await Effect.runPromise(assets.whenLoaded());
  atlas.beginFrame();
  for (const label of screen) {
    node().draw(text.layout(label, style), { color: 0xffffff, outlineWidth: 2 }, 1, 0);
  }
  atlas.upload(renderer);
  expect(painted).toBe(before);
  expect(sent).toBe(frames);
});

test("after warming up the build's characters of a screen, its messages draw nothing new, in every language", async () => {
  const en = {
    "menu.start": "Start",
    "menu.best": "Best: {score}",
    "shop.buy": "Buy {item} for {price} coins?",
    "shop.empty": "Sold out…",
  };
  const zh = {
    "menu.start": "开始游戏",
    "menu.best": "最高分：{score}",
    "shop.buy": "花 {price} 枚金币买下{item}？",
    "shop.empty": "卖完了…",
  };
  const effective = resolveEffectiveLocales({
    source: "en",
    baseSource: en,
    locales: { zh },
  });
  const characters = screenCharacters(
    { menu: ["menu.*"], shop: ["shop.*"] },
    messageTextsFromEffective(effective),
  );
  const Texts = defineI18n({
    source: "en",
    catalog: compileCatalog(effective.effectiveSource),
    locales: { zh: "@locale/zh.json" },
  });
  const compiledZh = JSON.stringify(compileCatalog(effective.effectiveLocales.zh!));
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(textPlugin({ messages: Texts }))
      .use(i18nPlugin(Texts, { files: { fetchText: () => Effect.succeed(compiledZh) } })),
  );
  const text = app.get(Text);
  const i18n = app.get(Texts);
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
  const node = () =>
    new MeshTextNode(
      atlas,
      {} as FontPages,
      () => undefined,
      () => PIXEL_RATIO,
    );
  const style = { font: 0, size: 20 };
  const params = { score: 98765, price: 120, item: "蛋壳盾" };
  for (const screen of ["menu", "shop"] as const) {
    for (const locale of ["en", "zh"] as const) {
      // What PixiText.warmUp draws on a loading screen.
      const warm = node();
      const list = characters[screen]?.[locale] ?? "";
      do {
        atlas.beginFrame();
        warm.draw(text.layout(EVERYWHERE + list + params.item, style), { color: 0xffffff }, 1, 0);
      } while (!warm.ready);
      await i18n.setLocale(locale);
      const before = painted;
      atlas.beginFrame();
      for (const key of Object.keys(zh).filter((k) => k.startsWith(`${screen}.`))) {
        node().draw(text.layout(text.message(key, params), style), { color: 0xffffff }, 1, 0);
      }
      expect(painted).toBe(before);
    }
  }
});
