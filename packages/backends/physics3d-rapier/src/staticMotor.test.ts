import { expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { NULL_ENTITY, entitySlot, type ComponentInit, type EntityId } from "@takten/ecs";
import { createRng, detCos, detSin } from "@takten/math";
import {
  CharacterController3D,
  CharacterMotor3D,
  Collider3D,
  Physics3D,
  PhysicsTransition3D,
  RigidBody3D,
  Velocity3D,
  claimMotor3D,
  createHitBuffer3D,
  driveMotor3D,
  geometryCatalog3D,
  physics3dPlugin,
  type MotorState3D,
  type MotorIntent3D,
  type QueryPose3D,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, ChildOf, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import type { Device } from "./device";
import { rapierPhysics3d } from "./index";
import { Native } from "./native";

const platform = headlessPlatform({ readFile: (path) => Bun.file(path).bytes() });
const backend = rapierPhysics3d();
const origin = { x: 0, y: 0, z: 0 };

function builder(motors = true, geometry = geometryCatalog3D()) {
  return createApp({ maxEntities: 32, deterministic: true, rollback: true })
    .use(transformPlugin)
    .use(physics3dPlugin({ backend, motors, geometry, settings: { gravityY: -18 } }));
}

function body(
  { world }: App,
  pose: QueryPose3D,
  shape: ComponentInit<typeof Collider3D.schema>,
  type: "fixed" | "kinematic" | "dynamic" = "fixed",
) {
  const id = world.spawn();
  addTransform3D(world, id, pose);
  world.add(id, RigidBody3D, { type });
  world.add(id, Collider3D, shape);
  return id;
}

function course(app: App) {
  const floor = body(app, { ...origin, y: -0.5 }, { hx: 40, hz: 40, surface: 512 });
  const wall = body(app, { ...origin, x: 0.625 }, { hx: 0.125, hy: 3, hz: 20 });
  const player = body(
    app,
    { ...origin, y: 0.836 },
    { shape: "capsule", radius: 0.44, halfHeight: 0.38, membership: 2, filter: 1 },
    "kinematic",
  );
  app.world.add(player, CharacterController3D, { skin: 0.016, snap: 0.12 });
  app.world.add(player, CharacterMotor3D, { acceleration: 42, braking: 53 });
  return { floor, wall, player };
}

function drive(app: App, id: EntityId, x: number, z: number, acceleration?: number) {
  const { world } = app;
  const generation = world.getField(id, CharacterMotor3D, "generation");
  expect(driveMotor3D(world, id, generation, { x, z, acceleration })).toBe(true);
  app.step();
}

// This exact float32 pose reproduces the short-cast miss at a 0.1 mm gap.
const ledgePose = { x: 15.238, y: 3.0655, z: -5.318, qy: 0.10713175, qw: 0.99424483 };
const ledgeBox = { shape: "box" as const, hx: 0.619, hy: 0.6655, hz: 0.882 };

test("a falling capsule settles on a rotated box with the same support after replay", () =>
  runTest(
    Effect.gen(function* () {
      const geometry = geometryCatalog3D([
        { kind: "compound", name: "ledge", parts: [{ ...ledgePose, ...ledgeBox }] },
      ]);
      for (const grouped of [false, true]) {
        const app = yield* buildApp(builder(true, geometry));
        const { world, stepDt } = app;
        const physics = app.get(Physics3D);
        const ledge = grouped
          ? body(app, origin, { shape: "compound", geometry: 0, surface: 12 })
          : body(app, ledgePose, { ...ledgeBox, surface: 12 });
        const player = body(
          app,
          { x: ledgePose.x, y: 5.29, z: ledgePose.z },
          { shape: "capsule", radius: 0.44, halfHeight: 0.38, membership: 2, filter: 1 },
          "kinematic",
        );
        world.add(player, CharacterController3D, { skin: 0.016, stepHeight: 0.33 });
        world.add(player, CharacterMotor3D, { jumpSpeed: 7.5 });
        app.stepN(16);
        const before = world.snapshot();
        const run = () => {
          const motor = physics.staticMotor(player);
          const generation = world.getField(player, CharacterMotor3D, "generation");
          let state = motor.checkpoint();
          expect(state.phase).toBe("falling");
          for (let step = 0; step <= 5; step++) {
            const intent = { x: 0, z: 0, jump: step === 5 };
            state = motor.advance(state, intent, stepDt);
            driveMotor3D(world, player, generation, intent);
            app.step();
            expect(motor.checkpoint()).toEqual(state);
            if (step === 0) expect(state.firstContact).toBe(ledge);
            if (!intent.jump) {
              expect(state).toMatchObject({
                grounded: true,
                support: ledge,
                groundSurface: 12,
                velocity: { y: 0 },
                landed: step === 0,
              });
              expect(state.supportNormal.y).toBeCloseTo(1, 5);
            }
          }
          expect(state).toMatchObject({ takeoff: true, grounded: false, phase: "rising" });
          return world.stateHash();
        };
        const result = run();
        world.restore(before);
        expect(run()).toBe(result);
      }
    }),
    platform,
  ));

test("a nearer compound wall neither hides the floor nor supports a capsule by itself", () =>
  runTest(
    Effect.gen(function* () {
      const wall = {
        shape: "box" as const,
        x: 16.188,
        y: 4.7,
        z: ledgePose.z,
        hx: 0.5,
        hy: 3,
        hz: 2,
      };
      const geometry = geometryCatalog3D([
        { kind: "compound", name: "step", parts: [{ ...ledgePose, ...ledgeBox }, wall] },
      ]);
      const app = yield* buildApp(builder(true, geometry));
      const { world } = app;
      const physics = app.get(Physics3D);
      const floor = body(app, origin, { shape: "compound", geometry: 0, surface: 12 });
      const at = { x: ledgePose.x, y: 4.567099, z: ledgePose.z };
      const player = body(
        app,
        at,
        { shape: "capsule", radius: 0.44, halfHeight: 0.38 },
        "kinematic",
      );
      world.add(player, CharacterController3D, { skin: 0.016 });
      world.add(player, CharacterMotor3D);
      app.step();
      expect(physics.character(player)).toMatchObject({
        grounded: true,
        support: floor,
        groundSurface: 12,
      });
      for (const point of [
        { ...at, y: 4.5681 },
        { ...at, z: at.z + 1.5 },
      ]) {
        physics.teleport(player, point, "clear");
        app.step();
        expect(physics.character(player)).toMatchObject({ grounded: false, groundSurface: 0 });
      }
    }),
    platform,
  ));

test("ground snap keeps horizontal travel above individual and grouped box tops", () =>
  runTest(
    Effect.gen(function* () {
      // Committed float32 poses with the capsule just inside the contact skin.
      const standing = (speed: number) => {
        const v = -Math.SQRT1_2 * speed;
        return { x: v, z: v };
      };
      const slide = 0.14450553059577942 * 60;
      const walk = Math.SQRT1_2 * 2.88;
      for (const [kind, width, x, y, z, command] of [
        ["snap", 18, -1.94045043, 64.835884094, -1.94045043, standing(6.4)],
        ["snap", 8.25, 3.397576809, 64.835250854, 3.397576809, standing(9)],
        [
          "graze",
          18,
          -2.297399044,
          64.835983276,
          2.297399044,
          { x: slide, z: -slide, halfHeight: 0.1 },
        ],
        [
          "graze",
          8.25,
          -1.347847223,
          64.835900574,
          1.347847342,
          { x: walk, z: -walk, halfHeight: 0.1 },
        ],
      ] as const) {
        const slab = { shape: "box" as const, hx: width, hy: 0.25, hz: width };
        const geometry = geometryCatalog3D([
          { kind: "compound", name: "floor", parts: [{ ...origin, ...slab }] },
        ]);
        for (const shape of [slab, { shape: "compound" as const, geometry: 0 }]) {
          const app = yield* buildApp(builder(true, geometry));
          const { world } = app;
          const physics = app.get(Physics3D);
          const floor = body(app, { ...origin, y: 63.75 }, shape);
          const player = body(
            app,
            { x, y, z },
            { shape: "capsule", radius: 0.44, halfHeight: 0.38 },
            "kinematic",
          );
          world.add(player, CharacterController3D, { skin: 0.016, snap: 0.28 });
          world.add(player, CharacterMotor3D);
          app.step();
          const saved = world.snapshot();
          const intent = { ...command, acceleration: 0 };
          const generation = world.getField(player, CharacterMotor3D, "generation");
          const move = () => {
            expect(driveMotor3D(world, player, generation, intent)).toBe(true);
            app.step();
          };
          move();
          const hash = world.stateHash();
          const result = physics.character(player)!;
          expect(result.support).toBe(floor);
          if (kind === "graze") {
            expect(result.firstContact).toBe(NULL_ENTITY);
            expect(result.normals).toHaveLength(0);
          } else {
            expect(result.firstContact).toBe(floor);
            expect(result.normals).toEqual([{ x: 0, y: 1, z: 0 }]);
          }
          expect(Math.abs(result.achieved.y)).toBeLessThan(0.001);
          expect(Math.abs(result.achieved.x - intent.x * app.stepDt)).toBeLessThan(0.001);
          expect(
            world.getField(player, Transform3D, "y") - 64 - result.halfHeight - 0.44,
          ).toBeGreaterThan(0.015);
          world.restore(saved);
          const motor = physics.staticMotor(player);
          const next = motor.advance(motor.checkpoint(), intent, app.stepDt);
          move();
          expect(motor.checkpoint()).toEqual(next);
          expect(world.stateHash()).toBe(hash);
        }
      }
    }),
    platform,
  ));

// Both starts are committed poses on the same 16 degree incline. A short cast
// loses the crouched cap, and a grazing contact can lift the standing one.
for (const [x, y, halfHeight, speed] of [
  [2.02653384, 40.51342392, 0.1, 10.666301],
  [0.79302722, 41.14712906, 0.38, 8.6513552],
] as const) {
  test(`downhill snap keeps a capsule supported at half-height ${halfHeight}`, () =>
    runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(builder());
        const { world, stepDt } = app;
        const physics = app.get(Physics3D);
        const angle = (-16 * Math.PI) / 180;
        const slope = body(
          app,
          { ...origin, y: 40, qz: detSin(angle / 2), qw: detCos(angle / 2) },
          { hx: 200, hy: 0.5, hz: 160, surface: 12 },
        );
        const player = body(
          app,
          { x, y, z: 0 },
          { shape: "capsule", radius: 0.44, halfHeight },
          "kinematic",
        );
        world.add(player, CharacterController3D, { skin: 0.016, snap: 0.28 });
        world.add(player, CharacterMotor3D, { jumpSpeed: 7.5 });
        app.step();
        const saved = world.snapshot();
        const run = (predict: boolean) => {
          const motor = predict ? physics.staticMotor(player) : undefined;
          const generation = world.getField(player, CharacterMotor3D, "generation");
          for (let step = 0; step <= 24; step++) {
            const intent = { x: speed + step * 0.05, z: 0, acceleration: 0, jump: step === 24 };
            const next = motor?.advance(motor.checkpoint(), intent, stepDt);
            driveMotor3D(world, player, generation, intent);
            app.step();
            if (motor && next) expect(motor.checkpoint()).toEqual(next);
            const motion = physics.character(player)!;
            if (intent.jump) {
              expect(motion.grounded).toBe(false);
              expect(motion.achieved.y).toBeGreaterThan(0);
              break;
            }
            expect(motion.support).toBe(slope);
            expect(motion.groundSurface).toBe(12);
            expect(motion.achieved.x).toBeCloseTo(intent.x * stepDt, 5);
            const at = world.get(player, Transform3D);
            const gap =
              (at.y - 40 - halfHeight) * detCos(angle) - at.x * detSin(angle) - 0.5 - 0.44;
            expect(gap).toBeCloseTo(0.016, 4);
          }
          return world.stateHash();
        };
        const hash = run(false);
        world.restore(saved);
        expect(run(true)).toBe(hash);
      }),
      platform,
    ));
}

