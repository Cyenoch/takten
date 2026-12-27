import { expect, test } from "bun:test";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";

import { Platform, type DisplayMetrics } from "@takten/platform";
import { headlessPlatform } from "@takten/platform/headless";
import { physics3dPlugin, RigidBody3D, Collider3D } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessRender, Render, RenderTarget2D, type View3D, type ViewRef } from "@takten/render";
import {
  addTransform3D,
  ChildOf,
  sampleTransform3D,
  transform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect } from "effect";

import {
  Camera3D,
  camera3D,
  cameraPlugin,
  CameraRig3D,
  CameraShake,
  cameraShot3D,
  LocalCamera,
  renderedView,
  Visibility,
  VisibilityNotifier3D,
  type VisibilityChange3D,
} from "./index";

const defaultDisplay: DisplayMetrics = {
  width: 1920,
  height: 1080,
  devicePixelRatio: 2,
  physicalDpi: 100,
  deviceClass: "desktop",
};

const withDisplay = <A, E, R>(metrics: () => DisplayMetrics, body: Effect.Effect<A, E, R>) =>
  body.pipe(
    Effect.provideServiceEffect(
      Platform,
      Effect.map(Platform, (platform) => ({ ...platform, getDisplay: metrics })),
    ),
  );

function as3D(view: unknown): View3D {
  if (!view || (view as View3D).kind !== "3d") throw new Error("expected View3D");
  return view as View3D;
}

