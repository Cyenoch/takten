import { expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { entitySlot, type ComponentInit, type EntityId } from "@takten/ecs";
import { createRng } from "@takten/math";
import {
  CharacterController3D,
  CharacterMotor3D,
  Collider3D,
  Physics3D,
  PhysicsTransition3D,
  RigidBody3D,
  Velocity3D,
  driveMotor3D,
  physics3dPlugin,
  type MotorState3D,
  type QueryPose3D,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, ChildOf, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { rapierPhysics3d } from "./index";
import { Native } from "./native";

const platform = headlessPlatform({ readFile: (path) => Bun.file(path).bytes() });
const backend = rapierPhysics3d();
const origin = { x: 0, y: 0, z: 0 };

function builder(motors = true) {
  return createApp({ maxEntities: 32, deterministic: true, rollback: true })
    .use(transformPlugin)
    .use(physics3dPlugin({ backend, motors, settings: { gravityY: -18 } }));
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
  const floor = body(app, { ...origin, y: -0.5 }, { hx: 40, hz: 40 });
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
      expect(() => physics.staticMotor(player)).toThrow(/graceSteps/);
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
  const { vx, vy, vz, phase } = app.world.get(id, CharacterMotor3D);
  return {
    center: { x, y, z },
    velocity: { x: vx, y: vy, z: vz },
    phase,
    grounded: app.get(Physics3D).character(id)!.grounded,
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

test("a warmed twelve-step wall slide reuses prediction scratch", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(builder());
      const { player } = course(app);
      app.step();
      const motor = app.get(Physics3D).staticMotor(player);
      const placed = motor.checkpoint();
      const dt = app.stepDt;
      function replay() {
        let state = placed;
        for (let i = 0; i < 12; i++) state = motor.advance(state, 14, 3, 0, dt);
        return state;
      }
      for (let i = 0; i < 300; i++) replay();
      const expected = replay();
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
      // Three immutable checkpoint objects and up to two Rapier hit wrappers per step.
      expect((after.Object ?? 0) - (before.Object ?? 0)).toBeLessThan(5 * 12 * count + 256);
    }),
    platform,
  ));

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
