import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

import {
  assertValidOpaqueBounds,
  type AtlasFrameRect,
  computeFrameOpaqueBounds,
  computeOpaqueBounds,
  createOpaqueBoundsClient,
  createOpaqueBoundsManifest,
  type DecodedRgbaImage,
  EMPTY_OPAQUE_BOUNDS_MANIFEST,
  mapOpaqueBoundsToSource,
  type OpaqueBounds,
  parseOpaqueBoundsManifest,
  serializeOpaqueBoundsManifest,
} from "../src/index";
import { createAtlasClient, defineAtlasConfig, packAtlases, trimRgba } from "../src/pluginEntry";

function makeRgba(
  width: number,
  height: number,
  paint: (x: number, y: number) => number,
): DecodedRgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4;
      data[off] = 255;
      data[off + 1] = 255;
      data[off + 2] = 255;
      data[off + 3] = paint(x, y);
    }
  }
  return { width, height, data };
}

describe("computeOpaqueBounds", () => {
  test("returns deterministic zero-area empty bounds for fully transparent images", () => {
    const empty = makeRgba(16, 12, () => 0);
    expect(computeOpaqueBounds(empty)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 16,
      sourceHeight: 12,
      empty: true,
    });

    const singleTransparent = makeRgba(1, 1, () => 0);
    expect(computeOpaqueBounds(singleTransparent)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 1,
      sourceHeight: 1,
      empty: true,
    });
  });

  test("detects 1px corner and edge pixels accurately", () => {
    const corners: readonly (readonly [number, number])[] = [
      [0, 0],
      [7, 0],
      [0, 5],
      [7, 5],
    ];
    for (const [cx, cy] of corners) {
      const img = makeRgba(8, 6, (x, y) => (x === cx && y === cy ? 1 : 0));
      expect(computeOpaqueBounds(img)).toEqual({
        x: cx,
        y: cy,
        width: 1,
        height: 1,
        sourceWidth: 8,
        sourceHeight: 6,
        empty: false,
      });
    }

    const opposite = makeRgba(8, 6, (x, y) =>
      (x === 0 && y === 0) || (x === 7 && y === 5) ? 255 : 0,
    );
    expect(computeOpaqueBounds(opposite)).toEqual({
      x: 0,
      y: 0,
      width: 8,
      height: 6,
      sourceWidth: 8,
      sourceHeight: 6,
      empty: false,
    });
  });

  test("computes centered/offset regions and respects custom alphaThreshold (> threshold)", () => {
    const img = makeRgba(12, 10, (x, y) => {
      if (x >= 2 && x <= 7 && y >= 3 && y <= 6) {
        return x === 4 && y === 5 ? 32 : 16;
      }
      return 0;
    });

    expect(computeOpaqueBounds(img)).toEqual({
      x: 2,
      y: 3,
      width: 6,
      height: 4,
      sourceWidth: 12,
      sourceHeight: 10,
      empty: false,
    });
    expect(computeOpaqueBounds(img, { alphaThreshold: 15 })).toEqual({
      x: 2,
      y: 3,
      width: 6,
      height: 4,
      sourceWidth: 12,
      sourceHeight: 10,
      empty: false,
    });
    expect(computeOpaqueBounds(img, { alphaThreshold: 16 })).toEqual({
      x: 4,
      y: 5,
      width: 1,
      height: 1,
      sourceWidth: 12,
      sourceHeight: 10,
      empty: false,
    });
    expect(computeOpaqueBounds(img, { alphaThreshold: 32 })).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 12,
      sourceHeight: 10,
      empty: true,
    });
    expect(computeOpaqueBounds(img, { alphaThreshold: 255 }).empty).toBe(true);
  });

  test("maps trimmed frames and packed atlas page regions back to untrimmed source coordinates", () => {
    const source = makeRgba(32, 32, (x, y) => {
      if (x >= 7 && x < 17 && y >= 11 && y < 19) {
        return x >= 9 && x < 14 && y >= 13 && y < 17 ? 200 : 12;
      }
      return 0;
    });
    const trimmed = trimRgba(source, 0);
    expect([trimmed.trimX, trimmed.trimY, trimmed.width, trimmed.height]).toEqual([7, 11, 10, 8]);

    // Local bounds inside trimmed buffer vs mapped to original 32x32 source space
    const localZero = computeOpaqueBounds({
      width: trimmed.width,
      height: trimmed.height,
      data: trimmed.data,
    });
    expect(mapOpaqueBoundsToSource(localZero, trimmed)).toEqual(computeOpaqueBounds(source));

    const localHigher = computeOpaqueBounds(
      { width: trimmed.width, height: trimmed.height, data: trimmed.data },
      { alphaThreshold: 50 },
    );
    expect(mapOpaqueBoundsToSource(localHigher, trimmed)).toEqual(
      computeOpaqueBounds(source, { alphaThreshold: 50 }),
    );
    expect(mapOpaqueBoundsToSource(localHigher, trimmed)).toEqual({
      x: 9,
      y: 13,
      width: 5,
      height: 4,
      sourceWidth: 32,
      sourceHeight: 32,
      empty: false,
    });

    // Empty trimmed frame (e.g. alphaThreshold filters out everything remaining after trim)
    const localEmpty = computeOpaqueBounds(
      { width: trimmed.width, height: trimmed.height, data: trimmed.data },
      { alphaThreshold: 220 },
    );
    expect(mapOpaqueBoundsToSource(localEmpty, trimmed)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 32,
      sourceHeight: 32,
      empty: true,
    });

    // Sub-region on a packed page with surrounding extruded pixels does not bleed into bounds
    const page = makeRgba(24, 24, () => 255);
    // Overwrite frame region [4..14) x [6..14) with trimmed pixels
    for (let y = 0; y < trimmed.height; y++) {
      for (let x = 0; x < trimmed.width; x++) {
        const srcOff = (y * trimmed.width + x) * 4;
        const dstOff = ((6 + y) * page.width + (4 + x)) * 4;
        page.data[dstOff + 3] = trimmed.data[srcOff + 3]!;
      }
    }
    const frameRect: AtlasFrameRect = {
      page: "main-0",
      x: 4,
      y: 6,
      width: trimmed.width,
      height: trimmed.height,
      sourceWidth: trimmed.sourceWidth,
      sourceHeight: trimmed.sourceHeight,
      trimX: trimmed.trimX,
      trimY: trimmed.trimY,
      trimmed: true,
    };
    expect(computeFrameOpaqueBounds(page, frameRect, { alphaThreshold: 50 })).toEqual({
      x: 9,
      y: 13,
      width: 5,
      height: 4,
      sourceWidth: 32,
      sourceHeight: 32,
      empty: false,
    });

    // All-transparent 1x1 placeholder cell in a trimmed atlas must still yield empty: true
    const emptyTrim = trimRgba(
      makeRgba(16, 16, () => 0),
      0,
    );
    const emptyPage = makeRgba(8, 8, () => 255);
    emptyPage.data[(2 * 8 + 2) * 4 + 3] = 0;
    const emptyRect: AtlasFrameRect = {
      page: "main-0",
      x: 2,
      y: 2,
      width: emptyTrim.width,
      height: emptyTrim.height,
      sourceWidth: emptyTrim.sourceWidth,
      sourceHeight: emptyTrim.sourceHeight,
      trimX: emptyTrim.trimX,
      trimY: emptyTrim.trimY,
      trimmed: true,
    };
    expect(computeFrameOpaqueBounds(emptyPage, emptyRect)).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 16,
      sourceHeight: 16,
      empty: true,
    });
  });

  const validImg = makeRgba(4, 4, () => 255);
  test.each<[string, () => unknown, RegExp]>([
    [
      "zero width image with context",
      () =>
        computeOpaqueBounds(
          { width: 0, height: 4, data: new Uint8Array(0) },
          { context: "hero/idle" },
        ),
      /hero\/idle/,
    ],
    [
      "negative width image with context",
      () =>
        computeOpaqueBounds(
          { width: -2, height: 4, data: new Uint8Array(0) },
          { context: "bad-w" },
        ),
      /bad-w/,
    ],
    [
      "fractional width image",
      () => computeOpaqueBounds({ width: 2.5, height: 4, data: new Uint8Array(40) }),
      /positive integers/,
    ],
    [
      "NaN width image",
      () => computeOpaqueBounds({ width: Number.NaN, height: 4, data: new Uint8Array(0) }),
      /positive integers/,
    ],
    [
      "short RGBA buffer with context",
      () =>
        computeOpaqueBounds(
          { width: 4, height: 4, data: new Uint8Array(63) },
          { context: "short" },
        ),
      /short.*64.*63|expected 64 bytes, got 63/,
    ],
    [
      "oversized RGBA buffer",
      () => computeOpaqueBounds({ width: 4, height: 4, data: new Uint8Array(68) }),
      /expected 64 bytes, got 68/,
    ],
    ...([-1, 256, 12.5, Number.NaN, Number.POSITIVE_INFINITY] as const).map(
      (badThreshold): [string, () => unknown, RegExp] => [
        `invalid alphaThreshold (${String(badThreshold)})`,
        () => computeOpaqueBounds(validImg, { alphaThreshold: badThreshold, context: "thresh" }),
        /thresh.*alphaThreshold/,
      ],
    ),
    [
      "non-zero empty bounds",
      () =>
        assertValidOpaqueBounds(
          { x: 1, y: 0, width: 0, height: 0, sourceWidth: 8, sourceHeight: 8, empty: true },
          "bad-empty",
        ),
      /bad-empty/,
    ],
    [
      "out-of-bounds opaque rect",
      () =>
        assertValidOpaqueBounds(
          { x: 6, y: 0, width: 4, height: 2, sourceWidth: 8, sourceHeight: 8, empty: false },
          "oob",
        ),
      /oob/,
    ],
    ["invalid manifest JSON", () => parseOpaqueBoundsManifest("{bad json"), /invalid JSON/],
    ["non-object manifest root", () => parseOpaqueBoundsManifest("null"), /must be an object/],
    [
      "null bounds entry in JSON manifest",
      () => parseOpaqueBoundsManifest('{"order":["a"],"entries":{"a":null}}'),
      /\(a\).*non-null object/,
    ],
    [
      "incomplete bounds entry in JSON manifest",
      () => parseOpaqueBoundsManifest('{"order":[],"entries":{"a":{"empty":true}}}'),
      /positive integer/,
    ],
    [
      "mismatched order array in JSON manifest",
      () =>
        parseOpaqueBoundsManifest(
          '{"order":["b"],"entries":{"a":{"x":0,"y":0,"width":0,"height":0,"sourceWidth":4,"sourceHeight":4,"empty":true}}}',
        ),
      /order/,
    ],
  ])("rejects invalid boundary input: %s", (_label, run, pattern) => {
    expect(run).toThrow(pattern);
  });
});

