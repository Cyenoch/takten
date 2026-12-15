import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { addTransform, ChildOf, transformPlugin } from "@takten/transform";

import { createFlashOf, flash, Flash2D, spritePlugin } from "./index";

/** A body with a hat; `hits` are the steps that flash the body. */
function setup(hits: readonly number[] = []) {
  let step = 0;
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 16 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .system("update", "test.hit", (a) => () => {
        step++;
        if (hits.includes(step)) flash(a.world, body);
      }),
  );
  const { world } = app;
  const body = world.spawn();
  addTransform(world, body);
  const hat = world.spawn();
  addTransform(world, hat);
  world.relate(hat, ChildOf, body);
  const flashOf = createFlashOf(world);
  return { app, world, body, hat, flashOf, rewind: (to: number) => (step = to) };
}

test("a hit is fully white from its own step on for three steps, then gone at once", () => {
  const { app, body, flashOf } = setup([2]);
  const shown = Array.from({ length: 7 }, () => {
    app.step();
    return flashOf(body);
  });
  expect(shown).toEqual([0, 0xffffffff, 0xffffffff, 0xffffffff, 0, 0, 0]);
});

test("a second hit starts the time again", () => {
  const { app, world, body } = setup([1, 3]);
  app.stepN(5);
  expect(world.has(body, Flash2D)).toBe(true);
  app.step();
  expect(world.has(body, Flash2D)).toBe(false);
});

test("parts below flash with the entity, unless they have a flash of their own", () => {
  const { world, body, hat, flashOf } = setup();
  flash(world, body, { color: 0xff0000, amount: 0.5 });
  expect(flashOf(hat)).toBe(0xff000080);
  world.add(hat, Flash2D, { color: 0x00ff00, amount: 0 });
  expect(flashOf(hat)).toBe(0);
  expect(flashOf(body)).toBe(0xff000080);
});

test("without a time it stays until something else changes it", () => {
  const { app, world, body, flashOf } = setup();
  world.add(body, Flash2D, { color: 0x102030 });
  app.stepN(100);
  expect(flashOf(body)).toBe(0x102030ff);
});

test("simulating the hit again after a rollback gives the same flash and state", () => {
  const { app, world, body, flashOf, rewind } = setup([3]);
  app.stepN(2);
  const before = world.snapshot();
  const run = () => {
    app.stepN(2);
    const shown = flashOf(body);
    app.stepN(4);
    return [shown, flashOf(body), world.stateHash()];
  };
  const first = run();
  world.restore(before);
  rewind(2);
  expect(run()).toEqual(first);
  expect(first[0]).toBe(0xffffffff);
});
