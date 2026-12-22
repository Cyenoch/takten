import { describe, expect, test } from "bun:test";
import { defineComponent, f64 } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  headlessRender,
  requireView2D,
  Render,
  RenderTarget2D,
  type RenderSize,
} from "@takten/render";
import { addTransform, ChildOf, Transform2D, transformPlugin } from "@takten/transform";

import { Camera2D, cameraPlugin, CameraShake, LocalCamera } from "./index";

const Velocity = defineComponent("Velocity", { x: f64(0) });

/** A target moving right at 60 units/s (1 per step) with a camera at the origin. */
function setup(size: RenderSize = { width: 800, height: 600, pixelRatio: 1 }) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 16 })
      .use(transformPlugin)
      .use(headlessRender({ size }))
      .use(cameraPlugin)
      .component(Velocity)
      .system("update", "move", (a) => {
        const q = a.world.query(Transform2D, Velocity);
        const [t, v] = q.cursors;
        return (_w, dt) => {
          for (let i = 0, n = q.count(); i < n; i++) {
            q.seek(i);
            t.x += v.x * dt;
          }
        };
      }),
  );
  const { world } = app;
  const target = world.spawn();
  addTransform(world, target);
  world.add(target, Velocity, { x: 60 });
  const camera = world.spawn();
  addTransform(world, camera);
  world.add(camera, Camera2D, { follow: target });
  const x = () => world.getField(camera, Transform2D, "x");
  const targetX = () => world.getField(target, Transform2D, "x");
  return { app, world, target, camera, x, targetX, render: app.get(Render) };
}

describe("follow", () => {
  test("a rigid camera is on its moving target in the same step, also through a parent", () => {
    const { app, world, target, camera, x, targetX } = setup();
    app.stepN(3);
    expect(targetX()).toBeCloseTo(3, 9);
    expect(x()).toBe(targetX());

    const gun = world.spawn();
    addTransform(world, gun, { x: 10 });
    world.relate(gun, ChildOf, target);
    world.setField(target, Transform2D, "scaleX", 2);
    world.setField(camera, Camera2D, "follow", gun);
    app.step();
    expect(x()).toBeCloseTo(targetX() + 20, 9);
  });

  test("a smoothed camera settles `smoothing` seconds behind its target", () => {
    const { app, world, camera, x, targetX } = setup();
    world.setField(camera, Camera2D, "smoothing", 0.25);
    app.stepN(600);
    expect(targetX() - x()).toBeCloseTo(0.25 * 60, 6);
  });

  test("the same steps give the same state on every canvas size, and after a restore", () => {
    const run = (size: RenderSize) => {
      const s = setup(size);
      s.world.set(s.camera, Camera2D, {
        smoothing: 0.1,
        bounded: true,
        minX: -100,
        minY: -100,
        maxX: 40,
        maxY: 100,
      });
      for (let i = 0; i < 30; i++) s.app.frame(1 / 60);
      const snapshot = s.world.snapshot();
      s.app.stepN(60);
      const hash = s.world.stateHash();
      s.world.restore(snapshot);
      s.app.stepN(60);
      expect(s.world.stateHash()).toBe(hash);
      return s.world.snapshot();
    };
    const phone = run({ width: 844, height: 390, pixelRatio: 3 });
    const desktop = run({ width: 2560, height: 1440, pixelRatio: 1 });
    expect(phone).toEqual(desktop);
  });

  test("a camera that survives its target stays where it is", () => {
    const { app, world, target, x } = setup();
    app.stepN(5);
    const before = x();
    world.destroyImmediate(target);
    app.stepN(5);
    expect(x()).toBe(before);
  });
});

describe("views", () => {
  test("the picture never shows anything outside the bounds", () => {
    const { app, world, camera, render } = setup();
    world.set(camera, Camera2D, { bounded: true, minX: 0, minY: 0, maxX: 2000, maxY: 300 });
    app.frame(1 / 60);
    expect(render.screenToWorld(0, 0).x).toBeCloseTo(0, 9);
    // The bounds are lower than the 600 px canvas, so they are centred.
    expect(render.screenToWorld(0, 300).y).toBeCloseTo(150, 9);
  });

  test("viewHeight shows the same height of the world on every canvas", () => {
    for (const height of [390, 1440]) {
      const { app, world, camera, render } = setup({ width: 1000, height, pixelRatio: 1 });
      world.setField(camera, Camera2D, "viewHeight", 360);
      app.frame(1 / 60);
      const shown = render.screenToWorld(0, height).y - render.screenToWorld(0, 0).y;
      expect(shown).toBeCloseTo(360, 9);
    }
  });

  test("a moving camera is interpolated between steps", () => {
    const { app, render } = setup();
    app.frame(2.5 / 60);
    expect(render.screenToWorld(400, 300).x).toBeCloseTo(1.5, 9);
  });

  test("cameras draw in `order`, inactive ones not at all", () => {
    const { app, world, camera, render } = setup();
    world.setField(camera, Camera2D, "order", 5);
    const main = world.spawn();
    addTransform(world, main, { x: 1000 });
    world.add(main, Camera2D, { viewportWidth: 0.5 });
    app.frame(1 / 60);
    expect(render.views.map((v) => v.viewport.width)).toEqual([400, 800]);
    expect(render.screenToWorld(200, 300).x).toBeCloseTo(1000, 9);
    world.setField(main, Camera2D, "active", false);
    app.frame(1 / 60);
    expect(render.views.map((v) => v.viewport.width)).toEqual([800]);
  });

  test("shake moves the picture, not the camera, and dies down", () => {
    const { app, world, target, camera, render, x } = setup();
    world.setField(target, Velocity, "x", 0);
    world.add(camera, CameraShake, { decay: 1 });
    app.frame(1 / 60);
    app.get(LocalCamera).shake(5);
    app.frame(0.1);
    expect(render.screenToWorld(400, 300)).not.toEqual({ x: 0, y: 0 });
    expect(x()).toBe(0);
    // Trauma 1 at a decay of 1 per second.
    for (let i = 0; i < 61; i++) app.frame(1 / 60);
    expect(render.screenToWorld(400, 300).x).toBeCloseTo(0, 9);
  });
});

test("a camera that draws into a texture is never the main view and is framed by the texture's size", () => {
  const { app, world, render } = setup();
  const minimap = world.spawn();
  addTransform(world, minimap, { x: 500 });
  // Lower order than the main camera, which would make it the main view if it drew onto the canvas.
  world.add(minimap, Camera2D, { order: -1, viewHeight: 400 });
  world.add(minimap, RenderTarget2D, { texture: 7, width: 200, height: 100 });
  app.step();
  app.frame(0);
  expect(render.views).toHaveLength(1);
  expect(render.screenToWorld(400, 300).x).toBeLessThan(10);
  const [target] = render.targetViews;
  expect(target?.texture).toBe(7);
  expect(target?.view.viewport).toEqual({ x: 0, y: 0, width: 200, height: 100 });
  expect(render.worldToScreen(500, 0, requireView2D(target!.view))).toEqual({ x: 100, y: 50 });
  expect(render.worldToScreen(500, 200, requireView2D(target!.view)).y).toBeCloseTo(100, 9);
});
