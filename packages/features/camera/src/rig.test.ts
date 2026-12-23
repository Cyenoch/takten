import { describe, expect, test } from "bun:test";
import { defineComponent, defineEvent, f64, type EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessRender, requireView2D, Render } from "@takten/render";
import {
  addTransform,
  PrevGlobalTransform2D,
  Transform2D,
  transformPlugin,
} from "@takten/transform";

import {
  Camera2D,
  cameraPlugin,
  CameraShake,
  CameraTarget,
  CameraZone,
  LocalCamera,
  SHAKES,
} from "./index";

const Walk = defineComponent("Walk", { vx: f64(0), vy: f64(0) });
const Hit = defineEvent(
  "Hit",
  () => ({ target: 0 }),
  (ev) => {
    ev.target = 0;
  },
);
const SIZE = { width: 400, height: 300, pixelRatio: 1 };
const CORNERS = [
  [0, 0],
  [SIZE.width, 0],
  [0, SIZE.height],
  [SIZE.width, SIZE.height],
] as const;

function setup() {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 64 })
      .use(transformPlugin)
      .use(headlessRender({ size: SIZE }))
      .use(cameraPlugin)
      .component(Walk)
      .event(Hit)
      .system("update", "walk", (a) => {
        const q = a.world.query(Transform2D, Walk);
        const [t, walk] = q.cursors;
        return (_world, dt) => {
          for (let i = 0, n = q.count(); i < n; i++) {
            q.seek(i);
            t.x += walk.vx * dt;
            t.y += walk.vy * dt;
          }
        };
      })
      // Something lands a heavy hit in step 3.
      .system("update", "strike", (a) => () => {
        if (a.stepIndex === 2) a.world.events.alloc(Hit).target = 1;
      }),
  );
  const { world } = app;
  const camera = world.spawn();
  addTransform(world, camera);
  world.add(camera, Camera2D);
  const spawn = (x: number, y: number, vx = 0, vy = 0): EntityId => {
    const e = world.spawn();
    addTransform(world, e, { x, y });
    world.add(e, Walk, { vx, vy });
    return e;
  };
  const render = app.get(Render);
  const centre = () => render.screenToWorld(SIZE.width / 2, SIZE.height / 2);
  return { app, world, camera, spawn, render, centre, local: app.get(LocalCamera) };
}

describe("framing a group", () => {
  test("four targets stay in the picture, and the view comes back within a second after one leaves", () => {
    const { app, world, camera, spawn, render } = setup();
    world.set(camera, Camera2D, { group: 1, zoomSmoothing: 0.2, smoothing: 0.1, minZoom: 0.05 });
    const players = [
      spawn(0, 0, -90, -40),
      spawn(20, 0, 130, 10),
      spawn(0, 20, 30, 20),
      spawn(-20, -20, -10, 30),
    ];
    for (const e of players) world.add(e, CameraTarget, { radius: 10 });
    /** The circle of radius 10 around what is drawn: at whole steps, the step before the last one. */
    const onScreen = (e: EntityId) => {
      const { tx, ty } = world.get(e, PrevGlobalTransform2D);
      const from = render.worldToScreen(tx - 10, ty - 10);
      const to = render.worldToScreen(tx + 10, ty + 10);
      const inside = (v: number, max: number) => v >= -1e-6 && v <= max + 1e-6;
      return (
        inside(from.x, SIZE.width) &&
        inside(to.x, SIZE.width) &&
        inside(from.y, SIZE.height) &&
        inside(to.y, SIZE.height)
      );
    };
    for (let i = 0; i < 120; i++) {
      app.frame(1 / 60);
      for (const e of players) expect(onScreen(e)).toBe(true);
    }
    // The furthest one walks off and is no longer a target.
    world.remove(players[1] as EntityId, CameraTarget);
    for (const e of players) world.setField(e, Walk, "vx", 0);
    for (const e of players) world.setField(e, Walk, "vy", 0);
    const zooms: number[] = [];
    for (let i = 0; i < 90; i++) {
      app.frame(1 / 60);
      zooms.push(requireView2D(render.views[0]!).matrix.a);
    }
    const settled = zooms.at(-1) as number;
    // Smooth: no frame closes more than a quarter of the gap, where a cut would close all of it; after 1 s within 2 %.
    const start = zooms[0] as number;
    for (let i = 1; i < zooms.length; i++) {
      expect(Math.abs((zooms[i] as number) - (zooms[i - 1] as number))).toBeLessThan(
        (settled - start) / 4,
      );
    }
    expect(Math.abs((zooms[59] as number) - settled) / settled).toBeLessThan(0.02);
    expect(settled).toBeGreaterThan(start * 1.2);
  });
});