test("downhill snap respects a finite ledge and other solids on the same body", () =>
  runTest(
    Effect.gen(function* () {
      const angle = (-16 * Math.PI) / 180;
      for (const path of ["ledge", "wall", "short"] as const) {
        const app = yield* buildApp(builder());
        const { world } = app;
        const physics = app.get(Physics3D);
        const slope = body(
          app,
          { ...origin, y: 40 },
          {
            hx: path === "ledge" ? 2 : 200,
            hy: 0.5,
            hz: 160,
            qz: detSin(angle / 2),
            qw: detCos(angle / 2),
          },
        );
        const x = path === "ledge" ? 1.85 : 0;
        const y = 40.1 + (0.956 + x * detSin(angle)) / detCos(angle);
        const player = body(
          app,
          { x, y, z: 0 },
          { shape: "capsule", radius: 0.44, halfHeight: 0.1 },
          "kinematic",
        );
        world.add(player, CharacterController3D, {
          skin: 0.016,
          snap: path === "short" ? 0.01 : 0.28,
        });
        world.add(player, CharacterMotor3D);
        if (path === "wall") {
          const wall = world.spawn();
          world.relate(wall, ChildOf, slope);
          addTransform3D(world, wall, { x: 0.59, y: 1 });
          world.add(wall, Collider3D, { hx: 0.0005, hy: 1.5, hz: 2 });
        }
        app.step();
        expect(physics.character(player)!.support).toBe(slope);
        drive(app, player, path === "ledge" ? 42 : 10.666301, 0, 0);
        const motion = physics.character(player)!;
        if (path === "wall") {
          expect(motion.support).toBe(slope);
          expect(motion.achieved.x).toBeCloseTo(0.1335, 3);
        } else {
          expect(motion.grounded).toBe(false);
          expect(motion.support).toBe(NULL_ENTITY);
        }
      }
    }),
    platform,
  ));

test("a dynamic push, a kinematic deck and a thin skin retain their controller contacts", () =>
  runTest(
    Effect.gen(function* () {
      // These poses start within the skin, where a floor contact can precede a push.
      for (const [mode, x, y, z, vx, vz] of [
        ["push", -0.19870594, 64.83563232, 6.54252815, 14.7979393, -6.6630578],
        ["kinematic", -1.34784722, 64.83590057, 1.34784734, 2.03646753, -2.03646753],
        ["thin", 1.67769969, 64.82021332, -2.39223528, 1.55036068, -12.93462944],
      ] as const) {
        const app = yield* buildApp(builder());
        const { world } = app;
        const physics = app.get(Physics3D);
        const slab = { hx: 8.25, hy: 0.25, hz: 8.25, membership: 1, filter: 2 };
        const floor = body(
          app,
          { x: mode === "push" ? -slab.hx : 0, y: 63.75, z: 0 },
          slab,
          mode === "kinematic" ? "kinematic" : "fixed",
        );
        const crate =
          mode === "push"
            ? body(app, { x: 1, y: 63.75, z: 0 }, { ...slab, hx: 1 }, "dynamic")
            : NULL_ENTITY;
        if (crate) world.setField(crate, RigidBody3D, "gravityScale", 0);
        const player = body(
          app,
          { x, y, z },
          { shape: "capsule", radius: 0.44, halfHeight: 0.38, membership: 2, filter: 1 },
          "kinematic",
        );
        world.add(player, CharacterController3D, {
          skin: mode === "thin" ? 0.0005 : 0.016,
          snap: 0.28,
          mass: 1,
        });
        world.add(player, CharacterMotor3D);
        app.step();
        expect(physics.character(player)?.grounded).toBe(true);
        const generation = world.getField(player, CharacterMotor3D, "generation");
        expect(
          driveMotor3D(world, player, generation, {
            x: vx,
            z: vz,
            halfHeight: 0.1,
            acceleration: 0,
          }),
        ).toBe(true);
        app.step();
        const result = physics.character(player)!;
        expect(result.firstContact).toBe(floor);
        expect(result.normals.length).toBeGreaterThan(0);
        expect(result.support).toBe(crate || floor);
        if (crate) expect(world.getField(crate, Velocity3D, "x")).toBeGreaterThan(0);
      }
    }),
    platform,
  ));

test("accelerating along a wall preserves a warmed public sweep", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { player, wall } = course(app);
      // An interacting dynamic body puts the controller in the committed query scene.
      body(app, { ...origin, x: -10, y: 2 }, {}, "dynamic");
      app.step();
      const physics = app.get(Physics3D);
      const box = { shape: "box" as const, hx: 0.25, hy: 0.25, hz: 0.25 };
      const pose = { ...origin, x: -5, y: 1 };
      const right = { ...origin, x: 1 };
      const hit = createHitBuffer3D();
      expect(physics.sweepFirst(box, pose, right, 2, hit)).toBe(false);
      const warm = physics.queryStats();
      for (let i = 0; i < 40; i++) drive(app, player, 10, 1 + i * 0.15, 42);
      const contact = physics.character(player)!;
      expect(contact.firstContact).toBe(wall);
      expect(contact.normals.some((n) => n.x < -0.99)).toBe(true);
      expect(physics.sweepFirst(box, pose, right, 2, hit)).toBe(false);
      const after = physics.queryStats();
      expect(after.wasmAllocs).toBe(warm.wasmAllocs);
      expect(after.jsAllocs).toBe(warm.jsAllocs);
    }),
    platform,
  ));

test("a grounded dash cannot cross a wall even when its destination is clear", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { player, wall } = course(app);
      app.step();
      const motor = app.get(Physics3D).staticMotor(player);
      const next = motor.advance(motor.checkpoint(), 120, 0, 0, app.stepDt);
      drive(app, player, 120, 0, 0);
      expect(motor.checkpoint()).toEqual(next);
      expect(next.firstContact).toBe(wall);
      expect(next.center.x).toBeCloseTo(0.044, 3);
    }),
    platform,
  ));

test("a real climb cannot snap through a step to the floor behind it", () =>
  runTest(
    Effect.gen(function* () {
      const slab = { shape: "box" as const, hx: 5, hy: 0.25, hz: 8.25, z: 0 };
      const geometry = geometryCatalog3D([
        {
          kind: "compound",
          name: "step",
          parts: [
            { ...slab, x: -5, y: -0.25 },
            { ...slab, x: 5, y: 0.03 },
          ],
        },
      ]);
      const app = yield* buildApp(builder(true, geometry));
      const { world } = app;
      const step = body(app, { ...origin, y: 64 }, { shape: "compound", geometry: 0 });
      const player = body(
        app,
        { x: -1.6266666667, y: 64.836, z: 0 },
        { shape: "capsule", radius: 0.44, halfHeight: 0.38 },
        "kinematic",
      );
      world.add(player, CharacterController3D, {
        skin: 0.016,
        snap: 0.28,
        stepHeight: 0.33,
        stepWidth: 0.2,
      });
      world.add(player, CharacterMotor3D);
      app.step();
      for (let frame = 0; frame < 24; frame++) drive(app, player, 6.4, 0, 0);
      const at = world.get(player, Transform3D);
      expect(at.x).toBeGreaterThan(0.5);
      expect(at.y).toBeCloseTo(64.836 + 0.28, 2);
      expect(app.get(Physics3D).character(player)!.support).toBe(step);
    }),
    platform,
  ));

