import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTestGame, type GameRun } from "@takten/build/testing";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { defineActions, inputPlugin, readInputBlock, playerInput } from "@takten/input";
import { affine3D, type Vec3 } from "@takten/math";
import {
  CharacterController3D,
  CharacterMotor3D,
  driveMotor3D,
  Collider3D,
  Physics3D,
  RigidBody3D,
  physics3dPlugin,
} from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { Headless, headlessPlatform, type HeadlessPlatform } from "@takten/platform/headless";
import { headlessRender, project3D, Render, view3D } from "@takten/render";
import { Tables, type TablesApi } from "@takten/tables";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Aim, Motion, bindings, hitZones } from "./control";
import { materialTagForSurface } from "./acoustics";
import { Life, Member } from "./match";
import { Hitboxes, bindHitboxes, shotView } from "./hitboxes";
import { recordedAim, resolveAim, reticles, stickAim, type AimSolution } from "./aim";

const actions = defineActions(bindings, { worldPointer3D: true });

interface Combat {
  tables: TablesApi;
  catalog: typeof import("@project/tables");
  gear: typeof import("./items");
  events: typeof import("./events");
  guns: typeof import("./firefight");
}

// Share the read-only catalog. Each scenario owns a fresh Rapier scene and Arena.
let game: GameRun;
let combat: Combat;
beforeAll(async () => {
  game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  combat = {
    tables: game.app.get(Tables),
    catalog: await import("@project/tables"),
    gear: await import("./items"),
    events: await import("./events"),
    guns: await import("./firefight"),
  };
}, 30000);
afterAll(async () => game?.close());

async function arena(run: (app: App, platform: HeadlessPlatform, combat: Combat) => void) {
  const { royaleLayout } = await import("./layout");
  await runTest(
    Effect.gen(function* () {
      const platform = yield* Headless;
      const app = yield* buildApp(
        createApp({ rollback: true, deterministic: true, maxEntities: 256 })
          .component(...royaleLayout.components)
          .event(...royaleLayout.events, combat.guns.HitFeedback)
          .resource(Hitboxes)
          .use(transformPlugin)
          .use(
            physics3dPlugin({
              motors: true,
              backend: rapierPhysics3d(),
              settings: { gravityY: 0 },
            }),
          )
          .use(headlessRender({ platform }))
          .use(inputPlugin(actions, platform.input)),
      );
      run(app, platform, combat);
    }),
    headlessPlatform({
      viewport: { width: 800, height: 600 },
      readFile: (path) => Bun.file(path).bytes(),
    }),
  );
}

function operator({ world }: App, actor: number, x: number, z: number, foot = 0) {
  const id = world.spawn();
  world.add(id, Member, { actor, squad: id });
  world.add(id, Life);
  world.add(id, Motion, { phase: "walking" });
  world.add(id, Aim);
  addTransform3D(world, id, { x, y: foot + 0.82, z });
  world.add(id, RigidBody3D, { type: "kinematic" });
  world.add(id, Collider3D, { shape: "capsule", radius: 0.44, halfHeight: 0.38, membership: 2 });
  return id;
}

function wall({ world }: App, position: Vec3, hy: number, hz = 0.125) {
  const id = world.spawn();
  addTransform3D(world, id, position);
  world.add(id, RigidBody3D, { type: "fixed" });
  world.add(id, Collider3D, { hx: 10, hy, hz });
  return id;
}

const delayed = {
  kind: "measured",
  rttMs: 200,
  bufferMs: 0,
  waitMs: 0,
  jitterP95Ms: 0,
  requested: { tick: 0, fraction: 0 },
} as const;

test(
  "six keyed shapes per operator follow the solved stance and rebuild only the restored prefix",
  () =>
    arena((app) => {
      const { world } = app;
      const physics = app.get(Physics3D);
      const first = operator(app, 100, 0, 0);
      world.add(first, CharacterController3D);
      world.add(first, CharacterMotor3D);
      for (let i = 1; i < 32; i++) operator(app, 100 + i, i * 2, 0);
      const blocker = wall(app, { x: 12, y: 2, z: 5 }, 2);
      app.step();
      const targets = bindHitboxes(app);
      const snapshot = world.snapshot();
      app.stepN(16);
      expect(targets.history.stats).toMatchObject({ columns: 16, shapes: 3072, capacity: 3072 });
      const view = shotView(targets, delayed);
      expect(view).toMatchObject({ tick: 5, fraction: 0, reason: "clipped" });
      const zones: string[] = [];
      targets.history.sample(5, 0, (pose) => {
        if (pose.id !== 100) return;
        expect(pose.center.y + pose.halfHeight + pose.radius).toBeLessThanOrEqual(1.64001);
        expect(pose.center.y - pose.halfHeight - pose.radius).toBeGreaterThanOrEqual(-0.00001);
        zones.push(hitZones[pose.shapeKey!]!);
      });
      expect(zones).toEqual(["head", "torso", "left_arm", "right_arm", "left_leg", "right_leg"]);
      physics.teleport(blocker, { x: 0, y: 2, z: 5 }, "clear");
      world.setField(first, Life, "segment", 1);
      driveMotor3D(world, first, world.getField(first, CharacterMotor3D, "generation"), {
        x: 0,
        z: 0,
        halfHeight: 0.1,
      });
      app.step();
      expect(physics.character(first)!.halfHeight).toBeCloseTo(0.1);
      expect(world.getField(first, Collider3D, "halfHeight")).toBeCloseTo(0.38);
      expect(shotView(targets, delayed)).toMatchObject({
        tick: 18,
        reason: "cover-changed",
        revision: 18,
      });
      let parts = 0;
      targets.history.sample(17, 128, (pose) => {
        if (pose.id === 100) parts++;
      });
      expect(parts).toBe(0);
      targets.history.sample(18, 0, (pose) => {
        if (pose.id !== 100) return;
        parts++;
        expect(pose.center.y + pose.halfHeight + pose.radius).toBeLessThanOrEqual(1.08001);
        expect(pose.center.y - pose.halfHeight - pose.radius).toBeGreaterThanOrEqual(-0.00001);
      });
      expect(parts).toBe(6);
      world.restore(snapshot);
      expect(targets.history.has(18)).toBe(false);
      app.stepN(16);
      expect(shotView(targets, delayed)).toEqual(view);
    }),
  30000,
);