test("Same numeric camera in two Worlds: isolates impulse3D, protects near corners, and excludes textures from canvas broadcast", async () => {
  await runTest(
    withDisplay(
      () => defaultDisplay,
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp({ maxEntities: 64, presentationEntities: 64, rollback: true })
            .use(transformPlugin)
            .use(transform3D())
            .use(physics3dPlugin({ backend: rapierPhysics3d() }))
            .use(headlessRender({ size: { width: 800, height: 600, pixelRatio: 1 } }))
            .use(cameraPlugin)
            .use(camera3D()),
        );

        // Spawn subject and seat 0 + seat 1 canvas cameras in game World, plus a colliding-ID camera in presentation World
        const subject = app.world.spawn();
        addTransform3D(app.world, subject, { x: 0, y: 0, z: 0 });
        const gameCam = app.world.spawn();
        addTransform3D(app.world, gameCam, { x: 0, y: 0, z: 5 });
        app.world.add(gameCam, Camera3D, {
          projection: "perspective",
          fovY: Math.PI / 3,
          near: 0.2,
          far: 100,
          viewportX: 0,
          viewportWidth: 0.5,
        });
        app.world.add(gameCam, CameraRig3D, {
          subject,
          mode: "follow",
          offsetX: 0.2,
          offsetY: 0,
          offsetZ: 5,
          protect: true,
          margin: 0.05,
        });
        app.world.add(gameCam, CameraShake, {
          maxOffset: 5,
          maxRotation: 0.2,
          maxDolly: 2,
          depthMetres: 5,
        });

        const seat1Cam = app.world.spawn();
        addTransform3D(app.world, seat1Cam, { x: -10, y: 0, z: 5 });
        app.world.add(seat1Cam, Camera3D, {
          order: 1,
          projection: "perspective",
          fovY: Math.PI / 3,
          near: 0.2,
          far: 100,
          viewportX: 0.5,
          viewportWidth: 0.5,
        });
        app.world.add(seat1Cam, CameraShake, { maxOffset: 5, maxRotation: 0.2 });

        // Texture camera in presentation World with the EXACT same numeric EntityId as `subject` or `gameCam`
        const presDummy = app.presentation.spawn();
        addTransform3D(app.presentation, presDummy);
        const presTexCam = app.presentation.spawn();
        expect(presTexCam).toBe(gameCam); // Colliding numeric ID across Worlds!
        addTransform3D(app.presentation, presTexCam, { x: 0, y: 0, z: 5 });
        app.presentation.add(presTexCam, Camera3D, {
          projection: "orthographic",
          height: 10,
          near: 0.2,
          far: 100,
        });
        app.presentation.add(presTexCam, RenderTarget2D, {
          texture: 77,
          width: 256,
          height: 256,
        });
        app.presentation.add(presTexCam, CameraShake, { maxOffset: 5, maxRotation: 0.2 });

        const local = app.get(LocalCamera);
        local.setSeat(gameCam, 0);
        local.setSeat(seat1Cam, 1);
        const wall = app.world.spawn();
        addTransform3D(app.world, wall, { x: 1.1, z: 2.5 });
        app.world.add(wall, RigidBody3D, { type: "fixed" });
        app.world.add(wall, Collider3D, { hx: 0.1, hy: 10, hz: 5 });

        // First frame publishes baselines
        app.frame(1 / 60);
        const baseGame = as3D(renderedView(app, { world: app.world, camera: gameCam }));
        const baseSeat1 = as3D(renderedView(app, { world: app.world, camera: seat1Cam }));
        const baseTex = as3D(
          renderedView(app, { world: app.presentation, camera: presTexCam, destination: 77 }),
        );
        expect(cameraShot3D(baseGame)?.status).toBe("clear");
        expect(baseGame.pose.m03).toBeCloseTo(0.2, 4);
        expect(baseSeat1.pose.m03).toBeCloseTo(-10, 4);
        expect(baseTex.pose.m03).toBeCloseTo(0, 4);

        // Targeted impulse3D toward wall (+X) on seat 0 of game World only
        local.impulse3D({
          target: { world: "game", entity: gameCam, seat: 0 },
          trauma: 0,
          kick: { x: 4, y: 0, z: 0.5 },
          roll: 0,
          clock: "scaled",
        });
        app.frame(0.025);

        const afterGame = as3D(renderedView(app, { world: app.world, camera: gameCam }));
        const afterSeat1 = as3D(renderedView(app, { world: app.world, camera: seat1Cam }));
        const afterTex = as3D(
          renderedView(app, { world: app.presentation, camera: presTexCam, destination: 77 }),
        );

        // Only seat 0 moved; seat 1 and presentation texture with same numeric ID stayed still!
        expect(afterGame.pose.m03).toBeGreaterThan(baseGame.pose.m03);
        // Wall protection at x = 1.0 constrains the displaced eye + near-plane half-width + margin
        const shot = cameraShot3D(afterGame)!;
        expect(shot.status).toBe("constrained");
        expect(shot.collider).toBe(wall);
        expect(shot.eye.x).toBe(afterGame.pose.m03);
        expect(afterGame.pose.m03 + shot.nearWidth / 2 + shot.margin).toBeLessThanOrEqual(
          1.0 + 1e-4,
        );
        expect(afterSeat1.pose.m03).toBeCloseTo(baseSeat1.pose.m03, 8);
        expect(afterTex.pose.m03).toBeCloseTo(baseTex.pose.m03, 8);

        // Canvas broadcast shake() moves canvas views but EXCLUDES the texture camera
        local.presentation.shake(1);
        local.shake(0.8);
        app.frame(0.025);
        const afterBroadcastTex = as3D(
          renderedView(app, { world: app.presentation, camera: presTexCam, destination: 77 }),
        );
        expect(afterBroadcastTex.pose.m03).toBeCloseTo(baseTex.pose.m03, 8);
        expect(afterBroadcastTex.pose.m13).toBeCloseTo(baseTex.pose.m13, 8);
      }),
    ),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
});