test("the committed placement may be grounded and its first dash slides once at the skin", () =>
  runTest(
    Effect.gen(function* () {
      expect(builder().serviceCapabilities(Physics3D)?.extra?.["staticMotor3D"]).toBe(true);
      expect(builder(false).serviceCapabilities(Physics3D)?.extra?.["staticMotor3D"]).toBe(false);
      const app = yield* buildApp(builder());
      const physics = app.get(Physics3D);
      const { player } = course(app);
      expect(() => physics.staticMotor(player)).toThrow(/first commit/);
      drive(app, player, 14, 0, 0);
      const motor = physics.staticMotor(player);
      const placed = motor.checkpoint();
      expect(placed).toMatchObject({
        phase: "placement",
        grounded: true,
        groundSurface: 512,
        center: { x: 0, z: 0 },
        velocity: { x: 0, y: -0.3, z: 0 },
      });
      let state = placed;
      for (const [x, z, acceleration] of [
        [14, 4, 0],
        [-6, 0, 42],
        [0, 0, 42],
      ] as const) {
        state = motor.advance(state, x, z, acceleration, app.stepDt);
        drive(app, player, x, z, acceleration);
        expect(state).toEqual(motor.checkpoint());
        const pose = app.world.get(player, Transform3D);
        expect(state.center).toEqual({ x: pose.x, y: pose.y, z: pose.z });
        if (x === 14) {
          expect(state.center.x).toBeCloseTo(0.044, 3);
          expect(state.center.z).toBeGreaterThan(0.06);
          expect(state.velocity).toEqual({ x, y: 0, z });
        }
      }
      expect(placed.center.x).toBe(0);
    }),
    platform,
  ));

test("reject incompatible dependencies, stale placements and non-representable input before replay", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world } = app;
      const physics = app.get(Physics3D);
      const { player, wall } = course(app);
      app.step();
      const first = physics.staticMotor(player);
      const placed = first.checkpoint();
      const saved = world.snapshot();
      expect(Object.isFrozen(placed)).toBe(true);
      expect(Object.isFrozen(placed.center)).toBe(true);
      expect(Object.isFrozen(placed.velocity)).toBe(true);
      expect(() => first.advance(placed, 1, 2, -1, app.stepDt)).toThrow(/acceleration/);
      expect(() => first.advance(placed, NaN, 2, 0, app.stepDt)).toThrow(/desiredX/);
      expect(() => first.advance(placed, 1, 1e60, 0, app.stepDt)).toThrow(/desiredZ/);
      expect(() => first.advance(placed, 1, 2, 0, 1 / 30)).toThrow(/dt/);
      expect(() => first.advance({ ...placed, phase: "falling" }, 1, 2, 0, app.stepDt)).toThrow(
        /phase/,
      );
      expect(() =>
        first.advance({ ...placed, center: { ...origin, y: Infinity } }, 1, 2, 0, app.stepDt),
      ).toThrow(/center.y/);
      expect(() =>
        first.advance({ ...placed, velocity: { ...origin, z: 1e50 } }, 1, 2, 0, app.stepDt),
      ).toThrow(/velocity.z/);
      expect(() =>
        first.advance(
          { ...placed, geometryRevision: placed.geometryRevision + 1 },
          1,
          2,
          0,
          app.stepDt,
        ),
      ).toThrow(/geometryRevision/);
      expect(world.snapshot()).toEqual(saved);
      const predict = () => first.advance(placed, 14, 0, 0, app.stepDt);
      const expected = predict();
      world.restore(saved);
      expect(() => predict()).toThrow(/stale/);
      const restored = physics.staticMotor(player);
      expect(restored.advance(placed, 14, 0, 0, app.stepDt)).toEqual(expected);
      world.setField(wall, Transform3D, "x", 4);
      world.setField(player, CharacterMotor3D, "acceleration", 11);
      const beforeEdit = world.snapshot();
      world.restore(beforeEdit);
      const committed = physics.staticMotor(player);
      expect(committed.acceleration).toBe(42);
      expect(committed.advance(placed, 14, 0, 0, app.stepDt)).toEqual(expected);
      app.step();
      expect(() => committed.checkpoint()).toThrow(/stale/);
      const edited = physics.staticMotor(player);
      expect(edited.acceleration).toBe(11);
      expect(() => edited.advance(placed, 14, 0, 0, app.stepDt)).toThrow(/geometryRevision/);
      world.setField(player, CharacterMotor3D, "frozen", true);
      app.step();
      expect(() => edited.checkpoint()).toThrow(/stale/);
      expect(() => physics.staticMotor(player)).toThrow(/frozen/);
      world.set(player, CharacterMotor3D, { frozen: false, graceSteps: 1 });
      app.step();
      expect(physics.staticMotor(player).geometryRevision).not.toBe(edited.geometryRevision);
      world.restore(saved);
      physics.displace(player, { ...origin, z: 1 });
      expect(() => physics.staticMotor(player)).toThrow(/displacement/);
      physics.teleport(player, { ...origin, y: 1 }, "clear");
      app.step();
      expect(() => physics.staticMotor(player)).toThrow(/displacement/);
      app.step();
      const fresh = physics.staticMotor(player);
      world.set(player, Transform3D, { qx: 0.6, qw: 0.8 });
      app.step();
      expect(() => fresh.checkpoint()).toThrow(/stale/);
      expect(() => physics.staticMotor(player)).toThrow(/upright/);
      world.restore(saved);
      const old = physics.staticMotor(player);
      world.destroyImmediate(player);
      const replacement = body(
        app,
        { ...origin, y: 1 },
        { shape: "capsule", membership: 2, filter: 1 },
        "kinematic",
      );
      expect(replacement).not.toBe(player);
      expect(entitySlot(replacement)).toBe(entitySlot(player));
      world.add(replacement, CharacterController3D);
      world.add(replacement, CharacterMotor3D);
      expect(() => old.checkpoint()).toThrow(/stale/);
      expect(() => physics.staticMotor(replacement)).toThrow(/placement/);
      app.step();
      expect(physics.staticMotor(replacement).checkpoint().phase).toBe("placement");
    }),
    platform,
  ));

test("a speculative command cannot move the authoritative capsule or leak across restore", () =>
  runTest(
    Effect.gen(function* () {
      const predicted = yield* buildApp(builder());
      const reference = yield* buildApp(builder());
      const { player } = course(predicted);
      const other = course(reference).player;
      predicted.step();
      reference.step();
      const physics = predicted.get(Physics3D);
      const motor = physics.staticMotor(player);
      const start = motor.checkpoint();
      const state = predicted.world.snapshot();
      const speculative = { ...start, center: { ...start.center, x: -4 } };
      motor.advance(speculative, 14, 0, 0, predicted.stepDt);
      drive(predicted, player, 14, 0, 0);
      drive(reference, other, 14, 0, 0);
      expect(predicted.world.stateHash()).toBe(reference.world.stateHash());

      motor.advance(motor.checkpoint(), 0, 6, 0, predicted.stepDt);
      drive(predicted, player, -6, 0, 0);
      drive(reference, other, -6, 0, 0);
      expect(predicted.world.stateHash()).toBe(reference.world.stateHash());

      predicted.world.restore(state);
      const restored = physics.staticMotor(player);
      restored.advance(restored.checkpoint(), 14, 0, 0, predicted.stepDt);
      drive(predicted, player, 14, 0, 0);
      drive(predicted, player, -6, 0, 0);
      expect(predicted.world.stateHash()).toBe(reference.world.stateHash());
    }),
    platform,
  ));

test("actor edits and changing walls give the same motion as a fresh restore", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const fresh = yield* buildApp(builder());
      const { world } = app;
      const { player, wall } = course(app);
      const crate = () =>
        body(app, { ...origin, x: 6, y: 2 }, { membership: 4, filter: 5 }, "dynamic");
      world.setField(player, CharacterMotor3D, "braking", 0);
      world.setField(player, Collider3D, "membership", 0x8000);
      let box = crate();
      app.step();
      drive(app, player, 0, 0, 0);

      function compare() {
        drive(app, player, 0, 0, 0);
        fresh.world.restore(world.snapshot());
        drive(app, player, 12, 0, 0);
        drive(fresh, player, 12, 0, 0);
        expect(app.get(Physics3D).character(player)).toEqual(
          fresh.get(Physics3D).character(player),
        );
        expect(world.stateHash()).toBe(fresh.world.stateHash());
        return world.getField(player, Transform3D, "x");
      }

      world.destroyImmediate(box);
      box = crate();
      expect(compare()).toBeCloseTo(0.044, 2);
      world.setField(player, Collider3D, "radius", 0.24);
      expect(compare()).toBeCloseTo(0.244, 2);
      world.setField(wall, Collider3D, "membership", 4);
      expect(compare()).toBeCloseTo(0.444, 2);
      world.setField(wall, Transform3D, "x", 1.125);
      world.setField(wall, Collider3D, "membership", 1);
      expect(compare()).toBeCloseTo(0.644, 2);
      expect(compare()).toBeCloseTo(0.744, 2);
      world.setField(wall, Collider3D, "sensor", true);
      expect(compare()).toBeCloseTo(0.944, 2);
      world.setField(wall, Transform3D, "x", 1.625);
      world.setField(wall, Collider3D, "sensor", false);
      expect(compare()).toBeCloseTo(1.144, 2);
      world.setField(wall, Transform3D, "x", 2.125);
      expect(compare()).toBeCloseTo(1.344, 2);
      world.destroyImmediate(box);
      world.setField(player, Collider3D, "membership", 0);
      expect(compare()).toBeCloseTo(1.544, 2);
      const child = world.spawn();
      world.relate(child, ChildOf, player);
      world.add(child, Collider3D, world.get(player, Collider3D));
      world.remove(player, Collider3D);
      expect(compare()).toBeCloseTo(1.744, 2);
    }),
    platform,
  ));