const sight = {
  cone: 120,
  reach: 24,
  range: 32,
  spread: 0,
  recoilX: 0,
  recoilY: 0,
  visible: () => true,
};
const server = { kind: "server" } as const;

function overhead(turned = false, height = 12) {
  const pose = affine3D.identity();
  // Look down -Y, with north (-Z) up or right after a quarter turn.
  Object.assign(pose, {
    m00: turned ? 0 : 1,
    m01: turned ? -1 : 0,
    m02: 0,
    m03: 0,
    m10: 0,
    m11: 0,
    m12: 1,
    m13: 20,
    m20: turned ? -1 : 0,
    m21: turned ? 0 : -1,
    m22: 0,
    m23: -6,
  });
  return view3D({
    pose,
    projection: { kind: "orthographic", height, near: 0.1, far: 50 },
    viewport: { x: 80, y: 60, width: 640, height: 480 },
    clearColor: 0,
  });
}

function record(app: App, platform: HeadlessPlatform, x: number, y: number) {
  platform.input.emit({
    type: "pointermove",
    id: 1,
    pointerType: "mouse",
    x,
    y,
    buttons: 0,
  });
  app.step();
  return readInputBlock(actions, playerInput(app, actions, 0).slice()).pointer;
}

test(
  "recorded v5 rays preserve a raw cursor across camera turns, zoom, capture and Arena restore",
  () =>
    arena((app, platform) => {
      const { world } = app;
      const shooter = operator(app, 1, 0, 0, 2);
      const sill = wall(app, { x: 0, y: 1.2, z: -4 }, 1.2);
      wall(app, { x: 0, y: 4, z: -4 }, 0.9);
      wall(app, { x: 0, y: 1.5, z: -8 }, 0.5, 1);
      app.step();
      const targets = bindHitboxes(app);
      const checkImpact = (solution: AimSolution) => {
        const [impact] = targets.physics.ray(solution.muzzle, solution.direction, solution.range, {
          layers: 1,
        });
        expect(impact!.point!.x).toBeCloseTo(solution.end.x, 4);
        expect(impact!.point!.y).toBeCloseTo(solution.end.y, 4);
        expect(impact!.point!.z).toBeCloseTo(solution.end.z, 4);
      };
      for (const turned of [false, true]) {
        const view = turned ? overhead(true, 8) : overhead();
        app.get(Render).setViews([view]);
        app.frame(0);
        const point = project3D(view, { x: 0.5, y: 2, z: -8 });
        if (point.kind !== "visible") throw new Error("window outside fixture");
        const pointer = record(app, platform, point.x, point.y);
        const sample = recordedAim(pointer, view.viewport);
        const stick = stickAim(view, turned ? { x: 1, y: 0 } : { x: 0, y: -1 });
        expect(resolveAim(targets, shooter, sight, stick, server)!.direction.z).toBeCloseTo(-1);
        expect(stickAim(view, { x: 0, y: 0 })).toBeUndefined();
        const solve = () => resolveAim(targets, shooter, sight, sample, server)!;
        const checkpoint = world.snapshot();
        const solution = solve();
        checkImpact(solution);
        const markers = reticles(view, solution);
        expect(markers.raw).toEqual({ x: pointer.x, y: pointer.y });
        expect(markers.actual!.opacity).toBeLessThan(1);
        expect(Math.abs(markers.actual!.x - pointer.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(markers.actual!.y - pointer.y)).toBeLessThanOrEqual(1);
        expect(solution.end.y).toBeCloseTo(2, 4);
        const hash = world.stateHash();
        world.restore(checkpoint);
        expect(solve().end).toEqual(solution.end);
        expect(world.stateHash()).toBe(hash);
        const outside = record(app, platform, 50, 50);
        expect(outside.worldPointer3D().kind).toBe("outside");
        expect(
          resolveAim(targets, shooter, sight, recordedAim(outside, view.viewport), server),
        ).toBeUndefined();
        expect(
          resolveAim(
            targets,
            shooter,
            sight,
            recordedAim(pointer, view.viewport, "captured"),
            server,
          ),
        ).toBeUndefined();
      }
      targets.physics.teleport(sill, { x: 0, y: 1.47, z: -4 }, "clear");
      app.step();
      const view = overhead();
      app.get(Render).setViews([view]);
      app.frame(0);
      const sample = recordedAim(record(app, platform, 400, 220), view.viewport);
      const stopped = resolveAim(targets, shooter, sight, sample, server)!;
      checkImpact(stopped);
      expect(stopped.point.y).toBeCloseTo(2, 4);
      expect(stopped.end.z).toBeCloseTo(-3.875, 4);
      expect(reticles(view, stopped).raw).toEqual({ x: 400, y: 220 });
      expect(reticles(view, stopped).actual!.y).toBeCloseTo(385, 3);
    }),
  30000,
);

test(
  "target lock drops immediately on miss with zero sticky retention, respecting range, wall, identity and posture breaks",
  () =>
    arena((app, platform) => {
      const { world } = app;
      const shooter = operator(app, 1, 0, 0);
      const target = operator(app, 2, 0, -8);
      const other = operator(app, 3, 4, -8);
      wall(app, { x: 0, y: -0.5, z: -5 }, 0.5, 10);
      const blocker = wall(app, { x: 15, y: 1, z: -4 }, 1);
      const view = overhead();
      app.get(Render).setViews([view]);
      app.frame(0);
      const raw = record(app, platform, 402, 220);
      const targets = bindHitboxes(app);
      const sample = recordedAim(raw, view.viewport);
      const solve = (options = sight) => resolveAim(targets, shooter, options, sample, server)!;
      const state = () => world.get(shooter, Aim);
      const move = (id: typeof target, x: number) =>
        targets.physics.teleport(id, { x, y: 0.82, z: -8 }, "clear");
      solve();
      expect(state()).toMatchObject({ target: 2, zone: "head", contactStep: 1 });
      expect(state().offsetX).toBeCloseTo(0.05);
      const checkpoint = world.snapshot();
      move(target, -0.24);
      app.step();
      solve();
      expect(state()).toMatchObject({ target: 2, zone: "right_arm", contactStep: 2 });
      world.restore(checkpoint);
      move(target, -0.4);
      app.step();
      const missed = solve();
      expect(reticles(view, missed).raw).toEqual({ x: 402, y: 220 });
      expect(state().target).toBe(0);
      expect(state().contactStep).toBe(0);
      expect(missed.point.x).toBeCloseTo(0.05, 4);
      for (const reason of [
        "life",
        "segment",
        "replacement",
        "dead",
        "range",
        "hidden",
        "wall",
        "capture",
        "new",
      ]) {
        world.restore(checkpoint);
        move(target, -0.4);
        if (reason === "life") world.setField(target, Life, "life", 2);
        if (reason === "segment") world.setField(target, Life, "segment", 1);
        if (reason === "replacement") world.setField(target, Member, "actor", 9);
        if (reason === "dead") world.setField(target, Life, "phase", "eliminated");
        if (reason === "wall") targets.physics.teleport(blocker, { x: 0, y: 1, z: -4 }, "clear");
        if (reason === "new") move(other, 0);
        app.step();
        if (reason === "capture") resolveAim(targets, shooter, sight, undefined, server);
        else
          solve({
            ...sight,
            reach: reason === "range" ? 5 : 24,
            visible: () => reason !== "hidden",
          });
        expect([reason, state().target]).toEqual([reason, reason === "new" ? 3 : 0]);
      }
    }),
  30000,
);

const north = { direction: { x: 0, y: 0, z: -1 } };
const match = { id: 14, seed: 27 };

test(
  "muzzle rays resolve each keyed part and apply the helmet only to the head bonus",
  () =>
    arena((app, _, combat) => {
      const { world } = app;
      const {
        gear: { Inventory },
        tables,
        catalog,
        events: { Damage },
        guns: { resolveFirefights, HitFeedback },
      } = combat;
      const shooter = operator(app, 1, 0, 0);
      const target = operator(app, 2, 0, -8);
      world.add(target, Inventory);
      const gun = { ...tables.get(catalog.weapons, "carbine"), damage: 20 };
      app.step();
      const targets = bindHitboxes(app);
      for (const [zone, x, y, helmet, damage] of [
        ["torso", 0, 1, "helmet-3", 20],
        ["left_arm", -0.31, 1, "none", 16],
        ["right_arm", 0.31, 1, "helmet-2", 16],
        ["left_leg", -0.12, 0.4, "none", 16],
        ["right_leg", 0.12, 0.4, "none", 16],
        ["head", 0, 1.49, "none", 40],
        ["head", 0, 1.49, "helmet-1", 36],
        ["head", 0, 1.49, "helmet-2", 32],
        ["head", 0, 1.49, "helmet-3", 28],
      ] as const) {
        world.setField(target, Life, "health", 100);
        world.setField(target, Inventory, "helmet", helmet);
        const aim = resolveAim(
          targets,
          shooter,
          sight,
          { direction: { x, y: y - 1.19, z: -8 } },
          server,
        )!;
        resolveFirefights(targets, tables, match, [{ aim, gun, sequence: 1 }]);
        expect(
          world.events.drain(Damage, (event) =>
            expect(event).toMatchObject({ victim: 2, zone, health: damage }),
          ),
        ).toBe(1);
        expect(world.getField(target, Life, "health")).toBe(100 - damage);
        expect(world.events.drain(HitFeedback, (event) => expect(event.damage).toBe(damage))).toBe(
          1,
        );
      }
    }),
  30000,
);

test(
  "ordered fire passes an eliminated life, spends shield first and conceals blind impacts",
  () =>
    arena((app, _, combat) => {
      const { world } = app;
      const {
        gear: { Inventory, Shield },
        tables,
        catalog,
        events: { Damage },
        guns: { resolveFirefights, HitFeedback },
      } = combat;
      const second = operator(app, 9, 0, 0);
      const first = operator(app, 3, 0, 0);
      world.setField(second, Member, "squad", first);
      const near = operator(app, 1, 0, -5);
      const far = operator(app, 2, 0, -9);
      const shield = world.spawn();
      world.add(shield, Shield, { item: "evo-1", charge: 3 });
      world.add(near, Inventory, { evo: shield });
      world.add(far, Inventory);
      world.setField(near, Life, "health", 1);
      const gun = { ...tables.get(catalog.weapons, "breacher"), pellets: 2 };
      app.step();
      const targets = bindHitboxes(app);
      const shots = [second, first].map((id) => ({
        aim: resolveAim(targets, id, { ...sight, visible: (actor) => actor === 1 }, north, server)!,
        gun,
        sequence: 4,
      }));
      resolveFirefights(targets, tables, match, shots);
      const impacts: number[][] = [];
      world.events.drain(Damage, (e) =>
        impacts.push([e.actor, e.pellet, e.victim, e.shield, e.health]),
      );
      expect(impacts).toEqual([
        [3, 0, 1, 3, 1],
        [3, 1, 2, 0, 11],
        [9, 0, 2, 0, 11],
        [9, 1, 2, 0, 11],
      ]);
      expect(world.getField(far, Life, "health")).toBe(67);
      expect(world.getField(shield, Shield, "charge")).toBe(0);
      expect(
        world.events.drain(HitFeedback, (e) =>
          expect(e).toMatchObject({ actor: 3, target: 1, damage: 4 }),
        ),
      ).toBe(1);
      const blind = resolveAim(targets, first, { ...sight, visible: () => false }, north, server)!;
      expect(blind.end.z).toBe(-32);
      expect(world.getField(first, Aim, "target")).toBe(0);
      resolveFirefights(targets, tables, match, [{ aim: blind, gun, sequence: 5 }]);
      expect(world.getField(far, Life, "health")).toBe(45);
      expect(world.events.drain(HitFeedback, () => {})).toBe(0);
    }),
  30000,
);

test(
  "a confirmed multi-pellet headshot gives one gold marker, damage total and ding across rollback",
  () =>
    arena((app, _, combat) => {
      const { world } = app;
      const {
        gear: { Inventory },
        tables,
        catalog,
        events: { Damage },
        guns: { resolveFirefights, onHitFeedback },
      } = combat;
      const shooter = operator(app, 1, 0, 0);
      const target = operator(app, 2, 0, -8);
      world.add(target, Inventory);
      app.step();
      const targets = bindHitboxes(app);
      const gun = { ...tables.get(catalog.weapons, "rime"), pellets: 3 };
      const feedback: unknown[] = [];
      onHitFeedback(app, 1, (event) => feedback.push(event));
      app.onStepEvent(Damage, () => {});
      const before = world.snapshot();
      app.registerStepHook("confirmed.volley", () => {
        const aim = resolveAim(
          targets,
          shooter,
          sight,
          { direction: { x: 0, y: 0.3, z: -8 } },
          server,
        )!;
        resolveFirefights(targets, tables, match, [{ aim, gun, sequence: 33 }]);
      });
      app.step();
      app.frame(0);
      const hash = world.stateHash();
      world.restore(before);
      app.step();
      app.frame(0);
      expect(world.stateHash()).toBe(hash);
      expect(feedback).toEqual([
        expect.objectContaining({ target: 2, damage: 48, color: "gold", cue: "headshot" }),
      ]);
    }),
  30000,
);

test(
  "exactly co-planar cover wins over an unrounded torso, sensors and current proxies",
  () =>
    arena((app, _, combat) => {
      const { world } = app;
      const {
        tables,
        gear: { Inventory },
        catalog,
        guns: { resolveFirefights },
        events: { Damage },
      } = combat;
      const shooter = operator(app, 1, 0, 0);
      // Twice the torso radius, so the near surface and wall face are the same binary32 distance.
      const target = operator(app, 2, 0, -0.43, 0.18);
      world.add(target, Inventory);
      const barrier = wall(app, { x: 0, y: 1, z: -0.43 }, 1, 0.215);
      const sensor = wall(app, { x: 0, y: 1, z: -0.1 }, 1, 0.025);
      world.setField(sensor, Collider3D, "sensor", true);
      app.step();
      const targets = bindHitboxes(app);
      const gun = tables.get(catalog.weapons, "carbine");
      const fire = () => {
        const aim = resolveAim(targets, shooter, sight, north, server)!;
        resolveFirefights(targets, tables, match, [{ aim, gun, sequence: app.stepIndex }]);
        return aim.end.z;
      };
      const face = fire();
      expect(face).toBe(-Math.fround(0.215));
      expect(world.events.drain(Damage, () => {})).toBe(0);
      targets.physics.teleport(barrier, { x: 0, y: 1, z: -0.431 }, "clear");
      app.step();
      expect(fire()).toBe(face);
      expect(world.events.drain(Damage, (event) => expect(event.zone).toBe("torso"))).toBe(1);
    }),
  30000,
);

test(
  "a whole volley uses H minus 12 with a current muzzle, then a changed solid forces H",
  () =>
    arena((app, _, combat) => {
      const { world } = app;
      const {
        tables,
        catalog,
        gear: { Inventory },
        guns: { resolveFirefights, HitFeedback },
        events: { Damage },
      } = combat;
      const shooter = operator(app, 1, 4, 0);
      const target = operator(app, 2, 2, -8);
      world.add(target, Inventory);
      const blocker = wall(app, { x: 12, y: 1, z: -4 }, 1);
      app.step();
      const targets = bindHitboxes(app);
      const move = (id: typeof target, x: number, z: number) =>
        targets.physics.teleport(id, { x, y: 0.82, z }, "clear");
      move(target, 0, -8);
      app.step();
      move(target, 2, -8);
      move(shooter, 0, 0);
      app.stepN(12);
      const gun = tables.get(catalog.weapons, "rime");
      const shot = () => resolveAim(targets, shooter, sight, north, delayed)!;
      const aim = shot();
      expect(aim.muzzle.x).toBe(0);
      expect(aim.view).toMatchObject({ tick: 2, reason: "clipped" });
      resolveFirefights(targets, tables, match, [{ aim, gun, sequence: 1 }]);
      expect(world.events.drain(Damage, () => {})).toBe(6);
      expect(world.events.drain(HitFeedback, () => {})).toBe(1);
      expect(world.getField(target, Life, "health")).toBe(52);
      move(target, 0, -8);
      targets.physics.teleport(blocker, { x: 0, y: 1, z: -4 }, "clear");
      app.step();
      const blocked = shot();
      expect(blocked.view).toMatchObject({ tick: 15, reason: "cover-changed", revision: 15 });
      expect(blocked.end.z).toBe(-3.875);
      resolveFirefights(targets, tables, match, [{ aim: blocked, gun, sequence: 2 }]);
      expect(world.events.drain(Damage, () => {})).toBe(0);
      expect(world.getField(target, Life, "health")).toBe(52);
      expect(() => resolveFirefights(targets, tables, match, [{ aim, gun, sequence: 1 }])).toThrow(
        /stale shot/,
      );
    }),
  30000,
);

test(
  "torso contacts never promote to head, missing drops lock immediately, and lowered stance acquires a fresh offset",
  () =>
    arena((app, platform) => {
      const { world } = app;
      const shooter = operator(app, 1, 0, 0);
      const target = operator(app, 2, 0, -8);
      world.add(target, CharacterController3D);
      world.add(target, CharacterMotor3D);
      const view = overhead();
      wall(app, { x: 0, y: -0.5, z: -5 }, 0.5, 10);
      app.get(Render).setViews([view]);
      app.frame(0);
      const pointer = record(app, platform, 407, 220);
      const targets = bindHitboxes(app);
      const sample = recordedAim(pointer, view.viewport);
      const solve = () => resolveAim(targets, shooter, sight, sample, server)!;
      const initial = solve();
      expect(world.get(shooter, Aim)).toMatchObject({ target: 2, zone: "torso" });
      targets.physics.teleport(target, { x: -0.25, y: 0.82, z: -8 }, "clear");
      app.step();
      const missed = solve();
      expect(missed.point.x).toBeCloseTo(0.175, 4);
      expect(world.get(shooter, Aim)).toMatchObject({ target: 0, contactStep: 0 });
      world.setField(target, Life, "segment", 1);
      driveMotor3D(world, target, world.getField(target, CharacterMotor3D, "generation"), {
        x: 0,
        z: 0,
        halfHeight: 0.1,
      });
      app.step();
      solve();
      expect(world.getField(shooter, Aim, "target")).toBe(0);
      driveMotor3D(world, target, world.getField(target, CharacterMotor3D, "generation"), {
        x: 0,
        z: 0,
        halfHeight: 0.1,
      });
      const fresh = recordedAim(record(app, platform, 397, 220), view.viewport);
      const crouched = resolveAim(targets, shooter, sight, fresh, server)!;
      expect(world.get(shooter, Aim)).toMatchObject({ target: 2, zone: "torso", segment: 1 });
      expect(crouched.point.y).toBeLessThan(initial.point.y - 0.4);
    }),
  30000,
);

test(
  "spread is independent of unrelated draws and recoil moves only the central marker",
  () =>
    arena((app, platform, combat) => {
      const { world } = app;
      const {
        gear: { Inventory },
        tables,
        catalog,
        events: { Damage },
        guns: { resolveFirefights, HitFeedback },
      } = combat;
      const shooter = operator(app, 1, 0, 0);
      const target = operator(app, 2, 0, -5);
      world.add(target, Inventory);
      const view = overhead();
      app.get(Render).setViews([view]);
      app.frame(0);
      const sample = recordedAim(record(app, platform, 400, 340), view.viewport);
      const targets = bindHitboxes(app);
      const plain = resolveAim(targets, shooter, sight, sample, server)!;
      const moved = resolveAim(
        targets,
        shooter,
        { ...sight, recoilX: 0.5, spread: 3 },
        sample,
        server,
      )!;
      expect(reticles(view, moved).raw).toEqual(reticles(view, plain).raw);
      expect(moved.end.x).toBeGreaterThan(plain.end.x);
      const gun = tables.get(catalog.weapons, "breacher");
      const checkpoint = world.snapshot();
      const shoot = (sequence: number) => {
        const aim = resolveAim(
          targets,
          shooter,
          { ...sight, spread: gun.hipSpread },
          north,
          server,
        )!;
        resolveFirefights(targets, tables, match, [{ aim, gun, sequence }]);
        const hits: string[] = [];
        world.events.drain(Damage, (e) => hits.push(e.pellet + "/" + e.zone));
        world.events.drain(HitFeedback, () => {});
        return hits;
      };
      const hits = shoot(12);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.length).toBeLessThan(9);
      world.restore(checkpoint);
      for (let i = 0; i < 10; i++) world.rng.nextFloat();
      expect(shoot(12)).toEqual(hits);
      world.restore(checkpoint);
      expect(shoot(13)).not.toEqual(hits);
    }),
  30000,
);