test("Hold and reduce motion: real clock advances while scaled holds, reducedMotion clears immediately, restore clears stale trauma", async () => {
  let currentDisplay = { ...defaultDisplay, reducedMotion: false };
  await runTest(
    withDisplay(
      () => currentDisplay,
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp({ maxEntities: 32, rollback: true })
            .use(transformPlugin)
            .use(transform3D())
            .use(headlessRender({ size: { width: 800, height: 600, pixelRatio: 1 } }))
            .use(cameraPlugin)
            .use(camera3D()),
        );
        const cam = app.world.spawn();
        addTransform3D(app.world, cam, { x: 0, y: 0, z: 10 });
        app.world.add(cam, Camera3D, {
          projection: "orthographic",
          height: 10,
          near: 0.1,
          far: 100,
        });
        app.world.add(cam, CameraShake, {
          decay: 2,
          maxOffset: 4,
          maxRotation: 0.2,
          maxDolly: 2,
        });
        const local = app.get(LocalCamera);
        const ref: ViewRef = { world: "game", entity: cam, seat: 0 };

        app.frame(1 / 60);
        const snapshot = app.world.snapshot();

        // Start a scaled kick (+X) and a real kick (+Y)
        local.impulse3D({
          target: ref,
          trauma: 0,
          kick: { x: 2, y: 0, z: 0 },
          roll: 0,
          clock: "scaled",
        });
        local.impulse3D({
          target: ref,
          trauma: 0,
          kick: { x: 0, y: 2, z: 0 },
          roll: 0,
          clock: "real",
        });
        // Advance both slightly
        app.frame(0.025);
        const atPeak = as3D(renderedView(app, { world: app.world, camera: cam }));
        expect(atPeak.pose.m03).toBeGreaterThan(1.5);
        expect(atPeak.pose.m13).toBeGreaterThan(1.5);

        // Hold simulation time (dt = 0, realDt > 0)
        const hold = app.time.hold(0);
        for (let i = 0; i < 6; i++) app.frame(0.025);
        const duringHold = as3D(renderedView(app, { world: app.world, camera: cam }));
        // Scaled X stayed frozen while Real Y decayed toward 0!
        expect(duringHold.pose.m03).toBeCloseTo(atPeak.pose.m03, 6);
        expect(duringHold.pose.m13).toBeLessThan(atPeak.pose.m13 * 0.5);
        hold.release();

        // Enable reduced motion during recovery -> clears ALL residual motion on that exact frame
        currentDisplay = { ...currentDisplay, reducedMotion: true };
        app.frame(0.025);
        const cleared = as3D(renderedView(app, { world: app.world, camera: cam }));
        expect(cleared.pose.m03).toBe(0);
        expect(cleared.pose.m13).toBe(0);

        // Re-enable motion -> no old trauma/kick comes back!
        currentDisplay = { ...currentDisplay, reducedMotion: false };
        app.frame(0.025);
        const afterReenable = as3D(renderedView(app, { world: app.world, camera: cam }));
        expect(afterReenable.pose.m03).toBe(0);
        expect(afterReenable.pose.m13).toBe(0);

        const texture = app.world.spawn();
        addTransform3D(app.world, texture);
        app.world.add(texture, Camera3D);
        app.world.add(texture, CameraShake);
        app.world.add(texture, RenderTarget2D, {
          texture: 7,
          width: 128,
          height: 128,
          everyFrames: 0,
        });
        app.frame(0);
        local.impulse3D({
          target: { world: "game", entity: texture, seat: 0, destination: 7 },
          trauma: 0,
          kick: { x: 1, y: 0, z: 0 },
          roll: 0,
          clock: "real",
        });
        app.frame(0.025);
        currentDisplay = { ...currentDisplay, reducedMotion: true };
        app.frame(0.025);
        currentDisplay = { ...currentDisplay, reducedMotion: false };
        app.world.set(texture, RenderTarget2D, { everyFrames: 1 });
        app.frame(0.025);
        expect(as3D(renderedView(app, { camera: texture, destination: 7 })).pose.m03).toBe(0);

        // Queue trauma, then restore timeline before/during recovery -> zero stale trauma
        local.impulse3D({
          target: ref,
          trauma: 1,
          kick: { x: 3, y: 0, z: 0 },
          roll: 0.1,
          clock: "scaled",
        });
        app.world.restore(snapshot);
        app.frame(0.025);
        const afterRestore = as3D(renderedView(app, { world: app.world, camera: cam }));
        expect(afterRestore.pose.m03).toBe(0);
        expect(afterRestore.pose.m13).toBe(0);
      }),
    ),
    headlessPlatform(),
  );
});