test("the view looks ahead of a moving target, as far as the limit, at any frame rate", () => {
  const run = (fps: number) => {
    const { app, world, camera, spawn, centre } = setup();
    const target = spawn(0, 0, 100, 0);
    world.set(camera, Camera2D, { follow: target, lookahead: 0.15, lookaheadLimit: 0.12 });
    for (let i = 0; i < 2 * fps; i++) app.frame(1 / fps);
    // At whole steps the picture shows the step before the last one.
    return centre().x - (world.getField(target, Transform2D, "x") - 100 / 60);
  };
  // 0.15 s at 100 units/s is 15; the limit is 12 % of 300.
  expect(run(60)).toBeCloseTo(15, 1);
  for (const fps of [30, 120]) expect(run(fps)).toBeCloseTo(run(60), 1);
  const { app, world, camera, spawn, centre } = setup();
  const runner = spawn(0, 0, 1000, 0);
  world.set(camera, Camera2D, { follow: runner, lookahead: 0.15 });
  for (let i = 0; i < 60; i++) app.frame(1 / 60);
  expect(centre().x - (world.getField(runner, Transform2D, "x") - 1000 / 60)).toBeCloseTo(36, 6);
});

test("a real-time camera keeps its look-ahead through a simulation hold", () => {
  const { app, world, camera, spawn, centre, local } = setup();
  const target = spawn(0, 0, 100, 0);
  world.set(camera, Camera2D, { follow: target, lookahead: 0.15 });
  local.setMotion(camera, { clock: "real" });
  for (let i = 0; i < 120; i++) app.frame(1 / 60);
  const position = centre().x;
  expect(position - world.getField(target, Transform2D, "x")).toBeGreaterThan(10);
  const hold = app.time.hold(0);
  app.frame(0.1);
  expect(centre().x).toBeCloseTo(position, 9);
  hold.release();
});

describe("blending to another camera", () => {
  test("the picture moves over without a jump, also when the camera changes again halfway, and never shows outside the bounds", () => {
    const { app, world, camera, local, render } = setup();
    const bounds = { bounded: true, minX: -1000, minY: -500, maxX: 1000, maxY: 500 };
    world.set(camera, Camera2D, { ...bounds, zoom: 2 });
    const cameraAt = (x: number, zoom: number) => {
      const e = world.spawn();
      addTransform(world, e, { x });
      world.add(e, Camera2D, { ...bounds, zoom });
      return e;
    };
    const right = cameraAt(800, 0.5);
    const left = cameraAt(-800, 1);
    local.show(camera);
    app.frame(1 / 60);
    let last = render.screenToWorld(200, 150).x;
    const step = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        app.frame(1 / 60);
        const x = render.screenToWorld(200, 150).x;
        expect(Math.abs(x - last)).toBeLessThan(60);
        last = x;
        for (const [cx, cy] of CORNERS) {
          const p = render.screenToWorld(cx, cy);
          expect(Math.abs(p.x)).toBeLessThanOrEqual(1000 + 1e-6);
          expect(Math.abs(p.y)).toBeLessThanOrEqual(500 + 1e-6);
        }
      }
    };
    local.show(right, { seconds: 1 });
    step(30);
    expect(last).toBeGreaterThan(100);
    local.show(left, { seconds: 1 });
    step(70);
    expect(last).toBeCloseTo(-800, 6);
  });
});

