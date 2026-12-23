import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  BodyType,
  Collider2D,
  Physics2D,
  physics2dPlugin,
  RigidBody2D,
  ShapeKind,
  Velocity2D,
  box,
  capsule,
  chain,
  circle,
  polygon,
} from "@takten/physics2d";
import { DebugDraw } from "@takten/render";
import { addTransform, ChildOf, Transform2D, transformPlugin } from "@takten/transform";
import { describe, expect, test } from "bun:test";

import { Effect } from "effect";

import { backendOf } from "../../../../../backends/physics2d-rapier/src/backend";
import { newInstance } from "../../../../../backends/physics2d-rapier/src/testing/instances";
import { canvasColor } from "../viewport/colors";
import { detectPausedOverlaps, drawPhysicsOverlaps, pushOutEntityByMtv } from "./physicsOverlap";
import { Timeline, type Write } from "./timeline";

function createOverlapPhysicsGame() {
  const timeline = new Timeline({ inputs: [], contentHash: "a", codeHash: "b" });
  const rawBackend = backendOf(newInstance());
  let wasmStepCalls = 0;
  const instrumentedBackend: typeof rawBackend = {
    ...rawBackend,
    create: (app) =>
      Effect.map(rawBackend.create(app), (device) => {
        const origStep = device.step.bind(device);
        device.step = (dt: number) => {
          wasmStepCalls++;
          origStep(dt);
        };
        return device;
      }),
  };

  const builder = createApp()
    .use(transformPlugin)
    .use(
      physics2dPlugin({
        backend: instrumentedBackend,
        settings: { gravityX: 0, gravityY: 980, sleepTime: 0.1 },
      }),
    )
    .beforeStep("input.sample", () => () => {});
  for (const plugin of timeline.plugins) builder.use(plugin);

  const app = buildTestApp(builder);
  const { world } = app;

  const floor = world.spawn();
  addTransform(world, floor, { x: 0, y: 20 });
  world.add(floor, Collider2D, { halfWidth: 100, halfHeight: 10 });

  const player = world.spawn();
  addTransform(world, player, { x: 0, y: 0 });
  world.add(player, RigidBody2D, { type: BodyType.Dynamic, canSleep: true });
  world.add(player, Velocity2D);
  world.add(player, Collider2D, { halfWidth: 10, halfHeight: 10 });

  const neighbor = world.spawn();
  addTransform(world, neighbor, { x: 0, y: -20 });
  world.add(neighbor, RigidBody2D, { type: BodyType.Dynamic, canSleep: true });
  world.add(neighbor, Velocity2D);
  world.add(neighbor, Collider2D, { halfWidth: 10, halfHeight: 10 });

  timeline.begin(app);
  return {
    app,
    timeline,
    floor,
    player,
    neighbor,
    physics: app.get(Physics2D),
    stepCalls: () => wasmStepCalls,
  };
}

