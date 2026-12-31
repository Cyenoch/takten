import { expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { NULL_ENTITY, type ComponentInit, type EntityId } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import {
  CharacterController3D,
  CharacterMotor3D,
  Collider3D,
  Physics3D,
  RigidBody3D,
  Velocity3D,
  createHitBuffer3D,
  createOverlapBuffer3D,
  driveMotor3D,
  physics3dPlugin,
  type Physics3DApi,
  type QueryFilter3D,
  type QueryPose3D,
  type QueryShape3D,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, ChildOf, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import * as raw from "../vendor/rapier_wasm3d_bg.js";
import { rapierPhysics3d } from "./index";
import { Native } from "./native";

const origin = { x: 0, y: 0, z: 0 };
const right = { x: 2, y: 0, z: 0 };
const sphere = { shape: "sphere", radius: 0.25 } as const;
const box = { shape: "box", hx: 0.5, hy: 0.5, hz: 0.5 } as const;

type Collider = ComponentInit<typeof Collider3D.schema>;

function scenario(
  run: (app: App, physics: Physics3DApi) => void,
  options: {
    imageBytes?: number;
    queryScratchCapacity?: number;
    motors?: boolean;
    gravityY?: number;
    isEditorPreview?: boolean;
  } = {},
) {
  const builder = createApp({
    maxEntities: 64,
    rollback: true,
    deterministic: true,
  })
    .use(transformPlugin)
    .use(
      physics3dPlugin({
        motors: options.motors ?? false,
        backend: rapierPhysics3d({
          imageBytes: options.imageBytes,
          queryScratchCapacity: options.queryScratchCapacity,
        }),
        settings: { gravityY: options.gravityY ?? 0 },
      }),
    );
  const configured = options.isEditorPreview
    ? builder.includePresentationComponentsInPreview()
    : builder;
  return runTest(
    Effect.map(buildApp(configured), (app) => run(app, app.get(Physics3D))),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

function body(
  { world }: App,
  pose: QueryPose3D,
  collider: Collider | null,
  type: "fixed" | "kinematic" | "dynamic" = "fixed",
) {
  const entity = world.spawn();
  addTransform3D(world, entity, pose);
  world.add(entity, RigidBody3D, { type });
  if (collider) world.add(entity, Collider3D, collider);
  if (type === "dynamic") world.add(entity, Velocity3D);
  return entity;
}

function child({ world }: App, parent: EntityId, collider: Collider) {
  const entity = world.spawn();
  world.relate(entity, ChildOf, parent);
  addTransform3D(world, entity);
  world.add(entity, Collider3D, collider);
  return entity;
}

test("reusable queries honor first-commit boundary, queued mutations, slot reuse, and edit preview with real stats", () =>
  scenario(
    (app, physics) => {
      const first = body(app, right, box);
      const moving = body(app, { ...origin, x: 4 }, box, "kinematic");
      const hit = createHitBuffer3D();
      const overlap = createOverlapBuffer3D(4);

      // Step-0 guard preserved before first commit; edit preview sees authored geometry immediately.
      expect(physics.stepIndex).toBeUndefined();
      expect(() => physics.rayFirst(origin, right, 10, hit)).toThrow("uninitialized");
      expect(() => physics.sweepFirst(sphere, origin, right, 10, hit)).toThrow("uninitialized");
      expect(() => physics.occluded(origin, right, 10)).toThrow("uninitialized");
      expect(() => physics.overlapInto(sphere, right, overlap)).toThrow("uninitialized");

      const preview = physics.preview!;
      const beforePreview = physics.queryStats();
      expect(preview.occluded(origin, right, 10)).toBe(true);
      expect(preview.rayFirst(origin, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(first);
      expect(hit.distance).toBeCloseTo(1.5, 4);
      expect(preview.sweepFirst(sphere, origin, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(first);
      expect(preview.overlapInto(sphere, right, overlap)).toBe("complete");
      expect(overlap.count).toBe(1);
      expect(overlap.colliders[0]).toBe(first);

      // Preview queries record real candidates, narrowTests, earlyExits, and resultWrappers.
      const afterPreview = physics.queryStats();
      expect(afterPreview.candidates).toBeGreaterThan(beforePreview.candidates);
      expect(afterPreview.narrowTests).toBeGreaterThan(beforePreview.narrowTests);
      expect(afterPreview.earlyExits).toBeGreaterThan(beforePreview.earlyExits);
      expect(afterPreview.resultWrappers).toBe(beforePreview.resultWrappers);

      app.step();
      expect(physics.stepIndex).toBe(1);
      expect(physics.occluded(origin, right, 10)).toBe(true);
      expect(physics.rayFirst(origin, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(first);
      expect(hit.distance).toBeCloseTo(1.5, 4);

      app.world.set(first, Collider3D, { surface: 32768 });
      expect(preview.rayFirst(origin, right, 10, hit)).toBeTrue();
      expect(hit.surface).toBe(32768);
      expect(physics.rayFirst(origin, right, 10, hit)).toBeTrue();
      expect(hit.surface).toBe(0);

      // Queue removal, slot-reusing creation, and teleport; gameplay still sees step 1 until commit.
      app.world.destroyImmediate(first);
      const replacement = body(app, { ...origin, x: 6 }, box);
      physics.teleport(moving, right, "clear");

      expect(physics.rayFirst(origin, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(first);
      expect(hit.body).toBe(first);
      expect(physics.sweepFirst(sphere, origin, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(first);
      expect(physics.overlapInto(sphere, right, overlap)).toBe("complete");
      expect(overlap.count).toBe(1);
      expect(overlap.colliders[0]).toBe(first);

      // Preview sees the immediate edit (removal + creation) independently of physics commits.
      expect(preview.rayFirst(origin, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(moving);
      expect(hit.distance).toBeCloseTo(3.5, 4);

      // After commit, all three changes are visible together and old id never resolves to replacement.
      app.step();
      expect(physics.stepIndex).toBe(2);
      expect(physics.rayFirst(origin, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(moving);
      expect(hit.distance).toBeCloseTo(1.5, 4);
      expect(physics.overlapInto(sphere, right, overlap)).toBe("complete");
      expect(overlap.count).toBe(1);
      expect(overlap.colliders[0]).toBe(moving);
      expect(physics.rayFirst({ x: 4.5, y: 0, z: 0 }, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(replacement);
    },
    { isEditorPreview: true },
  ));

test("rayFirst matches Rapier normals on box edges, corners, float32 near-ties, and rotated primitives", () =>
  scenario((app, physics) => {
    const unitBox = body(app, origin, box);
    const angle = Math.PI / 4;
    const sinHalf = Math.sin(angle / 2);
    const cosHalf = Math.cos(angle / 2);
    const rotBox = body(app, { x: 8, y: 0, z: 0, qx: 0, qy: sinHalf, qz: 0, qw: cosHalf }, box);
    const rotCapsule = body(
      app,
      { x: 0, y: 8, z: 0, qx: sinHalf, qy: 0, qz: 0, qw: cosHalf },
      { shape: "capsule", radius: 0.4, halfHeight: 0.6 },
    );
    const ball = body(app, { x: 0, y: 0, z: 8 }, { shape: "sphere", radius: 0.5 });
    const cyl = body(
      app,
      { x: -8, y: 0, z: 0 },
      { shape: "cylinder", radius: 0.4, halfHeight: 0.6 },
    );
    app.step();

    const hit = createHitBuffer3D();
    function assertMatchesFull(from: Vec3, dir: Vec3, dist: number, expectedCollider: EntityId) {
      const full = physics.ray(from, dir, dist)[0]!;
      expect(full).toBeDefined();
      expect(full.collider).toBe(expectedCollider);
      expect(physics.rayFirst(from, dir, dist, hit)).toBe(true);
      expect(hit.collider).toBe(full.collider);
      expect(hit.distance).toBeCloseTo(full.distance, 5);
      expect(hit.point.x).toBeCloseTo(full.point!.x, 4);
      expect(hit.point.y).toBeCloseTo(full.point!.y, 4);
      expect(hit.point.z).toBeCloseTo(full.point!.z, 4);
      expect(hit.normal.x).toBeCloseTo(full.normal!.x, 4);
      expect(hit.normal.y).toBeCloseTo(full.normal!.y, 4);
      expect(hit.normal.z).toBeCloseTo(full.normal!.z, 4);
    }

    // Exact 2-axis edge hit: normal must be (-sqrt(1/2), -sqrt(1/2), 0), not (-1, 0, 0).
    assertMatchesFull({ x: -2, y: -2, z: 0 }, { x: 1, y: 1, z: 0 }, 10, unitBox);
    expect(hit.normal.x).toBeCloseTo(-Math.SQRT1_2, 4);
    expect(hit.normal.y).toBeCloseTo(-Math.SQRT1_2, 4);
    expect(hit.normal.z).toBeCloseTo(0, 4);

    // Exact 3-axis corner hit: normal must be (-sqrt(1/3), -sqrt(1/3), -sqrt(1/3)).
    assertMatchesFull({ x: -2, y: -2, z: -2 }, { x: 1, y: 1, z: 1 }, 10, unitBox);
    const invSqrt3 = -1 / Math.sqrt(3);
    expect(hit.normal.x).toBeCloseTo(invSqrt3, 4);
    expect(hit.normal.y).toBeCloseTo(invSqrt3, 4);
    expect(hit.normal.z).toBeCloseTo(invSqrt3, 4);

    // Oblique box edge rays (multi-axis ties must defer to Parry for exact oblique normals).
    assertMatchesFull({ x: -1.5, y: -2.5, z: 0 }, { x: 1, y: 2, z: 0 }, 10, unitBox);
    expect(hit.normal.x).toBeCloseTo(-1 / Math.sqrt(5), 4);
    expect(hit.normal.y).toBeCloseTo(-2 / Math.sqrt(5), 4);
    expect(hit.normal.z).toBeCloseTo(0, 4);
    assertMatchesFull({ x: -2, y: -2, z: -0.5 }, { x: 1, y: 1, z: 0.25 }, 10, unitBox);
    expect(hit.normal.z).toBeLessThan(-0.1);

    // Float32-rounded equal entry time (1e-7) vs distinct entry time (1e-6).
    assertMatchesFull({ x: -2, y: -2 + 1e-7, z: 0 }, { x: 1, y: 1, z: 0 }, 10, unitBox);
    assertMatchesFull({ x: -2, y: -2 + 1e-6, z: 0 }, { x: 1, y: 1, z: 0 }, 10, unitBox);

    // Rotated 45° box vertical edge and corner rays.
    assertMatchesFull({ x: 5, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 10, rotBox);
    assertMatchesFull({ x: 5, y: -3, z: 0 }, { x: 1, y: 1, z: 0 }, 10, rotBox);

    // Targeted hits on rotated capsule, sphere, and cylinder verifying exact normal signs & values.
    assertMatchesFull({ x: 0, y: 5, z: 0.3 }, { x: 0, y: 1, z: 0 }, 10, rotCapsule);
    expect(hit.normal.y).toBeLessThan(-0.5);
    assertMatchesFull({ x: 0, y: 0, z: 5 }, { x: 0, y: 0, z: 1 }, 10, ball);
    expect(hit.normal.z).toBeCloseTo(-1, 4);
    assertMatchesFull({ x: -5, y: 0.2, z: 0 }, { x: -1, y: 0, z: 0 }, 10, cyl);
    expect(hit.normal.x).toBeCloseTo(1, 4);
  }));

test("sphere tangent and endpoint boundaries match Rapier float32 semantics in overlapInto and sweepFirst", () =>
  scenario((app, physics) => {
    const unitBox = body(app, origin, box);
    const unitBall = body(app, { x: 0, y: 10, z: 0 }, { shape: "sphere", radius: 0.5 });
    app.step();

    const buf = createOverlapBuffer3D(4);
    const hit = createHitBuffer3D();

    // 1. Half-extents 0.5 box + radius 0.1 sphere at (0.6, 0, 0): f32 disjoint (0 hits).
    const s01: QueryShape3D = { shape: "sphere", radius: 0.1 };
    const full01 = physics.overlap(s01, { x: 0.6, y: 0, z: 0 });
    expect(physics.overlapInto(s01, { x: 0.6, y: 0, z: 0 }, buf)).toBe("complete");
    expect(buf.count).toBe(full01.length);
    expect(buf.count).toBe(0);

    // 2. Half-extents 0.5 box + radius 0.3 sphere at (0.8, 0, 0): f32 overlapping (1 hit).
    const s03: QueryShape3D = { shape: "sphere", radius: 0.3 };
    const full03 = physics.overlap(s03, { x: 0.8, y: 0, z: 0 });
    expect(physics.overlapInto(s03, { x: 0.8, y: 0, z: 0 }, buf)).toBe("complete");
    expect(buf.count).toBe(full03.length);
    expect(buf.count).toBe(1);
    expect(buf.colliders[0]).toBe(unitBox);

    // 3. Same box + radius 0.3 sphere at (0.8, 0, 0) sweeping +X 1m: initialOverlap matches sweep().
    const fullSweep03 = physics.sweep(s03, { x: 0.8, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 1);
    expect(fullSweep03.length).toBe(1);
    expect(fullSweep03[0]!.initialOverlap).toBe(true);
    expect(physics.sweepFirst(s03, { x: 0.8, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 1, hit)).toBe(
      true,
    );
    expect(hit.collider).toBe(unitBox);
    expect(hit.initialOverlap).toBe(true);
    expect(hit.distance).toBe(0);

    // 4. Radius 0.5 ball + radius 0.2 ball from (-1, 10, 0) along +X for 0.3m: endpoint hit matches sweep().
    const s02: QueryShape3D = { shape: "sphere", radius: 0.2 };
    const fullBallSweep = physics.sweep(s02, { x: -1, y: 10, z: 0 }, { x: 1, y: 0, z: 0 }, 0.3);
    expect(fullBallSweep.length).toBe(1);
    expect(physics.sweepFirst(s02, { x: -1, y: 10, z: 0 }, { x: 1, y: 0, z: 0 }, 0.3, hit)).toBe(
      true,
    );
    expect(hit.collider).toBe(unitBall);
    expect(hit.initialOverlap).toBe(false);
    expect(hit.distance).toBeCloseTo(fullBallSweep[0]!.distance, 5);

    // 5. Equidistant mirrored spheres keep lower collider ID and matching normal sign across radii.
    const lowMirror = body(app, { x: 3, y: -10.5, z: 0 }, { shape: "sphere", radius: 0.5 });
    const highMirror = body(app, { x: 3, y: -9.5, z: 0 }, { shape: "sphere", radius: 0.5 });
    expect(lowMirror).toBeLessThan(highMirror);
    app.step();
    for (const radius of [0.3, 0.45, 0.5]) {
      const probe: QueryShape3D = { shape: "sphere", radius };
      const start = { x: 0, y: -10, z: 0 };
      const full = physics.sweep(probe, start, { x: 1, y: 0, z: 0 }, 10);
      expect(full.length).toBe(2);
      expect(full[0]!.collider).toBe(lowMirror);
      expect(physics.sweepFirst(probe, start, { x: 1, y: 0, z: 0 }, 10, hit)).toBe(true);
      expect(hit.collider).toBe(full[0]!.collider);
      expect(hit.distance).toBeCloseTo(full[0]!.distance, 5);
      expect(hit.normal.x).toBeCloseTo(full[0]!.normal!.x, 4);
      expect(hit.normal.y).toBeCloseTo(full[0]!.normal!.y, 4);
      expect(hit.normal.z).toBeCloseTo(full[0]!.normal!.z, 4);
    }
  }));

test("chained rayFirst and sweepFirst safely alias HitBuffer3D.point and HitBuffer3D.normal as inputs", () =>
  scenario((app, physics) => {
    const first = body(app, { x: 2, y: 0, z: 0 }, { shape: "sphere", radius: 0.5 });
    const second = body(app, { x: 5, y: 1, z: 0 }, { shape: "sphere", radius: 0.75 });
    const backWall = body(app, { x: -2, y: 0, z: 0 }, box);
    app.step();

    const aliased = createHitBuffer3D();
    const reference = createHitBuffer3D();

    // First hit against `first`
    expect(physics.rayFirst({ x: 0, y: 0.2, z: 0 }, { x: 1, y: 0, z: 0 }, 10, aliased)).toBe(true);
    expect(aliased.collider).toBe(first);
    const savedPoint = { ...aliased.point };

    // Chain rayFirst with origin === aliased.point into the same buffer!
    const nextDir = { x: 3, y: 0.8, z: 0 };
    expect(physics.rayFirst(savedPoint, nextDir, 10, reference, { exclude: first })).toBe(true);
    expect(physics.rayFirst(aliased.point, nextDir, 10, aliased, { exclude: first })).toBe(true);
    expect(aliased.collider).toBe(second);
    expect(aliased.distance).toBeCloseTo(reference.distance, 5);
    expect(aliased.point.x).toBeCloseTo(reference.point.x, 4);
    expect(aliased.point.y).toBeCloseTo(reference.point.y, 4);
    expect(aliased.point.z).toBeCloseTo(reference.point.z, 4);
    expect(aliased.normal.x).toBeCloseTo(reference.normal.x, 4);
    expect(aliased.normal.y).toBeCloseTo(reference.normal.y, 4);
    expect(aliased.normal.z).toBeCloseTo(reference.normal.z, 4);

    // Chain rayFirst aliasing BOTH origin === hit.point AND direction === hit.normal!
    expect(physics.rayFirst({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 10, aliased)).toBe(true);
    expect(aliased.collider).toBe(first);
    const bounceOrigin = { ...aliased.point };
    const bounceNormal = { ...aliased.normal };
    expect(physics.rayFirst(bounceOrigin, bounceNormal, 10, reference, { exclude: first })).toBe(
      true,
    );
    expect(physics.rayFirst(aliased.point, aliased.normal, 10, aliased, { exclude: first })).toBe(
      true,
    );
    expect(aliased.collider).toBe(backWall);
    expect(aliased.distance).toBeCloseTo(reference.distance, 5);
    expect(aliased.normal.x).toBeCloseTo(reference.normal.x, 4);

    // Chain sweepFirst aliasing BOTH pose === hit.point AND direction === hit.normal (Cuboid hit)!
    aliased.point.x = bounceOrigin.x;
    aliased.point.y = bounceOrigin.y;
    aliased.point.z = bounceOrigin.z;
    aliased.normal.x = bounceNormal.x;
    aliased.normal.y = bounceNormal.y;
    aliased.normal.z = bounceNormal.z;
    expect(
      physics.sweepFirst(sphere, bounceOrigin, bounceNormal, 10, reference, { exclude: first }),
    ).toBe(true);
    expect(
      physics.sweepFirst(sphere, aliased.point, aliased.normal, 10, aliased, { exclude: first }),
    ).toBe(true);
    expect(aliased.collider).toBe(backWall);
    expect(aliased.collider).toBe(reference.collider);
    expect(aliased.distance).toBeCloseTo(reference.distance, 5);
    expect(aliased.normal.x).toBeCloseTo(reference.normal.x, 4);

    // Chain sweepFirst aliasing pose === hit.point against a Ball (analytic zero-wrapper sweep path)!
    aliased.point.x = savedPoint.x;
    aliased.point.y = savedPoint.y;
    aliased.point.z = savedPoint.z;
    expect(physics.sweepFirst(sphere, savedPoint, nextDir, 10, reference, { exclude: first })).toBe(
      true,
    );
    expect(
      physics.sweepFirst(sphere, aliased.point, nextDir, 10, aliased, { exclude: first }),
    ).toBe(true);
    expect(aliased.collider).toBe(second);
    expect(aliased.distance).toBeCloseTo(reference.distance, 5);
    expect(aliased.normal.x).toBeCloseTo(reference.normal.x, 4);
    expect(aliased.normal.y).toBeCloseTo(reference.normal.y, 4);
  }));

test("reusing one HitBuffer3D across surface hit, initial penetration, and miss clears fields and keeps vector identity", () =>
  scenario((app, physics) => {
    const inside = body(app, origin, box);
    const ahead = body(app, { x: 3, y: 0, z: 0 }, box);
    const hit = createHitBuffer3D();
    const pointRef = hit.point;
    const normalRef = hit.normal;

    app.step();

    // 1. Surface hit on `ahead` (excluding `inside`)
    expect(physics.rayFirst(origin, right, 10, hit, { exclude: inside })).toBe(true);
    expect(hit.collider).toBe(ahead);
    expect(hit.body).toBe(ahead);
    expect(hit.sensor).toBe(false);
    expect(hit.initialOverlap).toBe(false);
    expect(hit.distance).toBeCloseTo(2.5, 4);
    expect(hit.point.x).toBeCloseTo(2.5, 4);
    expect(hit.normal.x).toBeCloseTo(-1, 4);
    expect(hit.point).toBe(pointRef);
    expect(hit.normal).toBe(normalRef);

    // 2. Initial overlap on `inside` zeroes distance & both vectors and sets initialOverlap = true
    expect(physics.rayFirst(origin, right, 10, hit)).toBe(true);
    expect(hit.collider).toBe(inside);
    expect(hit.body).toBe(inside);
    expect(hit.sensor).toBe(false);
    expect(hit.distance).toBe(0);
    expect(hit.initialOverlap).toBe(true);
    expect(hit.point).toEqual({ x: 0, y: 0, z: 0 });
    expect(hit.normal).toEqual({ x: 0, y: 0, z: 0 });
    expect(hit.point).toBe(pointRef);
    expect(hit.normal).toBe(normalRef);

    // Full-result form continues to omit undefined surface witnesses on initial overlap.
    const fullInside = physics.ray(origin, right, 10)[0]!;
    expect(fullInside.initialOverlap).toBe(true);
    expect(fullInside.point).toBeUndefined();
    expect(fullInside.normal).toBeUndefined();

    // 3. Miss clears ids to NULL_ENTITY, flags to false, scalars/vectors to 0, preserving identity
    expect(physics.rayFirst({ x: 0, y: 10, z: 0 }, right, 10, hit)).toBe(false);
    expect(hit.collider).toBe(NULL_ENTITY);
    expect(hit.body).toBe(NULL_ENTITY);
    expect(hit.sensor).toBe(false);
    expect(hit.distance).toBe(0);
    expect(hit.initialOverlap).toBe(false);
    expect(hit.point).toEqual({ x: 0, y: 0, z: 0 });
    expect(hit.normal).toEqual({ x: 0, y: 0, z: 0 });
    expect(hit.point).toBe(pointRef);
    expect(hit.normal).toBe(normalRef);

    // Same cycle for sweepFirst: surface hit -> penetration -> miss
    expect(physics.sweepFirst(sphere, origin, right, 10, hit, { exclude: inside })).toBe(true);
    expect(hit.collider).toBe(ahead);
    expect(hit.initialOverlap).toBe(false);
    expect(hit.distance).toBeCloseTo(2.25, 4);
    expect(hit.normal.x).toBeCloseTo(-1, 4);

    expect(physics.sweepFirst(sphere, origin, right, 10, hit)).toBe(true);
    expect(hit.collider).toBe(inside);
    expect(hit.distance).toBe(0);
    expect(hit.initialOverlap).toBe(true);
    expect(hit.point).toEqual({ x: 0, y: 0, z: 0 });
    expect(hit.normal).toEqual({ x: 0, y: 0, z: 0 });

    expect(physics.sweepFirst(sphere, { x: 0, y: 10, z: 0 }, right, 10, hit)).toBe(false);
    expect(hit.collider).toBe(NULL_ENTITY);
    expect(hit.body).toBe(NULL_ENTITY);
    expect(hit.initialOverlap).toBe(false);
    expect(hit.distance).toBe(0);
    expect(hit.point).toBe(pointRef);
    expect(hit.normal).toBe(normalRef);
  }));

test("seeded rays and all sweep primitives match full results across ties, sensors, high bits, exclusions, recycled slots, and restore", () =>
  scenario((app, physics) => {
    const self = body(app, origin, box);
    const temp = body(app, { x: 9, y: 0, z: 0 }, box);
    app.step();
    app.world.destroyImmediate(temp); // recycle slot for higher-generation id

    const owner = body(app, { x: 3, y: 0, z: 0 }, null);
    const highBits = { ...box, membership: 0x8000, filter: 0x8002 };
    const tiedA = child(app, owner, highBits);
    const tiedB = child(app, owner, highBits);
    const frontSensor = child(app, owner, { ...highBits, sensor: true, x: -1.2 });
    const rotated = body(
      app,
      { x: 1.5, y: 1.8, z: -0.5, qx: 0, qy: Math.SQRT1_2, qz: 0, qw: Math.SQRT1_2 },
      { shape: "capsule", radius: 0.35, halfHeight: 0.5, membership: 0x8000, filter: 0x8002 },
    );
    const ball = body(
      app,
      { x: -2.2, y: 0.4, z: 1.1 },
      { shape: "sphere", radius: 0.6, membership: 0x8000, filter: 0x8002 },
    );
    const cyl = body(
      app,
      { x: 0.2, y: -1.8, z: 2.1 },
      { shape: "cylinder", radius: 0.4, halfHeight: 0.6, membership: 0x8000, filter: 0x8002 },
    );
    app.step();

    const saved = app.world.snapshot();
    const shapes: QueryShape3D[] = [
      { shape: "sphere", radius: 0.25 },
      { shape: "box", hx: 0.2, hy: 0.3, hz: 0.15 },
      { shape: "capsule", radius: 0.2, halfHeight: 0.35 },
      { shape: "cylinder", radius: 0.2, halfHeight: 0.3 },
    ];
    const filters: QueryFilter3D[] = [
      { exclude: self, layers: 0x8000, mask: 0x8002, sensors: true },
      { exclude: self, layers: 0x8000, mask: 0x8002, sensors: false },
      { exclude: [self, tiedA], layers: 0x8000, mask: 0x8002, sensors: false },
      { exclude: [self, owner], layers: 0x8000, mask: 0x8002, sensors: true },
      { layers: 1, mask: 0xffff, sensors: true },
    ];

    const hit = createHitBuffer3D();
    const overlapBuf = createOverlapBuffer3D(16);

    function verifyAll() {
      const hashBefore = app.world.stateHash();

      // Exact equidistant tie check with sensor in front
      const tieFilter = filters[0]!;
      expect(physics.rayFirst(origin, { x: 5, y: 0, z: 0 }, 5, hit, tieFilter)).toBe(true);
      expect(hit.collider).toBe(frontSensor);
      expect(hit.sensor).toBe(true);
      expect(physics.rayFirst(origin, { x: 5, y: 0, z: 0 }, 5, hit, filters[1]!)).toBe(true);
      expect(hit.collider).toBe(Math.min(tiedA, tiedB) as EntityId);
      expect(physics.rayFirst(origin, { x: 5, y: 0, z: 0 }, 5, hit, filters[2]!)).toBe(true);
      expect(hit.collider).toBe(tiedB);

      // Direct verification that rotated capsule, sphere, and cylinder produce exact normals.
      for (const [targetId, from, dir] of [
        [rotated, { x: 1.5, y: 4, z: -0.5 }, { x: 0, y: -1, z: 0 }],
        [ball, { x: -2.2, y: 3, z: 1.1 }, { x: 0, y: -1, z: 0 }],
        [cyl, { x: 2.5, y: -1.8, z: 2.1 }, { x: -1, y: 0, z: 0 }],
      ] as const) {
        const expected = physics.ray(from, dir, 6, tieFilter)[0]!;
        expect(expected.collider).toBe(targetId);
        expect(physics.rayFirst(from, dir, 6, hit, tieFilter)).toBe(true);
        expect(hit.collider).toBe(targetId);
        expect(hit.normal.x).toBeCloseTo(expected.normal!.x, 4);
        expect(hit.normal.y).toBeCloseTo(expected.normal!.y, 4);
        expect(hit.normal.z).toBeCloseTo(expected.normal!.z, 4);
      }

      // Seeded randomized ray + all 4 sweep shapes + overlap parity
      let seed = 42;
      const next = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      const signed = () => next() * 2 - 1;

      for (let i = 0; i < 40; i++) {
        const from: Vec3 = { x: signed() * 3, y: signed() * 2.5, z: signed() * 2.5 };
        // Deliberately non-unit direction
        const dir: Vec3 = {
          x: -from.x + signed() * 3 + 0.13,
          y: -from.y + signed() * 2.5 - 0.07,
          z: -from.z + signed() * 2.5 + 0.19,
        };
        const dist = 1 + next() * 7;
        const filter = filters[i % filters.length]!;

        // Ray parity
        const fullRay = physics.ray(from, dir, dist, filter);
        const gotRay = physics.rayFirst(from, dir, dist, hit, filter);
        const occ = physics.occluded(from, dir, dist, filter);
        expect(occ).toBe(fullRay.length > 0);
        expect(gotRay).toBe(fullRay.length > 0);
        if (gotRay) {
          const expected = fullRay[0]!;
          expect(hit.collider).toBe(expected.collider);
          expect(hit.body).toBe(expected.body);
          expect(hit.sensor).toBe(expected.sensor);
          expect(hit.initialOverlap).toBe(expected.initialOverlap);
          expect(hit.distance).toBeCloseTo(expected.distance, 5);
          if (!expected.initialOverlap) {
            expect(hit.point.x).toBeCloseTo(expected.point!.x, 4);
            expect(hit.point.y).toBeCloseTo(expected.point!.y, 4);
            expect(hit.point.z).toBeCloseTo(expected.point!.z, 4);
            expect(hit.normal.x).toBeCloseTo(expected.normal!.x, 3);
            expect(hit.normal.y).toBeCloseTo(expected.normal!.y, 3);
            expect(hit.normal.z).toBeCloseTo(expected.normal!.z, 3);
          }
        }

        // Sweep parity across all 4 QueryShape3D primitives
        const shape = shapes[i % shapes.length]!;
        const pose: QueryPose3D =
          i % 2 === 0 ? from : { ...from, qx: 0, qy: Math.SQRT1_2, qz: 0, qw: Math.SQRT1_2 };
        const fullSweep = physics.sweep(shape, pose, dir, dist, filter);
        const gotSweep = physics.sweepFirst(shape, pose, dir, dist, hit, filter);
        expect(gotSweep).toBe(fullSweep.length > 0);
        if (gotSweep) {
          const expected = fullSweep[0]!;
          expect(hit.collider).toBe(expected.collider);
          expect(hit.body).toBe(expected.body);
          expect(hit.sensor).toBe(expected.sensor);
          expect(hit.initialOverlap).toBe(expected.initialOverlap);
          expect(hit.distance).toBeCloseTo(expected.distance, 4);
          if (!expected.initialOverlap) {
            expect(hit.point.x).toBeCloseTo(expected.point!.x, 4);
            expect(hit.point.y).toBeCloseTo(expected.point!.y, 4);
            expect(hit.point.z).toBeCloseTo(expected.point!.z, 4);
            expect(hit.normal.x).toBeCloseTo(expected.normal!.x, 4);
            expect(hit.normal.y).toBeCloseTo(expected.normal!.y, 4);
            expect(hit.normal.z).toBeCloseTo(expected.normal!.z, 4);
          }
        }

        // Overlap parity
        const fullOverlap = physics.overlap(shape, pose, filter);
        const status = physics.overlapInto(shape, pose, overlapBuf, filter);
        expect(status).toBe("complete");
        expect(overlapBuf.required).toBe(fullOverlap.length);
        expect(overlapBuf.count).toBe(fullOverlap.length);
        for (let k = 0; k < fullOverlap.length; k++) {
          expect(overlapBuf.colliders[k]).toBe(fullOverlap[k]!.collider);
          expect(overlapBuf.bodies[k]).toBe(fullOverlap[k]!.body);
          expect(overlapBuf.sensors[k]).toBe(fullOverlap[k]!.sensor ? 1 : 0);
        }
      }

      expect(app.world.stateHash()).toBe(hashBefore);
    }

    verifyAll();
    app.world.destroyImmediate(ball);
    app.step();
    app.world.restore(saved);
    verifyAll();
  }));

test("overlapInto writes sorted smallest-ID prefixes, reports exact overflow, and rejects uneven columns", () =>
  scenario((app, physics) => {
    const tempA = body(app, { x: 20, y: 0, z: 0 }, box);
    const tempB = body(app, { x: 22, y: 0, z: 0 }, box);
    app.step();
    app.world.destroyImmediate(tempA);
    app.world.destroyImmediate(tempB);

    const e1 = body(app, { x: 0.4, y: 0, z: 0 }, { ...box, sensor: true });
    const e2 = body(app, { x: -0.4, y: 0, z: 0 }, box);
    const e3 = body(app, { x: 0, y: 0.4, z: 0 }, box);
    const e4 = body(app, { x: 0, y: -0.4, z: 0 }, { ...box, sensor: true });
    const e5 = body(app, { x: 0, y: 0, z: 0.4 }, box);
    app.step();

    const probe: QueryShape3D = { shape: "box", hx: 2, hy: 2, hz: 2 };
    const filter: QueryFilter3D = { sensors: true };
    const expected = physics.overlap(probe, origin, filter);
    expect(expected).toHaveLength(5);
    expect([e1, e2, e3, e4, e5].every((id) => expected.some((h) => h.collider === id))).toBe(true);

    // Zero capacity: overflow, required = 5, count = 0
    const cap0 = createOverlapBuffer3D(0);
    expect(physics.overlapInto(probe, origin, cap0, filter)).toBe("overflow");
    expect(cap0.required).toBe(5);
    expect(cap0.count).toBe(0);

    // Short capacity (2): overflow, required = 5, count = 2, prefix matches smallest 2 IDs
    const cap2 = createOverlapBuffer3D(2);
    expect(physics.overlapInto(probe, origin, cap2, filter)).toBe("overflow");
    expect(cap2.required).toBe(5);
    expect(cap2.count).toBe(2);
    for (let i = 0; i < 2; i++) {
      expect(cap2.colliders[i]).toBe(expected[i]!.collider);
      expect(cap2.bodies[i]).toBe(expected[i]!.body);
      expect(cap2.sensors[i]).toBe(expected[i]!.sensor ? 1 : 0);
    }

    // Exact capacity (5): complete, required = 5, count = 5, matches full overlap
    const cap5 = createOverlapBuffer3D(5);
    expect(physics.overlapInto(probe, origin, cap5, filter)).toBe("complete");
    expect(cap5.required).toBe(5);
    expect(cap5.count).toBe(5);
    for (let i = 0; i < 5; i++) {
      expect(cap5.colliders[i]).toBe(expected[i]!.collider);
      expect(cap5.bodies[i]).toBe(expected[i]!.body);
      expect(cap5.sensors[i]).toBe(expected[i]!.sensor ? 1 : 0);
    }

    // Zero hits at capacity 0 is complete
    expect(physics.overlapInto(sphere, { x: 50, y: 0, z: 0 }, cap0, filter)).toBe("complete");
    expect(cap0.required).toBe(0);
    expect(cap0.count).toBe(0);

    // Uneven column lengths rejected at boundary
    expect(() =>
      physics.overlapInto(probe, origin, {
        colliders: new Uint32Array(3),
        bodies: new Uint32Array(2),
        sensors: new Uint8Array(3),
        count: 0,
        required: 0,
      }),
    ).toThrow("equal-length");
  }));

test("exhausting broad-phase candidate scratch triggers measured fallback and preserves nearest hit and full overlap", () =>
  scenario(
    (app, physics) => {
      for (let i = 0; i < 6; i++) {
        body(app, { x: 8 - i * 0.5, y: 0, z: 0 }, box);
      }
      const nearest = body(app, { x: 2, y: 0, z: 0 }, box);
      app.step();

      const hit = createHitBuffer3D();
      const before = physics.queryStats();

      expect(physics.rayFirst(origin, right, 12, hit)).toBe(true);
      expect(hit.collider).toBe(nearest);
      expect(hit.distance).toBeCloseTo(1.5, 4);
      expect(physics.queryStats().scratchFallbacks - before.scratchFallbacks).toBe(1);

      expect(physics.sweepFirst(sphere, origin, right, 12, hit)).toBe(true);
      expect(hit.collider).toBe(nearest);
      expect(hit.distance).toBeCloseTo(1.25, 4);

      const shortBuf = createOverlapBuffer3D(3);
      const wide: QueryShape3D = { shape: "box", hx: 10, hy: 2, hz: 2 };
      expect(physics.overlapInto(wide, { x: 5, y: 0, z: 0 }, shortBuf)).toBe("overflow");
      expect(shortBuf.required).toBe(7);
      expect(shortBuf.count).toBe(3);

      const exactBuf = createOverlapBuffer3D(shortBuf.required);
      expect(physics.overlapInto(wide, { x: 5, y: 0, z: 0 }, exactBuf)).toBe("complete");
      expect(exactBuf.count).toBe(7);
      expect(exactBuf.required).toBe(7);
      expect(Array.from(exactBuf.colliders)).toEqual(
        physics.overlap(wide, { x: 5, y: 0, z: 0 }).map((h) => h.collider),
      );
      expect(physics.stepIndex).toBe(1);
    },
    { queryScratchCapacity: 2 },
  ));

test("config validation, restore failure, and preview failure leak zero native resources", async () => {
  const baseline = Native.liveResources;
  expect(() => rapierPhysics3d({ queryScratchCapacity: Number.MAX_SAFE_INTEGER })).toThrow(
    "queryScratchCapacity",
  );
  expect(() => rapierPhysics3d({ queryScratchCapacity: 0 })).toThrow("queryScratchCapacity");
  expect(() => rapierPhysics3d({ queryScratchCapacity: 65537 })).toThrow("queryScratchCapacity");
  expect(Native.liveResources).toBe(baseline);

  // Preview rebuild failure keeps previous preview intact and leaks zero native resources.
  await scenario(
    (app, physics) => {
      const target = body(app, { x: 3, y: 0, z: 0 }, box);
      const hit = createHitBuffer3D();
      expect(physics.preview!.rayFirst(origin, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(target);
      const liveAfterValidPreview = Native.liveResources;

      // Mutate collider to invalid half-extent so preview rebuild throws before swapping.
      app.world.set(target, Collider3D, { hx: -1 });
      expect(() => physics.preview!.rayFirst(origin, right, 10, hit)).toThrow();
      expect(Native.liveResources).toBe(liveAfterValidPreview);

      // Restore valid shape and confirm preview still works cleanly.
      app.world.set(target, Collider3D, { hx: 0.5 });
      expect(physics.preview!.rayFirst(origin, right, 10, hit)).toBe(true);
      expect(hit.collider).toBe(target);
    },
    { isEditorPreview: true },
  );
  expect(Native.liveResources).toBe(baseline);

  // Checkpoint restore failure leaks zero native resources.
  await scenario((app, physics) => {
    body(app, { x: 3, y: 0, z: 0 }, box);
    app.step();
    const good = app.world.snapshot();
    const liveBefore = Native.liveResources;

    // Corrupt a physics snapshot byte so prepareRawRestore rejects it cleanly.
    const corrupt = new Uint8Array(good);
    corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 0xff;
    expect(() => app.world.restore(corrupt)).toThrow();
    expect(Native.liveResources).toBe(liveBefore);

    // Valid snapshot still restores cleanly after the failed attempt.
    app.world.restore(good);
    const hit = createHitBuffer3D();
    expect(physics.rayFirst(origin, right, 10, hit)).toBe(true);
  });
  expect(Native.liveResources).toBe(baseline);
});

test("unified narrowTests, early exit, 10k warmed queries, varying sphere radii, and honest wrapper/alloc accounting", async () => {
  const baselineLive = Native.liveResources;
  await scenario((app, physics) => {
    // Nearer sensor (excluded by default), followed by 6 eligible walls and a separate sphere target.
    body(app, { x: 1.5, y: 0, z: 0 }, { ...box, sensor: true });
    const firstWall = body(app, { x: 3, y: 0, z: 0 }, box);
    for (let i = 1; i < 6; i++) {
      body(app, { x: 3 + i * 1.5, y: 0, z: 0 }, box);
    }
    const ballTarget = body(app, { x: 0, y: 0, z: 6 }, { shape: "sphere", radius: 0.5 });
    const cylTarget = body(
      app,
      { x: 0, y: 0, z: -6 },
      { shape: "cylinder", radius: 0.5, halfHeight: 0.5 },
    );
    app.step();

    // 1. Unified narrowTests accounting: occluded and single-candidate rayFirst both count 1 narrowTest.
    const beforeOcc = physics.queryStats();
    expect(physics.occluded(origin, right, 20)).toBe(true);
    const afterOcc = physics.queryStats();
    expect(afterOcc.narrowTests - beforeOcc.narrowTests).toBe(1);
    expect(afterOcc.earlyExits - beforeOcc.earlyExits).toBe(1);
    expect(afterOcc.resultWrappers - beforeOcc.resultWrappers).toBe(0);
    expect(afterOcc.wasmAllocs - beforeOcc.wasmAllocs).toBe(0);
    expect(afterOcc.jsAllocs - beforeOcc.jsAllocs).toBe(0);

    const hit = createHitBuffer3D();
    const beforeRay1 = physics.queryStats();
    expect(physics.rayFirst(origin, { x: 0, y: 0, z: 1 }, 10, hit)).toBe(true);
    const afterRay1 = physics.queryStats();
    expect(hit.collider).toBe(ballTarget);
    expect(afterRay1.narrowTests - beforeRay1.narrowTests).toBe(1);
    expect(afterRay1.resultWrappers - beforeRay1.resultWrappers).toBe(0);

    // Positive control: the original API allocates even when its hit is freed immediately.
    {
      using target = raw.RawShape.ball(1);
      using start = new raw.RawVector(-2, 0, 0);
      using location = new raw.RawVector(0, 0, 0);
      using rotation = raw.RawRotation.identity();
      using direction = new raw.RawVector(1, 0, 0);
      const allocations = raw.allocationCount();
      const wrappers = raw.queryResultWrappers;
      expect(target.castRay(location, rotation, start, direction, 0.5, true)).toBe(-1);
      expect(target.castRay(location, rotation, start, direction, 1, true)).toBe(1);
      expect(target.castRay(location, rotation, location, direction, 2, true)).toBe(0);
      expect(target.castRay(location, rotation, location, direction, 2, false)).toBe(1);
      expect(raw.allocationCount()).toBe(allocations);
      using surface = target.castRayAndGetNormal(location, rotation, start, direction, 2, true);
      expect(surface).toBeDefined();
      expect(raw.queryResultWrappers - wrappers).toBe(1);
      expect(raw.allocationCount()).toBeGreaterThan(allocations);
    }

    // 2. Warm up reusable paths
    const overlapBuf = createOverlapBuffer3D(8);
    const missOrigin = { x: 0, y: 20, z: 0 };
    const hitPose = { x: 3, y: 0, z: 0 };
    const missPose = { x: 0, y: 20, z: 0 };
    const forwardZ = { x: 0, y: 0, z: 1 };
    const filter: QueryFilter3D = { layers: 0xffff, mask: 0xffff };

    for (let i = 0; i < 100; i++) {
      physics.occluded(origin, right, 20, filter);
      physics.rayFirst(origin, right, 20, hit, filter);
      physics.overlapInto(sphere, hitPose, overlapBuf, filter);
      physics.sweepFirst(sphere, origin, forwardZ, 10, hit, filter);
    }

    // 3. 10,000 warmed misses + 10,000 warmed hits across zero-wrapper paths (including sphere-vs-Ball surface sweep).
    // Verify via bun:jsc heapStats that public Device entry points allocate zero per-call Arrays/Functions/LexicalEnvs.
    const liveWarm = Native.liveResources;
    const statsBefore = physics.queryStats();

    Bun.gc(true);
    const heapMissBefore = heapStats();
    for (let i = 0; i < 10_000; i++) {
      if (physics.occluded(missOrigin, right, 20, filter))
        throw new Error("expected occluded miss");
      if (physics.rayFirst(missOrigin, right, 20, hit, filter))
        throw new Error("expected rayFirst miss");
      const missStatus = physics.overlapInto(sphere, missPose, overlapBuf, filter);
      if (missStatus !== "complete" || Number(overlapBuf.count) !== 0)
        throw new Error("expected overlapInto miss");
      if (physics.sweepFirst(sphere, missPose, right, 5, hit, filter))
        throw new Error("expected sweepFirst miss");
    }
    const heapMissAfter = heapStats();
    // 40,000 public miss calls must allocate ~0 Arrays, ~0 Functions, and ~0 JSLexicalEnvironments.
    expect(
      (heapMissAfter.objectTypeCounts.Array ?? 0) - (heapMissBefore.objectTypeCounts.Array ?? 0),
    ).toBeLessThan(100);
    expect(
      (heapMissAfter.objectTypeCounts.Function ?? 0) -
        (heapMissBefore.objectTypeCounts.Function ?? 0),
    ).toBeLessThan(100);
    expect(
      (heapMissAfter.objectTypeCounts.JSLexicalEnvironment ?? 0) -
        (heapMissBefore.objectTypeCounts.JSLexicalEnvironment ?? 0),
    ).toBeLessThan(100);

    Bun.gc(true);
    const heapHitBefore = heapStats();
    for (let i = 0; i < 10_000; i++) {
      if (!physics.occluded(origin, right, 20, filter)) throw new Error("expected occluded hit");
      if (!physics.rayFirst(origin, right, 20, hit, filter) || hit.collider !== firstWall)
        throw new Error("expected rayFirst hit");
      const hitStatus = physics.overlapInto(sphere, hitPose, overlapBuf, filter);
      if (hitStatus !== "complete" || Number(overlapBuf.count) !== 1)
        throw new Error("expected overlapInto hit");
      // Real surface sweep (sphere vs Ball) allocates zero wrappers/JS/WASM!
      if (
        !physics.sweepFirst(sphere, origin, forwardZ, 10, hit, filter) ||
        hit.collider !== ballTarget ||
        hit.initialOverlap
      )
        throw new Error("expected sphere-vs-Ball surface sweep hit");
    }
    const heapHitAfter = heapStats();
    // The native broad phase writes the candidate buffer directly.
    expect(
      (heapHitAfter.objectTypeCounts.Function ?? 0) -
        (heapHitBefore.objectTypeCounts.Function ?? 0),
    ).toBeLessThan(100);
    expect(
      (heapHitAfter.objectTypeCounts.Array ?? 0) - (heapHitBefore.objectTypeCounts.Array ?? 0),
    ).toBeLessThan(100);
    expect(
      (heapHitAfter.objectTypeCounts.JSLexicalEnvironment ?? 0) -
        (heapHitBefore.objectTypeCounts.JSLexicalEnvironment ?? 0),
    ).toBeLessThan(100);

    const statsAfter = physics.queryStats();
    expect(statsAfter.resultWrappers - statsBefore.resultWrappers).toBe(0);
    expect(statsAfter.wasmAllocs - statsBefore.wasmAllocs).toBe(0);
    expect(statsAfter.jsAllocs - statsBefore.jsAllocs).toBe(0);
    expect(statsAfter.wasmBytes).toBe(statsBefore.wasmBytes);
    expect(Native.liveResources).toBe(liveWarm);

    // Vary the primitive on every call without allocating a new native shape.
    const beforeVary = physics.queryStats();
    const varyingSphere = { shape: "sphere" as const, radius: 0.1 };
    for (let i = 0; i < 50; i++) {
      varyingSphere.radius = 0.1 + i * 0.015;
      expect(physics.overlapInto(varyingSphere, hitPose, overlapBuf, filter)).toBe("complete");
      expect(physics.sweepFirst(varyingSphere, origin, forwardZ, 10, hit, filter)).toBe(true);
    }
    const afterVary = physics.queryStats();
    expect(afterVary.wasmAllocs - beforeVary.wasmAllocs).toBe(0);
    expect(afterVary.jsAllocs - beforeVary.jsAllocs).toBe(0);
    expect(afterVary.resultWrappers - beforeVary.resultWrappers).toBe(0);
    expect(Native.liveResources).toBe(liveWarm);

    // These casts need the native surface witnesses and normal.
    const back = { x: 0, y: 0, z: -1 };
    expect(physics.sweepFirst(sphere, origin, right, 20, hit, filter)).toBe(true);
    expect(hit.collider).toBe(firstWall);
    expect(hit.initialOverlap).toBe(false);
    expect(Native.liveResources).toBe(liveWarm);
    expect(physics.rayFirst(origin, back, 10, hit, filter)).toBe(true);
    const beforeNative = physics.queryStats();
    for (let i = 0; i < 10_000; i++) {
      if (
        !physics.sweepFirst(sphere, origin, right, 20, hit, filter) ||
        hit.collider !== firstWall ||
        hit.initialOverlap
      )
        throw new Error("expected a box surface hit");
      if (!physics.rayFirst(origin, back, 10, hit, filter) || hit.collider !== cylTarget)
        throw new Error("expected a cylinder surface hit");
    }
    const afterNative = physics.queryStats();
    expect(afterNative.resultWrappers).toBe(beforeNative.resultWrappers);
    expect(afterNative.wasmAllocs).toBe(beforeNative.wasmAllocs);
    expect(afterNative.jsAllocs).toBe(beforeNative.jsAllocs);
    expect(Native.liveResources).toBe(liveWarm);
  });
  expect(Native.liveResources).toBe(baselineLive);
});

test("changing dimensions on rejected casts and overlaps never creates native shapes or rotations", () =>
  scenario((app, physics) => {
    const wall = body(app, right, box);
    app.step();
    const hit = createHitBuffer3D();
    const overlap = createOverlapBuffer3D(1);
    const filter = { exclude: wall };
    const before = physics.queryStats();
    for (let i = 1; i <= 64; i++) {
      const shape = { ...box, hx: 1 + i / 64 };
      const qy = i / 128;
      const pose = { ...origin, qy, qw: Math.sqrt(1 - qy * qy) };
      expect(physics.sweepFirst(shape, pose, right, 5, hit, filter)).toBe(false);
      expect(physics.overlapInto(shape, pose, overlap, filter)).toBe("complete");
      expect(overlap.required).toBe(0);
    }
    expect(physics.queryStats().wasmAllocs).toBe(before.wasmAllocs);
    expect(() => physics.sweepFirst(box, { ...origin, qw: 0 }, right, 5, hit, filter)).toThrow(
      /quaternion/,
    );
    expect(() => physics.overlapInto(box, { ...origin, qw: 0 }, overlap, filter)).toThrow(
      /quaternion/,
    );
  }));

test("step stage timings stay zero when profiler is off, attribute independently when on, and 1-byte image shortfall recovers", async () => {
  await scenario(
    (app, physics) => {
      body(app, { x: 0, y: -0.5, z: 0 }, { shape: "box", hx: 10, hy: 0.5, hz: 10 }, "fixed");
      const crate = body(app, { x: 0, y: 0.5, z: 0 }, box, "dynamic");
      const walker = body(
        app,
        { x: 3, y: 0.85, z: 0 },
        { shape: "capsule", radius: 0.3, halfHeight: 0.5 },
        "kinematic",
      );
      app.world.add(walker, CharacterController3D, { snap: 0.25 });
      app.world.add(walker, CharacterMotor3D, { acceleration: 0, braking: 0 });
      const gen = app.world.getField(walker, CharacterMotor3D, "generation");

      // Profiler OFF: 0 ms overhead, all stage timings remain 0.
      for (let i = 0; i < 10; i++) {
        driveMotor3D(app.world, walker, gen, { x: 1, z: 0 });
        app.step();
      }
      const unprofiled = physics.queryStats();
      expect(unprofiled.syncMs).toBe(0);
      expect(unprofiled.motorMs).toBe(0);
      expect(unprofiled.solveMs).toBe(0);
      expect(unprofiled.captureMs).toBe(0);

      // Profiler ON: syncMs, motorMs, solveMs, captureMs attribute independently.
      let syntheticClock = 0;
      app.setProfiler(() => (syntheticClock += 0.1));
      const before = physics.queryStats();
      for (let i = 0; i < 110; i++) {
        driveMotor3D(app.world, walker, gen, { x: 1, z: 0 });
        app.step();
      }
      app.setProfiler(undefined);

      const after = physics.queryStats();
      expect(after.syncMs).toBeGreaterThan(before.syncMs);
      expect(after.motorMs).toBeGreaterThan(before.motorMs);
      expect(after.solveMs).toBeGreaterThan(before.solveMs);
      expect(after.captureMs).toBeGreaterThan(before.captureMs);
      expect(after.candidates).toBe(0);
      expect(after.narrowTests).toBe(0);
      expect(after.earlyExits).toBe(0);
      expect(after.resultWrappers).toBe(0);
      expect(after.imageBytes).toBeGreaterThan(0);
      expect(after.wasmBytes).toBeGreaterThan(0);

      // Crate fell asleep on floor; verify command-free sleeping step keeps hash stable and impulse wakes it.
      expect(app.world.getField(crate, Velocity3D, "sleeping")).toBe(true);
      const checkpoint = app.world.snapshot();
      const ySleeping = app.world.getField(crate, Transform3D, "y");
      app.step();
      expect(app.world.getField(crate, Velocity3D, "sleeping")).toBe(true);
      expect(app.world.getField(crate, Transform3D, "y")).toBe(ySleeping);

      physics.impulse(crate, { x: 0, y: 6, z: 0 });
      app.step();
      expect(app.world.getField(crate, Velocity3D, "sleeping")).toBe(false);
      expect(app.world.getField(crate, Transform3D, "y")).toBeGreaterThan(ySleeping);

      const wokenY = app.world.getField(crate, Transform3D, "y");
      app.world.restore(checkpoint);
      expect(app.world.getField(crate, Velocity3D, "sleeping")).toBe(true);
      physics.impulse(crate, { x: 0, y: 6, z: 0 });
      app.step();
      expect(app.world.getField(crate, Transform3D, "y")).toBe(wokenY);
    },
    { motors: true, gravityY: -9.81 },
  );

  // Measure exact 1-byte shortfall in a dedicated App with exact capacity = required - 1.
  let requiredStep2 = 0;
  await scenario(
    (app, physics) => {
      body(app, { x: 0, y: -0.5, z: 0 }, { shape: "box", hx: 10, hy: 0.5, hz: 10 }, "fixed");
      app.step();
      for (let i = 0; i < 4; i++) body(app, { x: i * 2, y: 1, z: 0 }, box, "dynamic");
      app.step();
      requiredStep2 = physics.stats().imageBytes;
    },
    { gravityY: -9.81 },
  );

  await scenario(
    (app, physics) => {
      const floor = body(
        app,
        { x: 0, y: -0.5, z: 0 },
        { shape: "box", hx: 10, hy: 0.5, hz: 10 },
        "fixed",
      );
      app.step();
      const checkpoint = app.world.snapshot();
      const step1Hash = app.world.stateHash();

      for (let i = 0; i < 4; i++) body(app, { x: i * 2, y: 1, z: 0 }, box, "dynamic");
      expect(() => app.step()).toThrow(
        `step 2 needs ${requiredStep2} bytes, image capacity ${requiredStep2 - 1} bytes`,
      );
      expect(() => physics.occluded(origin, right, 5)).toThrow("faulted");

      app.world.restore(checkpoint);
      expect(app.world.stateHash()).toBe(step1Hash);
      expect(physics.stepIndex).toBe(1);
      const hit = createHitBuffer3D();
      expect(physics.rayFirst({ x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }, 5, hit)).toBe(true);
      expect(hit.collider).toBe(floor);
      app.step();
      expect(physics.stepIndex).toBe(2);
    },
    { gravityY: -9.81, imageBytes: requiredStep2 - 1 },
  );
});