describe("packAtlases opaqueBounds integration (trimmed & untrimmed)", () => {
  let root = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "atlas-ob-test-"));
    const writePng = async (
      rel: string,
      w: number,
      h: number,
      paint: (x: number, y: number) => number,
    ) => {
      const buf = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const off = (y * w + x) * 4;
          buf[off] = 240;
          buf[off + 1] = 180;
          buf[off + 2] = 60;
          buf[off + 3] = paint(x, y);
        }
      }
      const abs = join(root, rel);
      await mkdir(join(abs, ".."), { recursive: true });
      await sharp(Buffer.from(buf), { raw: { width: w, height: h, channels: 4 } })
        .png()
        .toFile(abs);
    };

    await writePng("sprites/padded.png", 32, 32, (x, y) =>
      x >= 7 && x < 17 && y >= 11 && y < 19 ? 255 : 0,
    );
    await writePng("sprites/empty.png", 16, 16, () => 0);
    await writePng("sprites/corner.png", 10, 10, (x, y) => (x === 9 && y === 0 ? 128 : 10));
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("produces identical untrimmed source-space opaqueBounds for trimmed packAtlases and matches packed page inspection", async () => {
    const config = defineAtlasConfig({
      zGroup: {
        images: {
          zeta: "sprites/corner.png",
          alpha: "sprites/padded.png",
        },
        format: "png",
        trim: true,
        extrude: 2,
      },
      aGroup: {
        images: ["sprites/empty.png", "sprites/padded.png"],
        format: "png",
        trim: true,
        extrude: 1,
      },
    });

    const packed = await packAtlases({
      config,
      rootDir: root,
      cacheDir: join(root, ".cache"),
      opaqueBounds: { alphaThreshold: 20 },
    });

    expect(packed.opaqueBounds).toBeDefined();
    const ob = packed.opaqueBounds!;
    // Deterministic lexicographical order across all entries/frames ("aGroup#0", "aGroup#1", "zGroup/alpha", "zGroup/zeta")
    expect(ob.order).toEqual(["aGroup#0", "aGroup#1", "zGroup/alpha", "zGroup/zeta"]);
    expect(ob.entries["aGroup#0"]).toEqual({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 16,
      sourceHeight: 16,
      empty: true,
    });
    expect(ob.entries["aGroup#1"]).toEqual({
      x: 7,
      y: 11,
      width: 10,
      height: 8,
      sourceWidth: 32,
      sourceHeight: 32,
      empty: false,
    });
    expect(ob.entries["zGroup/alpha"]).toEqual(ob.entries["aGroup#1"]);
    expect(ob.entries["zGroup/zeta"]).toEqual({
      x: 9,
      y: 0,
      width: 1,
      height: 1,
      sourceWidth: 10,
      sourceHeight: 10,
      empty: false,
    });

    // Cross-check against packed trimmed page PNG pixels mapped back to source coordinates
    const client = createAtlasClient(packed.manifest);
    const decodedPages = new Map<string, DecodedRgbaImage>();
    for (const page of packed.pages) {
      const raw = await sharp(Buffer.from(page.bytes))
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      decodedPages.set(page.id, {
        width: raw.info.width,
        height: raw.info.height,
        data: new Uint8Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength),
      });
    }
    for (const id of ob.order) {
      const frame = client.frame(id as `${string}/${string}`);
      const pageImg = decodedPages.get(frame.page)!;
      expect(computeFrameOpaqueBounds(pageImg, frame, { alphaThreshold: 20 })).toEqual(
        ob.entries[id]!,
      );
    }

    // Cache hit preserves exact opaqueBounds
    const cached = await packAtlases({
      config,
      rootDir: root,
      cacheDir: join(root, ".cache"),
      opaqueBounds: { alphaThreshold: 20 },
    });
    expect(cached.stats.cacheHits).toBe(2);
    expect(cached.opaqueBounds).toEqual(ob);
  });
});

