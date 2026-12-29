import { expect, test } from "bun:test";
import { createApp, FRAME_ORDER } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { NULL_ENTITY } from "@takten/ecs";
import { affine3D } from "@takten/math";
import {
  addTransform,
  addTransform3D,
  ChildOf,
  currentTransform3D,
  GlobalTransform3D,
  PrevTransform3D,
  refreshTransform3D,
  reparent3D,
  sampleTransform3D,
  setPreviewOffsets3D,
  Transform2D,
  Transform3D,
  StaticTransform3D,
  transformStats3D,
  transform3D,
  transformPlugin,
} from "./index";

const quarter = { qz: Math.SQRT1_2, qw: Math.SQRT1_2 };

test.each(["simulation", "presentation"] as const)(
  "edit preview translations follow the nearest branch with %s storage",
  (storage) => {
    const app = buildTestApp(
      createApp({ maxEntities: 8, presentationEntities: 8 })
        .use(transform3D({ storage }))
        .includePresentationComponentsInPreview(),
    );
    const { world } = app;
    const root = world.spawn();
    addTransform3D(world, root, { ...quarter, x: 3, y: 2, scaleX: 2 });
    const group = world.spawn();
    world.relate(group, ChildOf, root);
    const child = world.spawn();
    world.relate(child, ChildOf, group);
    addTransform3D(world, child, { x: 1 });
    const before = world.snapshot();
    const offsets = new Map([[root, { x: 2, y: 0.75, z: -1 }]]);
    setPreviewOffsets3D(app, offsets);
    const out = affine3D.identity();
    for (const alpha of [0, 0.5, 1]) {
      expect(sampleTransform3D(world, child, alpha, out)).toBe(out);
      expect(out.m03).toBeCloseTo(5);
      expect(out.m13).toBeCloseTo(4.75);
      expect(out.m23).toBe(-1);
    }
    expect(currentTransform3D(world, child).m13).toBeCloseTo(4);
    offsets.set(child, { x: 0, y: 0, z: 0 });
    setPreviewOffsets3D(app, offsets);
    expect(sampleTransform3D(world, child, 1).m13).toBeCloseTo(4);
    expect(world.snapshot()).toEqual(before);
    world.restore(before);
    expect(sampleTransform3D(world, root, 1).m13).toBe(2);
  },
);

test("preview offsets translate the interpolated display without changing other branches or Play", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(transform3D())
      .system("update", "move", ({ world }) => () => {
        world.set(root, Transform3D, { x: 8 });
        world.set(other, Transform3D, { x: 4 });
      })
      .includePresentationComponentsInPreview(),
  );
  const { world } = app;
  const root = world.spawn();
  const other = world.spawn();
  addTransform3D(world, root);
  addTransform3D(world, other);
  app.step();
  expect(sampleTransform3D(world, root, 0.5).m03).toBe(4);
  const offsets = new Map([[root, { x: 1, y: 0, z: 0 }]]);
  setPreviewOffsets3D(app, offsets);
  expect(sampleTransform3D(world, root, 0.5).m03).toBe(5);
  expect(sampleTransform3D(world, other, 0.5).m03).toBe(2);
  setPreviewOffsets3D(app);
  expect(sampleTransform3D(world, root, 0.5).m03).toBe(4);
  const play = buildTestApp(createApp({ maxEntities: 8 }).use(transform3D()));
  expect(() => setPreviewOffsets3D(play, offsets)).toThrow(/editor preview/);
});