test(
  "a visible elevated head through a window is hit until only the muzzle is below the sill",
  () =>
    arena((app, platform, combat) => {
      const { world } = app;
      const {
        gear: { Inventory },
        tables,
        catalog,
        events: { Damage },
        guns: { resolveFirefights, HitFeedback },
      } = combat;
      const shooter = operator(app, 1, 0, 0, 1);
      const target = operator(app, 2, 0, -8, 1);
      world.add(target, Inventory);
      const sill = wall(app, { x: 0, y: 1, z: -4 }, 1);
      wall(app, { x: 0, y: 4, z: -4 }, 1);
      const view = overhead();
      app.get(Render).setViews([view]);
      app.frame(0);
      const sample = recordedAim(record(app, platform, 400, 220), view.viewport);
      const targets = bindHitboxes(app);
      const gun = tables.get(catalog.weapons, "carbine");
      const fire = () => {
        const aim = resolveAim(targets, shooter, sight, sample, server)!;
        expect(world.get(shooter, Aim)).toMatchObject({ target: 2, zone: "head" });
        resolveFirefights(targets, tables, match, [{ aim, gun, sequence: app.stepIndex }]);
        return reticles(view, aim);
      };
      expect(fire().actual!.y).toBeGreaterThan(220);
      expect(world.events.drain(Damage, (e) => expect(e.zone).toBe("head"))).toBe(1);
      expect(world.events.drain(HitFeedback, () => {})).toBe(1);
      targets.physics.teleport(sill, { x: 0, y: 1.47, z: -4 }, "clear");
      app.step();
      const blocked = fire();
      expect(blocked.raw).toEqual({ x: 400, y: 220 });
      expect(blocked.actual!.y).toBeCloseTo(385);
      expect(world.events.drain(Damage, () => {})).toBe(0);
      expect(world.events.drain(HitFeedback, () => {})).toBe(0);
    }),
  30000,
);