test("static lookup observes only this motor's net displacement before the next commit", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const physics = app.get(Physics3D);
      const { player } = course(app);
      const other = body(app, origin, { shape: "capsule", filter: 0 }, "kinematic");
      app.step();
      const motor = physics.staticMotor(player);
      const placed = motor.checkpoint();
      physics.target(other, { ...origin, x: 1 });
      app.world.add(other, CharacterController3D);
      expect(physics.staticMotor(player)).toBe(motor);
      physics.displace(player, { x: 1, y: -2, z: 3 });
      physics.displace(player, { x: -1, y: 2, z: -2 });
      expect(() => physics.staticMotor(player)).toThrow(/displacement/);
      physics.displace(player, { ...origin, z: -1 });
      expect(physics.staticMotor(player).checkpoint()).toEqual(placed);
      expect(() => app.step()).toThrow(/target conflicts/);
    }),
    platform,
  ));

test("two motors sharing a mask cross a flush seam with independent targets and contacts", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world, stepDt } = app;
      const physics = app.get(Physics3D);
      const { floor, player } = course(app);
      world.setField(floor, Transform3D, "z", -5);
      world.setField(floor, Collider3D, "hz", 5);
      const far = body(app, { ...origin, y: -0.5, z: 5 }, { hx: 40, hz: 5 });
      world.setField(player, Transform3D, "z", -0.6);
      const other = body(
        app,
        { x: -4, y: 0.836, z: 0.6 },
        world.get(player, Collider3D),
        "kinematic",
      );
      world.add(other, CharacterController3D, world.get(player, CharacterController3D));
      world.add(other, CharacterMotor3D);
      app.step();
      const a = physics.staticMotor(player);
      const b = physics.staticMotor(other);
      let first = a.checkpoint();
      let second = b.checkpoint();
      for (let i = 0; i < 12; i++) {
        first = a.advance(first, 14, 6, 0, stepDt);
        second = b.advance(second, 0, -6, 0, stepDt);
        driveMotor3D(world, player, world.getField(player, CharacterMotor3D, "generation"), {
          x: 14,
          z: 6,
          acceleration: 0,
        });
        driveMotor3D(world, other, world.getField(other, CharacterMotor3D, "generation"), {
          x: 0,
          z: -6,
          acceleration: 0,
        });
        app.step();
        expect(a.checkpoint()).toEqual(first);
        expect(b.checkpoint()).toEqual(second);
      }
      expect(first.center.z).toBeCloseTo(0.6, 2);
      expect(second.center.z).toBeCloseTo(-0.6, 2);
      expect(physics.character(player)!.support).toBe(far);
      expect(physics.character(other)!.support).toBe(floor);
      expect(physics.character(player)!.normals.some((n) => n.x < -0.99)).toBe(true);
      expect(physics.character(other)!.normals.some((n) => n.x < -0.99)).toBe(false);

      physics.teleport(other, { x: -2, y: 0.836, z: 1 }, "clear");
      expect(() => b.checkpoint()).toThrow(/stale/);
      const next = a.advance(a.checkpoint(), -4, 0, 0, stepDt);
      drive(app, player, -4, 0, 0);
      expect(a.checkpoint()).toEqual(next);
      const replacement = physics.staticMotor(other);
      const moved = replacement.advance(replacement.checkpoint(), 3, 0, 0, stepDt);
      drive(app, other, 3, 0, 0);
      expect(replacement.checkpoint()).toEqual(moved);
      world.setField(far, Transform3D, "y", -2);
      app.step();
      expect(() => a.checkpoint()).toThrow(/stale/);
      expect(() => replacement.checkpoint()).toThrow(/stale/);
    }),
    platform,
  ));

function sharedCourse(app: App) {
  const { world } = app;
  const scene = course(app);
  const other = body(
    app,
    { x: 0, y: 0.78, z: 2 },
    { ...world.get(scene.player, Collider3D), radius: 0.25, halfHeight: 0.5 },
    "kinematic",
  );
  world.add(other, CharacterController3D, { skin: 0.03, snap: 0.12 });
  world.add(other, CharacterMotor3D, { acceleration: 24 });
  return { ...scene, other };
}

test("fixed indexes live until the last predictor in each interaction group detaches", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { player, other } = sharedCourse(app);
      const separate = body(
        app,
        { x: -3, y: 1, z: 0 },
        {
          shape: "capsule",
          membership: 0x8000,
          filter: 1,
        },
        "kinematic",
      );
      app.world.add(separate, CharacterController3D);
      app.world.add(separate, CharacterMotor3D);
      app.step();
      const physics = app.get(Physics3D);
      const before = Native.liveResources;
      const first = physics.staticMotor(player);
      const one = Native.liveResources;
      expect(one).toBeGreaterThan(before);
      const peer = physics.staticMotor(other);
      expect(Native.liveResources).toBe(one);
      const independent = physics.staticMotor(separate);
      const both = Native.liveResources;
      expect(both).toBeGreaterThan(one);
      physics.teleport(player, origin, "clear");
      expect(() => first.checkpoint()).toThrow(/stale/);
      expect(Native.liveResources).toBe(both);
      expect(peer.checkpoint().halfHeight).toBe(0.5);
      physics.teleport(other, origin, "clear");
      expect(() => peer.checkpoint()).toThrow(/stale/);
      expect(Native.liveResources).toBe(one);
      expect(independent.checkpoint().phase).toBe("placement");
      physics.teleport(separate, origin, "clear");
      expect(Native.liveResources).toBe(before);
    }),
    platform,
  ));

test("authority reuses only a matching sweep from the current motor writer", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { player, other } = sharedCourse(app);
      const { world, stepDt } = app;
      const physics = app.get(Physics3D);
      app.step();
      const saved = world.snapshot();
      const run = (predict: boolean) => {
        const a = predict ? physics.staticMotor(player) : undefined;
        const b = predict ? physics.staticMotor(other) : undefined;
        const dash = { x: 30, z: 0, acceleration: 0 };
        const turn = { x: 0, z: 6, acceleration: 0 };
        const apply = (id: EntityId, intent: MotorIntent3D) => {
          expect(
            driveMotor3D(world, id, world.getField(id, CharacterMotor3D, "generation"), intent),
          ).toBe(true);
        };
        const before = physics.queryStats().reusedSweeps;
        const contact = a?.advance(a.checkpoint(), dash, stepDt);
        b?.advance(b.checkpoint(), dash, stepDt);
        apply(player, dash);
        apply(other, turn);
        app.step();
        if (a && contact) expect(a.checkpoint()).toEqual(contact);
        expect(physics.queryStats().reusedSweeps - before).toBe(predict ? 1 : 0);
        const first = world.snapshot();
        a?.advance(a.checkpoint(), turn, stepDt);
        claimMotor3D(world, player, 2);
        apply(player, turn);
        app.step();
        expect(physics.queryStats().reusedSweeps - before).toBe(predict ? 1 : 0);
        return [first, world.snapshot()];
      };
      const expected = run(false);
      world.restore(saved);
      expect(run(true)).toEqual(expected);
    }),
    platform,
  ));

test("a peer becoming fixed invalidates only predictors that can hit it, in either binding order", () =>
  runTest(
    Effect.gen(function* () {
      for (const peerFirst of [false, true]) {
        const app = yield* buildApp(builder());
        const { world, stepDt } = app;
        const { player, other } = sharedCourse(app);
        app.step();
        const physics = app.get(Physics3D);
        if (peerFirst) physics.staticMotor(other);
        const retained = physics.staticMotor(player);
        const peer = physics.staticMotor(other);
        const predicted = retained.advance(retained.checkpoint(), 4, 0, 0, stepDt);
        world.remove(other, CharacterMotor3D);
        world.remove(other, CharacterController3D);
        world.setField(other, RigidBody3D, "type", "fixed");
        world.setField(other, Transform3D, "x", -4);
        drive(app, player, 4, 0, 0);
        expect(() => peer.checkpoint()).toThrow(/stale/);
        expect(retained.checkpoint()).toEqual(predicted);

        world.set(other, Collider3D, { membership: 1, filter: 2, sensor: true });
        app.step();
        expect(retained.checkpoint().geometryRevision).toBe(predicted.geometryRevision);
        world.setField(other, Collider3D, "sensor", false);
        app.step();
        expect(() => retained.checkpoint()).toThrow(/stale/);
        expect(physics.staticMotor(player).geometryRevision).not.toBe(predicted.geometryRevision);
      }
    }),
    platform,
  ));

test("control handoffs preserve tied wall hits and bound the native prediction image", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world, stepDt } = app;
      const { player, other, wall } = sharedCourse(app);
      // A dash along z=0 hits the edges of both wall panels simultaneously.
      world.setField(wall, Transform3D, "z", -0.5);
      world.setField(wall, Collider3D, "hz", 0.5);
      const panel = body(app, { x: 0.625, y: 0, z: 0.5 }, { hx: 0.125, hy: 3, hz: 0.5 });
      world.setField(other, Transform3D, "z", 0);
      app.step();
      const physics = app.get(Physics3D);
      const survivor = physics.staticMotor(player);
      const start = survivor.checkpoint();
      const expected = survivor.advance(start, 30, 0, 0, stepDt);
      expect([wall, panel]).toContain(expected.firstContact);
      physics.staticMotor(other);
      // Rapier serializes pending updates too. Equal-size batches with the same
      // live geometry must not retain an extra entry per departed owner.
      const device = physics as Device;
      const repeat = () => {
        for (let i = 0; i < 32; i++) {
          claimMotor3D(world, other, 1 + (i % 2));
          app.step();
          const peer = physics.staticMotor(other);
          const small = peer.advance(peer.checkpoint(), 30, 0, 0, stepDt);
          expect(small.center.x).toBeCloseTo(0.22, 3);
          expect(survivor.advance(start, 30, 0, 0, stepDt)).toEqual(expected);
        }
        return device["predictions"].get(player)!.scene.native.serialize().byteLength;
      };
      const warmed = repeat();
      expect(repeat()).toBeLessThanOrEqual(warmed);
    }),
    platform,
  ));