test("Near-plane box and split views: nonuniform box, enclosing eye, masks, explicit target and aggregate canvas visibility", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 64, rollback: true })
      .use(transformPlugin)
      .use(transform3D())
      .use(headlessRender({ size: { width: 800, height: 400, pixelRatio: 1 } }))
      .use(cameraPlugin)
      .use(camera3D()),
  );
  const { world } = app;
  const vis = app.get(Visibility);
  const local = app.get(LocalCamera);
  const events: VisibilityChange3D[] = [];
  vis.onChange3D((ev) => events.push(ev));

  // Two split canvas cameras (left and right) + one explicit texture camera (layer mask bit 1)
  const leftCam = world.spawn();
  addTransform3D(world, leftCam, { x: 0, y: 0, z: 5 });
  world.add(leftCam, Camera3D, {
    order: 0,
    projection: "perspective",
    fovY: Math.PI / 3,
    near: 1,
    far: 20,
    viewportX: 0,
    viewportWidth: 0.5,
    layerMask: 0b01,
  });
  local.setSeat(leftCam, 0);

  const rightCam = world.spawn();
  addTransform3D(world, rightCam, { x: 20, y: 0, z: 5 });
  world.add(rightCam, Camera3D, {
    order: 1,
    projection: "perspective",
    fovY: Math.PI / 3,
    near: 1,
    far: 20,
    viewportX: 0.5,
    viewportWidth: 0.5,
    layerMask: 0b01,
  });
  local.setSeat(rightCam, 1);

  const texCam = world.spawn();
  addTransform3D(world, texCam, { x: 0, y: 0, z: 5 });
  world.add(texCam, Camera3D, {
    projection: "orthographic",
    height: 10,
    near: 1,
    far: 20,
    layerMask: 0b11,
  });
  world.add(texCam, RenderTarget2D, { texture: 42, width: 128, height: 128 });

  const leftRef: ViewRef = { world: "game", entity: leftCam, seat: 0 };
  const rightRef: ViewRef = { world: "game", entity: rightCam, seat: 1 };
  const texRef: ViewRef = { world: "game", entity: texCam, seat: 0, destination: 42 };

  // Nonuniformly scaled box straddling the near plane (z=4) AND enclosing the eye (z=5) of leftCam & texCam
  const box = world.spawn();
  addTransform3D(world, box, { x: 0, y: 0, z: 4.5, scaleX: 1, scaleY: 1, scaleZ: 3 });
  world.add(box, VisibilityNotifier3D, { hx: 0.5, hy: 0.5, hz: 0.5, mask: 0b11 });
  const boxRef = { world: "game", entity: box } as const;

  // Mask-excluded subject: only visible on layer bit 1 (texCam only, NOT canvas!)
  const texOnly = world.spawn();
  addTransform3D(world, texOnly, { x: 0, y: 0, z: 0 });
  world.add(texOnly, VisibilityNotifier3D, { hx: 0.5, hy: 0.5, hz: 0.5, mask: 0b10 });
  const texOnlyRef = { world: "game", entity: texOnly } as const;

  app.step();
  app.frame(1 / 60);

  // Box intersects leftCam and texCam (even though it encloses the eye and straddles near!), not rightCam
  expect(vis.visible3D(boxRef, leftRef)).toBe(true);
  expect(vis.visible3D(boxRef, rightRef)).toBe(false);
  expect(vis.visible3D(boxRef, texRef)).toBe(true);
  expect(vis.visible3D(boxRef)).toBe(true); // aggregate canvas = true

  // texOnly is visible in texCam, NOT in aggregate canvas!
  expect(vis.visible3D(texOnlyRef, texRef)).toBe(true);
  expect(vis.visible3D(texOnlyRef)).toBe(false);

  // Move box so it spans both leftCam and rightCam? Move it to rightCam only (x = 20, z = 0)
  events.length = 0;
  addTransform3D(world, box, { x: 20, y: 0, z: 0, scaleX: 1, scaleY: 1, scaleZ: 1 });
  app.step();
  app.frame(1 / 60);
  expect(vis.visible3D(boxRef, leftRef)).toBe(false);
  expect(vis.visible3D(boxRef, rightRef)).toBe(true);
  expect(vis.visible3D(boxRef, texRef)).toBe(false);
  expect(vis.visible3D(boxRef)).toBe(true); // still in rightCam!

  // Move box out of rightCam too, while putting it back in texCam's range only? Move rightCam away
  addTransform3D(world, box, { x: 0, y: 0, z: 0 });
  world.setField(box, VisibilityNotifier3D, "mask", 0b10); // excluded from canvas, kept in texCam!
  app.step();
  app.frame(1 / 60);
  expect(vis.visible3D(boxRef, rightRef)).toBe(false);
  expect(vis.visible3D(boxRef)).toBe(false); // aggregate clears after last canvas exit!
  expect(vis.visible3D(boxRef, texRef)).toBe(true); // explicit target retains its own state!
});

