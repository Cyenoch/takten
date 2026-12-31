import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { light2dPlugin, PointLight2D, SpriteNormal } from "@takten/light2d";
import { Render, RenderTarget2D, SortGroup, targetTexture } from "@takten/render";
import { Parallax, Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { createMockDiagnosticWebGPU } from "./diagnosticHarness";
import { loadWebGPU } from "./programs";
import { makePixiRenderPlugin, withHeadlessDomAdapter } from "./renderTestHarness";

async function withSprites(check: (app: App, texture: number, targets: number[]) => void) {
  await loadWebGPU();
  await withHeadlessDomAdapter(async () => {
    const gpu = createMockDiagnosticWebGPU({ viewport: { width: 1600, height: 900 } });
    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp({ maxEntities: 1024, presentationEntities: 8 })
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(spritePlugin)
            .use(cameraPlugin)
            .use(light2dPlugin)
            .use(
              makePixiRenderPlugin({
                platform: gpu.platform,
                withFrame: true,
                open: async () => gpu.opened,
              }),
            ),
        );
        const { world } = app;
        const assets = app.get(Assets);
        const texture = targetTexture(assets, "source");
        const writer = world.spawn();
        addTransform(world, writer);
        world.add(writer, Camera2D, { layerMask: 0, order: -1 });
        world.add(writer, RenderTarget2D, { texture, width: 4, height: 4, everyFrames: 0 });
        const targets = [0, 1, 2].map((i) => targetTexture(assets, "held" + i));
        yield* assets.whenLoaded();
        check(app, texture, targets);
      }),
    );
  });
}

function capture(app: App) {
  const render = app.get(Render);
  app.world.flush();
  app.step();
  render.requestFrameDiagnostic();
  app.frame(0);
  return render.consumeFrameDiagnostic()!;
}

test("each camera submits its own sprites and only refreshed targets keep a region in the draw list", () =>
  withSprites((app, texture, targets) => {
    const { world } = app;
    const cameras = [];
    for (let region = 0; region < 4; region++) {
      const camera = world.spawn();
      cameras.push(camera);
      addTransform(world, camera, { x: region * 5000 });
      world.add(camera, Camera2D, { viewportX: region / 4, viewportWidth: 0.25 });
    }
    for (let i = 0; i < 1000; i++) {
      const sprite = world.spawn();
      addTransform(world, sprite, { x: (i % 4) * 5000 + (i % 25) * 4 });
      world.add(sprite, Sprite, { texture });
    }

    capture(app);
    const split = capture(app);
    const screens = split.resources!.views.filter((v) => v.view.destination === undefined);
    expect(screens.map((v) => v.triangles)).toEqual([500, 500, 500, 500]);
    expect(screens.map((v) => v.draws)).toEqual([1, 1, 1, 1]);
    for (const [i, texture] of targets.entries()) {
      world.add(cameras[i + 1]!, RenderTarget2D, {
        texture,
        width: 400,
        height: 900,
        everyFrames: 0,
      });
    }
    const refreshed = capture(app);
    expect(refreshed.resources!.views.filter((v) => v.passes > 0).map((v) => v.triangles)).toEqual([
      500, 500, 500, 500,
    ]);
    const held = capture(app);
    expect(held.resources!.views.filter((v) => v.passes > 0).map((v) => v.triangles)).toEqual([
      500,
    ]);
    expect(held.stats.drawn).toBe(250);
    expect(held.stats.culled).toBe(750);
  }));

