import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { mat2d, v2 } from "@takten/math";

import {
  addTransform,
  ChildOf,
  DrawnOffsets,
  DrawnTransforms,
  GlobalTransform2D,
  Inherit2D,
  PrevGlobalTransform2D,
  Transform2D,
  transformPlugin,
} from "./index";

function scene() {
  const app = buildTestApp(createApp().use(transformPlugin));
  const { world } = app;
  const body = world.spawn();
  addTransform(world, body, { x: 100, y: 50, scaleX: 2 });
  const arm = world.spawn();
  addTransform(world, arm, { x: 10, rotation: 0.3 });
  world.relate(arm, ChildOf, body);
  app.step();
  world.mutate(body, Transform2D, (t) => {
    t.x = 107.3;
    t.rotation = 0.4;
  });
  app.step();
  const drawn = new DrawnTransforms(world);
  const at = (e: typeof body, alpha: number) => {
    const m = mat2d.identity();
    expect(drawn.at(m, e, alpha)).toBe(true);
    const place = v2.vec2();
    expect(drawn.positionAt(place, e, alpha)).toBe(true);
    expect(place).toEqual({ x: m.tx, y: m.ty });
    return m;
  };
  return { app, world, body, arm, drawn, at };
}

test("without an offset an entity is drawn exactly between the last two steps", () => {
  const { world, body, arm, at } = scene();
  for (const e of [body, arm]) {
    for (const alpha of [0, 0.37, 1]) {
      const prev = world.get(e, PrevGlobalTransform2D);
      const now = world.get(e, GlobalTransform2D);
      expect(at(e, alpha)).toEqual(mat2d.interpolate(mat2d.identity(), prev, now, alpha));
    }
  }
});

test("an offset moves and turns the picture of an entity with all that hangs on it, and not the World", () => {
  const { world, body, arm, drawn, at } = scene();
  const hash = world.stateHash();
  const [bodyBefore, armBefore] = [at(body, 0.5), at(arm, 0.5)];
  world.getResource(DrawnOffsets).set(body, { x: 5, y: -3, angle: Math.PI / 2 });
  const [bodyAfter, armAfter] = [at(body, 0.5), at(arm, 0.5)];
  expect(bodyAfter.tx).toBeCloseTo(bodyBefore.tx + 5);
  expect(bodyAfter.ty).toBeCloseTo(bodyBefore.ty - 3);
  // A quarter turn around the body: (x, y) becomes (-y, x).
  expect(armAfter.tx - bodyAfter.tx).toBeCloseTo(bodyBefore.ty - armBefore.ty);
  expect(armAfter.ty - bodyAfter.ty).toBeCloseTo(armBefore.tx - bodyBefore.tx);
  expect(world.stateHash()).toBe(hash);

  world.destroyImmediate(body);
  expect(drawn.at(mat2d.identity(), body, 0.5)).toBe(false);
});

test.each([
  { scaleY: 1, within: false },
  { scaleY: 0.8, within: false },
  { scaleY: 0.5, within: false },
  { scaleY: -0.5, within: false },
  { scaleY: 0.5, within: true },
])(
  "below a parent with scaleY $scaleY an offset draws what a real turn would give (within: $within)",
  ({ scaleY, within }) => {
    const flags = [true, false];
    for (const position of flags) {
      for (const rotation of flags) {
        for (const scale of flags) {
          const app = buildTestApp(createApp().use(transformPlugin));
          const { world } = app;
          const below = (parent: EntityId | undefined, at: Parameters<typeof addTransform>[2]) => {
            const e = world.spawn();
            addTransform(world, e, at);
            if (parent !== undefined) world.relate(e, ChildOf, parent);
            return e;
          };
          const root = below(undefined, { x: 30, rotation: 0.4, scaleY });
          const middle = below(root, { x: 5, rotation: 0.2 });
          const child = below(middle, { x: 7, y: -4, rotation: 0.3 });
          world.add(child, Inherit2D, {
            position,
            rotation,
            scale,
            ...(within ? { within: root } : {}),
          });
          const tip = below(child, { x: 50 });
          app.stepN(2);
          const offsets = world.getResource(DrawnOffsets);
          offsets.set(root, { x: 3, y: -2, angle: 0.5 });
          const drawn = mat2d.identity();
          expect(new DrawnTransforms(world).at(drawn, tip, 1)).toBe(true);
          offsets.clear();
          world.mutate(root, Transform2D, (t) => {
            t.x += 3;
            t.y -= 2;
            t.rotation += 0.5;
          });
          app.step();
          const real = world.get(tip, GlobalTransform2D);
          for (const key of ["a", "b", "c", "d", "tx", "ty"] as const) {
            expect(drawn[key]).toBeCloseTo(real[key], 8);
          }
        }
      }
    }
  },
);