test("Replace an observed subject: exit on destroy, slot reuse, silent restore, and unsubscribe", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 32, rollback: true })
      .use(transformPlugin)
      .use(transform3D())
      .use(headlessRender({ size: { width: 400, height: 300, pixelRatio: 1 } }))
      .use(cameraPlugin)
      .use(camera3D()),
  );
  const { world } = app;
  const vis = app.get(Visibility);

  const cam = world.spawn();
  addTransform3D(world, cam, { x: 0, y: 0, z: 5 });
  world.add(cam, Camera3D, { projection: "perspective", fovY: Math.PI / 3, near: 0.5, far: 50 });

  const first = world.spawn();
  addTransform3D(world, first, { x: 0, y: 0, z: 0 });
  world.add(first, VisibilityNotifier3D, { hx: 0.5, hy: 0.5, hz: 0.5 });

  const log: VisibilityChange3D[] = [];
  const unsub = vis.onChange3D((ev) => log.push(ev));

  app.step();
  app.frame(1 / 60);
  expect(log).toHaveLength(1);
  expect(log[0]!.subject).toEqual({ world: "game", entity: first });
  expect(log[0]!.visible).toBe(true);
  const snapWithFirst = world.snapshot();

  // Destroy `first` -> exactly one exit for `first`
  log.length = 0;
  world.destroyImmediate(first);
  expect(log).toHaveLength(1);
  expect(log[0]!.subject).toEqual({ world: "game", entity: first });
  expect(log[0]!.visible).toBe(false);
  expect(vis.visible3D({ world: "game", entity: first })).toBe(false);

  // Reuse the slot with a new entity -> distinct generational EntityId enters independently
  const second = world.spawn();
  expect(second).not.toBe(first);
  addTransform3D(world, second, { x: 0, y: 0, z: 0 });
  world.add(second, VisibilityNotifier3D, { hx: 0.5, hy: 0.5, hz: 0.5 });
  log.length = 0;
  app.step();
  app.frame(1 / 60);
  expect(log).toHaveLength(1);
  expect(log[0]!.subject).toEqual({ world: "game", entity: second });
  expect(log[0]!.visible).toBe(true);

  // Restore back to `snapWithFirst` -> rebuilds baseline silently with zero synthetic edges!
  log.length = 0;
  app.get(Render).resize(0, 0, 1);
  world.restore(snapWithFirst);
  app.frame(0);
  app.get(Render).resize(800, 400, 1);
  app.frame(1 / 60);
  expect(log).toHaveLength(0);
  expect(vis.visible3D({ world: "game", entity: first })).toBe(true);
  expect(vis.visible3D({ world: "game", entity: second })).toBe(false);

  // Unsubscribe stops all further callbacks
  unsub();
  addTransform3D(world, first, { x: 100, y: 0, z: 0 });
  app.step();
  app.frame(1 / 60);
  expect(vis.visible3D({ world: "game", entity: first })).toBe(false);
  expect(log).toHaveLength(0);
});

