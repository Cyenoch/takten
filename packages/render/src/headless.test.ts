import { expect, spyOn, test } from "bun:test";
import { Assets, assetsPlugin, regionPath, type AssetPath } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { PlatformError, type Viewport } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { Effect } from "effect";

import { defineShader, headlessRender, Render, shaderHandle, targetTexture } from "./index";

/** The first bytes of a 64 x 32 PNG. */
const PNG = new Uint8Array(33);
PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
new DataView(PNG.buffer).setUint32(16, 64);
new DataView(PNG.buffer).setUint32(20, 32);

const glow = defineShader({
  name: "glow",
  uniforms: {},
  fragment: "vec4 effect(vec2 uv) { return source(uv); }",
  wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }",
});

const build = (options: Parameters<typeof headlessRender>[0]) =>
  Effect.gen(function* () {
    // The renderer comes first: the order of the plugins does not matter.
    const app = yield* buildApp(createApp().use(headlessRender(options)).use(assetsPlugin));
    return { assets: app.get(Assets), render: app.get(Render) };
  });

test("shutdown detaches every feature before running its cleanup, even when a cleanup fails", async () => {
  const disposed: string[] = [];
  const close = runTest(
    Effect.gen(function* () {
      const { render } = yield* build({});
      const overlay = {
        id: "overlay",
        hook: "afterUI" as const,
        isActive: () => true,
        record() {},
        dispose() {
          disposed.push("overlay");
        },
      };
      render.addFeature({
        ...overlay,
        id: "shadow",
        dispose() {
          disposed.push("shadow");
          if (render.removeFeature(overlay.id)) disposed.push("removed twice");
          throw new Error("shadow cleanup failed");
        },
      });
      render.addFeature(overlay);
    }),
  );
  await expect(close).rejects.toThrow("feature cleanup failed");
  expect(disposed).toEqual(["shadow", "overlay"]);
});

const files = (content: Record<string, Uint8Array<ArrayBuffer>>) => ({
  fetchBytes: (path: string) => {
    const bytes = content[path];
    return bytes
      ? Effect.succeed(bytes)
      : Effect.fail(new PlatformError({ detail: `no file "${path}"` }));
  },
  fetchText: () => Effect.fail(new PlatformError({ detail: "no text files here" })),
});

test("a headless host can resize before the first step and suspend presentation at zero size", () => {
  const platform = headlessForTests({ viewport: { width: 400, height: 800, devicePixelRatio: 3 } });
  const app = buildTestApp(createApp().use(headlessRender({ platform })));
  const render = app.get(Render);
  expect(render.size).toEqual({ width: 400, height: 800, pixelRatio: 2 });
  expect(render.requestedPixelRatio).toBe(3);
  expect(render.worldToScreen(0, 0)).toEqual({ x: 200, y: 400 });
  const hash = app.world.stateHash();
  platform.setViewport({ width: 512, height: 1024, devicePixelRatio: 1.5 });
  expect(render.size).toEqual({ width: 512, height: 1024, pixelRatio: 1.5 });
  app.frame(app.stepDt / 2);
  expect(render.worldToScreen(0, 0)).toEqual({ x: 256, y: 512 });
  expect(render.displayedViews[0]?.viewport.width).toBe(512);
  platform.setViewport({ width: 0, height: 0 });
  app.frame(0);
  expect(render.size.width).toBe(0);
  expect(render.displayedViews[0]?.viewport.width).toBe(512);
  platform.setViewport({ width: 1024, height: 512, devicePixelRatio: 3 });
  expect(render.displayedViews[0]?.viewport.width).toBe(512);
  app.frame(0);
  expect(render.displayedViews[0]?.viewport.width).toBe(1024);
  expect(render.size.pixelRatio).toBe(2);
  render.setMaxPixelRatio(3);
  expect(render.size.pixelRatio).toBe(3);
  expect(app.stepIndex).toBe(0);
  expect(app.world.stateHash()).toBe(hash);
});

test("a shared host resizes only live renderers without an explicit size", async () => {
  const platform = {
    ...files({}),
    host: headlessForTests(),
    getViewport() {
      return this.host.getViewport();
    },
    onResize(listener: (view: Viewport) => void) {
      return this.host.onResize(listener);
    },
  };
  const size = { width: 320, height: 160, pixelRatio: 3 };
  await runTest(
    Effect.gen(function* () {
      const fixed = yield* build({ platform, size });
      const live = yield* build({ platform });
      const closed = yield* Effect.scoped(build({ platform }));
      platform.host.setViewport({ width: 640, height: 480, devicePixelRatio: 1.25 });
      expect(live.render.size).toEqual({ width: 640, height: 480, pixelRatio: 1.25 });
      expect(closed.render.size).toEqual({ width: 1280, height: 720, pixelRatio: 1 });
      expect(fixed.render.size).toEqual(size);
    }),
  );
});

