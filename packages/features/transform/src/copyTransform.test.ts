import { expect, test } from "bun:test";
import type { ComponentInit, EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import { addTransform, ChildOf, CopyTransform, GlobalTransform2D, transformPlugin } from "./index";

type At = Parameters<typeof addTransform>[2];

function setup() {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 32 }).use(transformPlugin),
  );
  const { world } = app;
  const spawn = (at?: At, parent?: EntityId): EntityId => {
    const e = world.spawn();
    addTransform(world, e, at);
    if (parent !== undefined) world.relate(e, ChildOf, parent);
    return e;
  };
  const copy = (
    from: EntityId,
    target: EntityId,
    init?: ComponentInit<typeof CopyTransform.schema>,
  ) => world.add(from, CopyTransform, { target, ...init });
  const sameGlobal = (a: EntityId, b: EntityId) => {
    const [ma, mb] = [a, b].map((e) => Object.values(world.get(e, GlobalTransform2D)));
    ma!.forEach((v, i) => expect(mb![i]!).toBeCloseTo(v, 9));
  };
  return { app, world, spawn, copy, sameGlobal };
}

test("the target lands on the source in the same step, whatever either one's parents are", () => {
  const { app, spawn, copy, sameGlobal } = setup();
  const target = spawn({}, spawn({ x: 7, y: -3, rotation: -1.1, scaleX: 0.5, scaleY: 0.5 }));
  const source = spawn(
    { x: 10, rotation: 0.4, scaleX: 2 },
    spawn({ x: 100, rotation: 1, scaleX: 3, scaleY: 3 }),
  );
  copy(source, target);
  app.step();
  sameGlobal(source, target);
});

test("only the chosen parts are copied, and local mode copies the plain numbers", () => {
  const { app, world, spawn, copy } = setup();
  const source = spawn({ x: 5, y: 6, rotation: 1 }, spawn({ x: 100 }));
  const follower = spawn({ rotation: 0.25 });
  const twin = spawn();
  copy(source, follower, { rotation: false, scale: false });
  copy(spawn({ x: 1, y: 2 }, spawn({ x: 50 })), twin, { global: false });
  app.step();
  const f = world.get(follower, GlobalTransform2D);
  expect([f.tx, f.ty, f.a]).toEqual([105, 6, Math.cos(0.25)]);
  expect(world.get(twin, GlobalTransform2D).tx).toBe(1);
});

test("a chain arrives in one step even when its links were added last to first", () => {
  const { app, spawn, copy, sameGlobal } = setup();
  const [a, b, c] = [spawn({ x: 40, y: 2 }), spawn(), spawn()];
  const hand = spawn({ x: 3 }, b);
  copy(hand, c);
  copy(a, b);
  app.step();
  sameGlobal(hand, c);
  expect(app.world.get(c, GlobalTransform2D).tx).toBe(43);
});

test("a loop and a skewed result are errors that name the entity", () => {
  const loop = setup();
  const parent = loop.spawn();
  const child = loop.spawn({ x: 1 }, parent);
  loop.copy(child, parent);
  expect(() => loop.app.step()).toThrow(`entity ${child}`);

  const skew = setup();
  const source = skew.spawn({ rotation: 0.5 }, skew.spawn({ scaleX: 3 }));
  skew.copy(source, skew.spawn());
  expect(() => skew.app.step()).toThrow(`entity ${source}: CopyTransform`);
});

test("a dead target is ignored, and a replay from a snapshot gives the same hash", () => {
  const { app, world, spawn, copy } = setup();
  const target = spawn();
  copy(spawn({ x: 9, rotation: 0.3 }), target);
  app.step();
  const snapshot = world.snapshot();
  const play = () => {
    app.step();
    world.destroyImmediate(target);
    app.stepN(2);
    return world.stateHash();
  };
  const hash = play();
  world.restore(snapshot);
  expect(play()).toBe(hash);
});
