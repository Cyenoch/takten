import { expect, spyOn, test } from "bun:test";
import { Assets, assetsPlugin, regionPath, type AssetPath } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { PlatformError } from "@takten/platform";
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

const files = (content: Record<string, Uint8Array<ArrayBuffer>>) => ({
  fetchBytes: (path: string) => {
    const bytes = content[path];
    return bytes
      ? Effect.succeed(bytes)
      : Effect.fail(new PlatformError({ detail: `no file "${path}"` }));
  },
  fetchText: () => Effect.fail(new PlatformError({ detail: "no text files here" })),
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
      const { assets, render } = yield* build({
        platform: {
          ...files({ "hero.png": PNG, "atlas.png": PNG }),
          texturePath: (path) =>
            path === "icon.png" ? regionPath("atlas.png", 2, 2, 10, 9) : path,
        },
      });
      const hero = assets.texture("hero.png" as AssetPath<"texture">);
      const icon = assets.texture("icon.png" as AssetPath<"texture">);
      targetTexture(assets, "minimap");
      yield* assets.whenLoaded();
      expect(render.textureSize(hero)).toEqual({ width: 64, height: 32 });
      expect(render.textureSize(icon)).toEqual({ width: 10, height: 9 });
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
