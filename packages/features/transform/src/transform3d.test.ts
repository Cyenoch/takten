import { expect, test } from "bun:test";
import { createApp, FRAME_ORDER } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { NULL_ENTITY } from "@takten/ecs";
import { affine3D } from "@takten/math";
import {
  addTransform,
  addTransform3D,
  ChildOf,
  GlobalTransform3D,
  PrevTransform3D,
  refreshTransform3D,
  reparent3D,
  sampleTransform3D,
  Transform2D,
  Transform3D,
  transform3D,
  transformPlugin,
} from "./index";

const quarter = { qz: Math.SQRT1_2, qw: Math.SQRT1_2 };

test("a scaled parent propagates through a group to an earlier slot and preserves shear", () => {
  const app = buildTestApp(createApp({ maxEntities: 8 }).use(transform3D()));
  const w = app.world;
  const child = w.spawn(),
    group = w.spawn(),
    parent = w.spawn();
  w.relate(child, ChildOf, group);
  w.relate(group, ChildOf, parent);
  addTransform3D(w, child, { x: 3, qz: 0.3826834323650898, qw: 0.9238795325112867 });
  addTransform3D(w, parent, { scaleX: 2, z: 1 });
  w.set(parent, Transform3D, { x: 10 });
  app.step();
  const m = w.get(child, GlobalTransform3D);
  expect(m.m03).toBe(16);
  expect(m.m23).toBe(1);
  expect(m.m00).toBeCloseTo(Math.SQRT2, 12);
  expect(m.m01).toBeCloseTo(-Math.SQRT2, 12);
  expect(m.m10).toBeCloseTo(Math.SQRT1_2, 12);
  expect(m.m11).toBeCloseTo(Math.SQRT1_2, 12);
  expect(() => affine3D.decompose(m)).toThrow(/shear/);
  w.destroyImmediate(parent);
  expect(w.isAlive(child)).toBe(false);
  expect(w.isAlive(group)).toBe(false);
});

test("keepGlobal preserves all basis points under rotated parents and snaps the branch", () => {
  const app = buildTestApp(createApp({ maxEntities: 8 }).use(transform3D()));
  const w = app.world;
  const a = w.spawn(),
    b = w.spawn(),
    child = w.spawn(),
    leaf = w.spawn();
  addTransform3D(w, a, { x: 7, ...quarter, scaleX: 2, scaleY: 2, scaleZ: 2 });
  addTransform3D(w, b, { z: 2, qx: 1, qw: 0 });
  w.relate(child, ChildOf, a);
  w.relate(leaf, ChildOf, child);
  addTransform3D(w, child, { ...quarter, x: 4 });
  addTransform3D(w, leaf, { y: 3 });
  app.step();
  const before = w.get(leaf, GlobalTransform3D);
  w.set(b, Transform3D, { x: 30 });
  reparent3D(w, child, b, true);
  expect(w.getTarget(child, ChildOf)).toBe(b);
  for (const matrix of [sampleTransform3D(w, leaf, 0.25), w.get(leaf, GlobalTransform3D)]) {
    for (const key of Object.keys(before) as (keyof typeof before)[]) {
      expect(matrix[key]).toBeCloseTo(before[key], 10);
    }
  }
  reparent3D(w, child, NULL_ENTITY, true);
  expect(w.getTarget(child, ChildOf)).toBe(NULL_ENTITY);
  expect(w.get(leaf, GlobalTransform3D).m03).toBeCloseTo(before.m03, 10);
});