describe("Deliverable 2: Paused physics overlap preview and one-click MTV push-out", () => {
  test("preview and push-out follow the physics frame under a rotated, non-uniform hierarchy", () => {
    const { app, physics, player } = createOverlapPhysicsGame();
    const { world } = app;
    const stretch = world.spawn();
    addTransform(world, stretch, { scaleX: 3 });
    const turn = world.spawn();
    addTransform(world, turn, { rotation: Math.PI / 4 });
    world.relate(turn, ChildOf, stretch);
    world.relate(player, ChildOf, turn);
    world.setField(player, Transform2D, "x", 2 * Math.SQRT2);
    world.setField(player, Transform2D, "rotation", -Math.PI / 4);
    world.setField(player, Transform2D, "scaleX", -1);
    world.setField(player, Collider2D, "offsetY", 1);
    const preview = detectPausedOverlaps(world, physics, [player]).items[0]!;
    expect(preview.originY).toBeCloseTo(6);
    expect(preview.mtvY).toBeCloseTo(-7);
    expect(pushOutEntityByMtv(world, physics, player).moved).toBe(true);
    expect(detectPausedOverlaps(world, physics, [player]).items).toHaveLength(0);
  });

  test("an unfinished self-crossing polygon disables paused queries until repaired", () => {
    const { app, physics, player } = createOverlapPhysicsGame();
    const { world } = app;
    world.setField(player, Transform2D, "y", 6);
    const star = world.spawn();
    addTransform(world, star, { x: 400 });
    world.add(star, Collider2D, polygon([0, -10, 6, 8, -10, -3, 10, -3, -6, 8]));
    expect(detectPausedOverlaps(world, physics, [player]).items).toEqual([]);
    expect(pushOutEntityByMtv(world, physics, player).moved).toBe(false);
    world.remove(star, Collider2D);
    world.add(star, Collider2D, polygon([0, -10, -10, 0, 0, 10, 10, 0]));
    expect(detectPausedOverlaps(world, physics, [player]).items).toHaveLength(1);
  });

  test("detects pure-ECS overlap without WASM stepping, renders red overlap box & penetration vector, and pushes out via MTV with neighbor wake", () => {
    const game = createOverlapPhysicsGame();
    const { app, timeline, floor, player, neighbor, physics } = game;

    // Settle bodies onto floor until sleeping.
    for (let i = 0; i < 60; i++) timeline.next();
    expect(app.world.get(neighbor, RigidBody2D).sleeping).toBe(true);
    const stepsBeforePause = game.stepCalls();

    // Pause and drag/edit player deep inside the static floor (floor top is at y=10; player halfHeight=10).
    // Placing player at y=6 causes 6px overlap with floor [10..30].
    timeline.write(
      [
        {
          entity: player,
          component: Transform2D,
          field: "y",
          value: 6,
          scope: { kind: "step-override", step: timeline.step },
        } as unknown as Write,
      ],
      { paused: true },
    );

    const report = detectPausedOverlaps(app.world, physics, [player]);
    // Pure ECS geometric query must NOT run WASM physics step!
    expect(game.stepCalls()).toBe(stepsBeforePause);

    expect(report.items).toHaveLength(1);
    const item = report.items[0]!;
    expect(item.entity).toBe(player);
    expect(item.penetrations.length).toBeGreaterThanOrEqual(1);
    expect(item.mtvY).toBeLessThan(-5);
    expect(item.overlapBoxes.length).toBeGreaterThanOrEqual(1);

    // Draws red overlap box & penetration vector into DebugDraw.
    const debug = new DebugDraw();
    drawPhysicsOverlaps(debug, report, 1);
    expect(debug.shapes.some((s) => s.color === canvasColor.danger && s.kind === "path")).toBe(
      true,
    );

    // Put neighbor back to sleep before testing MTV push-out wake guarantee.
    app.world.setField(neighbor, RigidBody2D, "sleeping", true);
    const pushResult = pushOutEntityByMtv(app.world, physics, player, (writes) =>
      timeline.write(writes, { paused: true }),
    );
    expect(game.stepCalls()).toBe(stepsBeforePause);
    expect(pushResult.moved).toBe(true);

    // Overlap is resolved: player sits flush near surface (y <= 0), neighbor woken cleanly.
    const afterReport = detectPausedOverlaps(app.world, physics, [player]);
    expect(afterReport.items).toHaveLength(0);
    expect(app.world.get(player, Transform2D).y).toBeLessThanOrEqual(0.01);
    expect(app.world.get(neighbor, RigidBody2D).sleeping).toBe(false);

    // Next step runs cleanly without Baumgarte explosion impulse.
    expect(timeline.next()).toBeNull();
    const vel = app.world.get(player, Velocity2D);
    expect(Math.hypot(vel.vx, vel.vy)).toBeLessThan(100);
    // Floor interaction doesn't blow up player velocity; floor entity wasn't moved.
    expect(app.world.get(floor, Transform2D).y).toBe(20);
  });

  test("MF-2 & SF-5: computes accurate MTV for 45°/90° rotated OBB, Circle, Capsule, Polygon; skips static-vs-static; respects sensors and layers/masks; never crashes on Chain/zero-size/NaN", () => {
    const game = createOverlapPhysicsGame();
    const { app, physics } = game;
    const { world } = app;

    // 1. 90-degree rotated thin rectangle (80x10 rotated pi/2 becomes 10 wide x 80 tall -> halfHeight_world = 40).
    // Floor top is at y=10 (x in [-100..100]). Placing rotated OBB at (60, -25) avoids player/neighbor at x=0 and overlaps floor by 5px.
    // Old non-rotated physics.slide(..., 0, 0) treated halfHeight as 5 (-25 + 5 = -20) and gave wrong MTV!
    const rotatedBar = world.spawn();
    addTransform(world, rotatedBar, { x: 60, y: -25, rotation: Math.PI / 2 });
    world.add(rotatedBar, RigidBody2D, { type: BodyType.Dynamic });
    world.add(rotatedBar, Velocity2D);
    world.add(rotatedBar, Collider2D, box(40, 5));

    const rotReport = detectPausedOverlaps(world, physics, [rotatedBar]);
    expect(rotReport.items).toHaveLength(1);
    expect(rotReport.items[0]!.mtvY).toBeLessThan(-4.9);
    expect(Math.abs(rotReport.items[0]!.mtvX)).toBeLessThan(0.5);

    const rotPush = pushOutEntityByMtv(world, physics, rotatedBar);
    expect(rotPush.moved).toBe(true);
    expect(rotPush.dy).toBeLessThan(-4.9);
    expect(world.get(rotatedBar, Transform2D).rotation).toBeCloseTo(Math.PI / 2, 6);
    expect(detectPausedOverlaps(world, physics, [rotatedBar])).toEqual({ items: [] });

    // 2. 45-degree rotated OBB overlapping left side of floor / wall corner pushes along valid axis and separates completely.
    const wall = world.spawn();
    addTransform(world, wall, { x: 200, y: 0 });
    world.add(wall, Collider2D, box(10, 50));

    const obb45 = world.spawn();
    addTransform(world, obb45, { x: 185, y: 0, rotation: Math.PI / 4 });
    world.add(obb45, RigidBody2D, { type: BodyType.Dynamic });
    world.add(obb45, Velocity2D);
    world.add(obb45, Collider2D, box(12, 12));

    const obb45Push = pushOutEntityByMtv(world, physics, obb45);
    expect(obb45Push.moved).toBe(true);
    expect(detectPausedOverlaps(world, physics, [obb45])).toEqual({ items: [] });

    // 3. Circle, Capsule, and Convex Polygon overlap & MTV separation.
    const circ = world.spawn();
    addTransform(world, circ, { x: -40, y: 4 });
    world.add(circ, RigidBody2D, { type: BodyType.Dynamic });
    world.add(circ, Velocity2D);
    world.add(circ, Collider2D, circle(10));
    expect(pushOutEntityByMtv(world, physics, circ).moved).toBe(true);
    expect(detectPausedOverlaps(world, physics, [circ])).toEqual({ items: [] });

    const caps = world.spawn();
    addTransform(world, caps, { x: 40, y: -2, rotation: Math.PI / 2 });
    world.add(caps, RigidBody2D, { type: BodyType.Dynamic });
    world.add(caps, Velocity2D);
    world.add(caps, Collider2D, capsule(6, 12));
    expect(pushOutEntityByMtv(world, physics, caps).moved).toBe(true);
    expect(detectPausedOverlaps(world, physics, [caps])).toEqual({ items: [] });

    const poly = world.spawn();
    addTransform(world, poly, { x: -75, y: 4, rotation: 0.3 });
    world.add(poly, RigidBody2D, { type: BodyType.Dynamic });
    world.add(poly, Velocity2D);
    world.add(poly, Collider2D, polygon([-10, -10, 10, -10, 0, 10]));
    expect(pushOutEntityByMtv(world, physics, poly).moved).toBe(true);
    expect(detectPausedOverlaps(world, physics, [poly])).toEqual({ items: [] });

    // 4. Static-vs-static overlapping geometry MUST be skipped (no false red box on static floor/wall junctions).
    const staticAnchorWall = world.spawn();
    addTransform(world, staticAnchorWall, { x: 500, y: 0 });
    world.add(staticAnchorWall, Collider2D, box(20, 20));
    const overlappingWall = world.spawn();
    addTransform(world, overlappingWall, { x: 510, y: 0 });
    world.add(overlappingWall, Collider2D, box(20, 20));
    expect(detectPausedOverlaps(world, physics, [staticAnchorWall, overlappingWall])).toEqual({
      items: [],
    });
    expect(pushOutEntityByMtv(world, physics, overlappingWall).moved).toBe(false);

    // 5. RigidBody2D with own isSensor: true collider + solid child collider must ignore own sensor, and test layer/mask filtering!
    const compoundBody = world.spawn();
    addTransform(world, compoundBody, { x: 0, y: -60 });
    world.add(compoundBody, RigidBody2D, { type: BodyType.Dynamic });
    world.add(compoundBody, Velocity2D);
    // Own collider is a huge sensor overlapping the floor at y=20! Must NOT trigger false solid overlap!
    world.add(compoundBody, Collider2D, { ...box(200, 200), isSensor: true });
    const solidChild = world.spawn();
    addTransform(world, solidChild, { x: 0, y: 0 });
    world.relate(solidChild, ChildOf, compoundBody);
    world.add(solidChild, Collider2D, { ...box(8, 8), layer: 2, mask: 1 });
    expect(detectPausedOverlaps(world, physics, [compoundBody])).toEqual({ items: [] });

    // Incompatible layer/mask sensor-free check: layer 4 only masks layer 4, so overlapping floor (layer 1) produces no hit.
    const maskedBody = world.spawn();
    addTransform(world, maskedBody, { x: 0, y: 20 });
    world.add(maskedBody, RigidBody2D, { type: BodyType.Dynamic });
    world.add(maskedBody, Velocity2D);
    world.add(maskedBody, Collider2D, { ...box(10, 10), layer: 4, mask: 4 });
    expect(detectPausedOverlaps(world, physics, [maskedBody])).toEqual({ items: [] });

    // 6. Never crashes on Chain, zero/negative dimensions, or NaN transforms during paused viewport inspection.
    const chainEntity = world.spawn();
    addTransform(world, chainEntity, { x: 0, y: 0 });
    world.add(chainEntity, Collider2D, chain([-10, 0, 0, 0, 10, 0, 20, 0], { closed: false })[0]!);
    const zeroBox = world.spawn();
    addTransform(world, zeroBox, { x: 0, y: 0 });
    world.add(zeroBox, RigidBody2D, { type: BodyType.Dynamic });
    world.add(zeroBox, Velocity2D);
    world.add(zeroBox, Collider2D, { shape: ShapeKind.Box, halfWidth: 0, halfHeight: 10 });
    const nanPose = world.spawn();
    addTransform(world, nanPose, { x: Number.NaN, y: 0, rotation: 0 });
    world.add(nanPose, Collider2D, box(10, 10));

    expect(() =>
      detectPausedOverlaps(world, physics, [chainEntity, zeroBox, nanPose]),
    ).not.toThrow();
    expect(detectPausedOverlaps(world, physics, [chainEntity, zeroBox, nanPose])).toEqual({
      items: [],
    });
    expect(() => pushOutEntityByMtv(world, physics, zeroBox)).not.toThrow();
  });
});
