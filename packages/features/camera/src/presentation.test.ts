import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  Bloom,
  headlessRender,
  postEffects,
  PostShader,
  Render,
  RenderTarget2D,
  requireView2D,
  screenToWorld,
  worldOfCamera,
} from "@takten/render";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import { Camera2D, cameraPlugin, LocalCamera } from "./index";

const SIZE = { width: 400, height: 300, pixelRatio: 1 };

test("cameras that are visuals give the views, with their own post effects, and a restore of the game does not move them", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 8 })
      .use(transformPlugin)
      .use(headlessRender({ size: SIZE }))
      .use(cameraPlugin),
  );
  const { world, presentation: visuals } = app;
  const render = app.get(Render);
  const centres = () =>
    render.views.map((view) => {
      const { x, y, width, height } = view.viewport;
      const at = screenToWorld(requireView2D(view), x + width / 2, y + height / 2);
      return [Math.round(at.x), Math.round(at.y)];
    });
  const camera = (of: typeof world, x: number, view: { x: number; width: number }) => {
    const e = of.spawn();
    addTransform(of, e, { x });
    of.add(e, Camera2D, { viewportX: view.x, viewportWidth: view.width });
    return e;
  };

  const ofGame = camera(world, 50, { x: 0, width: 1 });
  app.step();
  app.frame(0);
  expect(centres()).toEqual([[50, 0]]);
  expect(render.views[0]!.cameraWorld).toBeUndefined();

  // Two visuals side by side, as for two players at one screen. The first has the id of the game's camera.
  const left = camera(visuals, 1000, { x: 0, width: 0.5 });
  camera(visuals, 2000, { x: 0.5, width: 0.5 });
  visuals.add(left, Bloom);
  visuals.add(left, PostShader, { shader: 7 });
  expect(left).toBe(ofGame);
  app.frame(0);
  expect(centres()).toEqual([
    [1000, 0],
    [2000, 0],
  ]);
  const cameras = worldOfCamera(render.views[0]!, world);
  expect(cameras).toBe(visuals);
  expect(postEffects(cameras, render.views[0]!.camera).map((pass) => pass.kind)).toEqual(
    expect.arrayContaining(["bloom", "shader"]),
  );
  // The camera of the game with the same id has neither.
  expect(postEffects(world, render.views[0]!.camera)).toEqual([]);

  const before = world.snapshot();
  app.step();
  visuals.setField(left, Transform2D, "x", 1200);
  world.restore(before);
  app.frame(0);
  expect(centres()[0]).toEqual([1200, 0]);

  // Without one of its own that is active, the game's camera shows again.
  visuals.query(Camera2D).each((e) => visuals.setField(e, Camera2D, "active", false));
  app.frame(0);
  expect(centres()).toEqual([[50, 0]]);
});

test("what was chosen among the cameras of the game stays theirs when a visual camera shows, and the other way round", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 8 })
      .use(transformPlugin)
      .use(headlessRender({ size: SIZE }))
      .use(cameraPlugin),
  );
  const { world, presentation: visuals } = app;
  const render = app.get(Render);
  const local = app.get(LocalCamera);
  const camera = (of: typeof world, x: number) => {
    const e = of.spawn();
    addTransform(of, e, { x });
    of.add(e, Camera2D);
    return e;
  };
  const centreX = () => {
    const [view] = render.views;
    const { x, y, width, height } = view!.viewport;
    return Math.round(screenToWorld(requireView2D(view!), x + width / 2, y + height / 2).x);
  };
  camera(world, 10);
  const second = camera(world, 20);
  local.show(second);
  app.step();
  app.frame(0);
  expect(centreX()).toBe(20);

  // One visual camera, with the id of the game's first: the choice of the game is not looked up among visuals.
  camera(visuals, 1000);
  expect(() => app.frame(0)).not.toThrow();
  expect(centreX()).toBe(1000);

  // Choices among visual cameras are made where they are.
  const other = camera(visuals, 2000);
  local.presentation.show(other);
  app.frame(0);
  expect(centreX()).toBe(2000);
  expect(local.camera).toBe(second);

  visuals.query(Camera2D).each((e) => visuals.setField(e, Camera2D, "active", false));
  app.frame(0);
  expect(centreX()).toBe(20);
});

test("a visual camera that only draws into a texture leaves the screen to the camera of the game", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 8 })
      .use(transformPlugin)
      .use(headlessRender({ size: SIZE }))
      .use(cameraPlugin),
  );
  const { world, presentation: visuals } = app;
  const render = app.get(Render);
  const ofGame = world.spawn();
  addTransform(world, ofGame, { x: 50 });
  world.add(ofGame, Camera2D);
  const map = visuals.spawn();
  addTransform(visuals, map, { x: 700 });
  visuals.add(map, Camera2D);
  visuals.add(map, RenderTarget2D, { texture: 5, width: 64, height: 64 });
  app.step();
  app.frame(0);
  const { x, y, width, height } = render.views[0]!.viewport;
  expect(
    Math.round(screenToWorld(requireView2D(render.views[0]!), x + width / 2, y + height / 2).x),
  ).toBe(50);
  expect(render.targetViews.map((target) => target.texture)).toEqual([5]);
});