test("failed parenting preserves the entire Arena, including relation, descendants and history", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 8 }).use(transformPlugin).use(transform3D()),
  );
  const w = app.world;
  const parent = w.spawn(),
    child = w.spawn(),
    leaf = w.spawn(),
    flat = w.spawn(),
    uneven = w.spawn();
  const planar = w.spawn(),
    group = w.spawn(),
    dual = w.spawn();
  addTransform3D(w, parent);
  w.relate(child, ChildOf, parent);
  w.relate(leaf, ChildOf, child);
  addTransform3D(w, child, { qz: 0.3826834323650898, qw: 0.9238795325112867 });
  addTransform3D(w, leaf);
  addTransform3D(w, flat, { scaleZ: 0 });
  addTransform3D(w, uneven, { scaleY: 3 });
  addTransform(w, planar);
  w.relate(group, ChildOf, planar);
  app.step();
  w.add(dual, Transform3D);
  w.add(dual, Transform2D);
  const other = app.presentation.spawn();
  expect(other).toBe(parent);
  const before = w.snapshot();
  for (const [target, reason] of [
    [leaf, /cycle/],
    [flat, /singular/i],
    [uneven, /shear/],
    [group, /Transform2D/],
    [dual, /Transform2D/],
    [{ world: app.presentation, entity: other }, /another World/],
  ] as const) {
    expect(() => reparent3D(w, child, target, true)).toThrow(reason);
    expect(w.snapshot()).toEqual(before);
  }
  expect(() => addTransform3D(w, planar)).toThrow(/Transform2D/);
  expect(() => addTransform3D(w, child, { qz: 0, qw: 0 })).toThrow(/quaternion/);
  expect(w.snapshot()).toEqual(before);
});

test("a child follows the sampled parent arc, then snaps on teleport, restore and spawn", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(transform3D())
      .system("update", "turn", ({ world }) => () => {
        world.set(parent, Transform3D, {
          ...quarter,
          x: world.getField(parent, Transform3D, "x") + 10,
        });
      }),
  );
  const w = app.world;
  const parent = w.spawn(),
    child = w.spawn();
  addTransform3D(w, parent);
  w.relate(child, ChildOf, parent);
  addTransform3D(w, child, { x: 2 });
  app.step();
  const mid = sampleTransform3D(w, child, 0.5);
  expect(mid.m03).toBeCloseTo(5 + Math.SQRT2, 10);
  expect(mid.m13).toBeCloseTo(Math.SQRT2, 10);
  const snapshot = w.snapshot();
  const born = w.spawn();
  w.relate(born, ChildOf, parent);
  addTransform3D(w, born);
  expect(sampleTransform3D(w, born, 0.25).m03).toBe(10);
  w.set(parent, Transform3D, { x: 80 });
  w.set(child, Transform3D, { x: 9 });
  refreshTransform3D(w, parent);
  expect(sampleTransform3D(w, child, 0.5).m13).toBeCloseTo(9, 10);
  expect(w.get(child, PrevTransform3D).x).toBe(9);
  w.restore(snapshot);
  expect(sampleTransform3D(w, child, 0.5).m03).toBeCloseTo(10, 10);
  expect(w.snapshot()).toEqual(snapshot);
  app.step();
  expect(sampleTransform3D(w, child, 0.5).m03).toBeCloseTo(15, 10);
  app.advanceTimelineEpoch();
  expect(sampleTransform3D(w, child, 0.5).m03).toBeCloseTo(20, 10);
});

test("visual changes before views and draw leave 2D allocation and snapshots identical", () => {
  const options = { maxEntities: 8, presentationEntities: 8 };
  const baseline = buildTestApp(createApp(options).use(transformPlugin));
  const seen: number[] = [];
  const app = buildTestApp(
    createApp(options)
      .use(transformPlugin)
      .use(transform3D({ storage: "presentation" }))
      .presentationFrame(
        "move",
        ({ presentation }) =>
          () =>
            presentation.set(parent, Transform3D, { x: 3 }),
        FRAME_ORDER.views - 2,
      )
      .presentationFrame(
        "camera",
        ({ presentation }) =>
          () => {
            seen.push(sampleTransform3D(presentation, child, 0.3).m03);
            presentation.set(parent, Transform3D, { x: 8 });
          },
        FRAME_ORDER.views,
      )
      .presentationFrame(
        "draw",
        ({ presentation }) =>
          () => {
            seen.push(sampleTransform3D(presentation, child, 0.3).m03);
          },
        FRAME_ORDER.draw,
      ),
  );
  const v = app.presentation;
  const parent = v.spawn(),
    child = v.spawn();
  addTransform3D(v, parent);
  v.relate(child, ChildOf, parent);
  addTransform3D(v, child, { x: 2 });
  expect(app.components.has(Transform3D.name)).toBe(false);
  for (let i = 0; i < 2; i++) {
    const id = app.world.spawn();
    expect(id).toBe(baseline.world.spawn());
    for (const game of [baseline, app]) {
      addTransform(game.world, id, { y: i });
      game.step();
      game.frame(0);
    }
    expect(app.world.stateHash()).toBe(baseline.world.stateHash());
    expect(app.world.snapshot()).toEqual(baseline.world.snapshot());
  }
  expect(seen).toEqual([5, 10, 5, 10]);
  app.world.restore(baseline.world.snapshot());
  expect(sampleTransform3D(v, child, 0).m03).toBe(10);
});

