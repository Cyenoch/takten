import { describe, expect, test } from "bun:test";
import { Read, defineComponent, f64, type EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { MemoryNetwork, blockInput, hostGame, joinGame, netPlugin } from "@takten/net";
import { headlessRender, requireView2D, Render } from "@takten/render";
import { addTransform, DrawnOffsets, Transform2D, transformPlugin } from "@takten/transform";
import { Effect, Scope } from "effect";

import {
  Camera2D,
  CameraShake,
  CameraTarget,
  LocalCamera,
  SHAKES,
  cameraPlugin,
  computeSplitScreenLayout,
  applySplitScreenLayout,
} from "./index";

const Walker = defineComponent("Walker", { vx: f64(0) });

/** Two players walking towards each other, and one camera in the World. */
function machine() {
  const input = blockInput({
    name: "none",
    seats: 2,
    byteLength: 1,
    sample: (_app, _step, out) => out.set([0]),
  });
  const app = buildTestApp(
    createApp({ seed: 1, stepRate: 60, rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(headlessRender({ size: { width: 400, height: 300, pixelRatio: 1 } }))
      .use(cameraPlugin)
      .use(netPlugin({ mode: "rollback", seats: 2, input, version: "test" }))
      .component(Walker)
      .system("update", "walk", (a) => {
        const q = a.world.query(Transform2D, Read(Walker));
        const [t, walker] = q.cursors;
        return (_world, dt) => {
          for (let i = 0, n = q.count(); i < n; i++) {
            q.seek(i);
            t.x += walker.vx * dt;
          }
        };
      }),
  );
  const { world } = app;
  const players = [-100, 100].map((x): EntityId => {
    const e = world.spawn();
    addTransform(world, e, { x });
    world.add(e, Walker, { vx: -x / 10 });
    return e;
  });
  const camera = world.spawn();
  addTransform(world, camera);
  world.add(camera, Camera2D, { smoothing: 0.1 });
  const hashes = new Map<number, number>();
  app.onAfterStep(() => hashes.set(app.stepIndex, world.stateHash()));
  /** The world point at the middle of this device's canvas. */
  const centre = () => {
    const [view] = app.get(Render).views;
    if (!view) throw new Error("no view");
    const { matrix, viewport } = requireView2D(view);
    return (viewport.x + viewport.width / 2 - matrix.tx) / matrix.a;
  };
  return { app, players, camera, hashes, centre };
}

describe("LocalCamera", () => {
  test("each player's camera follows their own player, and the World stays the same on both machines", () => {
    const network = new MemoryNetwork();
    const clock = { now: () => network.now };
    const scope = Scope.makeUnsafe();
    const host = machine();
    Effect.runSync(
      hostGame(host.app, { transport: network.host(), clock }).pipe(Scope.provide(scope)),
    );
    const guest = machine();
    Effect.runSync(
      joinGame(guest.app, { transport: network.join(), clock }).pipe(Scope.provide(scope)),
    );
    for (const [m, own] of [
      [host, 0],
      [guest, 1],
    ] as const) {
      const local = m.app.get(LocalCamera);
      local.show(m.camera);
      local.follow(m.players[own] as EntityId);
    }

    for (let frame = 0; frame < 180; frame++) {
      for (const { app } of [host, guest]) {
        network.advance(1000 / 120);
        app.frame(1 / 60);
      }
    }

    const confirmed = Math.min(host.app.stepIndex, guest.app.stepIndex) - 30;
    const compared = [...host.hashes].filter(
      ([step]) => step < confirmed && guest.hashes.has(step),
    );
    expect(compared.length).toBeGreaterThan(100);
    for (const [step, hash] of compared) expect(guest.hashes.get(step)).toBe(hash);

    const at = (m: typeof host, own: number) =>
      m.app.world.getField(m.players[own] as EntityId, Transform2D, "x");
    expect(Math.abs(host.centre() - at(host, 0))).toBeLessThan(5);
    expect(Math.abs(guest.centre() - at(guest, 1))).toBeLessThan(5);
    expect(guest.centre() - host.centre()).toBeGreaterThan(50);
    for (const m of [host, guest]) {
      expect(m.app.world.getField(m.camera, Transform2D, "x")).toBe(0);
    }
  });

  test.each(["follow", "group"] as const)(
    "a camera with %s shows its target where it is drawn while a network correction is smoothed",
    (how) => {
      const { app, players, camera } = machine();
      const { world } = app;
      const [player] = players as [EntityId];
      const local = app.get(LocalCamera);
      local.show(camera);
      world.setField(camera, Camera2D, "smoothing", 0);
      if (how === "follow") local.follow(player);
      else {
        world.setField(camera, Camera2D, "group", 1);
        world.add(player, CameraTarget);
      }
      app.stepN(2);
      const middle = () => app.get(Render).screenToWorld(200, 150);
      // Half a step, so that the target is drawn between two places.
      app.frame(0.5 / 60);
      const before = middle();
      world.getResource(DrawnOffsets).set(player, { x: 30, y: -12, angle: 0.5 });
      app.frame(0);
      expect(middle().x).toBeCloseTo(before.x + 30);
      expect(middle().y).toBeCloseTo(before.y - 12);
      world.getResource(DrawnOffsets).delete(player);
      app.frame(0);
      expect(middle().x).toBeCloseTo(before.x);
      expect(middle().y).toBeCloseTo(before.y);
    },
  );

  test("supports up to 4 local cameras with independent follow targets, insets, and camera-scoped impact", () => {
    const app = buildTestApp(
      createApp({ seed: 1, stepRate: 60, rollback: true, deterministic: true, maxEntities: 32 })
        .use(transformPlugin)
        .use(headlessRender({ size: { width: 800, height: 600, pixelRatio: 1 } }))
        .use(cameraPlugin),
    );
    const { world } = app;
    const render = app.get(Render);
    const local = app.get(LocalCamera);

    const targets = [
      { x: 100, y: 100 },
      { x: 500, y: 100 },
      { x: 100, y: 500 },
      { x: 500, y: 500 },
    ].map(({ x, y }) => {
      const e = world.spawn();
      addTransform(world, e, { x, y });
      return e;
    });

    const cams = targets.map((_, idx) => {
      const c = world.spawn();
      addTransform(world, c, { x: 0, y: 0 });
      world.add(c, Camera2D, { order: idx });
      world.add(c, CameraShake, { decay: 0 });
      return c;
    });

    // Extra camera in the world that must not render when local.show(cams) selects the 4 player cameras.
    const unusedCam = world.spawn();
    addTransform(world, unusedCam, { x: 9999, y: 9999 });
    world.add(unusedCam, Camera2D, { order: 99 });

    applySplitScreenLayout(world, cams, computeSplitScreenLayout(4, 800, 600));
    local.show(cams);
    expect(local.camera).toBeNull();
    expect(local.cameras).toEqual(cams);

    for (let i = 0; i < 4; i++) {
      local.follow(targets[i]!, cams[i]!);
    }
    local.insets = { top: 20, right: 0, bottom: 0, left: 0 };
    local.setInsets({ top: 0, right: 0, bottom: 40, left: 20 }, cams[0]!);
    local.setInsets({ top: 0, right: 40, bottom: 0, left: 0 }, cams[1]!);

    app.step();
    const hashBefore = world.stateHash();
    app.frame(0);
    expect(world.stateHash()).toBe(hashBefore);
    expect(render.views).toHaveLength(4);

    // cam[0] viewport [0,0,400,300]: canvas top=20 + local bottom=40, left=20 -> free center is x=(20+400)/2=210, y=(20+260)/2=140.
    const p0 = render.worldToScreen(100, 100, requireView2D(render.views[0]!));
    expect(p0.x).toBeCloseTo(210, 6);
    expect(p0.y).toBeCloseTo(140, 6);

    // cam[1] viewport [400,0,400,300]: canvas top=20 + local right=40 -> free center is x=(400+760)/2=580, y=(20+300)/2=160.
    const p1 = render.worldToScreen(500, 100, requireView2D(render.views[1]!));
    expect(p1.x).toBeCloseTo(580, 6);
    expect(p1.y).toBeCloseTo(160, 6);

    // cam[2] viewport [0,300,400,300]: canvas top=20 does not reach y>=300 -> center at (200, 450).
    const p2 = render.worldToScreen(100, 500, requireView2D(render.views[2]!));
    expect(p2.x).toBeCloseTo(200, 6);
    expect(p2.y).toBeCloseTo(450, 6);

    // cam[3] viewport [400,300,400,300] -> center at (600, 450).
    const p3 = render.worldToScreen(500, 500, requireView2D(render.views[3]!));
    expect(p3.x).toBeCloseTo(600, 6);
    expect(p3.y).toBeCloseTo(450, 6);

    // Camera-scoped impact moves only cam[1], leaving cam[0], cam[2], cam[3] steady.
    local.impact(SHAKES.heavyHit, { direction: { x: 1, y: 0 }, camera: cams[1]! });
    app.frame(1 / 60);
    const viewCentreWorld = (idx: number) => {
      const view = requireView2D(render.views[idx]!);
      return render.screenToWorld(
        view.viewport.x + view.viewport.width / 2,
        view.viewport.y + view.viewport.height / 2,
        view,
      );
    };
    expect(Math.hypot(viewCentreWorld(0).x - 90, viewCentreWorld(0).y - 110)).toBeLessThan(1e-6);
    expect(Math.hypot(viewCentreWorld(2).x - 100, viewCentreWorld(2).y - 500)).toBeLessThan(1e-6);
    expect(Math.hypot(viewCentreWorld(3).x - 500, viewCentreWorld(3).y - 500)).toBeLessThan(1e-6);
    expect(Math.hypot(viewCentreWorld(1).x - 520, viewCentreWorld(1).y - 90)).toBeGreaterThan(2);

    // Cameras themselves stay at origin in World.
    for (const c of cams) {
      expect(world.getField(c, Transform2D, "x")).toBe(0);
      expect(world.getField(c, Transform2D, "y")).toBe(0);
    }
  });

  test("show(cams) preserves follow state for cameras that remain shown and validates multi-camera edges", () => {
    const app = buildTestApp(
      createApp({ seed: 1, stepRate: 60, maxEntities: 32 })
        .use(transformPlugin)
        .use(headlessRender({ size: { width: 800, height: 600, pixelRatio: 1 } }))
        .use(cameraPlugin),
    );
    const { world } = app;
    const render = app.get(Render);
    const local = app.get(LocalCamera);

    expect(() => local.show([])).toThrow(/at least one camera/);

    const p1 = world.spawn();
    addTransform(world, p1, { x: 1000, y: 500 });
    const p2 = world.spawn();
    addTransform(world, p2, { x: -800, y: 400 });
    const p3 = world.spawn();
    addTransform(world, p3, { x: 300, y: -300 });

    const cams = [0, 1, 2].map((order) => {
      const c = world.spawn();
      addTransform(world, c, { x: 0, y: 0 });
      world.add(c, Camera2D, { order, smoothing: 0.5 });
      return c;
    });
    const [c1, c2, c3] = cams as [EntityId, EntityId, EntityId];

    local.show([c1, c2]);
    expect(() => local.follow(p1)).toThrow(/choose one first or pass a camera/);

    local.follow(p1, c1);
    local.follow(p2, c2);
    local.follow(p3, c3);
    local.setInsets({ top: 0, right: 0, bottom: 40, left: 0 }, c1);
    local.setInsets({ top: 0, right: 0, bottom: 20, left: 0 }, c2);

    // Advance several frames so smoothed cameras settle away from (0, 0).
    for (let i = 0; i < 60; i++) app.frame(1 / 60);
    const c1Before = render.screenToWorld(400, 300, requireView2D(render.views[0]!));
    const c2Before = render.screenToWorld(400, 300, requireView2D(render.views[1]!));
    expect(c1Before.x).toBeGreaterThan(700);
    expect(c2Before.x).toBeLessThan(-500);

    // P3 joins (or resize re-invokes show): c1 and c2 keep their smoothed centre instead of snapping to (0, 0).
    local.show([c1, c2, c3]);
    app.frame(0);
    const c1After = render.screenToWorld(400, 300, requireView2D(render.views[0]!));
    const c2After = render.screenToWorld(400, 300, requireView2D(render.views[1]!));
    expect(c1After.x).toBeCloseTo(c1Before.x, 6);
    expect(c2After.x).toBeCloseTo(c2Before.x, 6);

    // Clearing follow and insets on one camera leaves the others untouched.
    local.follow(null, c1);
    local.setInsets(null, c1);
    expect(local.getInsets(c1)).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
    expect(local.getInsets(c2)).toEqual({ top: 0, right: 0, bottom: 20, left: 0 });
    app.frame(0);
    const c1Reset = render.screenToWorld(400, 300, requireView2D(render.views[0]!));
    const c2Kept = render.screenToWorld(400, 300, requireView2D(render.views[1]!));
    expect(c1Reset.x).toBeCloseTo(0, 6);
    expect(c2Kept.x).toBeCloseTo(c2Before.x, 6);
  });
});
