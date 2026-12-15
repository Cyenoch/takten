import { expect, test } from "bun:test";

import {
  DEFAULT_SPRING_PRECISION,
  isSpringAtRest,
  springStep,
  validateSpringOptions,
  validateSpringPrecision,
  type SpringState,
} from "./spring";

const swings = { frequency: 3, damping: 0.3 };

function run(
  state: SpringState,
  goal: number,
  options: typeof swings,
  seconds: number,
  hz: number,
) {
  for (let i = 0; i < Math.round(seconds * hz); i++) springStep(state, goal, options, 1 / hz);
  return state;
}

test("a spring ends at the same place and speed at any step rate", () => {
  for (const damping of [0, 0.3, 1, 2.5]) {
    const options = { frequency: 3, damping };
    const slow = run({ value: 10, velocity: -40 }, 2, options, 0.5, 10);
    const fast = run({ value: 10, velocity: -40 }, 2, options, 0.5, 120);
    expect(slow.value).toBeCloseTo(fast.value, 8);
    expect(slow.velocity).toBeCloseTo(fast.velocity, 7);
  }
});

test("it obeys its equation of motion, whatever the damping", () => {
  const h = 1e-4;
  for (const damping of [0, 0.3, 1, 2.5]) {
    const options = { frequency: 2, damping };
    const w = 2 * Math.PI * options.frequency;
    const now = run({ value: 5, velocity: 30 }, 1, options, 0.1, 60);
    const next = { ...now };
    const last = { ...now };
    springStep(next, 1, options, h);
    springStep(last, 1, options, -h);
    expect((next.value - last.value) / (2 * h)).toBeCloseTo(now.velocity, 2);
    const pull = -w * w * (now.value - 1) - 2 * damping * w * now.velocity;
    expect(Math.abs((next.velocity - last.velocity) / (2 * h) - pull)).toBeLessThan(0.01);
  }
});

test("a stiff spring and a long step do not blow up", () => {
  const state = { value: 100, velocity: 5000 };
  springStep(state, 0, { frequency: 60, damping: 0.5 }, 0.25);
  expect(Math.abs(state.value)).toBeLessThan(1);
});

test("spring validation and settlement threshold checks reject invalid parameters", () => {
  expect(() => validateSpringOptions({ frequency: 0, damping: 1 })).toThrow(/frequency/);
  expect(() => validateSpringOptions({ frequency: 3, damping: -0.1 })).toThrow(/damping/);
  expect(() => validateSpringPrecision(0)).toThrow(/precision/);
  expect(isSpringAtRest(100, 100, 0, DEFAULT_SPRING_PRECISION)).toBe(true);
  expect(isSpringAtRest(100, 100, 1, DEFAULT_SPRING_PRECISION)).toBe(false);
});

test("large step settles smoothly to goal without detExp RangeError", () => {
  for (const damping of [0.25, 1, 2.5]) {
    const state = { value: 0, velocity: 250 };
    springStep(state, 100, { frequency: 2, damping }, 100);
    expect(state.value).toBeCloseTo(100, 10);

    const exact = { value: 0, velocity: 250 };
    springStep(exact, 100, { frequency: 2, damping }, 500);
    expect(exact.value).toBe(100);
    expect(exact.velocity).toBe(0);
  }
});