test(
  "fractional view time respects the current life and segment, squad and direct protection",
  () =>
    arena((app, _, combat) => {
      const { world } = app;
      const {
        gear: { Inventory, Shield },
        tables,
        catalog,
        events: { Damage },
        guns: { resolveFirefights, HitFeedback },
      } = combat;
      const shooter = operator(app, 1, 0, 0);
      const target = operator(app, 2, -1, -8);
      const guard = world.spawn();
      world.add(guard, Shield, { item: "knockdown-1", charge: 10 });
      world.add(target, Inventory, { knockdown: guard });
      world.set(target, Life, { phase: "downed", downedHealth: 100, shieldRaised: "raised" });
      app.step();
      const targets = bindHitboxes(app);
      targets.physics.teleport(target, { x: 1, y: 0.82, z: -8 }, "clear");
      app.step();
      const sample = { ...delayed, rttMs: 8, requested: { tick: 1, fraction: 128 } };
      const gun = tables.get(catalog.weapons, "carbine");
      for (const reason of ["replacement", "stance", "squad", "protection", "valid"]) {
        world.set(target, Life, {
          life: reason === "replacement" ? 2 : 1,
          segment: reason === "stance" ? 1 : 0,
          protectedUntil: reason === "protection" ? 3 : 0,
        });
        world.setField(target, Member, "squad", reason === "squad" ? shooter : target);
        const aim = resolveAim(targets, shooter, sight, north, sample)!;
        expect(aim.view).toMatchObject({ tick: 1, fraction: 128, reason: "requested" });
        resolveFirefights(targets, tables, match, [{ aim, gun, sequence: 2 }]);
        const count = reason === "valid" ? 1 : 0;
        expect(
          world.events.drain(Damage, (e) =>
            expect(e).toMatchObject({ knockdown: 10, health: 7, shield: 0 }),
          ),
        ).toBe(count);
        expect(world.events.drain(HitFeedback, () => {})).toBe(count);
      }
      expect(world.getField(target, Life, "downedHealth")).toBe(93);
      expect(world.getField(guard, Shield, "charge")).toBe(0);
    }),
  30000,
);