test("rebuilding a crouched character keeps its feet planted and respects headroom", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world } = app;
      const { player } = course(app);
      const physics = app.get(Physics3D);
      app.step();
      const generation = world.getField(player, CharacterMotor3D, "generation");
      const driveHeight = (halfHeight: number) => {
        expect(driveMotor3D(world, player, generation, { x: 0, z: 0, halfHeight })).toBe(true);
        app.step();
        return physics.character(player)!.halfHeight;
      };
      expect(driveHeight(0.1)).toBeCloseTo(0.1);
      const ceiling = body(app, { ...origin, y: 1.3 }, { hx: 2, hy: 0.1, hz: 2 });
      expect(driveHeight(0.1)).toBeCloseTo(0.1);
      const y = world.getField(player, Transform3D, "y");
      const crouched = world.snapshot();
      for (const motor of ["frozen", "removed"]) {
        if (motor === "frozen") world.setField(player, CharacterMotor3D, "frozen", true);
        else world.remove(player, CharacterMotor3D);
        world.setField(player, RigidBody3D, "canSleep", false);
        app.step();
        expect(physics.character(player)!.halfHeight).toBeCloseTo(0.1);
        expect(world.getField(player, Transform3D, "y")).toBeCloseTo(y, 4);
        world.setField(player, Collider3D, "radius", 0.43);
        app.step();
        expect(physics.character(player)!.halfHeight).toBeCloseTo(0.1);
        world.setField(player, Collider3D, "halfHeight", 0.08);
        app.step();
        expect(physics.character(player)!.halfHeight).toBeCloseTo(0.08);
        world.restore(crouched);
      }
      world.setField(player, RigidBody3D, "canSleep", false);
      expect(driveHeight(0.1)).toBeCloseTo(0.1);
      expect(world.getField(player, Transform3D, "y")).toBeCloseTo(y, 4);
      world.setField(player, Collider3D, "radius", 0.43);
      expect(driveHeight(0.38)).toBeCloseTo(0.1);
      const saved = world.snapshot();
      expect(driveHeight(0.38)).toBeCloseTo(0.1);
      world.restore(saved);
      expect(driveHeight(0.38)).toBeCloseTo(0.1);
      world.destroyImmediate(ceiling);
      app.step();
      expect(driveHeight(0.38)).toBeCloseTo(0.38);
    }),
    platform,
  ));

test("different capsule sizes survive same-tick restore and removal of the first motor", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world, stepDt } = app;
      const { player, other } = sharedCourse(app);
      app.step();
      const physics = app.get(Physics3D);
      const a = physics.staticMotor(player);
      const b = physics.staticMotor(other);
      const saved = world.snapshot();
      const fast = { x: 30, z: 0, halfHeight: 0.1, acceleration: 0 };
      const slow = { x: 30, z: 0, acceleration: 24 };
      const small = a.advance(a.checkpoint(), fast, stepDt);
      const tall = b.advance(b.checkpoint(), slow, stepDt);
      expect(small.center.x).toBeCloseTo(0.044, 3);
      expect(tall.center.x).toBeCloseTo(0.4 / 60, 4);
      world.restore(saved);
      expect(() => a.checkpoint()).toThrow(/stale/);
      expect(() => b.checkpoint()).toThrow(/stale/);
      const first = physics.staticMotor(player);
      const second = physics.staticMotor(other);
      expect(second.advance(second.checkpoint(), slow, stepDt)).toEqual(tall);
      expect(first.advance(first.checkpoint(), fast, stepDt)).toEqual(small);
      driveMotor3D(world, player, world.getField(player, CharacterMotor3D, "generation"), fast);
      driveMotor3D(world, other, world.getField(other, CharacterMotor3D, "generation"), slow);
      app.step();
      expect(first.checkpoint()).toEqual(small);
      expect(second.checkpoint()).toEqual(tall);

      world.destroyImmediate(player);
      expect(() => first.checkpoint()).toThrow(/stale/);
      const contact = second.advance(tall, 30, 0, 0, stepDt);
      drive(app, other, 30, 0, 0);
      expect(second.checkpoint()).toEqual(contact);
      expect(contact.center.x).toBeCloseTo(0.22, 3);
      expect(contact.halfHeight).toBe(0.5);
    }),
    platform,
  ));

test("teleport keep and clear preserve the placement policy and the next eligible step", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { player } = course(app);
      const physics = app.get(Physics3D);
      app.step();
      for (const policy of ["keep", "clear"] as const) {
        drive(app, player, -6, 0, 0);
        const old = physics.staticMotor(player);
        physics.teleport(player, { x: -4, y: 3, z: 0 }, policy);
        expect(() => old.checkpoint()).toThrow(/stale/);
        expect(() => physics.staticMotor(player)).toThrow(/commit/);
        app.step();
        const motor = physics.staticMotor(player);
        const placed = motor.checkpoint();
        expect(placed).toMatchObject({
          phase: "placement",
          grounded: false,
          center: { x: -4, y: 3 },
          velocity: { x: policy === "keep" ? -6 : 0 },
        });
        const next = motor.advance(placed, 6, 0, motor.acceleration, app.stepDt);
        drive(app, player, 6, 0);
        expect(motor.checkpoint()).toEqual(next);
      }
    }),
    platform,
  ));

test("an offset child capsule snaps across a drop and retires its binding when the child is replaced", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world } = app;
      const { player, floor } = course(app);
      const physics = app.get(Physics3D);
      const shape = world.get(player, Collider3D);
      world.remove(player, Collider3D);
      world.setField(player, Transform3D, "y", 0.586);
      world.set(floor, Collider3D, { hx: 2, hz: 1 });
      const low = body(app, { x: 0, y: -0.6, z: 3 }, { hx: 4, hz: 2 });
      const attach = () => {
        const child = world.spawn();
        world.relate(child, ChildOf, player);
        addTransform3D(world, child, { y: 0.25 });
        world.add(child, Collider3D, shape);
        return child;
      };
      const child = attach();
      app.step();
      const motor = physics.staticMotor(player);
      const next = motor.advance(motor.checkpoint(), 0, 120, 0, app.stepDt);
      drive(app, player, 0, 120, 0);
      expect(physics.character(player)!.support).toBe(low);
      expect(next).toEqual(motor.checkpoint());
      expect(next.center.y).toBeCloseTo(0.486, 3);
      world.destroyImmediate(child);
      const replacement = attach();
      expect(entitySlot(replacement)).toBe(entitySlot(child));
      expect(() => motor.checkpoint()).toThrow(/stale/);
      app.step();
      const rebound = physics.staticMotor(player);
      expect(rebound.checkpoint().phase).toBe("placement");
      world.setField(replacement, Collider3D, "filter", 0);
      app.step();
      expect(() => rebound.checkpoint()).toThrow(/stale/);
      const masked = physics.staticMotor(player);
      expect(masked.geometryRevision).not.toBe(rebound.geometryRevision);
      expect(masked.checkpoint().grounded).toBe(false);
    }),
    platform,
  ));

test("a rising checkpoint clears upward speed against the same ceiling as the motor", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { player } = course(app);
      app.world.setField(player, Transform3D, "y", 1.5);
      app.world.setField(player, CharacterMotor3D, "vy", 20);
      body(app, { ...origin, y: 3 }, { hx: 3, hz: 3 });
      app.step();
      const motor = app.get(Physics3D).staticMotor(player);
      const blocked = motor.advance(motor.checkpoint(), 0, 0, 0, app.stepDt);
      app.step();
      expect(blocked).toEqual(motor.checkpoint());
      expect(blocked).toMatchObject({ grounded: false, velocity: { y: 0 }, phase: "falling" });
    }),
    platform,
  ));

function authoritative(app: App, id: EntityId) {
  const { x, y, z } = app.world.get(id, Transform3D);
  const { vx, vy, vz, phase, source, jumpHeld, buffered, grace, cut, takeoff, landed } =
    app.world.get(id, CharacterMotor3D);
  const { grounded, achieved, support, supportNormal, firstContact, normals, halfHeight } = app
    .get(Physics3D)
    .character(id)!;
  return {
    center: { x, y, z },
    velocity: { x: vx, y: vy, z: vz },
    phase,
    grounded,
    groundSurface: app.world.getField(id, CharacterController3D, "groundSurface"),
    achieved,
    support,
    supportNormal,
    firstContact,
    normals,
    halfHeight,
    source,
    jumpHeld,
    buffered,
    grace,
    releaseCut: cut,
    takeoff,
    landed,
    achievedVelocity: {
      x: achieved.x / app.stepDt,
      y: achieved.y / app.stepDt,
      z: achieved.z / app.stepDt,
    },
  };
}