test("a deferred transform satisfies spatial requirements and a same-tick reload preserves interpolation", () => {
  const config = createApp({ maxEntities: 8, defaultPlugins: [transform3D()] });
  expect(config.has("transform3D")).toBe(true);
  const app = buildTestApp(
    config.use({
      name: "mover",
      requires: ["transform3D"],
      build(b) {
        b.system(
          "update",
          "move",
          ({ world }) =>
            () =>
              world.set(root, Transform3D, { x: 10 }),
        );
      },
    }),
  );
  const w = app.world;
  const root = w.spawn(),
    child = w.spawn();
  addTransform3D(w, root);
  w.relate(child, ChildOf, root);
  addTransform3D(w, child, { x: 1 });
  app.step();
  expect(sampleTransform3D(w, child, 0.5).m03).toBe(6);
  const snapshot = w.snapshot();
  expect(app.hotSwapPlugin(transform3D()).swapped).toBe(true);
  const reload = app.hotSwapSystems([
    {
      phase: "update",
      name: "move",
      factory:
        ({ world }) =>
        () =>
          world.set(root, Transform3D, { x: 30 }),
    },
  ]);
  expect(reload.swapped).toBe(true);
  expect(w.snapshot()).toEqual(snapshot);
  expect(sampleTransform3D(w, child, 0.5).m03).toBe(11);
  app.step();
  expect(sampleTransform3D(w, child, 0.5).m03).toBe(21);
});

test("physics reads updated ancestors across a group before the final propagation", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 4 })
      .use(transform3D())
      .system("update", "move", ({ world }) => () => {
        world.set(parent, Transform3D, { x: 8, ...quarter });
      })
      .system("physics", "read", ({ world }) => () => {
        expect(world.get(child, GlobalTransform3D).m03).toBe(2);
        const before = world.stateHash();
        const current = currentTransform3D(world, child);
        expect(current.m03).toBeCloseTo(8, 10);
        expect(current.m13).toBeCloseTo(2, 10);
        expect(world.stateHash()).toBe(before);
      }),
  );
  const w = app.world;
  const parent = w.spawn(),
    group = w.spawn(),
    child = w.spawn();
  w.relate(group, ChildOf, parent);
  w.relate(child, ChildOf, group);
  addTransform3D(w, parent);
  addTransform3D(w, child, { x: 2 });
  app.step();
  expect(w.get(child, GlobalTransform3D)).toEqual(currentTransform3D(w, child));
});

test("a presentation root follows one simulation sample through pause, teleport and same-ID replacement", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 4, stepRate: 4 })
      .use(transform3D({ storage: "presentation" }))
      .use(transform3D())
      .system(
        "update",
        "move",
        ({ world }) =>
          () =>
            world.set(body, Transform3D, { x: 10 }),
      )
      .presentationFrame(
        "follow",
        ({ world, presentation }) =>
          ({ alpha }) => {
            if (!world.isAlive(body)) {
              presentation.destroyImmediate(root);
              return;
            }
            const pose = sampleTransform3D(world, body, alpha);
            presentation.set(root, Transform3D, { x: pose.m03 });
          },
        FRAME_ORDER.poseInput,
      ),
  );
  const w = app.world,
    v = app.presentation;
  const empty = w.snapshot();
  let body = w.spawn(),
    child = w.spawn();
  const unrelated = v.spawn();
  let root = v.spawn(),
    model = v.spawn();
  expect(unrelated).toBe(body);
  w.relate(child, ChildOf, body);
  v.relate(model, ChildOf, root);
  addTransform3D(w, body);
  addTransform3D(w, child, { x: 2 });
  addTransform3D(v, unrelated, { x: -1 });
  addTransform3D(v, root);
  addTransform3D(v, model, { x: 2 });
  const display = (x: number, dt = 0) => {
    const { alpha } = app.frame(dt);
    expect(sampleTransform3D(v, model, alpha).m03).toBe(x);
    expect(sampleTransform3D(w, child, alpha).m03).toBe(x);
    expect(sampleTransform3D(v, unrelated, alpha).m03).toBe(-1);
  };
  display(7, 0.375);
  const checkpoint = w.snapshot();
  app.setExecutionPhase("paused_idle");
  display(12);
  w.set(body, Transform3D, { x: 24 });
  refreshTransform3D(w, body);
  display(26);
  w.restore(checkpoint);
  display(12);
  w.destroyImmediate(body);
  app.frame(0);
  expect(v.isAlive(model)).toBe(false);
  expect(() => sampleTransform3D(w, child, 0.5)).toThrow(/missing Transform3D/);
  w.restore(empty);
  body = w.spawn();
  child = w.spawn();
  expect(body).toBe(unrelated);
  root = v.spawn();
  model = v.spawn();
  v.relate(model, ChildOf, root);
  addTransform3D(v, root);
  addTransform3D(v, model, { x: 2 });
  w.relate(child, ChildOf, body);
  addTransform3D(w, body, { x: 50 });
  addTransform3D(w, child, { x: 2 });
  display(52);
});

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
        FRAME_ORDER.poseInput,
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

