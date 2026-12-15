import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

import {
  atlasFolder,
  createAtlasClient,
  cropRgba,
  defineAtlasConfig,
  type InferAtlasSchema,
  packAtlases,
  sharpImageBackend,
} from "../src/pluginEntry";

async function writeRgbaPng(
  filePath: string,
  width: number,
  height: number,
  paint: (x: number, y: number) => readonly [number, number, number, number],
): Promise<void> {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = paint(x, y);
      const off = (y * width + x) * 4;
      buf[off] = r;
      buf[off + 1] = g;
      buf[off + 2] = b;
      buf[off + 3] = a;
    }
  }
  await mkdir(join(filePath, ".."), { recursive: true });
  await sharp(Buffer.from(buf), { raw: { width, height, channels: 4 } })
    .png()
    .toFile(filePath);
}

describe("packAtlases + sharp compositor", () => {
  let root = "";
  let cacheDir = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "atlas-comp-test-"));
    cacheDir = join(root, ".cache");

    await writeRgbaPng(join(root, "sprites/red.png"), 16, 12, () => [220, 40, 30, 255]);
    await writeRgbaPng(join(root, "sprites/padded.png"), 32, 32, (x, y) =>
      x >= 7 && x < 17 && y >= 11 && y < 19 ? [20, 110, 240, 255] : [0, 0, 0, 0],
    );
    await writeRgbaPng(join(root, "sprites/empty.png"), 16, 16, () => [0, 0, 0, 0]);
    await writeRgbaPng(join(root, "sprites/red-copy.png"), 16, 12, () => [220, 40, 30, 255]);
    await writeRgbaPng(join(root, "proto/__proto__.png"), 8, 8, () => [10, 200, 90, 255]);
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("composites exact pixels, extrudes edges + corners, trims alpha margins, and dedupes identical frames", async () => {
    const config = defineAtlasConfig({
      icons: {
        images: {
          red: "sprites/red.png",
          redCopy: "sprites/red-copy.png",
          padded: "sprites/padded.png",
          empty: "sprites/empty.png",
        },
        format: "png",
        trim: true,
        extrude: 2,
        padding: 3,
      },
    });

    const result = await packAtlases({ config, rootDir: root, cacheDir });
    expect(result.pages.length).toBe(1);
    expect(result.stats.cacheMisses).toBe(1);
    expect(result.stats.cacheHits).toBe(0);

    const client = createAtlasClient<InferAtlasSchema<typeof config>>(result.manifest);
    const red = client.frame("icons/red");
    const redCopy = client.frame("icons/redCopy");
    const padded = client.frame("icons/padded");
    const empty = client.frame("icons/empty");

    expect(redCopy.x).toBe(red.x);
    expect(redCopy.y).toBe(red.y);
    expect(red.trimmed).toBe(false);
    expect([padded.trimX, padded.trimY, padded.width, padded.height]).toEqual([7, 11, 10, 8]);
    expect([padded.sourceWidth, padded.sourceHeight]).toEqual([32, 32]);
    expect([empty.width, empty.height, empty.sourceWidth, empty.sourceHeight]).toEqual([
      1, 1, 16, 16,
    ]);

    const page = result.pages[0]!;
    const decoded = await sharp(Buffer.from(page.bytes))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const px = (x: number, y: number) => {
      const off = (y * decoded.info.width + x) * 4;
      return [
        decoded.data[off]!,
        decoded.data[off + 1]!,
        decoded.data[off + 2]!,
        decoded.data[off + 3]!,
      ];
    };
    expect(px(red.x, red.y)).toEqual([220, 40, 30, 255]);
    expect(px(red.x - 2, red.y - 2)).toEqual([220, 40, 30, 255]);
    expect(px(red.x + 17, red.y + 13)).toEqual([220, 40, 30, 255]);
    expect(px(padded.x, padded.y)).toEqual([20, 110, 240, 255]);
    expect(px(padded.x - 1, padded.y - 1)).toEqual([20, 110, 240, 255]);

    // Second run hits cache
    const second = await packAtlases({ config, rootDir: root, cacheDir });
    expect(second.stats.cacheHits).toBe(1);
    expect(second.pages[0]!.bytes).toEqual(page.bytes);

    // Corrupting the cached PNG forces a hash mismatch -> cache miss -> valid re-pack
    const cachedFiles = await readdir(cacheDir);
    const cachedPng = cachedFiles.find((f) => f.startsWith("icons-") && f.endsWith(".png"))!;
    await Bun.write(join(cacheDir, cachedPng), new Uint8Array([0, 1, 2]));
    const recovered = await packAtlases({ config, rootDir: root, cacheDir });
    expect(recovered.stats.cacheMisses).toBe(1);
    expect(recovered.pages[0]!.bytes).toEqual(page.bytes);
  });

  test("supports dedupe: false, PNG-8 palette + overrides, and __proto__/Object.prototype safety", async () => {
    const config = defineAtlasConfig({
      dup: {
        images: { a: "sprites/red.png", b: "sprites/red-copy.png" },
        format: "webp",
      },
      proto: "proto",
    });

    const packed = await packAtlases({
      config,
      rootDir: root,
      cacheDir: null,
      dedupe: false,
      overrides: { format: "png", palette: true },
    });

    const dupPage = packed.pages.find((p) => p.group === "dup")!;
    expect(dupPage.format).toBe("png");
    expect(dupPage.contentType).toBe("image/png");
    expect(dupPage.frameCount).toBe(2);

    const client = createAtlasClient(packed.manifest);
    const a = client.frame("dup/a");
    const b = client.frame("dup/b");
    expect(a.x === b.x && a.y === b.y).toBe(false);

    // __proto__ filename survives JSON round-trip as an own property
    const roundTripped = JSON.parse(JSON.stringify(packed.manifest)) as typeof packed.manifest;
    const rtClient = createAtlasClient(roundTripped);
    expect(rtClient.has("proto/__proto__")).toBe(true);
    expect(rtClient.frame("proto/__proto__").width).toBe(8);
    // Prototype properties like "toString" / "constructor" are never mistakenly resolved
    expect(rtClient.has("dup/toString")).toBe(false);
    expect(() => rtClient.frame("dup/toString")).toThrow(/not found/);
    expect(() => rtClient.frame("constructor/x")).toThrow(/unknown atlas key/);
  });

  test("packs multiple logical keys into one shared group and detects conflicting group options", async () => {
    const sharedConfig = defineAtlasConfig({
      a: { images: ["sprites/red.png"], group: "shared", format: "webp", lossless: true },
      b: {
        images: atlasFolder("sprites", { include: "padded.png" }),
        group: "shared",
        format: "webp",
        lossless: true,
        trim: true,
      },
    });
    const packed = await packAtlases({ config: sharedConfig, rootDir: root, cacheDir });
    expect(packed.pages.length).toBe(1);
    expect(packed.manifest.entries.a!.pageIds).toEqual(["shared-0"]);
    expect(packed.manifest.entries.b!.pageIds).toEqual(["shared-0"]);

    const conflicting = defineAtlasConfig({
      a: { images: ["sprites/red.png"], group: "conflict", format: "webp" },
      b: { images: ["sprites/padded.png"], group: "conflict", format: "png" },
    });
    await expect(packAtlases({ config: conflicting, rootDir: root, cacheDir })).rejects.toThrow(
      /conflicting "format"/,
    );
  });

  test("cropRgba, trimMinSavings, and frameTrim overrides trim selectively while invalidating cache", async () => {
    // 10x10 with 1px transparent border on 1 side (10% savings <= 0.1) vs 4x4 core (84% savings > 0.1)
    await writeRgbaPng(join(root, "sprites/small-border.png"), 10, 10, (x) =>
      x >= 1 ? [255, 0, 0, 255] : [0, 0, 0, 0],
    );
    await writeRgbaPng(join(root, "sprites/large-border.png"), 10, 10, (x, y) =>
      x >= 3 && x < 7 && y >= 3 && y < 7 ? [0, 255, 0, 255] : [0, 0, 0, 0],
    );
    await writeRgbaPng(join(root, "sprites/empty-trim.png"), 12, 8, () => [0, 0, 0, 0]);

    const smallDecoded = await sharpImageBackend.decode(join(root, "sprites/small-border.png"));
    const cropped = cropRgba(smallDecoded, { x: 1, y: 0, width: 9, height: 10 });
    expect(cropped.trimmed).toBe(true);
    expect([cropped.trimX, cropped.trimY, cropped.width, cropped.height]).toEqual([1, 0, 9, 10]);

    const config = defineAtlasConfig({
      main: {
        images: {
          small: "sprites/small-border.png",
          large: "sprites/large-border.png",
          empty: "sprites/empty-trim.png",
        },
        format: "png",
        trim: true,
        trimMinSavings: 0.1,
      },
    });

    const packedA = await packAtlases({
      config,
      rootDir: root,
      cacheDir,
      opaqueBounds: true,
    });
    const clientA = createAtlasClient(packedA.manifest);
    // 10% <= 0.1 -> kept untrimmed; 84% > 0.1 -> trimmed; empty 12x8 -> 1x1 cell
    expect(clientA.frame("main/small")).toMatchObject({
      width: 10,
      height: 10,
      sourceWidth: 10,
      sourceHeight: 10,
      trimX: 0,
      trimY: 0,
      trimmed: false,
    });
    expect(clientA.frame("main/large")).toMatchObject({
      width: 4,
      height: 4,
      sourceWidth: 10,
      sourceHeight: 10,
      trimX: 3,
      trimY: 3,
      trimmed: true,
    });
    expect(clientA.frame("main/empty")).toMatchObject({
      width: 1,
      height: 1,
      sourceWidth: 12,
      sourceHeight: 8,
      trimX: 0,
      trimY: 0,
      trimmed: true,
    });

    // frameTrim override: skip large-border, apply union box [2, 2, 6, 6] to small-border (same cacheDir must invalidate!)
    const packedB = await packAtlases({
      config,
      rootDir: root,
      cacheDir,
      opaqueBounds: true,
      frameTrim: {
        "sprites/large-border.png": "skip",
        "sprites/small-border.png": { x: 2, y: 2, width: 6, height: 6 },
      },
    });
    expect(packedB.stats.cacheMisses).toBe(1);
    const clientB = createAtlasClient(packedB.manifest);
    expect(clientB.frame("main/large")).toMatchObject({
      width: 10,
      height: 10,
      trimmed: false,
    });
    expect(clientB.frame("main/small")).toMatchObject({
      width: 6,
      height: 6,
      sourceWidth: 10,
      sourceHeight: 10,
      trimX: 2,
      trimY: 2,
      trimmed: true,
    });
    // opaqueBounds remain 100% identical across trim settings
    expect(packedB.opaqueBounds).toEqual(packedA.opaqueBounds);
  });

  test("PNG-8 palette quality + dither reduce size, invalidate disk cache, and reject out-of-range dither", async () => {
    // Smooth 128x128 alpha gradient where PNG-8 palette + quality:58 + dither:0 compresses much smaller than lossless PNG.
    await writeRgbaPng(join(root, "sprites/gradient.png"), 128, 128, (x, y) => [
      (x * 2) & 0xff,
      (y * 2) & 0xff,
      ((x + y) * 3) & 0xff,
      200 + ((x + y) % 56),
    ]);

    const config = defineAtlasConfig({
      grad: { images: { g: "sprites/gradient.png" } },
    });

    const lossless = await packAtlases({
      config,
      rootDir: root,
      cacheDir,
      overrides: { format: "png", palette: false },
    });
    const palDefault = await packAtlases({
      config,
      rootDir: root,
      cacheDir,
      overrides: { format: "png", palette: true, quality: 90, dither: 1 },
    });
    const palTight = await packAtlases({
      config,
      rootDir: root,
      cacheDir,
      overrides: { format: "png", palette: true, quality: 58, dither: 0 },
    });
    const palTightHit = await packAtlases({
      config,
      rootDir: root,
      cacheDir,
      overrides: { format: "png", palette: true, quality: 58, dither: 0 },
    });

    expect(palDefault.stats.cacheMisses).toBe(1);
    expect(palTight.stats.cacheMisses).toBe(1);
    expect(palTightHit.stats.cacheHits).toBe(1);
    expect(palTight.pages[0]!.bytes.byteLength).toBeLessThan(lossless.pages[0]!.bytes.byteLength);
    expect(palTight.pages[0]!.bytes.byteLength).toBeLessThan(palDefault.pages[0]!.bytes.byteLength);

    await expect(
      packAtlases({
        config,
        rootDir: root,
        cacheDir: null,
        overrides: { format: "png", palette: true, dither: 1.5 },
      }),
    ).rejects.toThrow(/dither must be a finite number in 0\.\.1/);
  });
});