test(
  "aim snaps directly onto the eye-visible sill when the pointer slips onto hidden ground without sticky lag",
  () =>
    arena((app, platform) => {
      const shooter = operator(app, 1, 0, 0);
      const target = operator(app, 2, 0, -8);
      wall(app, { x: 0, y: -0.5, z: -5 }, 0.5, 10);
      wall(app, { x: 0, y: 0.55, z: -4 }, 0.55);
      const view = overhead();
      app.get(Render).setViews([view]);
      app.frame(0);
      const sample = recordedAim(record(app, platform, 402, 220), view.viewport);
      const targets = bindHitboxes(app);
      const solve = () => resolveAim(targets, shooter, sight, sample, server)!;
      solve();
      expect(app.world.get(shooter, Aim)).toMatchObject({ target: 2, zone: "head" });
      targets.physics.teleport(target, { x: -0.4, y: 0.82, z: -8 }, "clear");
      app.step();
      const released = solve();
      expect(app.world.getField(shooter, Aim, "target")).toBe(0);
      expect(released.point.z).toBeCloseTo(-3.875, 4);
      expect(released.point.y).toBeCloseTo(1.49 * (1 - 3.875 / 8), 4);
    }),
  30000,
);

test(
  "omitting a roof from camera picking preserves its eye and muzzle collisions",
  () =>
    arena((app, platform) => {
      const below = operator(app, 1, 0, 0);
      const above = operator(app, 3, 0, 0, 4.5);
      operator(app, 2, 0, -8);
      wall(app, { x: 0, y: -0.5, z: -5 }, 0.5, 10);
      const roof = wall(app, { x: 0, y: 3, z: -8 }, 0.1, 4.75);
      const view = overhead();
      app.get(Render).setViews([view]);
      app.frame(0);
      const sample = recordedAim(record(app, platform, 400, 220), view.viewport);
      const targets = bindHitboxes(app);
      const cutaway = { ...sight, cutaway: [roof] };
      resolveAim(targets, below, sight, sample, server);
      expect(app.world.getField(below, Aim, "target")).toBe(0);
      resolveAim(targets, below, cutaway, sample, server);
      expect(app.world.getField(below, Aim, "target")).toBe(2);
      const fromAbove = resolveAim(targets, above, cutaway, sample, server)!;
      expect(app.world.getField(above, Aim, "target")).toBe(0);
      expect(fromAbove.point.y).toBeCloseTo(3.1, 4);
      expect(fromAbove.end.y).toBeCloseTo(3.1, 4);
      const upward = resolveAim(
        targets,
        below,
        cutaway,
        { direction: { x: 0, y: 1, z: -3 } },
        server,
      )!;
      expect(upward.end.y).toBeCloseTo(2.9, 4);
    }),
  30000,
);

