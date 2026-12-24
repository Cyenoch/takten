import { expect, test } from "bun:test";
import { Physics2DSettings, box, circle } from "@takten/physics2d";
import {
  motorTests,
  driveTests,
  Scene,
  runPhysics2dContractTests,
} from "@takten/physics2d/testing";

import { backendOf } from "./backend";
import { newInstance } from "./testing/instances";

const rapier = newInstance();
motorTests(() => backendOf(rapier));
driveTests(() => backendOf(rapier));
runPhysics2dContractTests(() => backendOf(rapier), {
  // Its numbers have 32 bits.
  areaDigits: 4,
});

test("rapier validates finite/f32 Physics2DSettings and recovers cleanly", () => {
  const s = new Scene(backendOf(rapier));
  s.fixed({ x: 0, y: 20 }, box(50, 10));
  const e = s.body({ x: 0, y: 0 }, box(8, 8));
  s.app.stepN(5);
  const settings = s.app.world.resource(Physics2DSettings);

  const cases: readonly (readonly [string, (v: number) => void, number, readonly number[]])[] = [
    [
      "unitsPerMeter",
      (v) => void (settings.unitsPerMeter = v),
      100,
      [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e39],
    ],
    [
      "gravityX",
      (v) => void (settings.gravityX = v),
      0,
      [Number.NaN, Number.POSITIVE_INFINITY, 1e39, -1e39],
    ],
    [
      "gravityY",
      (v) => void (settings.gravityY = v),
      980,
      [Number.NaN, Number.NEGATIVE_INFINITY, 1e39, -1e39],
    ],
  ];

  for (const [name, set, good, badValues] of cases) {
    for (const bad of badValues) {
      const checkpoint = s.app.world.snapshot();
      set(bad);
      expect(() => s.app.step()).toThrow(name);
      s.app.world.restore(checkpoint);
      set(good);
      s.app.step();
    }
  }
  expect(Number.isFinite(s.at(e).y)).toBe(true);
});

test("rapier rejects unitsPerMeter change while live bodies exist and allows it when the last body is removed", () => {
  const s = new Scene(backendOf(rapier));
  const pair = [s.fixed({ x: 0, y: 20 }, box(50, 10)), s.body({ x: 0, y: 0 }, box(10, 10))];
  s.app.stepN(5);
  expect(s.count("begin")).toBe(1);
  const settings = s.app.world.resource(Physics2DSettings);
  const checkpoint = s.app.world.snapshot();
  settings.unitsPerMeter = 50;
  expect(() => s.app.step()).toThrow("unitsPerMeter");
  s.app.world.restore(checkpoint);
  settings.unitsPerMeter = 50;
  for (const entity of pair) s.app.world.destroyImmediate(entity);
  s.app.step();
  expect(s.count("end")).toBe(1);
  const ball = s.body({ x: 0, y: 0 }, circle(5));
  s.app.stepN(60);
  expect(s.at(ball).y).toBeGreaterThan(400);
});