test("R-7: paused_idle and stepping_once (F10) render exact GlobalTransform2D at alpha = 1, bypass DrawnOffsets, and leave stateHash untouched", () => {
  const rendered: { a: number; b: number; c: number; d: number; tx: number; ty: number }[] = [];
  let entity!: EntityId;

  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use({
        name: "r7.mover",
        build(b) {
          b.system("update", "r7.integrate", (a) => (_w, dt) => {
            a.world.mutate(entity, Transform2D, (t) => {
              t.x += 600 * dt;
              t.y -= 240 * dt;
              t.rotation += 1.7 * dt;
            });
          }).presentationFrame("r7.draw", (a) => {
            const dt = new DrawnTransforms(a.world);
            return (frame) => {
              const m = mat2d.identity();
              dt.at(m, entity, frame.alpha);
              rendered.push({ ...m });
            };
          });
        },
      }),
  );

  entity = app.world.spawn();
  addTransform(app.world, entity, { x: 12.5, y: -8.25, rotation: 0.15, scaleX: 1.5, scaleY: 0.75 });
  // Attach a non-zero network smoothing offset that must be bypassed in non-playing phases.
  app.world.getResource(DrawnOffsets).set(entity, { x: 18, y: -9, angle: 0.4 });

  // Run 30 steps.
  app.stepN(30);
  expect(app.stepIndex).toBe(30);
  const hashAt30 = app.world.stateHash();
  const globalAt30 = { ...app.world.get(entity, GlobalTransform2D) };

  // Pause at step 30 and pump display frames: rendered matrix must bit-match GlobalTransform2D with zero Arena mutation.
  app.setExecutionPhase("paused_idle");
  rendered.length = 0;
  for (let i = 0; i < 5; i++) {
    const info = app.frame(1 / 60);
    expect(info.alpha).toBe(1);
    expect(info.steps).toBe(0);
  }
  expect(rendered).toHaveLength(5);
  for (const m of rendered) {
    expect(m).toEqual({
      a: globalAt30.a,
      b: globalAt30.b,
      c: globalAt30.c,
      d: globalAt30.d,
      tx: globalAt30.tx,
      ty: globalAt30.ty,
    });
  }
  expect(app.world.stateHash()).toBe(hashAt30);

  // Single-step F10 to step 31: rendered matrix must bit-match step 31's GlobalTransform2D and preserve stateHash.
  app.setExecutionPhase("stepping_once");
  app.step();
  app.notifyTimelineSeek(1);
  expect(app.stepIndex).toBe(31);
  const hashAt31 = app.world.stateHash();
  const globalAt31 = { ...app.world.get(entity, GlobalTransform2D) };

  rendered.length = 0;
  app.frame(1 / 60);
  expect(rendered[0]).toEqual({
    a: globalAt31.a,
    b: globalAt31.b,
    c: globalAt31.c,
    d: globalAt31.d,
    tx: globalAt31.tx,
    ty: globalAt31.ty,
  });
  expect(app.world.stateHash()).toBe(hashAt31);
});
