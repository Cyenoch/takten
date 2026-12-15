import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { mat2d } from "@takten/math";
import {
  addTransform,
  ChildOf,
  GlobalTransform2D,
  Transform2D,
  transformPlugin,
} from "@takten/transform";

import { spritePlugin, squash, Squash2D, SquashedPictures } from "./index";

/** A body at (100, 50), twice its size and turned by a quarter, with a hat at (0, -10) on it. */
function setup(hits: readonly number[] = [], bodies = 1) {
  let step = -1;
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 1024 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .system("update", "test.hit", (a) => () => {
        step++;
        if (hits.includes(step)) for (const e of all) squash(a.world, e, 6);
      }),
  );
  const { world } = app;
  const all = Array.from({ length: bodies }, () => {
    const e = world.spawn();
    addTransform(world, e, { x: 100, y: 50, rotation: Math.PI / 2, scaleX: 2, scaleY: 2 });
    return e;
  });
  const [body] = all as [(typeof all)[0]];
  const hat = world.spawn();
  addTransform(world, hat, { y: -10 });
  world.relate(hat, ChildOf, body);
  app.step();
  return { app, world, all, body, hat, rewind: (to: number) => (step = to) };
}

test("a hit shows in its own step, gets flat, swings to the other side and comes to rest", () => {
  const { app, world, body } = setup([1]);
  const values: number[] = [];
  while (values.length < 300) {
    app.step();
    if (!world.has(body, Squash2D)) break;
    values.push(world.getField(body, Squash2D, "value"));
  }
  expect(values[0]).toBeGreaterThan(0.05);
  expect(Math.max(...values)).toBeCloseTo(0.09, 2);
  expect(Math.min(...values)).toBeLessThan(-0.02);
  expect(values.length).toBeLessThan(60);
});

test("a second hit goes on from where the first one is", () => {
  const once = setup([1]);
  const twice = setup([1, 2]);
  for (const { app } of [once, twice]) app.stepN(2);
  const value = ({ world, body }: typeof once) => world.getField(body, Squash2D, "value");
  expect(value(twice)).toBeGreaterThan(value(once) * 1.3);
});

test("without a spring the value stays what something else made it", () => {
  const { app, world, body } = setup();
  world.add(body, Squash2D, { value: 0.25, frequency: 0 });
  app.stepN(100);
  expect(world.getField(body, Squash2D, "value")).toBe(0.25);
});

test("the picture is lower and as much wider in its own axes, and takes what is below along", () => {
  const { world, body, hat } = setup();
  world.add(body, Squash2D, { value: 0.2 });
  const pictures = new SquashedPictures(world);
  pictures.begin(1);
  const shown = (e: typeof body, x: number, y: number) =>
    mat2d.transformPoint({ x: 0, y: 0 }, pictures.of(e, world.get(e, GlobalTransform2D)), x, y);
  // Turned by a quarter: the body's x is the world's y, and its y the world's -x.
  expect(shown(body, 0, 0)).toEqual({ x: 100, y: 50 });
  const corner = shown(body, 10, 10);
  expect(corner.x).toBeCloseTo(100 - 20 * 0.8, 4);
  expect(corner.y).toBeCloseTo(50 + 20 / 0.8, 4);
  expect(shown(hat, 0, 0).x).toBeCloseTo(100 + 20 * 0.8, 4);
  world.setField(body, Squash2D, "value", 5);
  pictures.begin(1);
  expect(shown(hat, 0, 0).x).toBeCloseTo(100 + 20 * 0.6, 4);
});

test("300 hits in one step leave every transform as it is without them", () => {
  const [calm, hit] = [setup([], 300), setup([3], 300)];
  for (const { app } of [calm, hit]) app.stepN(6);
  expect(hit.all.every((e) => hit.world.has(e, Squash2D))).toBe(true);
  hit.all.forEach((e, i) => {
    const same = calm.all[i] as typeof e;
    expect(hit.world.get(e, Transform2D)).toEqual(calm.world.get(same, Transform2D));
    expect(hit.world.get(e, GlobalTransform2D)).toEqual(calm.world.get(same, GlobalTransform2D));
  });
});

test("simulating the hit again after a rollback gives the same state", () => {
  const { app, world, rewind } = setup([3]);
  app.stepN(2);
  const before = world.snapshot();
  const run = () =>
    Array.from({ length: 60 }, () => {
      app.step();
      return world.stateHash();
    });
  const first = run();
  world.restore(before);
  rewind(2);
  expect(run()).toEqual(first);
});
