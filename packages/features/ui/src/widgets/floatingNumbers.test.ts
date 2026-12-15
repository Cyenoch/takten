import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { defineEvent } from "@takten/ecs";

import { FloatingNumberLayer, FloatingNumbers, UiApi, uiPlugin, type UiNode } from "../index";

const STEP = 1 / 60;
const Hit = defineEvent("UiTestHit", () => ({ target: 0, damage: 0 }));

/** In step 2, `hits` enemies are hit. */
const fight = (hits: number): Plugin => ({
  name: "fight",
  build(b) {
    b.event(Hit).system("update", "fight", (app) => (world) => {
      if (app.stepIndex !== 2) return;
      for (let target = 0; target < hits; target++) {
        world.events.emit(Hit, (hit) => {
          hit.target = target;
          hit.damage = 5;
        });
      }
    });
  },
});

function setup(numbers: FloatingNumbers, hits = 0) {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform }))
      .use(fight(hits)),
  );
  const ui = app.get(UiApi);
  let layer!: UiNode;
  ui.mount(() => (layer = FloatingNumberLayer(numbers)), { safeArea: false });
  app.onceEvent(
    Hit,
    (hit) => hit.target,
    ({ target, damage }) => numbers.add({ value: damage, x: target * 100, y: 0, target }),
  );
  app.frame(0);
  const texts = () => (layer.labels?.items ?? []).filter((i) => i.visible).map((i) => i.text);
  return { app, ui, layer, texts };
}

test("200 hits in one frame do not lay anything out, and the strongest stay", () => {
  const numbers = new FloatingNumbers({ max: 20 });
  const { app, ui, layer, texts } = setup(numbers);
  for (let i = 1; i <= 200; i++) numbers.add({ value: i, x: i, y: 0 });
  app.frame(STEP);
  expect(ui.lastPlacements).toBe(0);
  expect(layer.children).toHaveLength(0);
  expect(
    texts()
      .map(Number)
      .sort((a, b) => a - b),
  ).toEqual(Array.from({ length: 20 }, (_, i) => 181 + i));
  for (let i = 0; i < 60; i++) app.frame(STEP);
  expect(numbers.size).toBe(0);
});

test("a step that runs again after a rollback does not show its numbers twice", () => {
  const { app, texts } = setup(new FloatingNumbers(), 3);
  const past = app.world.snapshot();
  app.stepN(4);
  app.frame(0);
  expect(texts()).toEqual(["5", "5", "5"]);
  app.world.restore(past);
  app.stepN(4);
  app.frame(0);
  expect(texts()).toEqual(["5", "5", "5"]);
});

test("small hits on one target become one number, which pops again", () => {
  const numbers = new FloatingNumbers();
  const { app, layer, texts } = setup(numbers);
  const scale = () => layer.labels?.items[0]?.scale;
  const hit = (target: number) => numbers.add({ value: 3, x: 0, y: 0, target });
  hit(1);
  app.frame(STEP);
  expect(scale()).toBeCloseTo(1.3);
  for (let i = 0; i < 4; i++) app.frame(STEP);
  expect(scale()).toBeLessThan(1.1);
  hit(1);
  hit(2);
  app.frame(STEP);
  expect(scale()).toBeCloseTo(1.3);
  expect(texts()).toEqual(["6", "3"]);
  // Too late to belong to it.
  for (let i = 0; i < 12; i++) app.frame(STEP);
  hit(1);
  app.frame(STEP);
  expect(texts()).toEqual(["6", "3", "3"]);
});

test("numbers do not come back when their layer is mounted again", () => {
  const numbers = new FloatingNumbers();
  const { app, ui } = setup(new FloatingNumbers());
  const unmount = ui.mount(() => FloatingNumberLayer(numbers), { safeArea: false });
  app.frame(STEP);
  numbers.add({ value: 1, x: 0, y: 0 });
  app.frame(STEP);
  unmount();
  app.frame(STEP);
  expect(() => numbers.add({ value: 2, x: 0, y: 0 })).toThrow("FloatingNumberLayer");
  ui.mount(() => FloatingNumberLayer(numbers), { safeArea: false });
  app.frame(STEP);
  expect(numbers.size).toBe(0);
});
