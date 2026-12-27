import { expect, test } from "bun:test";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { NULL_ENTITY } from "@takten/ecs";
import {
  CharacterController3D,
  CharacterMotor3D,
  Collider3D,
  Physics3D,
  RigidBody3D,
  createHitBuffer3D,
  createOverlapBuffer3D,
  driveMotor3D,
  geometryCatalog3D,
  physics3dPlugin,
  type Physics3DApi,
  type QueryPose3D,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { rapierPhysics3d } from "./index";

const zero = { x: 0, y: 0, z: 0 };
const down = { ...zero, y: -1 };
const right = { ...zero, x: 1 };
const ball = { shape: "sphere", radius: 0.5 } as const;

function scenario(
  field: { heights: Float32Array; rows: number; columns: number; width: number; depth: number },
  run: (app: App, physics: Physics3DApi) => void,
  preview = false,
) {
  const geometry = geometryCatalog3D([{ kind: "heightfield", name: "land", ...field }]);
  const builder = createApp({ maxEntities: 32, deterministic: true, rollback: true })
    .use(transformPlugin)
    .use(
      physics3dPlugin({
        geometry,
        backend: rapierPhysics3d({ imageBytes: 2 * 1024 * 1024 }),
        motors: true,
        settings: { gravityY: -18 },
      }),
    );
  return runTest(
    Effect.map(
      buildApp(preview ? builder.includePresentationComponentsInPreview() : builder),
      (app) => run(app, app.get(Physics3D)),
    ),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

function terrain({ world }: App, pose: QueryPose3D = zero, sensor = false) {
  const id = world.spawn();
  addTransform3D(world, id, pose);
  world.add(id, RigidBody3D, { type: "fixed" });
  world.add(id, Collider3D, { shape: "heightfield", geometry: 0, surface: 12, sensor });
  return id;
}

test("a small sphere reaches a distant terrain triangle at its projected contact", () => {
  const field = {
    rows: 512,
    columns: 512,
    width: 2048,
    depth: 2048,
    heights: new Float32Array(513 * 513).fill(31),
  };
  const i = 429 * 513 + 141;
  field.heights.set([31.732749938964844, 31.62404441833496], i);
  field.heights.set([30.40553092956543, 30.827190399169922], i + 513);
  return scenario(field, (app, p) => {
    const id = terrain(app);
    app.step();
    const snapshot = app.world.snapshot();
    const hash = app.world.stateHash();
    const start = { x: 694.3131518362454, y: 31.547064637668, z: -459.10418058450045 };
    const shape = { shape: "sphere" as const, radius: 0.03 };
    const hit = createHitBuffer3D();
    const travel = 0.5745557818219993;
    function check() {
      expect(p.sweepFirst(shape, start, down, 1.44, hit)).toBe(true);
      expect(hit).toMatchObject({
        collider: id,
        body: id,
        sensor: false,
        surface: 12,
        initialOverlap: false,
      });
      expect(hit.distance).toBeCloseTo(travel, 6);
      expect(hit.normal.y).toBeCloseTo(0.94880205, 6);
      expect(hit.point.x).toBeCloseTo(start.x - hit.normal.x * shape.radius, 6);
      expect(hit.point.y).toBeCloseTo(start.y - travel - hit.normal.y * shape.radius, 6);
      expect(hit.point.z).toBeCloseTo(start.z - hit.normal.z * shape.radius, 6);
      expect(p.sweep(shape, start, down, hit.distance)).toEqual([hit]);
      expect(p.sweep(shape, start, down, travel - 0.0001)).toEqual([]);
      expect(p.sweepFirst(shape, start, down, travel - 0.0001, hit)).toBe(false);
      expect(hit.collider).toBe(NULL_ENTITY);
      expect(app.world.stateHash()).toBe(hash);
    }
    check();
    app.step();
    app.world.restore(snapshot);
    check();
  });
});

test("horizontal and vertical sphere sweeps touch the first incline, ridge, edge and corner", () => {
  const heights = new Float32Array(18);
  heights[12] = heights[13] = 4;
  return scenario({ rows: 1, columns: 8, width: 32, depth: 4, heights }, (app, p) => {
    terrain(app);
    app.step();
    const hit = createHitBuffer3D();
    const start = { x: -14, y: 2, z: 0 };
    expect(p.sweepFirst(ball, start, right, 28, hit)).toBe(true);
    expect(hit.distance).toBe(Math.fround(20 - Math.SQRT1_2));
    expect(hit.normal.x).toBeCloseTo(-Math.SQRT1_2, 6);
    expect(hit.normal.y).toBeCloseTo(Math.SQRT1_2, 6);
    expect(p.sweep(ball, start, right, 28)).toEqual([hit]);
    const ridge = { x: 8, y: 5, z: 0 };
    expect(p.sweepFirst(ball, ridge, down, 0.5, hit)).toBe(true);
    expect(hit.point).toEqual({ x: 8, y: 4, z: 0 });
    expect(hit.normal.y).toBe(1);
    for (const [x, z, px, pz] of [
      [-16.3, 0, -16, 0],
      [16.24, 2.18, 16, 2],
    ] as const) {
      const from = { x, y: 1, z };
      expect(p.sweepFirst(ball, from, down, 1, hit)).toBe(true);
      expect(hit.distance).toBeCloseTo(0.6, 6);
      expect(hit.point.x).toBeCloseTo(px, 6);
      expect(hit.point.z).toBeCloseTo(pz, 6);
      expect(hit.point.y).toBe(0);
      expect(hit.normal.y).toBeCloseTo(0.8, 6);
      expect(p.sweep(ball, from, down, 1)).toEqual([hit]);
    }
    expect(p.sweep(ball, { x: -16.51, y: 1, z: 0 }, down, 2)).toEqual([]);
  });
});

test("a sphere touching a non-integral grid at its perimeter overlaps and sweeps on all sides", () => {
  const field = { rows: 7, columns: 7, width: 100, depth: 100, heights: new Float32Array(64) };
  return scenario(field, (app, physics) => {
    const id = terrain(app);
    app.step();
    const hit = createHitBuffer3D();
    const buffer = createOverlapBuffer3D(1);
    for (const axis of ["x", "z"] as const) {
      for (const sign of [-1, 1]) {
        const at = { ...zero, [axis]: sign * 50.5 };
        const inward = { ...zero, [axis]: -sign };
        expect(physics.overlap(ball, at).map((v) => v.collider)).toEqual([id]);
        expect(physics.overlapInto(ball, at, buffer)).toBe("complete");
        expect(buffer.count).toBe(1);
        for (const distance of [0, 1]) {
          expect(physics.sweepFirst(ball, at, inward, distance, hit)).toBe(true);
          expect(hit).toMatchObject({ collider: id, initialOverlap: true, distance: 0 });
        }
        const above = { ...at, y: 1 };
        expect(physics.sweepFirst(ball, above, down, 2, hit)).toBe(true);
        expect(hit.distance).toBe(1);
        expect(hit.point[axis]).toBe(sign * 50);
        expect(physics.sweep(ball, { ...above, [axis]: sign * 50.501 }, down, 2)).toEqual([]);
      }
    }
  });
});

test("posed sphere queries preserve identity ties, filters, aliases and initial intersections", () => {
  return scenario(
    { rows: 3, columns: 2, width: 6, depth: 4, heights: new Float32Array(12) },
    (app, p) => {
      const pose = { x: 11, y: 7, z: -5, qz: Math.SQRT1_2, qw: Math.SQRT1_2 };
      const a = terrain(app, pose);
      const b = terrain(app, pose);
      const sensor = terrain(app, pose, true);
      app.step();
      const start = { x: 10, y: 7, z: -5 };
      const hit = createHitBuffer3D();
      Object.assign(hit.point, start);
      Object.assign(hit.normal, right);
      expect(p.sweepFirst(ball, hit.point, hit.normal, 0.5, hit)).toBe(true);
      expect(hit.collider).toBe(a);
      expect(hit.normal.x).toBeCloseTo(-1, 6);
      expect(hit.point.x).toBeCloseTo(11, 6);
      expect(p.sweep(ball, start, right, 0.5).map((v) => v.collider)).toEqual([a, b]);
      expect(
        p.sweep(ball, start, right, 0.5, { sensors: true, exclude: [a, b] }).map((v) => v.collider),
      ).toEqual([sensor]);
      expect(p.sweep(ball, start, right, 2, { layers: 2 })).toEqual([]);
      const at = { ...start, x: 10.75 };
      expect(p.sweepFirst(ball, at, down, 0, hit)).toBe(true);
      expect(hit).toMatchObject({
        collider: a,
        distance: 0,
        initialOverlap: true,
        point: zero,
        normal: zero,
      });
      expect(p.sweep(ball, at, down, 0)[0]).toMatchObject({
        collider: a,
        initialOverlap: true,
        distance: 0,
      });
      const overlap = createOverlapBuffer3D(1);
      expect(p.overlapInto(ball, at, overlap)).toBe("overflow");
      expect(overlap.required).toBe(2);
      expect(p.overlap(ball, at).map((v) => v.collider)).toEqual([a, b]);
      app.world.setField(a, Transform3D, "x", 19);
      expect(p.sweepFirst(ball, start, right, 2, hit)).toBe(true);
      expect(hit.collider).toBe(a);
      app.step();
      expect(p.sweepFirst(ball, start, right, 2, hit)).toBe(true);
      expect(hit.collider).toBe(b);
      expect(p.sweepFirst(ball, { ...start, x: 12 }, { x: -1, y: 0, z: 0 }, 1, hit)).toBe(true);
      expect(hit.normal.x).toBeCloseTo(1, 6);
    },
  );
});

test("a resting tangent at a remote incline or its rim agrees with overlap and edit preview", () => {
  // The 3:4 incline has an exact 5:4 slope factor. Its witness X ends in
  // .3, so reconstructing the distance from world coordinates loses precision.
  const heights = new Float32Array(257 * 2);
  heights[508] = heights[509] = 3;
  return scenario(
    { rows: 1, columns: 256, width: 1024, depth: 4, heights },
    (app, p) => {
      const id = terrain(app);
      const hit = createHitBuffer3D();
      const overlap = createOverlapBuffer3D(1);
      const start = { x: 501, y: 1.375, z: 0 };
      const preview = p.preview!;
      expect(preview.sweepFirst(ball, start, down, 1, hit)).toBe(true);
      expect(hit.initialOverlap).toBe(true);
      app.step();
      for (const [z, radius] of [
        [0, 0.5],
        [2.375, 0.625],
      ] as const) {
        const pose = { ...start, z };
        const shape = { shape: "sphere", radius } as const;
        expect(p.overlap(shape, pose).map((v) => v.collider)).toEqual([id]);
        expect(p.overlapInto(shape, pose, overlap)).toBe("complete");
        expect(overlap.count).toBe(1);
        const before = p.queryStats();
        for (const range of [0, 1]) {
          expect(p.sweepFirst(shape, pose, down, range, hit)).toBe(true);
          expect(hit.initialOverlap).toBe(true);
          expect(hit.distance).toBe(0);
        }
        expect(p.queryStats()).toMatchObject({
          jsAllocs: before.jsAllocs,
          wasmAllocs: before.wasmAllocs,
          resultWrappers: before.resultWrappers,
        });
        expect(p.sweep(shape, pose, down, 1)[0]).toMatchObject({
          collider: id,
          initialOverlap: true,
        });
        const clear = { ...pose, y: pose.y + 1e-8 };
        expect(p.overlap(shape, clear)).toEqual([]);
        expect(p.sweepFirst(shape, clear, down, 0, hit)).toBe(false);
      }
      app.world.setField(id, Transform3D, "y", -2);
      expect(preview.sweepFirst(ball, start, down, 1, hit)).toBe(false);
      expect(p.sweepFirst(ball, start, down, 1, hit)).toBe(true);
      app.step();
      expect(p.sweepFirst(ball, start, down, 1, hit)).toBe(false);
    },
    true,
  );
});

function actor({ world }: App, pose: QueryPose3D) {
  const player = world.spawn();
  addTransform3D(world, player, pose);
  world.add(player, RigidBody3D, { type: "kinematic" });
  world.add(player, Collider3D, {
    shape: "capsule",
    radius: 0.44,
    halfHeight: 0.38,
    membership: 2,
    filter: 1,
  });
  world.add(player, CharacterController3D, { skin: 0.016, snap: 0.28 });
  world.add(player, CharacterMotor3D, { acceleration: 42, braking: 53 });
  return player;
}

test("a motor can stand up when a terrain ceiling clears its upper cap and skin", () =>
  scenario({ rows: 2, columns: 2, width: 8, depth: 8, heights: new Float32Array(9) }, (app, p) => {
    const floor = terrain(app);
    const player = actor(app, { ...zero, y: 0.836 });
    app.step();
    const { world } = app;
    const generation = world.getField(player, CharacterMotor3D, "generation");
    const crouch = { x: 0, z: 0, halfHeight: 0.1 };
    const stand = { x: 0, z: 0 };
    const ceiling = terrain(app, { ...zero, y: 1.665 });
    expect(driveMotor3D(world, player, generation, crouch)).toBe(true);
    app.step();
    const blocked = p.staticMotor(player);
    const short = blocked.advance(blocked.checkpoint(), stand, app.stepDt);
    expect(short.halfHeight).toBe(Math.fround(0.1));
    expect(short.support).toBe(floor);
    expect(driveMotor3D(world, player, generation, stand)).toBe(true);
    app.step();
    expect(blocked.checkpoint()).toEqual(short);
    world.setField(ceiling, Transform3D, "y", 1.68);
    expect(driveMotor3D(world, player, generation, crouch)).toBe(true);
    app.step();
    const clear = p.staticMotor(player);
    const tall = clear.advance(clear.checkpoint(), stand, app.stepDt);
    expect(tall.halfHeight).toBe(Math.fround(0.38));
    expect(tall.support).toBe(floor);
    expect(driveMotor3D(world, player, generation, stand)).toBe(true);
    app.step();
    expect(clear.checkpoint()).toEqual(tall);
  }));

test("a resting motor retains remote slope support in prediction and replay", () => {
  const field = {
    rows: 512,
    columns: 512,
    width: 2048,
    depth: 2048,
    heights: new Float32Array(513 * 513).fill(9),
  };
  const i = 288 * 513 + 232;
  field.heights.set([8.998709678649902, 8.998730659484863], i);
  field.heights.set([8.99857234954834, 8.999146461486816], i + 513);
  return scenario(field, (app, p) => {
    const floor = terrain(app);
    const { world } = app;
    const player = actor(app, {
      x: 131.48822356015444,
      y: 9.835015296936035,
      z: -92.54258824512362,
    });
    app.step();
    const snapshot = world.snapshot();
    const intent = { x: 0, z: 0 };
    function advance() {
      const motor = p.staticMotor(player);
      const placed = motor.checkpoint();
      expect(placed.grounded).toBe(true);
      const next = motor.advance(placed, intent, app.stepDt);
      expect(next.grounded).toBe(true);
      expect(next.support).toBe(floor);
      expect(next.supportNormal.y).toBeCloseTo(1, 5);
      expect(
        driveMotor3D(world, player, world.getField(player, CharacterMotor3D, "generation"), intent),
      ).toBe(true);
      app.step();
      expect(motor.checkpoint()).toEqual(next);
      return world.stateHash();
    }
    const hash = advance();
    world.restore(snapshot);
    expect(advance()).toBe(hash);
  });
});