test(
  "the preview hides targets outside the cone, beyond sight reach or behind eye-only cover",
  () =>
    arena((app) => {
      const shooter = operator(app, 1, 0, 0);
      operator(app, 2, 0, -8);
      operator(app, 3, 2, 0);
      const beam = wall(app, { x: 20, y: 1.34, z: -4 }, 0.05);
      app.world.setField(shooter, Motion, "yaw", Math.PI / 4);
      app.step();
      const targets = bindHitboxes(app);
      const preview = (cone: number, reach: number) =>
        resolveAim(targets, shooter, { ...sight, cone, reach }, north, server)!;
      expect(preview(120, 24).end.z).toBeCloseTo(-7.789, 3);
      expect(preview(44, 24).end.z).toBe(-32);
      expect(preview(120, 7).end.z).toBe(-32);
      const peripheral = resolveAim(
        targets,
        shooter,
        { ...sight, cone: 22 },
        { direction: { x: 1, y: 0, z: 0 } },
        server,
      )!;
      expect(peripheral.end.x).toBeCloseTo(1.595, 4);
      targets.physics.teleport(beam, { x: 0, y: 1.34, z: -4 }, "clear");
      app.step();
      expect(preview(120, 24).end.z).toBe(-32);
      expect(app.world.getField(shooter, Aim, "endZ")).toBe(-32);
    }),
  30000,
);