test("10,000 seeded moves and 1–16 step corrections match an independent motor through slides, stairs and slopes", () =>
  runTest(
    Effect.gen(function* () {
      function terrain(app: App) {
        const { player } = course(app);
        app.world.setField(player, Transform3D, "y", 2);
        app.world.set(player, CharacterController3D, { stepHeight: 0.3, stepWidth: 0.2 });
        const stair = body(app, { x: -3.5, y: 0.09, z: 0 }, { hx: 1.5, hy: 0.09, hz: 20 });
        const ramp = body(
          app,
          { x: -7.4, y: 0.55, z: 0, qz: -0.1, qw: 0.99498743710662 },
          { hx: 2.5, hy: 0.1, hz: 20 },
        );
        app.step();
        return { player, stair, ramp };
      }
      const reference = yield* buildApp(builder());
      const client = yield* buildApp(builder());
      const { player, stair, ramp } = terrain(reference);
      const motor = client.get(Physics3D).staticMotor(terrain(client).player);
      const physics = reference.get(Physics3D);
      const random = createRng(0xbac0);
      const dt = client.stepDt;
      const revision = motor.geometryRevision;
      const history: MotorState3D[] = [motor.checkpoint()];
      const inputs: [number, number, number][] = [];
      const surfaces = new Set<EntityId>();
      const lengths = new Set<number>();
      let predicted = history[0]!;
      let slides = 0,
        landings = 0;
      for (let i = 0; i < 10000; i++) {
        const t = i % 256;
        const dash = t >= 52 && t < 64;
        const x = t < 52 || t >= 130 ? 6 : t >= 110 ? 0 : dash ? -14 : -6;
        const z = t < 52 ? (i % 512 < 256 ? 4 : -4) : x === 0 ? 0 : random() - 0.5;
        const command: [number, number, number] = [x, z, dash ? 0 : motor.acceleration];
        inputs.push(command);
        drive(reference, player, ...command);
        const result = physics.character(player)!;
        if (result.grounded) surfaces.add(result.support);
        if (result.normals.some((n) => n.x < -0.99) && result.achieved.z !== 0) slides++;
        if (reference.world.getField(player, CharacterMotor3D, "landed")) landings++;
        const expected = { ...authoritative(reference, player), geometryRevision: revision };
        history.push(expected);
        predicted = motor.advance(predicted, ...command, dt);
        expect(predicted).toEqual(expected);
        if (i >= 16 && i % 17 === 0) {
          const length = 1 + (i % 16);
          lengths.add(length);
          const start = i + 1 - length;
          for (let pass = 0; pass < 2; pass++) {
            let replay = history[start]!;
            for (let j = start; j <= i; j++) {
              replay = motor.advance(replay, ...inputs[j]!, dt);
              expect(replay).toEqual(history[j + 1]!);
            }
          }
        }
      }
      expect(lengths.size).toBe(16);
      expect(slides).toBeGreaterThan(500);
      expect(landings).toBeGreaterThan(25);
      expect(surfaces.has(stair)).toBe(true);
      expect(surfaces.has(ramp)).toBe(true);
      expect(client.stepIndex).toBe(1);
    }),
    platform,
  ));

for (const jump of [false, true]) {
  test(`a warmed twelve-step wall slide reuses prediction scratch (jump=${jump})`, () =>
    runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(builder());
        const { player } = course(app);
        if (jump)
          app.world.set(player, CharacterMotor3D, {
            jumpSpeed: 6,
            releaseSpeed: 2,
            bufferSteps: 4,
            graceSteps: 2,
          });
        app.step();
        const motor = app.get(Physics3D).staticMotor(player);
        const placed = motor.checkpoint();
        const dt = app.stepDt;
        const commands = Array.from({ length: 12 }, (_, i) => ({
          x: 14,
          z: 3,
          acceleration: 0,
          jump: jump && i < 5,
        }));
        function replay() {
          let state = placed;
          for (let i = 0; i < 12; i++) state = motor.advance(state, commands[i]!, dt);
          return state;
        }
        for (let i = 0; i < 300; i++) replay();
        const generation = app.world.getField(player, CharacterMotor3D, "generation");
        for (const command of commands) {
          driveMotor3D(app.world, player, generation, command);
          app.step();
        }
        const expected = motor.checkpoint();
        expect(expected.phase).toBe(jump ? "rising" : "supported");
        const live = Native.liveResources;
        const count = 64;
        Bun.gc(true);
        const before = heapStats().objectTypeCounts;
        let result = placed;
        for (let i = 0; i < count; i++) result = replay();
        const after = heapStats().objectTypeCounts;
        expect(result).toEqual(expected);
        expect(Native.liveResources).toBe(live);
        // Allow fixed heapStats overhead, but no per-replay closures, arrays or lexical environments.
        for (const type of ["Function", "Array", "JSLexicalEnvironment"])
          expect((after[type] ?? 0) - (before[type] ?? 0)).toBeLessThan(count);
        // Keep the original five-object budget per step, including Rapier hit wrappers.
        expect((after.Object ?? 0) - (before.Object ?? 0)).toBeLessThan(5 * 12 * count + 256);
      }),
      platform,
    ));
}

test("a single prepared capsule alternates between opposite sides, including the step after a dash", () =>
  runTest(
    Effect.gen(function* () {
      const client = yield* buildApp(builder());
      const { player } = course(client);
      client.step();
      const motor = client.get(Physics3D).staticMotor(player);
      const runs = [];
      for (const sign of [1, -1]) {
        const app = yield* buildApp(builder());
        const { player: actor } = course(app);
        app.world.set(actor, Transform3D, { x: sign === 1 ? 0 : 1.25, z: 15 * sign });
        app.step();
        const read = () => ({
          ...authoritative(app, actor),
          geometryRevision: motor.geometryRevision,
        });
        const initial = read();
        drive(app, actor, sign * 14, 4, 0);
        const dash = read();
        drive(app, actor, sign * -6, 0);
        runs.push({ sign, initial, dash, after: read() });
      }
      for (let i = 0; i < 64; i++) {
        for (const { sign, initial, dash, after } of runs) {
          const next = motor.advance(initial, sign * 14, 4, 0, client.stepDt);
          expect(next).toEqual(dash);
          expect(motor.advance(next, sign * -6, 0, motor.acceleration, client.stepDt)).toEqual(
            after,
          );
        }
      }
    }),
    platform,
  ));

test("filtered actors, sensors and preview edits leave committed queries, history and ordered events intact", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder().includePresentationComponentsInPreview());
      const { world } = app;
      const physics = app.get(Physics3D);
      const { player, wall } = course(app);
      const sensor = body(app, { ...origin, y: 1 }, { sensor: true }, "kinematic");
      const visual = world.spawn();
      addTransform3D(world, visual, origin);
      const ghost = body(app, { x: 0, y: 1, z: -1 }, { membership: 4, filter: 2 }, "dynamic");
      world.add(ghost, Velocity3D, { z: 10 });
      body(app, { ...origin, y: 1 }, { membership: 1, filter: 4 }, "kinematic");
      const events: string[] = [];
      app.onStepEvent(PhysicsTransition3D, (event) => events.push(JSON.stringify(event)));
      app.step();
      const saved = world.snapshot();
      const reference = yield* buildApp(builder());
      const actor = course(reference).player;
      reference.step();
      const run = (predict: boolean) => {
        events.length = 0;
        world.setField(wall, Transform3D, "x", 6);
        const ray = () =>
          physics.ray({ ...origin, y: 1 }, { ...origin, x: 1 }, 10, { sensors: true });
        const preview = () => physics.preview!.ray({ ...origin, y: 1 }, { ...origin, x: 1 }, 10);
        const liveHits = ray(),
          edits = preview();
        expect(liveHits.find((h) => h.collider === wall)!.distance).toBeCloseTo(0.5);
        expect(edits.find((h) => h.collider === wall)!.distance).toBeCloseTo(5.875);
        const before = world.snapshot(),
          hash = world.stateHash();
        const contacts = physics.pairs();
        const stats = physics.queryStats();
        if (predict) {
          const motor = physics.staticMotor(player);
          let state = motor.checkpoint();
          for (let i = 0; i < 12; i++) {
            state = motor.advance(state, 14, 3, 0, app.stepDt);
            drive(reference, actor, 14, 3, 0);
            expect(state).toMatchObject(authoritative(reference, actor));
          }
          expect(physics.queryStats()).toMatchObject({
            candidates: stats.candidates,
            narrowTests: stats.narrowTests,
            resultWrappers: stats.resultWrappers,
          });
        }
        expect(world.stateHash()).toBe(hash);
        expect(world.snapshot()).toEqual(before);
        expect(physics.pairs()).toEqual(contacts);
        expect(ray()).toEqual(liveHits);
        expect(preview()).toEqual(edits);
        world.setField(wall, Transform3D, "x", 0.625);
        for (let i = 0; i < 12; i++) {
          world.setField(visual, Transform3D, "z", i - 6);
          physics.target(sensor, { x: 0, y: 1, z: i - 6 });
          if (predict) {
            const motor = physics.staticMotor(player);
            motor.advance(motor.checkpoint(), 14, 3, 0, app.stepDt);
          }
          drive(app, player, 14, 3, 0);
        }
        return {
          events: events.slice(),
          ghost: world.get(ghost, Transform3D),
          hash: world.stateHash(),
          bytes: world.snapshot(),
          pairs: physics.pairs(),
          hits: ray(),
          preview: preview(),
        };
      };
      const expected = run(false);
      expect(expected.ghost.z).toBeGreaterThan(1);
      expect(expected.events.length).toBeGreaterThan(0);
      world.restore(saved);
      expect(run(true)).toEqual(expected);
    }),
    platform,
  ));

test("a moving dependency fails at the committed mask and independent App scopes release every native allocation", async () => {
  const initial = Native.liveResources;
  await runTest(
    Effect.gen(function* () {
      const survivor = yield* buildApp(builder());
      const hero = course(survivor).player;
      survivor.step();
      const motor = survivor.get(Physics3D).staticMotor(hero);
      const point = motor.checkpoint();
      const move = () => motor.advance(point, 14, 0, 0, survivor.stepDt);
      const expected = move();
      const baseline = Native.liveResources;
      const closed = yield* Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(builder());
          const { world } = app;
          const physics = app.get(Physics3D);
          const { player } = course(app);
          const deck = body(app, { ...origin, x: -4 }, { filter: 4 }, "kinematic");
          app.step();
          const acquired = physics.staticMotor(player);
          expect(acquired.advance(point, 14, 0, 0, app.stepDt)).toEqual(expected);
          world.setField(deck, Collider3D, "filter", 2);
          expect(acquired.advance(point, 14, 0, 0, app.stepDt)).toEqual(expected);
          app.step();
          expect(() => acquired.checkpoint()).toThrow(/stale/);
          for (const kind of ["kinematic", "dynamic"] as const) {
            world.setField(deck, RigidBody3D, "type", kind);
            app.step();
            const live = Native.liveResources;
            for (let i = 0; i < 10; i++) {
              expect(() => physics.staticMotor(player)).toThrow(
                `${deck} RigidBody3D.type: ${kind}`,
              );
              expect(Native.liveResources).toBe(live);
            }
          }
          world.setField(deck, Collider3D, "filter", 4);
          app.step();
          const saved = world.snapshot();
          const replay = () => {
            const local = physics.staticMotor(player);
            let state = local.checkpoint();
            for (let j = 0; j < 12; j++) state = local.advance(state, 6, 3, 42, app.stepDt);
            return state;
          };
          world.restore(saved);
          const end = replay();
          const live = Native.liveResources;
          for (let i = 0; i < 100; i++) {
            world.restore(saved);
            expect(replay()).toEqual(end);
            expect(Native.liveResources).toBe(live);
            expect(move()).toEqual(expected);
          }
          const local = physics.staticMotor(player);
          const corrupt = saved.slice(0, saved.length - 1);
          expect(() => world.restore(corrupt)).toThrow();
          expect(replay()).toEqual(end);
          return local;
        }),
      );
      expect(() => closed.checkpoint()).toThrow(/disposed/);
      expect(move()).toEqual(expected);
      expect(Native.liveResources).toBe(baseline);
    }),
    platform,
  );
  expect(Native.liveResources).toBe(initial);
});