describe("OpaqueBoundsManifest serialization and indexing client", () => {
  test("sorts keys lexicographically and produces bit-for-bit identical output across runs and input orders", () => {
    const a: OpaqueBounds = {
      x: 1,
      y: 2,
      width: 3,
      height: 4,
      sourceWidth: 8,
      sourceHeight: 8,
      empty: false,
    };
    const b: OpaqueBounds = {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth: 16,
      sourceHeight: 16,
      empty: true,
    };
    const c: OpaqueBounds = {
      x: 4,
      y: 5,
      width: 2,
      height: 2,
      sourceWidth: 10,
      sourceHeight: 10,
      empty: false,
    };

    const m1 = createOpaqueBoundsManifest([
      ["weapons/fork", a],
      ["2", b],
      ["10", c],
      ["a/idle", a],
    ]);
    const m2 = createOpaqueBoundsManifest([
      ["10", c],
      ["a/idle", a],
      ["weapons/fork", a],
      ["2", b],
    ]);

    expect(m1.order).toEqual(["10", "2", "a/idle", "weapons/fork"]);
    const s1 = serializeOpaqueBoundsManifest(m1);
    const s2 = serializeOpaqueBoundsManifest(m2);
    expect(s1).toBe(s2);
    // Even numeric-looking keys ("10" vs "2") appear in strict lexicographical order in serialized JSON
    expect(s1.indexOf('"10":{')).toBeLessThan(s1.indexOf('"2":{'));

    const roundTripped = parseOpaqueBoundsManifest(s1);
    expect(roundTripped.order).toEqual(["10", "2", "a/idle", "weapons/fork"]);
    expect(serializeOpaqueBoundsManifest(roundTripped)).toBe(s1);
  });

  test("client provides O(1) lookup, prototype-key safety, and explicit missing-key errors", () => {
    const protoBounds: OpaqueBounds = {
      x: 0,
      y: 0,
      width: 4,
      height: 4,
      sourceWidth: 4,
      sourceHeight: 4,
      empty: false,
    };
    const manifest = createOpaqueBoundsManifest([
      ["__proto__", protoBounds],
      ["constructor", protoBounds],
      ["hero/idle", protoBounds],
    ]);
    const roundTripped = parseOpaqueBoundsManifest(serializeOpaqueBoundsManifest(manifest));
    const client = createOpaqueBoundsClient(roundTripped);

    expect(client.keys()).toEqual(["__proto__", "constructor", "hero/idle"]);
    expect(client.has("__proto__")).toBe(true);
    expect(client.has("constructor")).toBe(true);
    expect(client.has("hero/idle")).toBe(true);
    expect(client.has("toString")).toBe(false);
    expect(client.has("valueOf")).toBe(false);
    expect(client.find("toString")).toBeUndefined();
    expect(client.find("__proto__")).toEqual(protoBounds);
    expect(client.find("constructor")).toEqual(protoBounds);
    expect(client.get("hero/idle")).toEqual(protoBounds);
    expect(() => client.get("missing/frame", "bossRig")).toThrow(/bossRig.*missing\/frame/);

    const emptyClient = createOpaqueBoundsClient(EMPTY_OPAQUE_BOUNDS_MANIFEST);
    expect(emptyClient.keys()).toEqual([]);
    expect(emptyClient.has("anything")).toBe(false);
  });

  test("rejects duplicate keys in iterable manifest input", () => {
    const valid: OpaqueBounds = {
      x: 0,
      y: 0,
      width: 2,
      height: 2,
      sourceWidth: 4,
      sourceHeight: 4,
      empty: false,
    };
    expect(() =>
      createOpaqueBoundsManifest([
        ["dup/key", valid],
        ["dup/key", valid],
      ]),
    ).toThrow(/duplicate key "dup\/key"/);
  });
});
