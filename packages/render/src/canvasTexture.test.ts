import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Effect } from "effect";

import {
  createCanvasTexture,
  headlessRender,
  isCanvasTextureHandle,
  markCanvasTextureDirty,
  Render,
  resolveCanvasTextureSize,
} from "./index";
import { CanvasTextureRegistry } from "./canvasTexture";

test("CanvasTexture uploads on dirty frames, skips clean frames, respects throttle, and stops after dispose", () => {
  const app = buildTestApp(createApp().use(headlessRender()));
  const render = app.get(Render);
  const canvas = { width: 1432, height: 476 };
  let visible = true;
  let visibleChecks = 0;

  const tex = createCanvasTexture(render, canvas, {
    width: 716,
    height: 238,
    pixelRatio: 3, // clamped to default maxPixelRatio = 2
    minUploadIntervalMs: 100,
    isVisible: () => {
      visibleChecks++;
      return visible;
    },
  });

  expect(tex.width).toBe(716);
  expect(tex.height).toBe(238);
  expect(tex.pixelRatio).toBe(2);
  expect(render.textureSize(tex.handle)).toEqual({ width: 716, height: 238 });
  expect(tex.uploads).toBe(0);
  expect(tex.dirty).toBe(true);

  // First visible frame uploads initial contents.
  app.frame(0.016);
  expect(tex.uploads).toBe(1);
  expect(tex.dirty).toBe(false);

  // Clean frame does not re-upload.
  app.frame(0.2);
  expect(tex.uploads).toBe(1);

  // Marking dirty inside the throttle interval waits until the interval elapses.
  markCanvasTextureDirty(tex);
  expect(tex.dirty).toBe(true);
  app.frame(0.05); // 50ms since previous upload (< 100ms? No, 250ms total since last upload at t=16ms)
  expect(tex.uploads).toBe(2);
  expect(tex.dirty).toBe(false);

  // Immediate second dirty mark is throttled until 100ms has elapsed since last upload.
  markCanvasTextureDirty(tex);
  app.frame(0.04); // +40ms
  expect(tex.uploads).toBe(2);
  expect(tex.dirty).toBe(true);
  app.frame(0.04); // +80ms
  expect(tex.uploads).toBe(2);
  app.frame(0.03); // +110ms >= 100ms -> uploads
  expect(tex.uploads).toBe(3);
  expect(tex.dirty).toBe(false);

  // Hidden entity does not upload even when dirty; uploads once visible again.
  visible = false;
  markCanvasTextureDirty(tex);
  app.frame(0.2);
  expect(tex.uploads).toBe(3);
  expect(tex.dirty).toBe(true);
  visible = true;
  app.frame(0.016);
  expect(tex.uploads).toBe(4);
  expect(tex.dirty).toBe(false);

  // Timed dirty window uploads at requested interval while active and stops once expired.
  tex.markDirtyWindow(100, 33);
  app.frame(0.034);
  app.frame(0.034);
  app.frame(0.034);
  const afterWindow = tex.uploads;
  expect(afterWindow).toBeGreaterThanOrEqual(6);
  app.frame(0.2);
  app.frame(0.2);
  expect(tex.uploads).toBe(afterWindow);

  // Dispose stops all future uploads and drops visibility callback.
  const checksBeforeDispose = visibleChecks;
  tex.dispose();
  expect(tex.disposed).toBe(true);
  expect(render.textureSize(tex.handle)).toBeUndefined();
  markCanvasTextureDirty(tex);
  tex.markDirtyWindow(500, 16);
  app.frame(0.2);
  expect(tex.uploads).toBe(afterWindow);
  expect(visibleChecks).toBe(checksBeforeDispose);
  // Idempotent dispose.
  expect(() => tex.dispose()).not.toThrow();
});

test("CanvasTexture does not block Assets.whenLoaded and never leaks metadata or falls back to Assets after dispose", async () => {
  await runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(createApp().use(headlessRender()).use(assetsPlugin));
      const render = app.get(Render);
      const assets = app.get(Assets);

      for (let i = 0; i < 100; i++) {
        const tex = createCanvasTexture(
          render,
          { width: 128, height: 64 },
          { label: `poster-${i}` },
        );
        expect(render.textureSize(tex.handle)).toEqual({ width: 128, height: 64 });
        yield* assets.whenLoaded();
        tex.dispose();
        expect(render.textureSize(tex.handle)).toBeUndefined();
        // Disposed handle must not exist as a loadable or placeholder entry in Assets.
        expect(() => assets.status(tex.handle)).toThrow();
      }
      expect(
        (render as unknown as { canvasTextures: CanvasTextureRegistry }).canvasTextures.count,
      ).toBe(0);
    }),
  );
});

