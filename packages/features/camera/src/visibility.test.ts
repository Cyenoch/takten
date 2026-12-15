import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessRender } from "@takten/render";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import { Camera2D, cameraPlugin, Visibility, VisibilityNotifier } from "./index";

function setup() {
  const app = buildTestApp(
    createApp({ maxEntities: 32 })
      .use(transformPlugin)
      .use(headlessRender({ size: { width: 200, height: 100, pixelRatio: 1 } }))
      .use(cameraPlugin),
  );
  const { world } = app;
  const log: string[] = [];
  app.get(Visibility).onChange((c) => log.push(`${c.entity} ${c.visible ? "in" : "out"}`));
  const spawn = (x: number) => {
    const e = world.spawn();
    addTransform(world, e, { x });
    world.add(e, VisibilityNotifier, { width: 20, height: 20 });
    return e;
  };
  // Long enough to run a step and end on it, so interpolation does not matter.
  const frame = () => {
    app.frame(1 / 60);
    app.frame(1 / 60);
  };
  const camera = (init: { viewportX?: number; viewportWidth?: number; order?: number }, x = 0) => {
    const e = world.spawn();
    addTransform(world, e, { x });
    world.add(e, Camera2D, init);
    return e;
  };
  return { app, world, log, spawn, frame, camera };
}

test("reports an entity once when its edge enters the picture and once when it has left", () => {
  const { app, world, log, spawn, frame, camera } = setup();
  camera({});
  const e = spawn(111);
  frame();
  expect(log).toEqual([]);
  world.setField(e, Transform2D, "x", 109);
  frame();
  frame();
  expect(log).toEqual([`${e} in`]);
  expect(app.get(Visibility).isVisible(e)).toBe(true);
  world.setField(e, Transform2D, "x", -111);
  frame();
  expect(log).toEqual([`${e} in`, `${e} out`]);
});

test("any camera of a split screen counts, and destroying a visible entity reports it as gone", () => {
  const { world, log, spawn, frame, camera } = setup();
  camera({ viewportWidth: 0.5 });
  camera({ viewportX: 0.5, viewportWidth: 0.5, order: 1 }, 1000);
  const near = spawn(0);
  const far = spawn(1000);
  spawn(500);
  frame();
  expect(log.sort()).toEqual([`${near} in`, `${far} in`].sort());
  log.length = 0;
  world.destroyImmediate(far);
  frame();
  expect(log).toEqual([`${far} out`]);
});

test("watching does not change the simulation", () => {
  const { app, world, spawn } = setup();
  spawn(0);
  app.step();
  const hash = world.stateHash();
  app.frame(0);
  expect(world.stateHash()).toBe(hash);
});