test("visibility separates a rotated box at a frustum corner and follows a relocated sparse row", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 32 })
      .use(transformPlugin)
      .use(transform3D())
      .use(headlessRender({ size: { width: 400, height: 400, pixelRatio: 1 } }))
      .use(cameraPlugin)
      .use(camera3D()),
  );
  const { world } = app;
  const visibility = app.get(Visibility);
  const camera = world.spawn();
  addTransform3D(world, camera, { z: 5 });
  world.add(camera, Camera3D, { projection: "orthographic", height: 10, near: 1, far: 20 });

  // A 45-degree diamond reaches past both planes but misses their common corner.
  const corner = world.spawn();
  addTransform3D(world, corner, { x: 5.8, y: 5.8, qz: 0.3826834323650898, qw: 0.9238795325112867 });
  world.add(corner, VisibilityNotifier3D, { hx: Math.SQRT1_2, hy: Math.SQRT1_2 });
  const edge = world.spawn();
  addTransform3D(world, edge, { x: 5.4 });
  world.add(edge, VisibilityNotifier3D, { hx: 0.5 });
  const subject = { world: "game", entity: edge } as const;
  app.step();
  app.frame(0);
  expect(visibility.visible3D({ world: "game", entity: corner })).toBe(false);
  expect(visibility.visible3D(subject)).toBe(true);

  world.remove(corner, VisibilityNotifier3D);
  world.setField(edge, VisibilityNotifier3D, "hx", 0.2);
  app.frame(0);
  expect(visibility.visible3D(subject)).toBe(false);
  world.setField(edge, VisibilityNotifier3D, "hx", 0.6);
  app.frame(0);
  expect(visibility.visible3D(subject)).toBe(true);
});

test("Performance: 200 static VisibilityNotifier3D entities across two spatial views stays well within budget", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 512 })
      .use(transformPlugin)
      .use(transform3D())
      .use(headlessRender({ size: { width: 1280, height: 720, pixelRatio: 1 } }))
      .use(cameraPlugin)
      .use(camera3D()),
  );
  const { world } = app;
  const camA = world.spawn();
  addTransform3D(world, camA, { x: 0, y: 0, z: 20 });
  world.add(camA, Camera3D, {
    order: 0,
    projection: "perspective",
    fovY: Math.PI / 3,
    near: 0.5,
    far: 100,
    viewportX: 0,
    viewportWidth: 0.5,
  });
  const camB = world.spawn();
  addTransform3D(world, camB, { x: 10, y: 0, z: 20 });
  world.add(camB, Camera3D, {
    order: 1,
    projection: "perspective",
    fovY: Math.PI / 3,
    near: 0.5,
    far: 100,
    viewportX: 0.5,
    viewportWidth: 0.5,
  });
  for (let i = 0; i < 200; i++) {
    const e = world.spawn();
    addTransform3D(world, e, {
      x: ((i % 20) - 10) * 3,
      y: (Math.floor(i / 20) - 5) * 2,
      z: (i % 7) * 4 - 10,
    });
    world.add(e, VisibilityNotifier3D, { hx: 0.5, hy: 0.5, hz: 0.5 });
  }
  app.step();
  const render = app.get(Render);
  for (let i = 0; i < 100; i++) app.frame(0);
  expect(render.displayedViews).toHaveLength(2);
  // Median of batches keeps individual GC pauses out of the steady-state frame budget.
  const batches = Array.from({ length: 7 }, () => {
    const start = performance.now();
    for (let i = 0; i < 100; i++) app.frame(0);
    expect(render.lastFramePresents).toBe(1);
    return (performance.now() - start) / 100;
  });
  expect(batches.sort((a, b) => a - b)[3]!).toBeLessThan(0.15);
});

test("visibility samples a newly parented subject before the first fixed step", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 32 })
      .use(transformPlugin)
      .use(transform3D())
      .use(headlessRender({ size: { width: 800, height: 400, pixelRatio: 1 } }))
      .use(cameraPlugin)
      .use(camera3D()),
  );
  const { world } = app;
  const cam = world.spawn(),
    parent = world.spawn(),
    child = world.spawn();
  addTransform3D(world, cam, { z: 5 });
  world.add(cam, Camera3D);
  addTransform3D(world, parent, { x: 50 });
  addTransform3D(world, child);
  world.add(child, VisibilityNotifier3D);
  world.relate(child, ChildOf, parent);
  app.frame(0);
  expect(sampleTransform3D(world, child, 0).m03).toBe(50);
  expect(app.get(Visibility).visible3D({ world: "game", entity: child })).toBe(false);
});