test(
  "a quarter turn exposes the near arm on each side of the operator",
  () =>
    arena((app, _, combat) => {
      const shooter = operator(app, 1, 0, 0);
      const target = operator(app, 2, 0, -8);
      app.world.add(target, combat.gear.Inventory);
      const gun = combat.tables.get(combat.catalog.weapons, "carbine");
      app.step();
      const targets = bindHitboxes(app);
      for (const [yaw, zone] of [
        [Math.PI / 2, "left_arm"],
        [-Math.PI / 2, "right_arm"],
      ] as const) {
        app.world.setField(target, Motion, "yaw", yaw);
        app.step();
        const aim = resolveAim(targets, shooter, sight, north, server)!;
        combat.guns.resolveFirefights(targets, combat.tables, match, [
          { aim, gun, sequence: app.stepIndex },
        ]);
        expect(
          app.world.events.drain(combat.events.Damage, (event) => expect(event.zone).toBe(zone)),
        ).toBe(1);
        app.world.events.drain(combat.guns.HitFeedback, () => {});
      }
    }),
  30000,
);

test(
  "a one-degree lateral kick keeps its angular size at vertical aim",
  () =>
    arena((app) => {
      const shooter = operator(app, 1, 0, 0);
      app.step();
      const targets = bindHitboxes(app);
      for (const y of [-1, 0, 1]) {
        const sample = { direction: { x: 0, y, z: y === 0 ? -1 : 0 } };
        const shot = resolveAim(targets, shooter, { ...sight, recoilX: 1 }, sample, server)!;
        expect(shot.direction.x).toBeCloseTo(0.0174524064, 8);
        expect(Math.abs(y === 0 ? shot.direction.z : shot.direction.y)).toBeCloseTo(
          0.9998476952,
          8,
        );
      }
    }),
  30000,
);