test("a camera with zones goes over to the bounds of the room its target walks into", () => {
  const { app, world, camera, spawn, render } = setup();
  const target = spawn(0, 0, 300, 0);
  world.set(camera, Camera2D, { follow: target, zones: true });
  for (const x of [0, 500]) {
    const room = world.spawn();
    addTransform(world, room, { x });
    world.add(room, CameraZone, { width: 500, height: 400 });
  }
  let last = render.screenToWorld(0, 0).x;
  for (let i = 0; i < 90; i++) {
    app.frame(1 / 60);
    const left = render.screenToWorld(0, 0).x;
    const right = render.screenToWorld(SIZE.width, 0).x;
    expect(left).toBeGreaterThanOrEqual(-250 - 1e-6);
    expect(right).toBeLessThanOrEqual(750 + 1e-6);
    // Cutting over would move it 400 units in one frame.
    expect(Math.abs(left - last)).toBeLessThan(40);
    last = left;
  }
  // In the second room the view is held at its left wall, with the first room out of sight.
  world.setField(target, Walk, "vx", 0);
  for (let i = 0; i < 30; i++) app.frame(1 / 60);
  expect(render.screenToWorld(0, 0).x).toBeGreaterThanOrEqual(250 - 1e-6);
});

describe("shake and kick", () => {
  /** The picture's offset from the camera's centre, each frame. */
  function shaken(
    frames: number,
    start: (local: ReturnType<typeof setup>["local"]) => void,
    fps = 60,
  ) {
    const { app, world, camera, local, centre } = setup();
    world.add(camera, CameraShake, { decay: 0 });
    app.frame(1 / fps);
    start(local);
    return Array.from({ length: frames }, () => {
      app.frame(1 / fps);
      return { ...centre(), transform: world.getField(camera, Transform2D, "x") };
    });
  }

  test("the noise of a shake has no period, and shake and kick together stay within maxOffset", () => {
    const xs = shaken(600, (local) => local.shake(1)).map((p) => p.x);
    const mean = xs.reduce((a, b) => a + b) / xs.length;
    const d = xs.map((x) => x - mean);
    const energy = d.reduce((a, b) => a + b * b, 0);
    // Two sines repeat; this would show as a strong correlation at some lag.
    for (let lag = 30; lag < 300; lag++) {
      let c = 0;
      for (let i = 0; i + lag < d.length; i++) c += (d[i] as number) * (d[i + lag] as number);
      expect(c / energy).toBeLessThan(0.5);
    }
    for (const p of shaken(60, (local) => {
      local.shake(1);
      local.kick(16, 0);
    })) {
      expect(Math.hypot(p.x, p.y)).toBeLessThanOrEqual(16 + 1e-9);
      expect(p.transform).toBe(0);
    }
  });

  test("a kick goes out at once, comes back in about 150 ms, does not swing past, and is the same at any frame rate", () => {
    const at60 = shaken(30, (local) => local.kick(6, 0)).map((p) => p.x);
    expect(at60[0]).toBeGreaterThan(5);
    expect(Math.max(...at60)).toBeLessThanOrEqual(6 + 1e-9);
    expect(Math.abs(at60[8] as number)).toBeLessThan(0.3);
    expect(Math.min(...at60)).toBeGreaterThanOrEqual(-0.6);
    const at120 = shaken(60, (local) => local.kick(6, 0), 120).map((p) => p.x);
    at60.forEach((x, i) => expect(at120[2 * i + 1]).toBeCloseTo(x, 9));
  });

  test("raiseShake takes the strongest request and respects the selected camera's cap", () => {
    const { app, world, camera, local, centre } = setup();
    world.add(camera, CameraShake, { decay: 0 });
    local.setMotion(camera, { maxTrauma: 0.45 });
    local.raiseShake(0.25);
    local.raiseShake(0.35, camera);
    local.raiseShake(0.35, camera);
    app.frame(0);

    const reference = setup();
    reference.world.add(reference.camera, CameraShake, { decay: 0 });
    reference.local.shake(0.35);
    reference.app.frame(0);
    expect(centre()).toEqual(reference.centre());

    local.raiseShake(0.9);
    app.frame(0);
    reference.local.shake(0.1);
    reference.app.frame(0);
    expect(centre().x).toBeCloseTo(reference.centre().x, 9);
    expect(centre().y).toBeCloseTo(reference.centre().y, 9);
  });

  test("invalid trauma is rejected before it reaches the camera", () => {
    const { local } = setup();
    for (const trauma of [NaN, -0.1]) {
      expect(() => local.shake(trauma)).toThrow(/trauma must be finite and nonnegative/);
      expect(() => local.raiseShake(trauma)).toThrow(/trauma must be finite and nonnegative/);
    }
  });

  test("a real-time camera follows and recovers its kick during a simulation hold", () => {
    const { app, world, camera, local, spawn, render } = setup();
    const target = spawn(100, 0);
    const other = world.spawn();
    addTransform(world, other);
    world.add(other, Camera2D, { order: 1 });
    for (const e of [camera, other]) {
      world.set(e, Camera2D, { smoothing: 0.2 });
      world.add(e, CameraShake, { maxRotation: 0 });
      local.follow(target, e);
    }
    local.setMotion(camera, { clock: "real" });
    app.frame(0);
    const hold = app.time.hold(0);
    local.kick(0, 10);
    const centres = () =>
      render.views.map(requireView2D).map((view) => render.screenToWorld(200, 150, view));
    app.frame(0.025);
    const [firstReal, firstScaled] = centres();
    expect(firstReal!.x).toBeGreaterThan(0);
    expect(firstReal!.y).toBeCloseTo(10, 9);
    expect(firstScaled).toEqual({ x: 0, y: 0 });
    app.frame(0.15);
    const [laterReal, laterScaled] = centres();
    expect(laterReal!.x).toBeGreaterThan(firstReal!.x);
    expect(laterReal!.y).toBeLessThan(0.2);
    expect(laterScaled).toEqual(firstScaled!);
    hold.release();
  });

  test("in split screen, shaking the camera of the player who was hit moves only their half", () => {
    const { app, world, camera, local, render } = setup();
    world.set(camera, Camera2D, { viewportWidth: 0.5 });
    const other = world.spawn();
    addTransform(world, other);
    world.add(other, Camera2D, { order: 1, viewportX: 0.5, viewportWidth: 0.5 });
    for (const e of [camera, other]) world.add(e, CameraShake, { decay: 0 });
    app.frame(1 / 60);
    local.kick(6, 0, other);
    app.frame(1 / 60);
    const [left, right] = render.views
      .map(requireView2D)
      .map((view) => render.screenToWorld(view.viewport.x + 100, 150, view));
    expect(left?.x).toBeCloseTo(0, 9);
    expect(right?.x).toBeGreaterThan(5);
  });

  test("a hit shown through onceEvent kicks once, even when a rollback runs its step again", () => {
    const { app, world, camera, local, centre } = setup();
    world.add(camera, CameraShake, { decay: 2 });
    let kicks = 0;
    app.onceEvent(
      Hit,
      (ev) => ev.target,
      () => {
        kicks++;
        local.impact(SHAKES.heavyHit, { direction: { x: 1, y: 0 } });
      },
    );
    app.frame(1 / 60);
    const snapshot = world.snapshot();
    const xs: number[] = [];
    for (let i = 0; i < 20; i++) {
      app.frame(1 / 60);
      xs.push(centre().x);
    }
    expect(kicks).toBe(1);
    expect(Math.max(...xs)).toBeGreaterThan(5);
    // The steps with the hit run again, as after a late input.
    world.restore(snapshot);
    for (let i = 0; i < 20; i++) {
      app.frame(1 / 60);
      expect(Math.abs(centre().x)).toBeLessThan(0.5);
    }
    expect(kicks).toBe(1);
  });

  test("R-9: timeline seek resets camera rigs, zone transitions, trauma/kick, and blend on jumps while advancing springs by stepDt on F10 single-step", () => {
    const { app, world, camera, spawn, local, render, centre } = setup();
    world.add(camera, CameraShake, { decay: 0.2 });
    const hero = spawn(0, 0, 300, 0);
    world.set(camera, Camera2D, { follow: hero, zones: true, lookahead: 0.2 });
    for (const x of [0, 600]) {
      const room = world.spawn();
      addTransform(world, room, { x });
      world.add(room, CameraZone, { width: 500, height: 400 });
    }

    // Capture step 5 in room 0 before walking to room 1 and triggering heavy shake + camera blend.
    for (let i = 0; i < 5; i++) app.frame(1 / 60);
    const snapRoom0 = world.snapshot();
    const stepAtSnap = app.stepIndex;

    for (let i = 0; i < 95; i++) app.frame(1 / 60);
    local.shake(1);
    local.kick(14, -8);
    const altCam = world.spawn();
    addTransform(world, altCam, { x: 900 });
    world.add(altCam, Camera2D);
    local.show(camera);
    local.show(altCam, { seconds: 2 });
    app.frame(1 / 60);
    local.show(camera, { seconds: 2 });
    app.frame(1 / 60);
    expect(render.screenToWorld(0, 0).x).toBeGreaterThan(200);

    // Seek back >80 steps into room 0 while paused: first frame must snap straight to room 0 with 0 shake and 0 blend slide!
    const prevStep = app.stepIndex;
    world.restore(snapRoom0);
    app.setExecutionPhase("paused_idle");
    app.notifyTimelineSeek(stepAtSnap - prevStep);
    app.frame(1 / 60);

    const firstFrameCentre = centre();
    const heroX = world.getField(camera, Transform2D, "x");
    expect(firstFrameCentre.x).toBeCloseTo(heroX, 6);
    expect(firstFrameCentre.y).toBeCloseTo(0, 6);
    expect(render.screenToWorld(0, 0).x).toBeGreaterThanOrEqual(-250 - 1e-6);
    expect(render.screenToWorld(SIZE.width, 0).x).toBeLessThanOrEqual(250 + 1e-6);

    // Pumping more paused frames causes zero drift.
    app.frame(1 / 60);
    expect(centre()).toEqual(firstFrameCentre);

    // Single-step F10 (deltaSteps === 1 in stepping_once) advances kick spring by exact stepDt instead of freezing at dt = 0.
    app.setExecutionPhase("stepping_once");
    local.kick(10, 0);
    app.step();
    app.notifyTimelineSeek(1);
    app.frame(1 / 60);
    const afterKick1 = centre().x - world.getField(camera, Transform2D, "x");
    expect(afterKick1).toBeGreaterThan(2);

    app.step();
    app.notifyTimelineSeek(1);
    app.frame(1 / 60);
    const afterKick2 = centre().x - world.getField(camera, Transform2D, "x");
    expect(afterKick2).not.toBeCloseTo(afterKick1, 4);
  });
});

test("a planar interruption retains clamped framing before kick, with independent transition clocks", () => {
  for (const clock of ["scaled", "real", undefined] as const) {
    const { app, world, camera, local, centre } = setup();
    world.set(camera, Camera2D, { bounded: true, minX: 0, maxX: 800, minY: -500, maxY: 500 });
    world.add(camera, CameraShake);
    const next = world.spawn();
    addTransform(world, next, { x: 400 });
    world.add(next, Camera2D);
    const third = world.spawn();
    addTransform(world, third, { x: 100 });
    world.add(third, Camera2D);
    local.show(camera);
    local.kick(10, 0, camera);
    app.frame(1 / 60);
    expect(centre().x).toBeGreaterThan(200);
    local.show(next, { seconds: 1, clock });
    const hold = app.time.hold(0);
    for (let i = 0; i < 5; i++) app.frame(0.1);
    const expected = clock === "scaled" ? 200 : 300;
    expect(centre().x).toBeCloseTo(expected, 6);
    local.show(third, { seconds: 1 });
    app.frame(0);
    expect(centre().x).toBeCloseTo(expected, 6);
    hold.release();
  }
});
