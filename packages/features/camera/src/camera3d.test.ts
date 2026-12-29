import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  Bloom,
  headlessRender,
  spatialCameraPost,
  intersectPlane3D,
  postEffects,
  project3D,
  Render,
  RenderTarget2D,
  screenRay3D,
  showsLayer,
  viewAt,
  worldOfCamera,
} from "@takten/render";
import {
  addTransform,
  addTransform3D,
  ChildOf,
  Transform3D,
  transform3D,
  transformPlugin,
} from "@takten/transform";
import {
  applySplitScreenLayout,
  Camera2D,
  Camera3D,
  camera3D,
  cameraPlugin,
  LocalCamera,
  preparedView,
  renderedView,
  renderedViewWorldRect,
  spatialViewsForPreparation,
  setCameraShot3D,
} from "./index";

function setup(storage: "simulation" | "presentation" = "simulation") {
  return buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 16 })
      .use(transformPlugin)
      .use(cameraPlugin)
      .use(transform3D({ storage }))
      .use(camera3D({ storage }))
      .use(headlessRender({ size: { width: 640, height: 360, pixelRatio: 2 } })),
  );
}

test("a directed camera publishes pose, projection and depth of field on the same frame", () => {
  const app = setup("presentation");
  const world = app.presentation;
  const camera = world.spawn();
  addTransform3D(world, camera);
  world.add(camera, Camera3D, { projection: "orthographic", near: 0.5, far: 50 });
  const shot = {
    x: 5,
    y: 2,
    z: 0,
    targetX: 0,
    targetY: 2,
    targetZ: 0,
    fovY: Math.PI / 2,
    sensorHeight: 24,
    focalLength: 12,
    focusDistance: 5,
    maxBlurRadius: 4,
  };
  const shown = () => {
    app.frame(0);
    const view = renderedView(app, { world, camera });
    if (view?.kind !== "3d") throw new Error("no published camera");
    return { view, dof: spatialCameraPost(app.world, view, "high", 720, true).dof };
  };
  const before = app.world.stateHash();
  expect(setCameraShot3D(world, camera, { ...shot, aperture: 2 })).toBe(10);
  const { view, dof } = shown();
  expect(view.projection).toEqual({ kind: "perspective", near: 0.5, far: 50, fovY: Math.PI / 2 });
  const point = project3D(view, { x: 0, y: 2, z: 0 });
  if (point.kind !== "visible") throw new Error("camera missed its aim point");
  expect(point.x).toBeCloseTo(320, 12);
  expect(point.y).toBeCloseTo(180, 12);
  expect(point.depth).toBeCloseTo(5, 12);
  expect(dof).toMatchObject({ focusDistance: 5, maxBlurRadius: 4 });
  setCameraShot3D(world, camera, { ...shot, x: 0, y: 7 });
  const next = shown();
  expect(next.view.pose.m12).toBeCloseTo(1);
  expect(next.dof).toBeUndefined();
  expect(app.world.stateHash()).toBe(before);
});