test("presentation picks up retained column writes from add observers and between passes", () => {
  const seen: number[] = [];
  const app = buildTestApp(
    createApp({ maxEntities: 4, presentationEntities: 4 })
      .use(transform3D({ storage: "presentation" }))
      .presentationFrame(
        "adjust",
        () => () => {
          seen.push(sampleTransform3D(v, child, 1).m03);
          x[slot] = -0;
        },
        FRAME_ORDER.views,
      ),
  );
  const v = app.presentation;
  const first = v.spawn(),
    child = v.spawn(),
    parent = v.spawn();
  v.relate(child, ChildOf, parent);
  addTransform3D(v, parent);
  addTransform3D(v, child, { x: 2 });
  v.addTag(parent, StaticTransform3D);
  const { x } = v.columns(Transform3D);
  const slot = v.slotOf(parent);
  app.frame(0);
  expect(sampleTransform3D(v, parent, 1).m03).toBe(-0);
  v.onAdd(GlobalTransform3D, () => {
    x[slot] = 3;
  });
  v.add(first, Transform3D);
  app.frame(0);
  x[slot] = 4;
  app.frame(0);
  expect(seen).toEqual([2, 5, 6]);
  expect(transformStats3D(v)).toMatchObject({ staticEdits: 1, inherited: 1 });
  expect(sampleTransform3D(v, child, 1).m03).toBe(2);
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

test("raw static edits and hierarchy changes only recompose affected branches", () => {
  const app = buildTestApp(createApp({ maxEntities: 8 }).use(transform3D()));
  const w = app.world;
  const leaf = w.spawn(),
    group = w.spawn(),
    root = w.spawn(),
    other = w.spawn();
  w.relate(group, ChildOf, root);
  w.relate(leaf, ChildOf, group);
  addTransform3D(w, root, { scaleX: 3 });
  addTransform3D(w, leaf, { x: 2, qz: 0.25 });
  addTransform3D(w, other, { x: -4 });
  w.addTag(root, StaticTransform3D);
  const verify = () => {
    app.step();
    for (const id of [root, leaf, other]) {
      expect(w.get(id, GlobalTransform3D)).toEqual(currentTransform3D(w, id));
    }
  };
  verify();
  verify();
  expect(transformStats3D(w)).toMatchObject({ tested: 3, recomposed: 0 });
  const columns = w.columns(Transform3D);
  columns.qz[w.slotOf(root)] = 1;
  verify();
  expect(transformStats3D(w)).toMatchObject({ recomposed: 2, inherited: 1, staticEdits: 1 });
  const checkpoint = w.snapshot();
  w.add(group, Transform3D, { x: 1 });
  verify();
  expect(transformStats3D(w)).toMatchObject({ recomposed: 2, reset: 2 });
  w.remove(group, Transform3D);
  verify();
  expect(transformStats3D(w)).toMatchObject({ recomposed: 1, reset: 1 });
  reparent3D(w, leaf, other, false);
  verify();
  w.destroyImmediate(root);
  app.step();
  expect(transformStats3D(w)).toMatchObject({ tested: 2, recomposed: 0 });
  w.restore(checkpoint);
  expect(sampleTransform3D(w, leaf, 0)).toEqual(currentTransform3D(w, leaf));
  verify();
  verify();
  expect(transformStats3D(w).recomposed).toBe(0);
});

test("restore reuses unchanged branches and repairs unpublished local and global edits", () => {
  const app = buildTestApp(createApp({ maxEntities: 8 }).use(transform3D()));
  const w = app.world;
  const root = w.spawn(),
    leaf = w.spawn(),
    other = w.spawn();
  w.relate(leaf, ChildOf, root);
  for (const id of [root, leaf, other]) {
    addTransform3D(w, id, { x: 1 });
    w.addTag(id, StaticTransform3D);
  }
  app.step();
  const original = w.snapshot();
  w.set(root, Transform3D, { x: 3 });
  const pending = w.snapshot();
  app.step();
  w.restore(w.snapshot());
  app.step();
  expect(transformStats3D(w).recomposed).toBe(0);
  // The local matches the cache, but the checkpoint predates propagation.
  w.restore(pending);
  app.step();
  expect(transformStats3D(w).recomposed).toBe(2);
  expect(w.get(leaf, GlobalTransform3D).m03).toBe(4);
  w.restore(original);
  app.step();
  expect(transformStats3D(w).recomposed).toBe(2);
  expect(w.get(leaf, GlobalTransform3D).m03).toBe(2);
});

test("a snap alone resets the entire branch after previous poses have advanced", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 4 })
      .use(transform3D())
      .system("update", "snap", ({ world }) => () => {
        if (world.tick === 1) world.setField(root, PrevTransform3D, "snap", true);
      }),
  );
  const w = app.world;
  const root = w.spawn(),
    leaf = w.spawn();
  w.relate(leaf, ChildOf, root);
  addTransform3D(w, root);
  addTransform3D(w, leaf);
  app.step();
  app.step();
  expect(transformStats3D(w).reset).toBe(2);
  expect(w.get(leaf, PrevTransform3D).snap).toBe(true);
  app.step();
  expect(transformStats3D(w).recomposed).toBe(0);
});