test("without files everything counts as loaded, and only regions have a size", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, render } = yield* build({});
      const whole = assets.texture("hero.png" as AssetPath<"texture">);
      const cell = assets.texture(regionPath("sheet.png", 8, 0, 16, 12) as AssetPath<"texture">);
      shaderHandle(assets, glow);
      targetTexture(assets, "minimap");
      yield* assets.whenLoaded();
      expect(render.textureSize(whole)).toBeUndefined();
      expect(render.textureSize(cell)).toEqual({ width: 16, height: 12 });
    }),
  );
});

test("with files, sizes come from the images, also where a build packed them into an atlas", async () => {
  await runTest(
    Effect.gen(function* () {
      const header = new TextEncoder().encode("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 2\n");
      const sky = new Uint8Array([...header, 128, 64, 32, 131, 32, 64, 128, 131]);
      const { assets, render } = yield* build({
        platform: {
          ...files({ "hero.png": PNG, "atlas.png": PNG, "studio.hdr": sky }),
          texturePath: (path) =>
            path === "icon.png" ? regionPath("atlas.png", 2, 2, 10, 9) : path,
        },
      });
      const hero = assets.texture("hero.png" as AssetPath<"texture">);
      expect(render.size).toEqual({ width: 1280, height: 720, pixelRatio: 1 });
      const icon = assets.texture("icon.png" as AssetPath<"texture">);
      const panorama = assets.texture("studio.hdr" as AssetPath<"texture">);
      targetTexture(assets, "minimap");
      yield* assets.whenLoaded();
      expect(render.textureSize(hero)).toEqual({ width: 64, height: 32 });
      expect(render.textureSize(icon)).toEqual({ width: 10, height: 9 });
      expect(render.textureSize(panorama)).toEqual({ width: 2, height: 1 });
    }),
  );
});

test("with files, missing images, damaged images and regions outside the image fail with their path", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await runTest(
      Effect.gen(function* () {
        const { assets } = yield* build({
          platform: files({ "bad.png": PNG.subarray(0, 12), "sheet.png": PNG }),
        });
        for (const path of ["gone.png", "bad.png", regionPath("sheet.png", 60, 0, 8, 8)]) {
          const handle = assets.texture(path as AssetPath<"texture">);
          yield* assets.whenLoaded().pipe(Effect.ignore);
          const status = assets.status(handle);
          expect(status.state === "failed" && status.error.message).toContain(path);
        }
      }),
    );
  } finally {
    log.mockRestore();
  }
});

test("expiring interleaved debug shapes preserves the order and data of the survivors", () => {
  const app = buildTestApp(createApp().use(headlessRender()));
  const { debug } = app.get(Render);
  debug.rect(0, 0, 5, 6);
  debug.circle(1, 2, 3, { seconds: 0.25 });
  debug.line(3, 4, 5, 6);
  debug.text(7, 8, "held", { seconds: 0.5 });
  app.frame(0.2);
  debug.line(9, 10, 11, 12);
  debug.circle(13, 14, 2);
  expect(debug.shapes.map((s) => [s.kind, s.points, s.text, s.radius])).toEqual([
    ["circle", [1, 2], "", 3],
    ["text", [7, 8], "held", 0],
    ["path", [9, 10, 11, 12], "", 0],
    ["circle", [13, 14], "", 2],
  ]);
  app.frame(0.2);
  debug.rect(20, 30, 2, 3);
  expect(debug.shapes.map((s) => s.points)).toEqual([
    [7, 8],
    [20, 30, 22, 30, 22, 33, 20, 33],
  ]);
});

test("debug shapes last one frame or their seconds, and a channel that is off takes none", () => {
  const app = buildTestApp(createApp().use(headlessRender()));
  const { debug } = app.get(Render);
  const hits = debug.channel("hits");
  const points = [0, 0, 5, 5];
  hits.text(1, 2, "3 damage", { seconds: 0.25 });
  debug.path(points, false, { seconds: 0.05 });
  debug.circle(7, 8, 9);
  points.fill(99);
  expect(debug.shapes.map((s) => [s.kind, s.points])).toEqual([
    ["text", [1, 2]],
    ["path", [0, 0, 5, 5]],
    ["circle", [7, 8]],
  ]);
  // Their time also runs while the game is paused.
  app.time.hold(0);
  app.frame(0.1);
  expect(debug.shapes.map((s) => s.text)).toEqual(["3 damage"]);
  // Nothing of the records that were used before is left in new ones.
  debug.line(1, 1, 2, 2);
  expect(debug.shapes[1]).toMatchObject({ kind: "path", points: [1, 1, 2, 2], radius: 0 });
  app.frame(0.1);
  expect(debug.shapes).toHaveLength(1);
  app.frame(0.1);
  expect(debug.shapes).toHaveLength(0);

  hits.enabled = false;
  expect(debug.channel("hits")).toBe(hits);
  hits.line(0, 0, 1, 1);
  hits.rect(0, 0, 1, 1);
  hits.circle(0, 0, 1);
  hits.path(points, true);
  hits.text(0, 0, "x");
  expect(debug.shapes).toHaveLength(0);
});