test(
  "ShotTracer and expanded HitFeedback emit 3D barrel-to-impact telemetry, surfaces, shieldBroken, knocked and zones",
  () =>
    arena((app, _, combat) => {
      const { world } = app;
      const {
        gear: { Inventory, Shield },
        tables,
        catalog,
        events: { ShotTracer, Damage },
        guns: { resolveFirefights, HitFeedback },
      } = combat;
      const shooter = operator(app, 1, 0, 0);
      const target = operator(app, 2, 0, -8);
      const shield = world.spawn();
      world.add(shield, Shield, { item: "evo-1", charge: 15 });
      world.add(target, Inventory, { evo: shield });
      world.setField(target, Life, "health", 30);

      const metalWall = wall(app, { x: 20, y: 1, z: -6 }, 2, 0.25);
      world.setField(metalWall, Collider3D, "surface", materialTagForSurface("metal", false));
      app.step();

      const targets = bindHitboxes(app);
      const gun = tables.get(catalog.weapons, "carbine");

      // 1. Sky miss -> ShotTracer hit: false at full range
      const skyAim = resolveAim(
        targets,
        shooter,
        sight,
        { direction: { x: 0, y: 1, z: 0 } },
        server,
      )!;
      resolveFirefights(targets, tables, match, [{ aim: skyAim, gun, sequence: 1 }]);
      expect(
        world.events.drain(ShotTracer, (tr) => {
          expect(tr).toMatchObject({
            shooter: 1,
            gun: "carbine",
            hit: false,
            damage: 0,
            sy: skyAim.muzzle.y,
          });
          expect(tr.ey).toBeGreaterThan(skyAim.muzzle.y + 20);
        }),
      ).toBe(1);

      // 2. Tagged world geometry -> ShotTracer hit: true, surface: "hard"
      const wallAim = resolveAim(
        targets,
        shooter,
        sight,
        { direction: { x: 20, y: 0, z: -6 } },
        server,
      )!;
      resolveFirefights(targets, tables, match, [{ aim: wallAim, gun, sequence: 2 }]);
      expect(
        world.events.drain(ShotTracer, (tr) => {
          expect(tr).toMatchObject({
            shooter: 1,
            gun: "carbine",
            hit: true,
            surface: "hard",
            damage: 0,
          });
        }),
      ).toBe(1);

      // 3. Shielded limb shot -> ShotTracer surface: "shield", zone: "limb", shieldBroken: false
      const limbAim = resolveAim(
        targets,
        shooter,
        sight,
        { direction: { x: 0.31, y: -0.19, z: -8 } },
        server,
      )!;
      resolveFirefights(targets, tables, match, [{ aim: limbAim, gun, sequence: 3 }]);
      world.events.drain(Damage, () => {});
      expect(
        world.events.drain(ShotTracer, (tr) => {
          expect(tr).toMatchObject({
            hit: true,
            surface: "shield",
            zone: "limb",
            shieldBroken: false,
            knocked: false,
            target: 2,
          });
          expect(tr.damage).toBeGreaterThan(0);
          expect(tr.shield).toBeGreaterThan(0);
        }),
      ).toBe(1);
      expect(
        world.events.drain(HitFeedback, (fb) => {
          expect(fb).toMatchObject({
            target: 2,
            zone: "limb",
            surface: "shield",
            shieldBroken: false,
            knocked: false,
          });
        }),
      ).toBe(1);

      // 4. Headshot breaking remaining shield & knocking/eliminating target
      const headAim = resolveAim(
        targets,
        shooter,
        sight,
        { direction: { x: 0, y: 0.3, z: -8 } },
        server,
      )!;
      resolveFirefights(targets, tables, match, [{ aim: headAim, gun, sequence: 4 }]);
      world.events.drain(Damage, () => {});
      expect(
        world.events.drain(ShotTracer, (tr) => {
          expect(tr).toMatchObject({
            hit: true,
            surface: "shield",
            zone: "head",
            shieldBroken: true,
            knocked: true,
            target: 2,
          });
        }),
      ).toBe(1);
      expect(
        world.events.drain(HitFeedback, (fb) => {
          expect(fb).toMatchObject({
            target: 2,
            zone: "head",
            color: "gold",
            cue: "headshot",
            shieldBroken: true,
            knocked: true,
          });
        }),
      ).toBe(1);
    }),
  30000,
);
