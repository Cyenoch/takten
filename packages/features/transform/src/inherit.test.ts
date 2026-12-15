import { expect, test } from "bun:test";
import type { ComponentInit, EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { mat2d, v2 } from "@takten/math";

import {
  addTransform,
  ChildOf,
  CopyTransform,
  GlobalTransform2D,
  Inherit2D,
  Transform2D,
  transformPlugin,
  worldMatrixNow,
  worldPositionNow,
} from "./index";

function setup() {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 32 }).use(transformPlugin),
  );
  const { world } = app;
  const spawn = (at: Parameters<typeof addTransform>[2], parent?: EntityId): EntityId => {
    const e = world.spawn();
    addTransform(world, e, at);
    if (parent !== undefined) world.relate(e, ChildOf, parent);
    return e;
  };
  const inherit = (e: EntityId, init: ComponentInit<typeof Inherit2D.schema>) =>
    world.add(e, Inherit2D, init);
  /** In the world after a step, and the same from the functions for systems that run before. */
  const place = (e: EntityId) => {
    app.step();
    const { a, b, c, d, tx, ty } = world.get(e, GlobalTransform2D);
    const now = worldMatrixNow(world, e, mat2d.identity());
    const at = worldPositionNow(world, e, v2.vec2());
    expect([now.a, now.b, now.c, now.d, now.tx, now.ty]).toEqual([a, b, c, d, tx, ty]);
    expect(at.x).toBeCloseTo(tx, 9);
    expect(at.y).toBeCloseTo(ty, 9);
    return { a, b, c, d, tx, ty };
  };
  const close = (got: object, want: object) =>
    Object.entries(want).forEach(([key, value]) =>
      expect(got[key as keyof typeof got]).toBeCloseTo(value, 9),
    );
  return { app, world, spawn, inherit, place, close };
}

const TURN = { rotation: Math.PI / 2 };

test("without rotation or scale a child keeps its own, at the place its parent gives it", () => {
  const { spawn, inherit, place, close } = setup();
  const tank = spawn({ x: 100, ...TURN, scaleX: 3, scaleY: 2 });
  const bar = spawn({ x: 10 }, tank);
  inherit(bar, { rotation: false, scale: false });
  close(place(bar), { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 30 });

  // Its children follow it, and not the tank.
  close(place(spawn({ x: 5 }, bar)), { a: 1, b: 0, tx: 105, ty: 30 });

  const level = spawn({ x: 10 }, spawn({ ...TURN, scaleX: 2, scaleY: 2 }));
  inherit(level, { rotation: false });
  close(place(level), { a: 2, b: 0, c: 0, d: 2, tx: 0, ty: 20 });

  // Mirrored with what is above it, but not turned with it.
  for (const rotation of [0, 1, 2]) {
    const arrow = spawn({ x: 10 }, spawn({ rotation, scaleX: -2, scaleY: 2 }));
    inherit(arrow, { rotation: false });
    close(place(arrow), { a: 2, b: 0, c: 0, d: -2 });
  }

  // Turned and mirrored with the tank, but of its own size and without the skew.
  const turret = spawn({ x: 10, rotation: 0.5 }, spawn({ ...TURN, scaleX: 3, scaleY: -2 }));
  inherit(turret, { scale: false });
  const angle = Math.PI / 2 - 0.5;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  close(place(turret), { a: cos, b: sin, c: sin, d: -cos, tx: 0, ty: 30 });

  const fixed = spawn({ x: 7, y: 8 }, tank);
  inherit(fixed, { position: false });
  close(place(fixed), { a: 0, b: 3, tx: 7, ty: 8 });
});

test("inside `within` the child follows everything that moves the whole", () => {
  const { spawn, inherit, place, close } = setup();
  const hero = spawn({ x: 50, ...TURN, scaleX: -2, scaleY: 2 });
  const leg = spawn({ y: 4, rotation: 1, scaleX: 5 }, hero);
  const foot = spawn({ x: 1 }, leg);
  inherit(foot, { rotation: false, scale: false, within: hero });
  const alone = spawn({ x: 5 * Math.cos(1), y: 4 + 5 * Math.sin(1) }, hero);
  close(place(foot), place(alone));
});

test("what follows an entity that is scaled to nothing stays where that is", () => {
  const { world, spawn, inherit } = setup();
  const root = spawn({ scaleX: 0 });
  const hero = spawn({ x: 3 }, root);
  const foot = spawn({ x: 5 }, spawn({ x: 4, rotation: 0.4 }, hero));
  inherit(foot, { rotation: false, within: hero });
  for (let i = 0; i < 1000; i++) {
    world.setField(root, Transform2D, "rotation", 0.1 + i * 0.003);
    world.setField(hero, Transform2D, "rotation", 0.7 + i * 0.001);
    // Rounding leaves a size of about 1e-17, which must not be divided by.
    const { tx, ty } = worldMatrixNow(world, foot, mat2d.identity());
    expect(Math.hypot(tx, ty)).toBeLessThan(13);
  }
});

test("a `within` that is not above, and a copy to such a child, are errors that name the entity", () => {
  const first = setup();
  const child = first.spawn({}, first.spawn({}));
  first.inherit(child, { within: first.spawn({}) });
  expect(() => first.app.step()).toThrow(`entity ${child}: Inherit2D.within`);

  const second = setup();
  const target = second.spawn({}, second.spawn({}));
  second.inherit(target, { rotation: false });
  const source = second.spawn({});
  second.world.add(source, CopyTransform, { target });
  expect(() => second.app.step()).toThrow(`entity ${source}: CopyTransform cannot place ${target}`);
});