test.each([30, 60, 120])("stopping, waking and restoring motion at %i Hz", (hz) => {
  let x = 0;
  const app = buildTestApp(
    createApp({ maxEntities: 4, stepRate: 60 })
      .use(transform3D())
      .system("update", "motion", ({ world }) => () => {
        world.set(parent, Transform3D, { x, qw: x === 4 ? -1 : 1 });
      }),
  );
  const w = app.world;
  const parent = w.spawn(),
    child = w.spawn();
  addTransform3D(w, parent);
  w.relate(child, ChildOf, parent);
  addTransform3D(w, child, { x: 2 });
  const sample = (next: number) => {
    x = next;
    const start = app.stepIndex;
    for (let i = 0; i < hz / 30; i++) {
      const { alpha } = app.frame(1 / hz);
      const hash = w.stateHash();
      const pose = sampleTransform3D(w, child, alpha);
      const from = w.get(parent, PrevTransform3D).x;
      const to = w.get(parent, Transform3D).x;
      expect(pose.m03).toBe(2 + from + (to - from) * alpha);
      expect(pose.m00).toBe(1);
      expect(w.stateHash()).toBe(hash);
    }
    expect(app.stepIndex).toBe(start + 2);
    return w.stateHash();
  };
  sample(4);
  const checkpoint = w.snapshot();
  sample(4);
  expect(transformStats3D(w).recomposed).toBe(0);
  const expected = sample(8);
  w.restore(checkpoint);
  expect(sampleTransform3D(w, child, 0).m03).toBe(6);
  sample(4);
  expect(sample(8)).toBe(expected);
  w.set(parent, Transform3D, { x: -5 });
  refreshTransform3D(w, parent);
  expect(sampleTransform3D(w, child, 0.5).m03).toBe(-3);
});