test("only visible normal maps select full-size light buffers and contribute to the normal pass", () =>
  withSprites((app, texture, targets) => {
    const { world } = app;
    const render = app.get(Render);
    render.setQuality("high");
    render.resize(1920, 1080, 1);
    const cameras = [];
    for (const region of [0, 1]) {
      const camera = world.spawn();
      cameras.push(camera);
      addTransform(world, camera, { x: region * 5000 });
      world.add(camera, Camera2D, { viewportX: region / 2, viewportWidth: 0.5, layerMask: 1 });
      const actor = world.spawn();
      addTransform(world, actor, { x: region * 5000 });
      world.add(actor, Sprite, { texture });
      if (region) world.add(actor, SpriteNormal, { texture });
      const lamp = world.spawn();
      addTransform(world, lamp, { x: region * 5000 });
      world.add(lamp, PointLight2D, { range: 100, layerMask: 1 });
    }
    // Both surfaces fall inside the conservative draw margin, outside the actual viewport.
    for (const zIndex of [1, 2]) {
      const outside = world.spawn();
      addTransform(world, outside, { x: 5485 });
      world.add(outside, Sprite, { texture, zIndex });
      if (zIndex === 2) world.add(outside, SpriteNormal, { texture });
    }
    const split = capture(app);
    const passes = split.passes.filter((pass) => pass.id === "normalPass0");
    expect(passes.map((pass) => pass.view?.entity)).toEqual([cameras[1]]);
    expect(passes[0]?.vertices).toBe(6);
    expect(
      split
        .resources!.views.filter((v) => v.view.destination === undefined)
        .map((v) => v.intermediateBytes),
    ).toEqual([2073600, 12441600]);
    world.set(cameras[0]!, Camera2D, { viewportWidth: 1 });
    world.add(cameras[1]!, RenderTarget2D, {
      texture: targets[0]!,
      width: 512,
      height: 512,
      everyFrames: 0,
    });
    const fresh = capture(app);
    expect(
      fresh.passes
        .filter((pass) => pass.id === "normalPass0")
        .map((pass) => pass.view?.destination),
    ).toEqual([targets[0]]);
    const held = capture(app);
    expect(held.passes.some((pass) => pass.id === "normalPass0")).toBe(false);
    expect(held.resources!.views.find((v) => !v.view.destination)?.intermediateBytes).toBe(4147200);
    const edge = world.spawn();
    addTransform(world, edge, { x: 965 });
    world.add(edge, Sprite, { texture });
    world.add(edge, SpriteNormal, { texture });
    expect(capture(app).passes.some((pass) => pass.id === "normalPass0")).toBe(false);
  }));

test("held cameras do not acquire dependencies from the screen showing their textures", () =>
  withSprites((app, texture, targets) => {
    const { world } = app;
    const main = world.spawn();
    addTransform(world, main);
    world.add(main, Camera2D, { layerMask: 1 });
    for (const [i, target] of targets.entries()) {
      const x = 5000 * (i + 1);
      const camera = world.spawn();
      addTransform(world, camera, { x });
      world.add(camera, Camera2D, { layerMask: 1 });
      world.add(camera, RenderTarget2D, { texture: target, width: 64, height: 64, everyFrames: 0 });
      const subject = world.spawn();
      addTransform(world, subject, { x });
      world.add(subject, Sprite, { texture });
      const monitor = world.spawn();
      addTransform(world, monitor, { x: i * 100 });
      world.add(monitor, Sprite, { texture: target });
    }
    capture(app);
    const held = capture(app);
    expect(held.resources!.views.filter((v) => v.passes > 0).map((v) => v.triangles)).toEqual([6]);
  }));

