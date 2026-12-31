import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlatformApi } from "@takten/platform";
import { createHostEffect, type Project, type Target, type ToolHost } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";
import sharp from "sharp";

import {
  AssetsServiceKey,
  BuildServiceKey,
  buildTools,
  type AssetsServiceShape,
  type StagedBuild,
} from "./index";
import { withAssetPaths } from "./runtime/assetPaths";

setDefaultTimeout(60_000);

const temp = await mkdtemp(join(tmpdir(), "engine-atlas-trim-test-"));
const scopes: Scope.Closeable[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
import { Sprite, NineSlice, TilingSprite } from "@takten/sprite";
import { ColorAdjust, Material } from "@takten/render";
import { SpriteNormal } from "@takten/light2d";
export const registry = new ComponentRegistry()
  .register(Sprite, { fields: { texture: { asset: "texture", inSteps: false } } })
  .register(NineSlice, {})
  .register(TilingSprite, {})
  .register(ColorAdjust, { fields: { lut: { asset: "texture", inSteps: false } } })
  .register(Material, { fields: { map: { asset: "texture", inSteps: false } } })
  .register(SpriteNormal, { fields: { texture: { asset: "texture", inSteps: false } } });
`;

const BASE_GAME = `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options: unknown) => Effect.succeed(createApp(options as never));
`;

async function makePng(
  width: number,
  height: number,
  paint: (x: number, y: number) => number,
): Promise<Uint8Array> {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4;
      buf[off] = 220;
      buf[off + 1] = 90;
      buf[off + 2] = 40;
      buf[off + 3] = paint(x, y);
    }
  }
  return new Uint8Array(
    await sharp(Buffer.from(buf), { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer(),
  );
}

interface FixtureHost {
  readonly root: string;
  readonly host: ToolHost;
  readonly project: Project;
  readonly assets: AssetsServiceShape;
  readonly build: {
    readonly stage: <T extends Target>(target: T, dir: string) => Promise<StagedBuild<T>>;
  };
}

async function openProject(
  name: string,
  taktenConfig: Record<string, unknown>,
  assets: Record<string, Uint8Array | string>,
  extraFiles: Record<string, string> = {},
): Promise<FixtureHost> {
  const root = join(temp, name);
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name, ...taktenConfig }));
  await Bun.write(join(root, "src/main.ts"), BASE_GAME);
  await Bun.write(join(root, "src/authoring.ts"), AUTHORING);
  if (!extraFiles["scenes/main.scene"]) {
    await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  }
  for (const [rel, bytes] of Object.entries(assets)) {
    await Bun.write(join(root, "assets", rel), bytes);
  }
  for (const [rel, text] of Object.entries(extraFiles)) {
    await Bun.write(join(root, rel), text);
  }
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const { host, project, assetsService, buildService } = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const opened = yield* created.project.open(root);
      return {
        host: created,
        project: opened,
        assetsService: yield* created.service(AssetsServiceKey),
        buildService: yield* created.service(BuildServiceKey),
      };
    }).pipe(Scope.provide(scope)),
  );
  return {
    root,
    host,
    project,
    assets: assetsService,
    build: {
      stage: (target, dir) => Effect.runPromise(buildService.stage(target, dir)),
    },
  };
}

describe("smart atlas trimming", () => {
  test("trims sprites > 10% transparent border by default, emits compact regions, preserves opaqueBounds, and handles 100% transparent safely", async () => {
    const assets = {
      // 10x10 with 1px left border -> 10% transparent (<= 10%) -> NOT trimmed
      "thin.png": await makePng(10, 10, (x) => (x >= 1 ? 255 : 0)),
      // 64x48 with 16x28 core at (20, 14) -> 85.4% transparent (> 10%) -> trimmed
      "padded.png": await makePng(64, 48, (x, y) =>
        x >= 20 && x < 36 && y >= 14 && y < 42 ? 255 : 0,
      ),
      // 24x20 100% transparent -> safe 1x1 cell
      "empty.png": await makePng(24, 20, () => 0),
      // Excluded via glob pattern
      "ui/skip-me.png": await makePng(32, 32, (x, y) =>
        x >= 8 && x < 24 && y >= 8 && y < 24 ? 255 : 0,
      ),
    };

    const trimmedCtx = await openProject(
      "smart-trim-on",
      {
        plugins: [
          {
            use: "@takten/build/atlas",
            config: {
              opaqueBounds: true,
              trim: { enabled: true, exclude: ["ui/**"] },
            },
          },
        ],
      },
      assets,
    );
    const untrimmedCtx = await openProject(
      "smart-trim-off",
      {
        plugins: [
          {
            use: "@takten/build/atlas",
            config: {
              opaqueBounds: true,
              trim: false,
            },
          },
        ],
      },
      assets,
    );

    const trimmedOut = await trimmedCtx.assets.publish(
      trimmedCtx.project,
      "web",
      join(temp, "smart-trim-on-out"),
      { hashNames: false },
    );
    const untrimmedOut = await untrimmedCtx.assets.publish(
      untrimmedCtx.project,
      "web",
      join(temp, "smart-trim-off-out"),
      { hashNames: false },
    );

    // Compact regions: untrimmed entries omit trimX/trimY/origWidth/origHeight completely
    const thin = trimmedOut.published.regions["thin.png"]!;
    expect(thin.width).toBe(10);
    expect(thin.height).toBe(10);
    expect("trimX" in thin).toBe(false);
    expect("origWidth" in thin).toBe(false);

    const excluded = trimmedOut.published.regions["ui/skip-me.png"]!;
    expect(excluded.width).toBe(32);
    expect(excluded.height).toBe(32);
    expect("trimX" in excluded).toBe(false);

    const padded = trimmedOut.published.regions["padded.png"]!;
    expect(padded).toMatchObject({
      width: 16,
      height: 28,
      trimX: 20,
      trimY: 14,
      origWidth: 64,
      origHeight: 48,
    });

    const empty = trimmedOut.published.regions["empty.png"]!;
    expect(empty).toMatchObject({
      width: 1,
      height: 1,
      trimX: 0,
      trimY: 0,
      origWidth: 24,
      origHeight: 20,
    });

    // Bit-identical opaqueBounds manifest invariant before/after trimming
    expect(trimmedOut.opaqueBounds).toEqual(untrimmedOut.opaqueBounds);

    // Full staged build succeeds cleanly
    const staged = await trimmedCtx.build.stage("web", join(temp, "smart-trim-staged"));
    expect(staged.problems).toEqual([]);
  });

  test("protects UV-dependent textures (NineSlice, TilingSprite, LUT, Material.map, Tilemap, #xywh) and aligns diffuse+normal pairs", async () => {
    const padded = () =>
      makePng(32, 32, (x, y) => (x >= 10 && x < 22 && y >= 10 && y < 22 ? 255 : 0));
    const ctx = await openProject(
      "uv-protect",
      {
        plugins: [{ use: "@takten/build/atlas" }],
      },
      {
        "normal-sprite.png": await padded(),
        "soft.png": await makePng(32, 32, (x, y) =>
          x >= 4 && x < 20 && y >= 8 && y < 25 ? 128 : 0,
        ),
        "soft-n.png": await padded(),
        "nine.png": await padded(),
        "tiling.png": await padded(),
        "lut.png": await makePng(64, 4, (x) => (x < 16 ? 255 : 0)),
        "mat-map.png": await padded(),
        "tiles.png": await padded(),
        "tiles-n.png": await padded(),
        "sheet.png": await padded(),
        "world.tileset.json": JSON.stringify({
          grid: { shape: "square", width: 16, height: 16 },
          sources: { "1": { texture: "tiles.png", normal: "tiles-n.png", columns: 2, rows: 2 } },
        }),
        // Asymmetric diffuse [8..24)x[8..24) + normal [4..20)x[10..26) -> union [4, 8, 20, 18] (save 43.75% > 10%)
        "hero.png": await makePng(32, 32, (x, y) =>
          x >= 8 && x < 24 && y >= 8 && y < 24 ? 255 : 0,
        ),
        "hero-n.png": await makePng(32, 32, (x, y) =>
          x >= 4 && x < 20 && y >= 10 && y < 26 ? 255 : 0,
        ),
        // Paired diffuse + fully opaque normal -> union is 32x32 -> neither trimmed
        "prop.png": await makePng(32, 32, (x, y) =>
          x >= 12 && x < 20 && y >= 12 && y < 20 ? 255 : 0,
        ),
        "prop-n.png": await makePng(32, 32, () => 255),
      },
      {
        "scenes/main.scene": JSON.stringify({
          entities: {
            plain: { Sprite: { texture: "normal-sprite.png" } },
            soft: { Sprite: { texture: "soft.png" }, SpriteNormal: { texture: "soft-n.png" } },
            panel: { Sprite: { texture: "nine.png" }, NineSlice: {} },
            bg: { Sprite: { texture: "tiling.png" }, TilingSprite: {} },
            fx: { ColorAdjust: { lut: "lut.png" } },
            mat: { Sprite: { texture: "normal-sprite.png" }, Material: { map: "mat-map.png" } },
            sub: { Sprite: { texture: "sheet.png#xywh=0,0,16,16" } },
            litHero: { Sprite: { texture: "hero.png" }, SpriteNormal: { texture: "hero-n.png" } },
            litProp: { Sprite: { texture: "prop.png" }, SpriteNormal: { texture: "prop-n.png" } },
          },
        }),
      },
    );

    const staged = await ctx.build.stage("web", join(temp, "uv-protect-staged"));
    expect(staged.problems).toEqual([]);
    const { published } = await ctx.assets.publish(
      ctx.project,
      "web",
      join(temp, "uv-protect-out"),
      { hashNames: false, scenes: staged.scenes },
    );

    expect(published.regions["normal-sprite.png"]?.width).toBe(12);
    expect(published.regions["normal-sprite.png"]?.trimX).toBe(10);

    // Keep the transparent neighbours of the soft edges in the shared sampling rectangle.
    for (const path of ["soft.png", "soft-n.png"]) {
      expect(published.regions[path]).toMatchObject({ trimX: 3, trimY: 7, width: 19, height: 19 });
    }

    for (const uvDependent of [
      "nine.png",
      "tiling.png",
      "lut.png",
      "mat-map.png",
      "tiles.png",
      "tiles-n.png",
      "sheet.png",
    ]) {
      const reg = published.regions[uvDependent]!;
      expect(reg.trimX).toBeUndefined();
      expect(reg.origWidth).toBeUndefined();
    }

    // Paired hero + hero-n share exact union box [4, 8, 20, 18]
    expect(published.regions["hero.png"]).toMatchObject({
      width: 20,
      height: 18,
      trimX: 4,
      trimY: 8,
      origWidth: 32,
      origHeight: 32,
    });
    expect(published.regions["hero-n.png"]).toMatchObject({
      width: 20,
      height: 18,
      trimX: 4,
      trimY: 8,
      origWidth: 32,
      origHeight: 32,
    });

    // Paired prop + opaque prop-n stay untrimmed
    expect(published.regions["prop.png"]?.width).toBe(32);
    expect(published.regions["prop.png"]?.trimX).toBeUndefined();
    expect(published.regions["prop-n.png"]?.width).toBe(32);
    expect(published.regions["prop-n.png"]?.trimX).toBeUndefined();
  });

  test("withAssetPaths rejects invalid trim regions at trust boundary and formats valid trim paths", () => {
    const fakeHost = {
      name: "test",
    } as unknown as PlatformApi;

    expect(() =>
      withAssetPaths(fakeHost, {
        files: { "atlas/main-0.webp": "atlas/main-0.webp" },
        regions: {
          "bad.png": {
            page: "atlas/main-0.webp",
            x: 0,
            y: 0,
            width: 20,
            height: 20,
            trimX: 15,
            trimY: 0,
            origWidth: 32,
            origHeight: 32,
          },
        },
      }),
    ).toThrow(/origWidth|exceed/);

    expect(() =>
      withAssetPaths(fakeHost, {
        files: { "atlas/main-0.webp": "atlas/main-0.webp" },
        regions: {
          "neg.png": {
            page: "atlas/main-0.webp",
            x: 0,
            y: 0,
            width: 10,
            height: 10,
            trimX: -1,
            trimY: 0,
            origWidth: 32,
            origHeight: 32,
          },
        },
      }),
    ).toThrow(/trimX/);

    const located = withAssetPaths(fakeHost, {
      files: { "atlas/main-0.webp": "atlas/main-0.webp" },
      regions: {
        "ok.png": {
          page: "atlas/main-0.webp",
          x: 2,
          y: 4,
          width: 16,
          height: 12,
          trimX: 8,
          trimY: 10,
          origWidth: 32,
          origHeight: 32,
        },
        "plain.png": {
          page: "atlas/main-0.webp",
          x: 20,
          y: 4,
          width: 8,
          height: 8,
        },
      },
    }) as PlatformApi & { texturePath(p: string): string };

    expect(located.texturePath("ok.png")).toBe("atlas/main-0.webp#xywh=2,4,16,12&trim=8,10,32,32");
    expect(located.texturePath("plain.png")).toBe("atlas/main-0.webp#xywh=20,4,8,8");
  });

  test("excludes .fnt bitmap font pages (text, XML, JSON) and unquoted CSV #xywh= bases from trimming", async () => {
    const padded = () => makePng(32, 32, (x, y) => (x < 12 && y < 12 ? 255 : 0));
    const ctx = await openProject(
      "fnt-csv-protect",
      {
        plugins: [{ use: "@takten/build/atlas" }],
      },
      {
        "fonts/text_0.png": await padded(),
        "fonts/xml_0.png": await padded(),
        "fonts/json_0.png": await padded(),
        "fonts/text.fnt":
          'info face="Pixel" size=16 smooth=0\ncommon lineHeight=16 base=12 scaleW=32 scaleH=32 pages=1\npage id=0 file="text_0.png"\nchars count=1\nchar id=65 x=0 y=0 width=8 height=8 xoffset=0 yoffset=0 xadvance=8 page=0 chnl=15\n',
        "fonts/xml.fnt":
          '<font>\n  <info face="Xml" size="16"/>\n  <common lineHeight="16" base="12" scaleW="32" scaleH="32" pages="1"/>\n  <pages>\n    <page id="0" file="xml_0.png"/>\n  </pages>\n  <chars count="1">\n    <char id="65" x="0" y="0" width="8" height="8" xoffset="0" yoffset="0" xadvance="8" page="0" chnl="15"/>\n  </chars>\n</font>\n',
        "fonts/json.fnt": JSON.stringify({
          info: { face: "Json", size: 16 },
          common: { lineHeight: 16, base: 12, scaleW: 32, scaleH: 32, pages: 1 },
          pages: ["json_0.png"],
          chars: [
            {
              id: 65,
              x: 0,
              y: 0,
              width: 8,
              height: 8,
              xoffset: 0,
              yoffset: 0,
              xadvance: 8,
              page: 0,
            },
          ],
        }),
        "sprites/csv-sheet.png": await padded(),
        "tables/enemies.csv": "id,icon\nslime,sprites/csv-sheet.png#xywh=0,0,16,16\n",
      },
    );

    const { published } = await ctx.assets.publish(
      ctx.project,
      "web",
      join(temp, "fnt-csv-protect-out"),
      { hashNames: false },
    );
    for (const path of [
      "fonts/text_0.png",
      "fonts/xml_0.png",
      "fonts/json_0.png",
      "sprites/csv-sheet.png",
    ]) {
      const reg = published.regions[path]!;
      expect(reg.width).toBe(32);
      expect(reg.height).toBe(32);
      expect(reg.trimX).toBeUndefined();
    }
  });

  test("atlas publishing preserves the glyph coordinates of an indented BMFont page", async () => {
    const ctx = await openProject(
      "indented-font",
      { plugins: [{ use: "@takten/build/atlas" }] },
      {
        "fonts/pixel.png": await makePng(32, 32, (x, y) =>
          x >= 8 && x < 16 && y >= 8 && y < 16 ? 255 : 0,
        ),
        "fonts/pixel.fnt": [
          'info face="Pixel" size=16 smooth=0',
          "common lineHeight=16 base=12 scaleW=32 scaleH=32 pages=1",
          '  page id=0 file="pixel.png"',
          "chars count=1",
          "char id=65 x=8 y=8 width=8 height=8 xoffset=0 yoffset=0 xadvance=8 page=0 chnl=15",
        ].join("\n"),
      },
    );

    const { published } = await ctx.assets.publish(
      ctx.project,
      "web",
      join(temp, "indented-font-out"),
      { hashNames: false },
    );
    expect(published.regions["fonts/pixel.png"]).toMatchObject({ width: 32, height: 32 });
  });

  test("avoids IEEE-754 threshold drift at 0.3 and keeps mixed-group allEmpty normal pairs aligned", async () => {
    const ctx = await openProject(
      "threshold-precision",
      {
        plugins: [
          {
            use: "@takten/build/atlas",
            config: {
              trim: { enabled: true, minTransparentRatio: 0.3 },
              groups: {
                diffuse: {
                  include: ["exact30.png", "empty-a.png"],
                  trim: { minTransparentRatio: 0.1 },
                },
                normal: { include: ["empty-b.png"], trim: { minTransparentRatio: 0.8 } },
                strict30: { include: ["exact30-strict.png"], trim: { minTransparentRatio: 0.3 } },
              },
            },
          },
        ],
      },
      {
        // 10x10 with 7x10 opaque -> saved area is exactly 30/100 = 0.3 (NOT > 0.3)
        "exact30-strict.png": await makePng(10, 10, (x) => (x < 7 ? 255 : 0)),
        "exact30.png": await makePng(10, 10, (x) => (x < 7 ? 255 : 0)),
        // 2x2 100%-transparent pair across groups with minTransparentRatio 0.1 and 0.8 -> (4-1)/4 = 0.75 <= 0.8 -> both skip
        "empty-a.png": await makePng(2, 2, () => 0),
        "empty-b.png": await makePng(2, 2, () => 0),
      },
      {
        "scenes/main.scene": JSON.stringify({
          entities: {
            pair: {
              Sprite: { texture: "empty-a.png" },
              SpriteNormal: { texture: "empty-b.png" },
            },
          },
        }),
      },
    );

    const { published } = await ctx.assets.publish(
      ctx.project,
      "web",
      join(temp, "threshold-precision-out"),
      { hashNames: false },
    );
    expect(published.regions["exact30-strict.png"]?.width).toBe(10);
    expect(published.regions["exact30-strict.png"]?.trimX).toBeUndefined();
    expect(published.regions["empty-a.png"]?.width).toBe(2);
    expect(published.regions["empty-a.png"]?.trimX).toBeUndefined();
    expect(published.regions["empty-b.png"]?.width).toBe(2);
    expect(published.regions["empty-b.png"]?.trimX).toBeUndefined();
  });
});