test("moving a transform-free group through ChildOf snaps only its branch", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(transform3D())
      .system("update", "move", ({ world }) => () => {
        world.set(parent, Transform3D, { x: 20 });
        world.relate(group, ChildOf, parent);
      }),
  );
  const w = app.world;
  const parent = w.spawn(),
    group = w.spawn(),
    child = w.spawn(),
    leaf = w.spawn();
  addTransform3D(w, parent);
  w.relate(child, ChildOf, group);
  w.relate(leaf, ChildOf, child);
  addTransform3D(w, child, { x: 2 });
  addTransform3D(w, leaf, { x: 1 });
  app.step();
  expect(sampleTransform3D(w, leaf, 0.5).m03).toBe(23);
  expect(sampleTransform3D(w, parent, 0.5).m03).toBe(10);
});

test("adding a planar transform to a spatial chain fails before it writes", () => {
  const app = buildTestApp(createApp({ maxEntities: 8 }).use(transformPlugin).use(transform3D()));
  const w = app.world;
  const group = w.spawn(),
    child = w.spawn(),
    leaf = w.spawn();
  w.relate(child, ChildOf, group);
  w.relate(leaf, ChildOf, child);
  addTransform3D(w, child);
  const before = w.snapshot();
  for (const id of [group, child, leaf]) {
    expect(() => addTransform(w, id)).toThrow(/Transform3D/);
    expect(w.snapshot()).toEqual(before);
  }
});

test("removing a local pose drops its derived data and snaps children to the next ancestor", () => {
  const app = buildTestApp(createApp({ maxEntities: 8 }).use(transform3D()));
  const w = app.world;
  const root = w.spawn(),
    middle = w.spawn(),
    child = w.spawn();
  w.relate(middle, ChildOf, root);
  w.relate(child, ChildOf, middle);
  addTransform3D(w, root, { x: 8 });
  addTransform3D(w, middle, { y: 20 });
  addTransform3D(w, child, { z: 4 });
  app.step();
  w.remove(middle, Transform3D);
  expect(w.has(middle, GlobalTransform3D)).toBe(false);
  expect(w.has(middle, PrevTransform3D)).toBe(false);
  app.step();
  expect(sampleTransform3D(w, child, 0.25)).toMatchObject({ m03: 8, m13: 0, m23: 4 });
});

test("resuming after a paused single step keeps the selected pose until simulation advances", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8, stepRate: 4 })
      .use(transform3D())
      .system("update", "advance", ({ world }) => () => {
        world.set(entity, Transform3D, { x: world.getField(entity, Transform3D, "x") + 10 });
      }),
  );
  const entity = app.world.spawn();
  addTransform3D(app.world, entity);
  const display = (dt: number) => sampleTransform3D(app.world, entity, app.frame(dt).alpha).m03;
  expect(display(0.375)).toBe(5);
  app.setExecutionPhase("paused_idle");
  expect(display(1)).toBe(10);
  app.setExecutionPhase("stepping_once");
  app.step();
  app.notifyTimelineSeek(1);
  expect(display(1)).toBe(20);
  app.setExecutionPhase("playing");
  expect(display(0.125)).toBe(20);
  expect(display(0.25)).toBe(25);
});

test("first display includes a relation attached after both local poses, before the first step", () => {
  const app = buildTestApp(createApp({ maxEntities: 4 }).use(transform3D()));
  const w = app.world;
  const root = w.spawn(),
    child = w.spawn();
  addTransform3D(w, root, { x: 10 });
  addTransform3D(w, child, { x: 2 });
  w.relate(child, ChildOf, root);
  const before = w.snapshot();
  expect(sampleTransform3D(w, child, 0).m03).toBe(12);
  expect(w.snapshot()).toEqual(before);
});