test("overlapping and identical projections keep game and presentation sprites distinct", () =>
  withSprites((app, texture) => {
    const { world, presentation } = app;
    const game = world.spawn();
    addTransform(world, game, { x: 150 });
    world.add(game, Sprite, { texture });
    presentation.spawn();
    const visual = presentation.spawn();
    expect(visual).toBe(game);
    addTransform(presentation, visual, { x: 450 });
    presentation.add(visual, Sprite, { texture });
    presentation.add(visual, SpriteNormal, { texture });
    const lamp = world.spawn();
    addTransform(world, lamp, { x: 300 });
    world.add(lamp, PointLight2D, { range: 1000, layerMask: 1 });
    const cameras = [0, 300, 600, 0].map((x, i) => {
      const camera = world.spawn();
      addTransform(world, camera, { x });
      world.add(camera, Camera2D, { viewportX: i / 4, viewportWidth: 0.25, layerMask: 1 });
      return camera;
    });
    const report = capture(app);
    expect(report.passes.filter((p) => p.id === "worldGroup0").map((p) => p.vertices)).toEqual([
      6, 12, 6, 6,
    ]);
    expect(report.passes.filter((p) => p.id === "normalPass0").map((p) => p.view?.entity)).toEqual([
      cameras[1],
      cameras[2],
    ]);
    expect(
      app
        .get(Render)
        .drawnPartsOf(game)
        .map((part) => part.matrix.tx),
    ).toEqual([150]);
  }));

test("a target hides only the sprite reading itself, even when its neighbours share one projection", () =>
  withSprites((app, texture, targets) => {
    const { world } = app;
    for (const x of [0, 5000]) {
      const camera = world.spawn();
      addTransform(world, camera, { x });
      world.add(camera, Camera2D, { layerMask: 1 });
      if (x) {
        world.add(camera, RenderTarget2D, { texture: targets[0]!, width: 300, height: 200 });
        const feedback = world.spawn();
        addTransform(world, feedback, { x });
        world.add(feedback, Sprite, { texture: targets[0]! });
      }
      const actor = world.spawn();
      addTransform(world, actor, { x });
      world.add(actor, Sprite, { texture });
    }
    const report = capture(app);
    expect(report.resources!.views.find((v) => v.view.destination === targets[0])?.triangles).toBe(
      2,
    );
    expect(report.resources!.views.find((v) => v.view.destination === undefined)?.triangles).toBe(
      2,
    );
  }));

test("a sprite snapped back across a viewport edge is both submitted and pickable", () =>
  withSprites((app, texture) => {
    const { world } = app;
    const camera = world.spawn();
    addTransform(world, camera, { x: -25 });
    world.add(camera, Camera2D, { pixelSize: 128, pixelSnap: false });
    const actor = world.spawn();
    addTransform(world, actor, { x: 817 });
    world.add(actor, Sprite, { texture });
    const report = capture(app);
    expect(report.stats.drawn).toBe(1);
    expect(
      app
        .get(Render)
        .drawnParts()
        .map((part) => part.matrix.tx),
    ).toEqual([768]);
  }));

test("a faded group and a parallax sprite use the displayed camera while tools retain the primary pose", () =>
  withSprites((app, texture) => {
    const { world } = app;
    const render = app.get(Render);
    for (const region of [0, 1]) {
      const camera = world.spawn();
      addTransform(world, camera, { x: 100 + region * 5000 });
      world.add(camera, Camera2D, { viewportX: region / 2, viewportWidth: 0.5 });
    }
    const actor = (x: number) => {
      const e = world.spawn();
      addTransform(world, e, { x });
      world.add(e, Sprite, { texture });
      return e;
    };
    actor(100);
    const faded = actor(5100);
    world.add(faded, SortGroup, { alpha: 0.5 });
    const shifted = actor(2550);
    world.add(shifted, Parallax, { factorX: 0.5 });
    const report = capture(app);
    const screens = report.resources!.views.filter((v) => v.view.destination === undefined);
    expect(screens[0]?.triangles).toBe(2);
    expect(screens[1]?.triangles).toBe(6);
    expect(render.drawnPartsOf(shifted)[0]?.matrix.tx).toBe(2600);
    world.set(shifted, Parallax, { factorX: 25.5 });
    world.set(faded, SortGroup, { alpha: 1 });
    const changed = capture(app);
    expect(
      changed
        .resources!.views.filter((v) => v.view.destination === undefined)
        .map((v) => v.triangles),
    ).toEqual([4, 2]);
    expect(render.drawnPartsOf(shifted)[0]?.matrix.tx).toBe(100);
  }));