test("a buffered press survives pause and restore, launches once and releases under a ceiling", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world, stepDt } = app;
      const physics = app.get(Physics3D);
      const { player } = course(app);
      world.setField(player, Transform3D, "y", 0.86);
      world.set(player, CharacterMotor3D, {
        jumpSpeed: 6,
        releaseSpeed: 2,
        graceSteps: 2,
        bufferSteps: 4,
      });
      world.setField(player, CharacterController3D, "snap", 0);
      const ceiling = body(app, { ...origin, y: 2.34 }, { hx: 4, hz: 4 });
      app.step();
      const generation = world.getField(player, CharacterMotor3D, "generation");
      const binding = physics.staticMotor(player);
      const start = binding.checkpoint();
      const press = { x: -3, z: 0, jump: true, acceleration: 0 };
      driveMotor3D(world, player, generation, press);
      expect(binding.checkpoint()).toEqual(start);
      app.step();
      const pending = binding.advance(start, press, stepDt);
      expect(pending).toEqual(binding.checkpoint());
      expect(pending).toMatchObject({ jumpHeld: true, buffered: 4, takeoff: false });
      const saved = world.snapshot();
      app.setSystemEnabled("physics", "physics3d.step", false);
      app.stepN(3);
      expect(binding.checkpoint()).toEqual(pending);
      app.setSystemEnabled("physics", "physics3d.step", true);
      function run() {
        const motor = physics.staticMotor(player);
        let state = pending;
        const results: MotorState3D[] = [];
        for (let i = 0; i < 24; i++) {
          const intent = { ...press, jump: i < 3 };
          state = motor.advance(state, intent, stepDt);
          driveMotor3D(world, player, generation, intent);
          app.step();
          expect(state).toEqual(motor.checkpoint());
          results.push(state);
        }
        expect(results.filter((s) => s.takeoff)).toHaveLength(1);
        expect(results.filter((s) => s.landed)).toHaveLength(2);
        expect(results[2]).toMatchObject({ takeoff: true, velocity: { x: -3, y: 6 } });
        expect(results[3]!.velocity.y).toBe(2);
        expect(results[4]!.velocity.y).toBeCloseTo(1.7);
        expect(results.find((s) => s.firstContact === ceiling)).toMatchObject({
          velocity: { y: 0 },
        });
        return results;
      }
      const expected = run();
      world.restore(saved);
      expect(() => binding.advance(pending, press, stepDt)).toThrow(/stale/);
      expect(run()).toEqual(expected);
      world.restore(saved);
      const old = physics.staticMotor(player);
      physics.teleport(player, { ...origin, y: 3 }, "clear");
      expect(() => old.advance(pending, press, stepDt)).toThrow(/stale/);
      app.step();
      expect(physics.staticMotor(player).checkpoint()).toMatchObject({
        buffered: 0,
        grace: 0,
        jumpHeld: false,
      });
    }),
    platform,
  ));

test("a reduced capsule stays foot anchored under a beam and expands on the first clear command after restore", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world, stepDt } = app;
      const { player } = course(app);
      const physics = app.get(Physics3D);
      body(app, { x: 0, y: 1.4, z: 2 }, { hx: 3, hy: 0.1, hz: 1 });
      app.step();
      const generation = world.getField(player, CharacterMotor3D, "generation");
      const binding = physics.staticMotor(player);
      const start = binding.checkpoint();
      expect(() => binding.advance(start, { x: 0, z: 0, halfHeight: 0.6 }, stepDt)).toThrow(
        /halfHeight/,
      );
      function move(intent: MotorIntent3D) {
        const motor = physics.staticMotor(player);
        const predicted = motor.advance(motor.checkpoint(), intent, stepDt);
        driveMotor3D(world, player, generation, intent);
        app.step();
        expect(motor.checkpoint()).toEqual(predicted);
        return predicted;
      }
      const short = move({ x: 0, z: 0, halfHeight: 0.1 });
      expect(short.halfHeight).toBe(Math.fround(0.1));
      expect(short.center.y - short.halfHeight).toBeCloseTo(start.center.y - start.halfHeight, 6);
      expect(short.achievedVelocity.y).toBeCloseTo(0, 4);
      const below = move({ x: 12, z: 120, halfHeight: 0.1, acceleration: 0 });
      expect(below.firstContact).not.toBe(0);
      expect(below.center.z).toBeCloseTo(2, 2);
      const blocked = move({ x: 0, z: 6, acceleration: 0 });
      expect(blocked.halfHeight).toBe(short.halfHeight);
      expect(blocked.achieved.z).toBeCloseTo(0.1, 3);
      const saved = world.snapshot();
      const clear = () => {
        const results: MotorState3D[] = [];
        for (let i = 0; i < 20; i++) results.push(move({ x: 0, z: 6 }));
        expect(results[0]!.halfHeight).toBe(short.halfHeight);
        expect(results.at(-1)!.halfHeight).toBe(start.halfHeight);
        expect(results.at(-1)!.center.y).toBeCloseTo(start.center.y, 3);
        return results;
      };
      const expected = clear();
      world.restore(saved);
      expect(physics.staticMotor(player).checkpoint()).toEqual(blocked);
      expect(clear()).toEqual(expected);
    }),
    platform,
  ));

test(
  "10,000 seeded steps replay all suffix lengths over a sloping passage and a ledge",
  () =>
    runTest(
      Effect.gen(function* () {
        const qz = 0.05;
        const qw = Math.sqrt(1 - qz * qz);
        function passage(app: App) {
          const { world } = app;
          const { player, floor, wall } = course(app);
          world.destroyImmediate(wall);
          world.setField(floor, Transform3D, "y", -1.5);
          world.set(player, Transform3D, { x: -3, y: 0.8 });
          world.set(player, CharacterMotor3D, {
            jumpSpeed: 5,
            releaseSpeed: 2,
            graceSteps: 2,
            bufferSteps: 4,
          });
          const ramp = body(app, { ...origin, qz, qw }, { hx: 4, hy: 0.1, hz: 4 });
          body(app, { ...origin, y: 1.525 }, { hx: 0.6, hy: 0.1, hz: 4 });
          app.step();
          return { player, ramp };
        }
        const reference = yield* buildApp(builder());
        const client = yield* buildApp(builder());
        const { player, ramp } = passage(reference);
        const motor = client.get(Physics3D).staticMotor(passage(client).player);
        const { world, stepDt } = reference;
        const generation = world.getField(player, CharacterMotor3D, "generation");
        const saved = world.snapshot();
        const random = createRng(0x42b1);
        const lengths = new Set<number>();
        let slopes = 0,
          blocked = 0,
          expanded = 0,
          jumps = 0;
        for (let run = 0; run < 80; run++) {
          if (run) world.restore(saved);
          const inputs: MotorIntent3D[] = [];
          const history = [motor.checkpoint()];
          let state = history[0]!;
          let offEdge = 0;
          const age = 2 + (run % 2);
          for (let i = 0; i < 125; i++) {
            const before = state;
            if (before.center.x > 3.5) offEdge = before.grounded ? 0 : offEdge + 1;
            const intent = {
              x: 5.8 + random() * 0.4,
              z: random() - 0.5,
              acceleration: 0,
              jump: offEdge >= age && offEdge < age + 4,
              halfHeight: before.center.x > -2 && before.center.x < 0 ? 0.1 : undefined,
            };
            inputs.push(intent);
            driveMotor3D(world, player, generation, intent);
            reference.step();
            const expected = {
              ...authoritative(reference, player),
              geometryRevision: motor.geometryRevision,
            };
            history.push(expected);
            state = motor.advance(before, intent, stepDt);
            expect(state).toEqual(expected);
            if (Math.abs(state.center.x) < 0.6) {
              // Signed distance from the bottom cap to the ramp's top face.
              const gap =
                (1 - 2 * qz * qz) * (state.center.y - state.halfHeight) -
                2 * qz * qw * state.center.x -
                0.1 -
                0.44;
              expect(gap).toBeGreaterThan(0);
              expect(gap).toBeLessThan(0.017);
              expect(state.support).toBe(ramp);
              expect(state.halfHeight).toBe(Math.fround(0.1));
            }
            if (state.support === ramp && state.supportNormal.x < -0.08) slopes++;
            if (before.center.x >= 0 && before.center.x < 0.5 && state.halfHeight < 0.2) blocked++;
            if (before.halfHeight < 0.2 && state.halfHeight > 0.3) expanded++;
            if (state.takeoff) jumps++;
            if (i >= 16 && i % 17 === 0) {
              const length = 1 + ((run + i) % 16);
              lengths.add(length);
              const start = i + 1 - length;
              for (let pass = 0; pass < 2; pass++) {
                let replay = history[start]!;
                for (let j = start; j <= i; j++) {
                  replay = motor.advance(replay, inputs[j]!, stepDt);
                  expect(replay).toEqual(history[j + 1]!);
                }
              }
            }
          }
        }
        expect(lengths.size).toBe(16);
        expect(slopes).toBeGreaterThan(2000);
        expect(blocked).toBeGreaterThan(250);
        expect(expanded).toBe(80);
        expect(jumps).toBe(40);
        expect(client.stepIndex).toBe(1);
      }),
      platform,
    ),
  30_000,
);