test("mixed cameras share ordering, seats, half-open edges and local selection", () => {
  const app = setup();
  const { world } = app;
  const render = app.get(Render);
  const local = app.get(LocalCamera);
  const camera = world.spawn();
  addTransform3D(world, camera, { z: 5 });
  world.add(camera, Camera3D, { layerMask: 0 });
  const inset = world.spawn();
  addTransform(world, inset);
  world.add(inset, Camera2D, { viewportX: 0.5, viewportWidth: 0.5, viewportHeight: 0.5 });
  local.setSeat(inset, 1);
  app.frame(0);
  expect(render.views.map((v) => v.kind)).toEqual(["3d", "2d"]);
  expect(showsLayer(render.views[0]!, 31)).toBe(false);
  expect(showsLayer(render.views[0]!, 32)).toBe(true);
  expect(viewAt(render.views, 320, 0, 0)?.camera).toBe(camera);
  expect(viewAt(render.views, 320, 0, 1)?.camera).toBe(inset);
  expect(viewAt(render.views, 320, 180, 1)?.camera).toBe(camera);
  local.setSeat(camera, 0);
  app.frame(0);
  expect(viewAt(render.views, 320, 180, 1)).toBeUndefined();
  local.setSeat(camera, null);
  local.show(camera);
  app.frame(0);
  expect(render.views.map((v) => v.camera)).toEqual([camera]);
  local.show(null);
  world.set(camera, Camera3D, { order: 2 });
  app.frame(0);
  expect(render.views.map((v) => v.kind)).toEqual(["2d", "3d"]);
  applySplitScreenLayout(
    world,
    [camera, inset],
    [
      [0, 0, 0.5, 1],
      [0.5, 0, 0.5, 1],
    ],
  );
  app.frame(0);
  expect(viewAt(render.views, 319, 0, 1)?.camera).toBe(camera);
  expect(viewAt(render.views, 320, 0, 1)?.camera).toBe(inset);
  expect(viewAt(render.views, 320, 0, 0)).toBeUndefined();
});

test("presentation cameras win only on canvas and same-slot targets keep their own Worlds", () => {
  const app = setup("presentation");
  const { world, presentation } = app;
  const render = app.get(Render);
  const game = world.spawn();
  addTransform(world, game);
  world.add(game, Camera2D);
  const camera = presentation.spawn();
  expect(camera).toBe(game);
  addTransform3D(presentation, camera);
  presentation.add(camera, Camera3D);
  presentation.add(camera, Bloom);
  app.frame(0);
  expect(render.views.map((v) => v.kind)).toEqual(["3d"]);
  const owner = worldOfCamera(render.views[0]!, world);
  expect(owner).toBe(presentation);
  expect(postEffects(owner, camera).map((p) => p.kind)).toEqual(["bloom"]);
  presentation.add(camera, RenderTarget2D, { texture: 2, width: 80, height: 40 });
  app.frame(0);
  expect(render.views[0]?.cameraWorld).toBeUndefined();
  expect(render.views[0]?.camera).toBe(game);
  world.add(game, RenderTarget2D, { texture: 1 });
  app.frame(0);
  expect(render.targetViews.map((t) => t.texture)).toEqual([1, 2]);
  expect(render.targetViews[1]!.view.viewport).toEqual({ x: 0, y: 0, width: 80, height: 40 });
  expect(render.views[0]?.kind).toBe("2d");
  expect(viewAt(render.views, 0, 0)?.camera).not.toBe(game);
});

for (const projection of ["perspective", "orthographic"] as const) {
  test(`${projection} projection and rays use logical pixels in an offset viewport`, () => {
    const app = setup();
    const { world } = app;
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 5 });
    world.add(camera, Camera3D, {
      projection,
      height: 3.6,
      viewportX: 0.125,
      viewportY: 0.1,
      viewportWidth: 0.8,
      viewportHeight: 0.9,
    });
    const render = app.get(Render);
    const offset = projection === "orthographic" ? 100 : 36 * Math.sqrt(3);
    for (const ratio of [1, 2, 3]) {
      render.resize(800, 400, ratio);
      app.frame(0);
      const view = render.views[0]!;
      if (view.kind !== "3d") throw new Error("expected a spatial view");
      const point = project3D(view, { x: 1, y: 1, z: 0 });
      if (point.kind !== "visible") throw new Error("expected a visible point");
      expect(point.x).toBeCloseTo(420 + offset, 9);
      expect(point.y).toBeCloseTo(220 - offset, 9);
      expect(point.depth).toBe(5);
      const ray = screenRay3D(view, point.x, point.y)!;
      const hit = intersectPlane3D(ray, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
      expect(hit?.x).toBeCloseTo(1, 12);
      expect(hit?.y).toBeCloseTo(1, 12);
    }
  });
}

