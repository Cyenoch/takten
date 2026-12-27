import { expect, test } from "bun:test";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import type { ComponentInit } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import {
  Collider3D,
  Physics3D,
  RigidBody3D,
  createHitBuffer3D,
  createOverlapBuffer3D,
  geometryCatalog3D,
  physics3dPlugin,
  type GeometryInput3D,
  type Physics3DApi,
  type PhysicsQueries3D,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { rapierPhysics3d } from "./index";

const origin = { x: 0, y: 0, z: 0 };
const down = { x: 0, y: -2, z: 0 };
const right = { x: 2, y: 0, z: 0 };
const sphere = { shape: "sphere", radius: 0.5 } as const;
const terrain = { shape: "heightfield", geometry: 0, surface: 21 } as const;

const flat: GeometryInput3D = {
  kind: "heightfield",
  name: "floor",
  columns: 2,
  rows: 2,
  width: 4,
  depth: 4,
  heights: new Float32Array(9),
};

function scenario(geometry: GeometryInput3D[], run: (app: App, physics: Physics3DApi) => void) {
  const builder = createApp({ maxEntities: 32, deterministic: true, rollback: true })
    .use(transformPlugin)
    .use(physics3dPlugin({ geometry: geometryCatalog3D(geometry), backend: rapierPhysics3d() }))
    .includePresentationComponentsInPreview();
  return runTest(
    Effect.map(buildApp(builder), (app) => run(app, app.get(Physics3D))),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

function fixed({ world }: App, pose: Vec3, shape: ComponentInit<typeof Collider3D.schema>) {
  const id = world.spawn();
  addTransform3D(world, id, pose);
  world.add(id, RigidBody3D, { type: "fixed" });
  world.add(id, Collider3D, shape);
  return id;
}

test("a capsule and a ball at the same float32 sweep distance tie by collider ID", () =>
  scenario([], (app, p) => {
    const at = { ...origin, x: 2.2 };
    const capsule = fixed(app, at, { shape: "capsule", radius: 0.5, halfHeight: 0.5, surface: 13 });
    const ball = fixed(app, at, sphere);
    const start = { ...origin, x: 0.1 };
    const hit = createHitBuffer3D();
    app.step();
    const hits = p.sweep(sphere, start, right, 4);
    expect(hits.map((h) => h.collider)).toEqual([capsule, ball]);
    expect(hits[0]!.distance).toBe(hits[1]!.distance);
    expect(p.sweepFirst(sphere, start, right, 4, hit)).toBe(true);
    expect(hits[0]!).toEqual(hit);
  }));

test("a ball and flat terrain use the same sweep precision before and after restore", () =>
  scenario([flat], (app, p) => {
    const ground = fixed(app, origin, terrain);
    const ball = fixed(app, { ...origin, y: -0.5 }, sphere);
    const hit = createHitBuffer3D();
    function verify(q: PhysicsQueries3D) {
      for (const y of [1.7, 2.7]) {
        const at = { ...origin, y };
        const distance = Math.fround(y - 0.5);
        for (const range of [5, distance]) {
          const hits = q.sweep(sphere, at, down, range);
          expect(hits.map((h) => h.collider)).toEqual([ground, ball]);
          expect(hits.map((h) => h.distance)).toEqual([distance, distance]);
          expect(q.sweepFirst(sphere, at, down, range, hit)).toBe(true);
          expect(hits[0]!).toEqual(hit);
        }
      }
      // Rounding the relative pose puts the ball one float32 step closer.
      const near = { ...origin, y: 1.05 };
      const hits = q.sweep(sphere, near, down, 3);
      expect(hits.map((h) => h.collider)).toEqual([ball, ground]);
      expect(hits[0]!.distance).toBeLessThan(hits[1]!.distance);
      expect(q.sweepFirst(sphere, near, down, 3, hit)).toBe(true);
      expect(hits[0]!).toEqual(hit);
    }
    verify(p.preview!);
    app.step();
    const saved = app.world.snapshot();
    const hash = app.world.stateHash();
    verify(p);
    expect(app.world.stateHash()).toBe(hash);
    app.world.destroyImmediate(ground);
    app.step();
    app.world.restore(saved);
    verify(p);
    expect(app.world.stateHash()).toBe(hash);
  }));

test("compound sweeps keep equal-distance candidates at the exact endpoint", () =>
  scenario(
    [{ kind: "compound", name: "roof", parts: [{ shape: "box", ...origin, hx: 2, hy: 1, hz: 2 }] }],
    (app, p) => {
      const first = fixed(app, origin, { shape: "compound", geometry: 0, surface: 12 });
      const second = fixed(app, origin, { shape: "compound", geometry: 0, surface: 13 });
      app.step();
      const from = { ...origin, y: 2.5 };
      const hit = createHitBuffer3D();
      for (const range of [2, 1]) {
        const hits = p.sweep(sphere, from, down, range);
        expect(hits.map((h) => h.collider)).toEqual([first, second]);
        expect(p.sweepFirst(sphere, from, down, range, hit)).toBe(true);
        expect(hits[0]!).toEqual(hit);
      }
      const short = 1 - 2 ** -24;
      expect(p.sweep(sphere, from, down, short)).toEqual([]);
      expect(p.sweepFirst(sphere, from, down, short, hit)).toBe(false);
    },
  ));

test("oblique hits agree on the witness and accept a sweep ending exactly at contact", () =>
  scenario([], (app, p) => {
    const target = fixed(app, { ...origin, x: 2.2 }, sphere);
    app.step();
    const hit = createHitBuffer3D();
    const at = { x: 0.1, y: 0.2, z: 0.1 };
    const full = p.ray(at, right, 4);
    expect(full[0]!.collider).toBe(target);
    expect(p.rayFirst(at, right, 4, hit)).toBe(true);
    expect(full[0]!).toEqual(hit);
    expect(p.occluded(at, right, 4)).toBe(true);
    const sweep = p.sweep(sphere, at, right, 4);
    const end = sweep[0]!.distance;
    expect(p.sweep(sphere, at, right, end)).toEqual(sweep);
    expect(p.sweepFirst(sphere, at, right, end, hit)).toBe(true);
    expect(sweep[0]!).toEqual(hit);
  }));

test("varying sphere radii preserve overlap prefixes and need no native allocations on balls", () =>
  scenario([], (app, p) => {
    const ball = fixed(app, { ...origin, x: 3 }, sphere);
    const sensor = fixed(app, { ...origin, x: 3 }, { ...sphere, sensor: true });
    const filter = { sensors: true };
    const out = createOverlapBuffer3D(1);
    const target = { ...origin, x: 3 };
    app.step();
    const before = p.queryStats();
    for (let i = 0; i < 40; i++) {
      const shape = { ...sphere, radius: 0.2 + i / 100 };
      const full = p.overlap(shape, target, filter);
      expect(full.map((h) => h.collider)).toEqual([ball, sensor]);
      expect(p.overlapInto(shape, target, out, filter)).toBe("overflow");
      expect(out.required).toBe(2);
      expect(out.colliders[0]).toBe(full[0]!.collider);
      expect(p.sweep(shape, origin, right, 6, filter).map((h) => h.collider)).toEqual([
        ball,
        sensor,
      ]);
    }
    const after = p.queryStats();
    expect(after.wasmAllocs).toBe(before.wasmAllocs);
    expect(after.resultWrappers).toBe(before.resultWrappers);
  }));

for (const axis of ["x", "z", "diagonal"] as const) {
  test(`terrain rays start on the outgoing slope at the ${axis} ridge`, () => {
    const heights =
      axis === "diagonal"
        ? [0, 1, 1, 0]
        : Array.from({ length: 9 }, (_, i) =>
            Number((axis === "x" ? Math.floor(i / 3) : i % 3) === 1),
          );
    const cells = axis === "diagonal" ? 1 : 2;
    const ridge = {
      kind: "heightfield",
      name: "ridge",
      columns: cells,
      rows: cells,
      width: 2,
      depth: 2,
      heights,
    } as const;
    return scenario([ridge], (app, p) => {
      const id = fixed(app, origin, terrain);
      app.step();
      const start = { ...origin, y: 1 };
      const hit = createHitBuffer3D();
      for (const sign of [-1, 1]) {
        const away = { x: axis === "z" ? 0 : sign, y: -0.5, z: axis === "x" ? 0 : sign };
        const into = { ...away, y: -2 };
        for (const range of [0, 1]) {
          expect(p.ray(start, away, range)).toEqual([]);
          expect(p.occluded(start, away, range)).toBe(false);
          expect(p.rayFirst(start, away, range, hit)).toBe(false);
          expect(p.rayFirst(start, into, range, hit)).toBe(true);
          expect(hit).toMatchObject({ collider: id, distance: 0, initialOverlap: false });
          expect(hit.normal.y).toBeGreaterThan(0);
          expect(Math.sign(axis === "z" ? hit.normal.z : hit.normal.x)).toBe(sign);
          expect(p.ray(start, into, range)).toEqual([hit]);
          expect(p.occluded(start, into, range)).toBe(true);
        }
      }
    });
  });
}

test("a ray leaving a non-integral grid line can still reach the next slope", () =>
  scenario(
    [
      {
        kind: "heightfield",
        name: "ridge",
        columns: 5,
        rows: 1,
        width: 21,
        depth: 2,
        heights: [0, 0, 1, 1, 0, 0, 2, 2, 2, 2, 2, 2],
      },
    ],
    (app, p) => {
      fixed(app, origin, terrain);
      app.step();
      const at = { ...origin, x: -6.3, y: 1 };
      const away = { x: -1, y: -0.1, z: 0 };
      const hit = createHitBuffer3D();
      expect(p.occluded(at, away, 3)).toBe(false);
      expect(p.rayFirst(at, away, 3, hit)).toBe(false);
      expect(p.ray(at, away, 3)).toEqual([]);
      expect(p.rayFirst(at, right, 8, hit)).toBe(true);
      expect(hit.distance).toBe(Math.fround(6.3));
      expect(hit.normal.x).toBeLessThan(0);
      expect(p.ray(at, right, 8)).toEqual([hit]);
    },
  ));

test("a long sphere sweep retains a unit normal and includes its reported contact", () =>
  scenario([], (app, p) => {
    fixed(app, origin, sphere);
    app.step();
    const start = { x: -1000, y: 0.2, z: 0.1 };
    const shape = { shape: "sphere", radius: 0.1 } as const;
    const hit = createHitBuffer3D();
    expect(p.sweepFirst(shape, start, right, 1100, hit)).toBe(true);
    expect(hit.distance).toBe(Math.fround(1000 - Math.sqrt(0.6 ** 2 - 0.2 ** 2 - 0.1 ** 2)));
    const { x, y, z } = hit.normal;
    expect(x * x + y * y + z * z).toBeCloseTo(1, 6);
    expect(p.sweep(shape, start, right, hit.distance)).toEqual([hit]);
  }));

test("sphere contact and separation agree with overlap on both sides of a tangent", () =>
  scenario([], (app, physics) => {
    const target = fixed(app, origin, sphere);
    app.step();
    const hit = createHitBuffer3D();
    const out = createOverlapBuffer3D(1);
    for (const x of [0.1, 1 - 2 ** -24, 1, 1 + 2 ** -23]) {
      const start = { ...origin, x };
      const touching = x <= 1;
      expect(physics.overlap(sphere, start).map((h) => h.collider)).toEqual(
        touching ? [target] : [],
      );
      expect(physics.overlapInto(sphere, start, out)).toBe("complete");
      expect(out.count).toBe(Number(touching));
      expect(physics.sweepFirst(sphere, start, right, 4, hit)).toBe(touching);
      expect(hit.initialOverlap).toBe(touching);
      const list = physics.sweep(sphere, start, right, 4);
      expect(list.length).toBe(Number(touching));
      if (touching) {
        expect(list[0]!.point).toBeUndefined();
        expect(list[0]!.normal).toBeUndefined();
        expect(hit).toEqual({ ...list[0]!, point: origin, normal: origin });
      }
    }
  }));

test("zero-distance overlap takes priority over a lower-ID terrain surface entry", () =>
  scenario([flat], (app, p) => {
    const ground = fixed(app, origin, terrain);
    const solid = fixed(app, origin, { ...sphere, surface: 16 });
    app.step();
    const hit = createHitBuffer3D();
    const list = p.ray(origin, down, 0);
    expect(list.map((h) => [h.collider, h.distance, h.initialOverlap])).toEqual([
      [solid, 0, true],
      [ground, 0, false],
    ]);
    expect(p.rayFirst(origin, down, 0, hit)).toBe(true);
    expect(hit).toEqual({ ...list[0]!, point: origin, normal: origin });
    expect(p.rayFirst(origin, down, 0, hit, { exclude: solid })).toBe(true);
    expect(list[1]!).toEqual(hit);
  }));