for (const age of [2, 3]) {
  test(`the ledge grants two eligible decisions, press on decision ${age}`, () =>
    runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(builder());
        const { world, stepDt } = app;
        const { player, floor } = course(app);
        world.setField(floor, Collider3D, "hz", 0.5);
        world.set(player, CharacterMotor3D, { jumpSpeed: 5, graceSteps: 2 });
        app.step();
        const physics = app.get(Physics3D);
        const motor = physics.staticMotor(player);
        const generation = world.getField(player, CharacterMotor3D, "generation");
        let state = motor.checkpoint();
        for (let step = 0; step <= age; step++) {
          const intent = { x: 0, z: step === 0 ? 60 : 5, acceleration: 0, jump: step === age };
          state = motor.advance(state, intent, stepDt);
          driveMotor3D(world, player, generation, intent);
          app.step();
          expect(state).toEqual(motor.checkpoint());
          expect(state.grounded).toBe(false);
          expect(state.takeoff).toBe(step === 2 && age === 2);
        }
        expect(state.velocity.z).toBe(5);
        expect(state.grace).toBe(0);
      }),
      platform,
    ));
}

test("XYZ descent lands on the first reachable surface and yields one solved pose to steering", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world, stepDt } = app;
      const physics = app.get(Physics3D);
      const { player, wall, floor } = course(app);
      world.setField(player, Transform3D, "y", 5);
      world.setField(wall, Collider3D, "hy", 6);
      const high = body(app, { ...origin, y: 2.5 }, { hx: 2, hz: 0.75 });
      app.step();
      const generation = world.getField(player, CharacterMotor3D, "generation");
      const motor = physics.staticMotor(player);
      const start = motor.checkpoint();
      const saved = world.snapshot();
      for (const cross of [false, true]) {
        if (cross) world.restore(saved);
        const binding = physics.staticMotor(player);
        const surface = cross ? floor : high;
        let state = start;
        const commands: MotorIntent3D[] = [];
        const history: MotorState3D[] = [];
        let hitWall = false;
        for (let step = 0; step < 40 && !state.grounded; step++) {
          const intent = { kind: "velocity", x: 6, y: -8 - step, z: cross ? 18 : 0 } as const;
          commands.push(intent);
          state = binding.advance(state, intent, stepDt);
          driveMotor3D(world, player, generation, intent);
          expect(() => driveMotor3D(world, player, generation, { x: 1, z: 0 })).toThrow(
            /duplicate/,
          );
          app.step();
          expect(state).toEqual(binding.checkpoint());
          expect(state.source).toBe("velocity");
          expect(state.center.x).toBeLessThan(0.046);
          if (state.firstContact === wall && state.achievedVelocity.x < 1) hitWall = true;
          const below = physics.ray(state.center, { x: 0, y: -1, z: 0 }, 8, {
            exclude: player,
          })[0]!;
          if (state.grounded) expect(below.collider).toBe(surface);
          history.push(state);
        }
        expect(hitWall).toBe(true);
        expect(state).toMatchObject({
          grounded: true,
          support: surface,
          landed: true,
          velocity: { y: 0 },
        });
        expect(state.center.y).toBeCloseTo(cross ? 0.836 : 3.836, 2);
        const contact = state;
        const steer = { x: -3, z: 0, acceleration: 0 };
        state = binding.advance(contact, steer, stepDt);
        driveMotor3D(world, player, generation, steer);
        app.step();
        expect(state).toEqual(binding.checkpoint());
        expect(state).toMatchObject({
          source: "motor",
          grounded: true,
          velocity: { y: 0 },
          landed: false,
        });
        expect(physics.character(player)!.velocityDelta).toEqual({
          x: Math.fround(-3 * stepDt),
          y: 0,
          z: 0,
        });
        expect(state.center.x - contact.center.x).toBeCloseTo(state.achieved.x, 6);
        expect(state.achieved.x).toBeCloseTo(-3 * stepDt, 3);
        const from = history.length - 3;
        let replay = history[from - 1]!;
        for (let i = from; i < history.length; i++) {
          replay = binding.advance(replay, commands[i]!, stepDt);
          expect(replay).toEqual(history[i]!);
        }
        expect(binding.advance(replay, steer, stepDt)).toEqual(state);
        const upward = { kind: "velocity", x: 0, y: 6, z: 0 } as const;
        state = binding.advance(state, upward, stepDt);
        driveMotor3D(world, player, generation, upward);
        app.step();
        expect(state).toEqual(binding.checkpoint());
        expect(state.grounded).toBe(false);
        expect(binding.advance(state, steer, stepDt).velocity.y).toBeCloseTo(-0.3);
      }
    }),
    platform,
  ));

test("a released buffer, vertical launch and edited settings bind to the committed profile", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { world, stepDt } = app;
      const { player, wall } = course(app);
      const physics = app.get(Physics3D);
      world.setField(player, Transform3D, "y", 0.92);
      world.setField(player, CharacterController3D, "snap", 0);
      world.set(player, CharacterMotor3D, {
        jumpSpeed: 6,
        releaseSpeed: 2,
        bufferSteps: 8,
        verticalLaunch: true,
      });
      app.step();
      const generation = world.getField(player, CharacterMotor3D, "generation");
      const binding = physics.staticMotor(player);
      let state = binding.checkpoint();
      for (const jump of [true, false]) {
        const command = { x: -2, z: 0, jump };
        state = binding.advance(state, command, stepDt);
        driveMotor3D(world, player, generation, command);
        app.step();
        expect(state).toEqual(binding.checkpoint());
      }
      expect(state.releaseCut).toBe(true);
      expect(state.buffered).toBeGreaterThan(0);
      const saved = world.snapshot();
      const intent = { x: -4, z: 2 };
      let predicted = state;
      for (let i = 0; i < 8 && !predicted.takeoff; i++) {
        predicted = binding.advance(predicted, intent, stepDt);
        driveMotor3D(world, player, generation, intent);
        app.step();
        expect(predicted).toEqual(binding.checkpoint());
      }
      expect(predicted).toMatchObject({
        takeoff: true,
        velocity: { x: 0, y: 2, z: 0 },
        releaseCut: false,
      });
      world.restore(saved);
      const restored = physics.staticMotor(player);
      expect(restored.checkpoint()).toEqual(state);
      const before = world.snapshot();
      expect(restored.advance(state, intent, stepDt)).toEqual(
        restored.advance(state, intent, stepDt),
      );
      expect(world.snapshot()).toEqual(before);
      world.setField(player, CharacterMotor3D, "verticalLaunch", false);
      app.step();
      expect(() => restored.advance(state, intent, stepDt)).toThrow(/stale/);
      const edited = physics.staticMotor(player);
      expect(() => edited.advance(state, intent, stepDt)).toThrow(/geometryRevision/);
      const pending = edited.checkpoint();
      expect(pending.buffered).toBeGreaterThan(0);
      world.setField(wall, Transform3D, "x", 5);
      app.step();
      expect(() => edited.advance(pending, intent, stepDt)).toThrow(/stale/);
      const fresh = physics.staticMotor(player);
      expect(() => fresh.advance(pending, intent, stepDt)).toThrow(/geometryRevision/);
      const next = fresh.advance(fresh.checkpoint(), intent, stepDt);
      driveMotor3D(world, player, generation, intent);
      app.step();
      expect(next).toEqual(fresh.checkpoint());
    }),
    platform,
  ));

test("a grouped post blocks predicted and restored movement until a committed replacement", () =>
  runTest(
    Effect.gen(function* () {
      const deck = { shape: "box", ...origin, hx: 8, hy: 0.5, hz: 8 } as const;
      const post = {
        shape: "cylinder",
        x: 1.5,
        y: 1.5,
        z: 0,
        radius: 0.25,
        halfHeight: 1,
      } as const;
      const geometry = geometryCatalog3D([
        { kind: "compound", name: "blocked", parts: [deck, post] },
        { kind: "compound", name: "open", parts: [deck] },
      ]);
      const app = yield* buildApp(builder(true, geometry));
      const { world } = app;
      const physics = app.get(Physics3D);
      const { floor, wall, player } = course(app);
      world.destroyImmediate(wall);
      world.setField(floor, Collider3D, "shape", "compound");
      world.setField(floor, Collider3D, "geometry", 0);
      app.step();
      const saved = world.snapshot();
      const binding = physics.staticMotor(player);
      let forecast = binding.checkpoint();
      for (let i = 0; i < 12; i++) forecast = binding.advance(forecast, 12, 0, 0, app.stepDt);
      const walk = () => {
        for (let i = 0; i < 12; i++) drive(app, player, 12, 0, 0);
        return physics.staticMotor(player).checkpoint();
      };
      expect(walk()).toEqual(forecast);
      expect(forecast.center.x).toBeCloseTo(0.794, 2);
      expect(forecast.groundSurface).toBe(512);
      const end = world.stateHash();
      world.setField(floor, Collider3D, "geometry", 1);
      app.step();
      expect(() => binding.checkpoint()).toThrow(/stale/);
      expect(walk().center.x).toBeGreaterThan(2);
      const replacement = physics.staticMotor(player);
      world.restore(saved);
      expect(() => replacement.checkpoint()).toThrow(/stale/);
      expect(walk()).toEqual(forecast);
      expect(world.stateHash()).toBe(end);
    }),
    platform,
  ));