test("projection follows the displayed pose through interpolation, pause and restore", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 4, stepRate: 4 })
      .use(transformPlugin)
      .use(cameraPlugin)
      .use(transform3D())
      .use(camera3D())
      .use(headlessRender())
      .system("update", "advance", ({ world }) => () => {
        world.set(camera, Transform3D, { z: world.getField(camera, Transform3D, "z") + 2 });
      }),
  );
  const { world } = app;
  const camera = world.spawn();
  addTransform3D(world, camera, { z: 5 });
  world.add(camera, Camera3D);
  const depth = (dt: number) => {
    app.frame(dt);
    const view = app.get(Render).views[0]!;
    if (view.kind !== "3d") throw new Error("expected a spatial camera");
    const origin = project3D(view, { x: 0, y: 0, z: 0 });
    if (origin.kind !== "visible") throw new Error("expected a visible origin");
    return origin.depth;
  };
  expect(depth(0.375)).toBe(6);
  const snapshot = world.snapshot();
  app.setExecutionPhase("paused_idle");
  expect(depth(1)).toBe(7);
  app.setExecutionPhase("playing");
  app.step();
  world.restore(snapshot);
  expect(depth(0)).toBe(7);
});

test("scaled ancestors and invalid clip planes are located errors", () => {
  const app = setup();
  const { world } = app;
  const parent = world.spawn();
  addTransform3D(world, parent, { scaleY: 2 });
  const camera = world.spawn();
  world.relate(camera, ChildOf, parent);
  addTransform3D(world, camera);
  world.add(camera, Camera3D);
  expect(() => app.frame(0)).toThrow(new RegExp(`camera ${camera}.*pose`));
  world.set(camera, Camera3D, { near: 0 });
  expect(() => app.frame(0)).toThrow(new RegExp(`${camera}.*near`));
});

test("displayed ownership and held targets survive preparation until replacement or release", () => {
  const app = setup();
  const { world, presentation } = app;
  const camera = world.spawn();
  const portrait = presentation.spawn();
  expect(camera).toBe(portrait);
  addTransform(world, camera, { x: 42 });
  world.add(camera, Camera2D);
  addTransform3D(presentation, portrait, { z: 5 });
  presentation.add(portrait, Camera3D);
  presentation.add(portrait, RenderTarget2D, { texture: 4, everyFrames: 0 });
  const address = { world: presentation, camera: portrait, destination: 4 };
  expect(renderedView(app, address)).toBeUndefined();
  app.frame(0);
  expect(preparedView(app, { world, camera })?.camera).toBe(camera);
  expect(preparedView(app, { world: presentation, camera })).toBeUndefined();
  expect(preparedView(app, { ...address, world })).toBeUndefined();
  expect(renderedViewWorldRect(app)?.center.x).toBe(42);
  expect(renderedView(app, { world: presentation, camera })).toBeUndefined();
  expect(renderedView(app, { ...address, world })).toBeUndefined();
  const held = renderedView(app, address);
  if (held?.kind !== "3d") throw Error("portrait missing");
  expect(() => renderedViewWorldRect(app, address)).toThrow(/3D/);
  presentation.set(portrait, Transform3D, { z: 10 });
  spatialViewsForPreparation(app, app.get(Render).size);
  app.frame(0);
  const candidate = preparedView(app, address);
  if (candidate?.kind !== "3d") throw Error("portrait candidate missing");
  expect(screenRay3D(candidate, 128, 128)?.origin.z).toBe(10);
  expect(renderedView(app, address)).toBe(held);
  expect(screenRay3D(held, 128, 128)?.origin.z).toBe(5);
  world.restore(world.snapshot());
  app.frame(0);
  expect(renderedView(app, address)).not.toBe(held);
  presentation.set(portrait, RenderTarget2D, { everyFrames: 1 });
  app.frame(0);
  expect(renderedView(app, address)).not.toBe(held);
  presentation.remove(portrait, RenderTarget2D);
  app.frame(0);
  expect(renderedView(app, address)).toBeUndefined();
  expect(renderedView(app, { world, camera })).toBeUndefined();
});