test("CanvasTexture preserves pending dirty across expired hidden windows and retries after upload errors", () => {
  let elapsedUploads = 0;
  let shouldThrow = false;
  let visible = true;

  const registry = new CanvasTextureRegistry({
    onUpload() {
      if (shouldThrow) throw new Error("transient GPU upload error");
      elapsedUploads++;
      return true;
    },
  });

  const tex = registry.create(
    { width: 256, height: 128 },
    {
      minUploadIntervalMs: 50,
      isVisible: () => visible,
    },
  );

  // Initial visible frame uploads once.
  expect(registry.syncFrame(16, false)).toBe(1);
  expect(tex.uploads).toBe(1);
  expect(tex.dirty).toBe(false);

  // Start a timed window, upload once at +40ms, then hide BEFORE window expires and advance past window end.
  tex.markDirtyWindow(100, 33);
  expect(registry.syncFrame(40, false)).toBe(1);
  expect(tex.uploads).toBe(2);

  visible = false;
  // Advance 200ms while hidden so the 100ms dirty window expires completely while hidden.
  expect(registry.syncFrame(200, false)).toBe(0);
  expect(tex.uploads).toBe(2);
  expect(tex.dirty).toBe(true);

  // First frame back to visible MUST upload the pending changes accumulated before window expiry.
  visible = true;
  expect(registry.syncFrame(16, false)).toBe(1);
  expect(tex.uploads).toBe(3);
  expect(tex.dirty).toBe(false);
  expect(registry.syncFrame(100, false)).toBe(0);

  // Upload error must NOT clear pending dirty or increment uploads; next healthy frame must retry and succeed.
  tex.markDirty();
  shouldThrow = true;
  expect(() => registry.syncFrame(100, false)).toThrow("transient GPU upload error");
  expect(tex.dirty).toBe(true);
  expect(tex.uploads).toBe(3);
  expect(elapsedUploads).toBe(3);

  shouldThrow = false;
  expect(registry.syncFrame(16, false)).toBe(1);
  expect(tex.dirty).toBe(false);
  expect(tex.uploads).toBe(4);
  expect(elapsedUploads).toBe(4);
});

test("live CanvasTexture handles occupy bit-disjoint u32 space from static atlas regions (including image464221.png#xywh=0,0,16,16 vs seq 218)", async () => {
  await runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(createApp().use(headlessRender()).use(assetsPlugin));
      const render = app.get(Render);
      const assets = app.get(Assets);

      const sliceBefore = assets.texture("image523.png#xywh=0,0,16,16");
      yield* assets.whenLoaded([sliceBefore]);
      expect(isCanvasTextureHandle(sliceBefore)).toBe(false);
      expect(render.textureSize(sliceBefore)).toEqual({ width: 16, height: 16 });

      // Create 220 live canvases so sequence 218 (64x32) is live BEFORE loading image464221.png#xywh=0,0,16,16.
      const canvases = Array.from({ length: 220 }, (_, i) =>
        createCanvasTexture(
          render,
          i === 218 ? { width: 64, height: 32 } : { width: 48, height: 24 },
        ),
      );
      const live218 = canvases[218]!;
      const old218Handle = live218.handle;
      expect(isCanvasTextureHandle(old218Handle)).toBe(true);
      expect(old218Handle).toBe((0x8000_0000 | 218) >>> 0);

      const slice464221 = assets.texture("image464221.png#xywh=0,0,16,16");
      yield* assets.whenLoaded([slice464221]);
      expect(isCanvasTextureHandle(slice464221)).toBe(false);
      expect(slice464221).not.toBe(old218Handle);

      // Both resolve independently while coexisting.
      expect(render.textureSize(old218Handle)).toEqual({ width: 64, height: 32 });
      expect(render.textureSize(slice464221)).toEqual({ width: 16, height: 16 });
      expect(render.textureSize(sliceBefore)).toEqual({ width: 16, height: 16 });

      // Disposing live218 strictly returns undefined for old218Handle and never resolves to any static image.
      live218.dispose();
      expect(render.textureSize(old218Handle)).toBeUndefined();
      expect(render.textureSize(slice464221)).toEqual({ width: 16, height: 16 });

      for (const tex of canvases) tex.dispose();
      expect(render.textureSize(slice464221)).toEqual({ width: 16, height: 16 });
      expect(render.textureSize(sliceBefore)).toEqual({ width: 16, height: 16 });
    }),
  );
});

test("resolveCanvasTextureSize and CanvasTexture share identical quantized dimensions for fractional backing/DPR (151x151 @3 capped to @2)", () => {
  const app = buildTestApp(createApp().use(headlessRender()));
  const render = app.get(Render);
  const backing = { width: 151, height: 151 };
  const tex = createCanvasTexture(render, backing, { pixelRatio: 3, maxPixelRatio: 2 });
  const expected = resolveCanvasTextureSize(151 / 3, 151 / 3, 2);

  expect(expected).toEqual({
    pixelWidth: 101,
    pixelHeight: 101,
    logicalWidth: 50.5,
    logicalHeight: 50.5,
    dpr: 2,
  });
  expect(tex.width).toBe(50.5);
  expect(tex.height).toBe(50.5);
  expect(tex.pixelRatio).toBe(2);
  expect(render.textureSize(tex.handle)).toEqual({ width: 50.5, height: 50.5 });

  tex.dispose();
});
