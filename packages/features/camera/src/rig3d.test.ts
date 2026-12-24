import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { entitySlot, type EntityId } from "@takten/ecs";
import { headlessRender, Render, RenderTarget2D, screenRay3D, viewAt } from "@takten/render";
import {
  addTransform3D,
  refreshTransform3D,
  reparent3D,
  transform3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";
import {
  Camera3D,
  CameraShake,
  camera3D,
  CameraRig3D,
  cameraPlugin,
  cameraShot3D,
  LocalCamera,
  renderedView,
  spatialViewsForPreparation,
} from "./index";

function setup() {
  const app = buildTestApp(
    createApp({ maxEntities: 32, presentationEntities: 16, stepRate: 60, rollback: true })
      .use(transformPlugin)
      .use(cameraPlugin)
      .use(transform3D())
      .use(camera3D())
      .use(headlessRender({ size: { width: 800, height: 400, pixelRatio: 1 } })),
  );
  const { world } = app;
  const render = app.get(Render);
  const local = app.get(LocalCamera);
  const subject = world.spawn();
  addTransform3D(world, subject);
  function make(x = 0) {
    const camera = world.spawn();
    addTransform3D(world, camera, { x, z: 12 });
    world.add(camera, Camera3D);
    return camera;
  }
  function view(camera: EntityId, destination?: number) {
    const v = renderedView(app, { world, camera, destination });
    if (v?.kind !== "3d") throw Error("no displayed spatial view");
    return v;
  }
  return { app, world, render, local, subject, make, view };
}

test("seat and texture controls commit only on a successful pass, including after a hold", () => {
  const { app, world, render, local, subject, make, view } = setup();
  const left = make(),
    right = make(),
    portrait = make();
  for (const id of [left, right, portrait])
    world.add(id, CameraRig3D, {
      subject,
      mode: "orbit",
      distance: 5,
      minDistance: 2,
      maxDistance: 6,
      maxPitch: Math.PI / 6,
    });
  world.set(left, Camera3D, { viewportWidth: 0.5 });
  world.set(right, Camera3D, { viewportX: 0.5, viewportWidth: 0.5 });
  local.setSeat(left, 0);
  local.setSeat(right, 1);
  world.add(portrait, RenderTarget2D, { texture: 7, width: 200, height: 400, everyFrames: 0 });
  app.frame(0);
  const before = world.stateHash();
  expect(viewAt(render.displayedViews, 410, 50, 0)).toBeUndefined();
  expect(viewAt(render.displayedViews, 410, 50, 1)?.camera).toBe(right);
  local.orbit(right, { yaw: Math.PI / 2, pitch: 1, distance: 9, seat: 1 });
  local.orbit(left, { yaw: 1, seat: 1 });
  local.orbit(portrait, { yaw: 1 });
  local.orbit(portrait, { destination: 7, yaw: Math.PI / 2, distance: -10 });
  local.orbit(portrait, { yaw: 1 });
  for (let i = 0; i < 2; i++) spatialViewsForPreparation(app, render.size);
  app.frame(0);
  expect(world.stateHash()).toBe(before);
  expect(view(left).pose.m03).toBe(0);
  expect(view(right).pose.m03).toBeCloseTo(3 * Math.sqrt(3));
  expect(view(right).pose.m13).toBeCloseTo(3);
  const held = view(portrait, 7);
  expect(held.pose.m23).toBe(5);
  expect(held.viewport.width / held.viewport.height).toBe(0.5);
  world.set(portrait, RenderTarget2D, { everyFrames: 1 });
  world.set(portrait, CameraRig3D, { minDistance: 9 });
  expect(() => app.frame(0)).toThrow(/minDistance/);
  expect(view(portrait, 7)).toBe(held);
  render.resize(0, 0, 1);
  app.frame(0);
  expect(view(portrait, 7)).toBe(held);
  world.set(portrait, CameraRig3D, { minDistance: 2 });
  render.resize(800, 400, 1);
  app.frame(0);
  expect(screenRay3D(view(portrait, 7), 100, 200)?.origin.x).toBeCloseTo(2);
  app.frame(0);
  expect(view(portrait, 7).pose.m03).toBeCloseTo(2);
  world.destroyImmediate(subject);
  const replacement = world.spawn();
  expect(entitySlot(replacement)).toBe(entitySlot(subject));
  addTransform3D(world, replacement, { x: 30 });
  app.frame(0);
  expect(view(right).pose.m23).toBe(12);
  expect(cameraShot3D(view(right))).toBeUndefined();
  world.set(right, CameraRig3D, { subject: replacement });
  app.frame(0);
  expect(view(right).pose.m03).toBeCloseTo(30);
  expect(view(right).pose.m23).toBe(5);
});

for (const change of ["restore", "replace", "teleport"] as const) {
  test(`held texture drops old orbit input on ${change}`, () => {
    const { app, world, subject, make, view, local } = setup();
    const camera = make();
    world.add(camera, CameraRig3D, { subject, mode: "orbit", distance: 5 });
    world.add(camera, RenderTarget2D, { texture: 7, width: 200, height: 400, everyFrames: 0 });
    app.frame(0);
    const held = view(camera, 7);
    const snapshot = world.snapshot();
    local.orbit(camera, { destination: 7, yaw: Math.PI / 2 });
    app.frame(0);
    if (change === "restore") world.restore(snapshot);
    else if (change === "replace") {
      const replacement = world.spawn();
      addTransform3D(world, replacement, { x: 50 });
      world.set(camera, CameraRig3D, { subject: replacement });
    } else {
      world.set(subject, Transform3D, { x: 50 });
      refreshTransform3D(world, subject);
    }
    expect(view(camera, 7)).toBe(held);
    world.set(camera, RenderTarget2D, { everyFrames: 1 });
    app.frame(0);
    expect(view(camera, 7).pose.m03).toBeCloseTo(change === "restore" ? 0 : 50);
    expect(view(camera, 7).pose.m23).toBeCloseTo(5);
  });
}

test("orbit submitted after a held presentation camera snaps belongs to the new shot", () => {
  const { app, world, subject, local } = setup();
  const { presentation } = app;
  const camera = presentation.spawn();
  addTransform3D(presentation, camera);
  presentation.add(camera, Camera3D);
  presentation.add(camera, CameraRig3D, { mode: "orbit" });
  presentation.add(camera, RenderTarget2D, { texture: 7, width: 200, height: 400, everyFrames: 0 });
  local.presentation.bind3D(camera, { world, entity: subject });
  app.frame(0);
  local.presentation.orbit(camera, { destination: 7, yaw: Math.PI / 2 });
  app.frame(0);
  refreshTransform3D(presentation, camera);
  local.presentation.orbit(camera, { destination: 7, distance: 1 });
  local.presentation.orbit(camera, { destination: 7, distance: 2 });
  presentation.set(camera, RenderTarget2D, { everyFrames: 1 });
  app.frame(0);
  const view = renderedView(app, { world: presentation, camera, destination: 7 });
  if (view?.kind !== "3d") throw Error("expected an orbit camera");
  expect(view.pose.m03).toBeCloseTo(0);
  expect(view.pose.m23).toBeCloseTo(8);
});

test("pivot smoothing honors both clocks, single steps, snap, reparent and same-tick restore", () => {
  function run(fps: number) {
    const { app, world, subject, make, view } = setup();
    const real = make(),
      scaled = make();
    world.add(real, CameraRig3D, { subject, smoothing: 0.5, clock: "real" });
    world.add(scaled, CameraRig3D, { subject, smoothing: 0.5 });
    app.frame(0);
    world.set(subject, Transform3D, { x: 10 });
    app.step();
    const stop = app.time.hold(0);
    for (let i = 0; i < fps / 2; i++) app.frame(1 / fps);
    const x = view(real).pose.m03;
    expect(x).toBeCloseTo(6.32120559, 6);
    expect(view(scaled).pose.m03).toBe(0);
    stop.release();
    app.setExecutionPhase("stepping_once");
    app.step();
    app.notifyTimelineSeek(1);
    app.frame(0);
    expect(view(scaled).pose.m03).toBeCloseTo(0.327839, 5);
    app.setExecutionPhase("paused_idle");
    app.frame(1);
    expect(view(scaled).pose.m03).toBeCloseTo(0.327839, 5);
    const snapshot = world.snapshot();
    world.set(subject, Transform3D, { x: 40 });
    refreshTransform3D(world, subject);
    app.frame(0);
    expect(view(real).pose.m03).toBe(40);
    const parent = world.spawn();
    addTransform3D(world, parent, { x: 7 });
    reparent3D(world, subject, parent, false);
    app.frame(0);
    expect(view(real).pose.m03).toBe(47);
    world.restore(snapshot);
    app.frame(0);
    expect(view(real).pose.m03).toBe(10);
    return x;
  }
  expect(run(30)).toBeCloseTo(run(120), 9);
});

test("restoring a presentation camera resets local orbit around a simulation subject", () => {
  const { app, world, subject, local } = setup();
  const { presentation } = app;
  const camera = presentation.spawn();
  addTransform3D(presentation, camera);
  presentation.add(camera, Camera3D);
  presentation.add(camera, CameraRig3D, { mode: "orbit" });
  local.presentation.bind3D(camera, { world, entity: subject });
  const shown = () => {
    const view = renderedView(app, { world: presentation, camera });
    if (view?.kind !== "3d") throw Error("expected an orbit camera");
    return view.pose.m03;
  };
  app.frame(0);
  const snapshot = presentation.snapshot();
  local.presentation.orbit(camera, { yaw: Math.PI / 2 });
  app.frame(0);
  expect(shown()).toBeCloseTo(5);
  presentation.restore(snapshot);
  app.frame(0);
  expect(shown()).toBeCloseTo(0);
});

test("paused inspection keeps the blend source and orbit until gameplay resumes", () => {
  const { app, world, subject, make, view, local } = setup();
  const start = make(10);
  const orbit = make();
  world.add(orbit, CameraRig3D, { subject, mode: "orbit" });
  local.show(start);
  app.frame(0);
  app.setExecutionPhase("paused_idle");
  local.show(orbit, { seconds: 1, clock: "real" });
  local.orbit(orbit, { yaw: Math.PI / 2 });
  app.frame(1);
  app.frame(1);
  expect(view(orbit).pose.m03).toBe(10);
  app.setExecutionPhase("playing");
  for (let i = 0; i < 11; i++) app.frame(0.1);
  expect(view(orbit).pose.m03).toBeCloseTo(5);
  expect(view(orbit).pose.m23).toBeCloseTo(0);
  app.notifyTimelineSeek(0);
  app.frame(0);
  expect(view(orbit).pose.m23).toBe(5);
});

test("subject-relative offsets rotate with the subject and an orbit at the pole stays rigid", () => {
  const { app, world, subject, make, view, local } = setup();
  const camera = make();
  world.set(subject, Transform3D, { qy: Math.SQRT1_2, qw: Math.SQRT1_2 });
  refreshTransform3D(world, subject);
  world.add(camera, CameraRig3D, { subject, frame: "subject", pivotZ: 1, offsetZ: 5 });
  app.frame(0);
  expect(view(camera).pose.m03).toBeCloseTo(6);
  expect(view(camera).pose.m23).toBeCloseTo(0);
  world.set(camera, CameraRig3D, { mode: "orbit" });
  app.frame(0);
  const before = view(camera).pose;
  local.orbit(camera, { pitch: 2 });
  app.frame(0);
  expect(view(camera).pose.m13).toBeCloseTo(5);
  expect(view(camera).pose.m20).toBeCloseTo(before.m20);
  world.set(camera, CameraRig3D, { protect: true });
  expect(() => app.frame(0)).toThrow(/requires Physics3D/);
});

test("a spatial switch starts at the displayed lens, interrupts, and cuts across projections", () => {
  const { app, world, make, view, local } = setup();
  const start = make(0),
    end = make(20),
    third = make(40);
  world.set(end, Camera3D, { near: 1.1, far: 500, fovY: Math.PI / 2 });
  world.set(third, Transform3D, { qw: -1 });
  local.show(start);
  app.frame(0);
  const hold = app.time.hold(0);
  local.show(end, { seconds: 1, clock: "real" });
  app.frame(0.1);
  expect(view(end).pose.m03).toBe(0);
  for (let i = 0; i < 5; i++) app.frame(0.1);
  const half = view(end);
  expect(half.pose.m03).toBeCloseTo(10);
  expect(half.projection).toMatchObject({
    near: expect.closeTo(0.6),
    far: 750,
    fovY: expect.closeTo((5 * Math.PI) / 12),
  });
  local.show(third, { seconds: 1 });
  app.frame(0);
  app.frame(0.1);
  expect(view(third).pose).toEqual(half.pose);
  hold.release();
  for (let i = 0; i < 11; i++) app.frame(0.1);
  expect(view(third).pose.m03).toBe(40);
  expect(view(third).pose.m22).toBeCloseTo(1);
  local.show(end, { seconds: 1 });
  app.frame(0);
  app.frame(0.1);
  expect(view(end).pose.m03).toBeGreaterThan(20);
  local.show(end);
  app.frame(0);
  expect(view(end).pose.m03).toBe(20);
  local.show(third);
  app.frame(0);
  world.set(end, Camera3D, { projection: "orthographic" });
  local.show(end, { seconds: 1 });
  app.frame(0);
  expect(view(end).pose.m03).toBe(20);
  expect(view(end).projection.kind).toBe("orthographic");
});

test("impulses belong to the seat and camera and subject revisions that received them", () => {
  const { app, world, local, subject, make, view } = setup();
  const camera = make();
  world.add(camera, CameraRig3D, { subject });
  world.add(camera, CameraShake);
  const kick = () =>
    local.impulse3D({
      target: { world: "game", entity: camera, seat: 1 },
      trauma: 0,
      kick: { x: 1, y: 0, z: 0 },
      roll: 0,
      clock: "scaled",
    });
  app.frame(0);
  kick();
  local.setSeat(camera, 1);
  app.frame(0.025);
  expect(view(camera).pose.m03).toBe(0);
  kick();
  app.frame(0.025);
  expect(view(camera).pose.m03).toBeCloseTo(1);
  kick();
  addTransform3D(world, subject, { x: 25 });
  app.frame(0.025);
  expect(view(camera).pose.m03).toBe(25);
  kick();
  app.frame(0.025);
  refreshTransform3D(world, camera);
  app.frame(0.025);
  expect(view(camera).pose.m03).toBe(25);
});

test("held textures retain addressed kicks until presentation and drop them on a destination change", () => {
  const { app, world, local, make, view } = setup();
  const camera = make();
  world.add(camera, CameraShake);
  world.add(camera, RenderTarget2D, { texture: 7, width: 128, height: 128, everyFrames: 0 });
  app.frame(0);
  local.kick(1, 0, camera);
  app.frame(0.025);
  world.set(camera, RenderTarget2D, { everyFrames: 1 });
  app.frame(0.025);
  expect(view(camera, 7).pose.m03).toBeCloseTo(1);
  world.set(camera, RenderTarget2D, { everyFrames: 0 });
  local.kick(2, 0, camera);
  app.frame(0.025);
  world.set(camera, RenderTarget2D, { texture: 9, everyFrames: 1 });
  app.frame(0.025);
  expect(view(camera, 9).pose.m03).toBe(0);
});

test("a scaled kick survives a pause and decays without CameraShake, including the final unprotected shot", () => {
  const { app, world, local, make, view, subject } = setup();
  const camera = make();
  world.add(camera, CameraRig3D, { subject, protect: false });
  app.frame(0);
  const hold = app.time.hold(0);
  local.impulse3D({
    target: { world: "game", entity: camera, seat: 0 },
    trauma: 0,
    kick: { x: 1, y: 0, z: 0 },
    roll: 0,
    clock: "scaled",
  });
  app.frame(0.025);
  expect(view(camera).pose.m03).toBe(0);
  hold.release();
  app.frame(0.025);
  const peak = view(camera);
  expect(peak.pose.m03).toBeCloseTo(1);
  expect(cameraShot3D(peak)?.eye.x).toBe(peak.pose.m03);
  app.frame(0.025);
  expect(view(camera).pose.m03).toBeCloseTo(2 / Math.E);
});

test("both clocks share the trauma budget and respect zero dolly and roll", () => {
  const { app, world, local, make, view } = setup();
  const one = make(),
    both = make();
  for (const camera of [one, both]) {
    world.add(camera, CameraShake, { maxOffset: 1, maxRotation: 0, maxDolly: 0 });
    local.setMotion(camera, { maxTrauma: 0.2 });
    for (const clock of ["scaled", "real"] as const) {
      if (camera === one && clock === "real") continue;
      local.impulse3D({
        target: { world: "game", entity: camera, seat: 0 },
        trauma: 1,
        kick: { x: 0, y: 0, z: 1 },
        roll: 0.2,
        clock,
      });
    }
  }
  app.frame(0.025);
  expect(view(both).pose.m23).toBe(12);
  expect(view(both).pose.m10).toBe(0);
  expect(Math.abs(view(one).pose.m03)).toBeGreaterThan(0);
  expect(view(both).pose.m03).toBeCloseTo(view(one).pose.m03, 8);
});

test("range follows the published shot, including interrupted blends and held orthographic outputs", () => {
  const { app, world, local, render, make, view } = setup();
  const a = make(),
    b = make(),
    held = make();
  world.set(held, Camera3D, { projection: "orthographic" });
  world.add(held, RenderTarget2D, { texture: 7, everyFrames: 0 });
  const range = {
    far: 60,
    horizonStart: 30,
    horizonEnd: 50,
    shadowFadeStart: 15,
    shadowDistance: 25,
    shadowStrength: 0.5,
  };
  local.show(a);
  local.setRange3D(a, range);
  local.setRange3D(b, { ...range, far: 120, horizonEnd: 90, shadowDistance: 55 });
  local.setRange3D(held, range, { destination: 7 });
  app.frame(0);
  const original = view(held, 7);
  const hash = world.stateHash();
  for (const invalid of [
    { far: NaN },
    { far: 0.1 },
    { horizonStart: 51 },
    { shadowDistance: -1 },
    { shadowStrength: 2 },
  ])
    expect(() => local.setRange3D(a, { ...range, ...invalid })).toThrow(/range/);
  local.setRange3D(held, null, { destination: 7 });
  app.frame(0);
  expect(view(a).projection.far).toBe(60);
  expect(world.stateHash()).toBe(hash);
  const ray = screenRay3D(view(a), 10, 100)!;
  expect(-ray.direction.z * ray.far).toBeCloseTo(60, 10);
  local.show(b, { seconds: 0.2, clock: "real" });
  app.frame(0);
  app.frame(0.1);
  expect(view(b).projection.far).toBeCloseTo(90);
  expect(view(b).range).toMatchObject({ horizonEnd: 70, shadowDistance: 40 });
  local.show(a, { seconds: 0.2 });
  app.frame(0);
  expect(view(a).projection.far).toBeCloseTo(90);
  expect(view(a).range).toMatchObject({ horizonEnd: 70, shadowDistance: 40 });
  render.resize(800, 400, 2);
  app.frame(0);
  expect(view(held, 7)).toBe(original);
  world.set(held, RenderTarget2D, { width: 300 });
  app.frame(0);
  expect(view(held, 7).projection.far).toBe(1000);
  expect(view(held, 7).range).toBeUndefined();
});
