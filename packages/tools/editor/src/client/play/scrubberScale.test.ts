import { expect, test } from "bun:test";

import { formatStepTime, scrubberTicks, stepAtPointer } from "./scrubberScale";

test("steps read as minutes, seconds and hundredths of the game's time", () => {
  expect([0, 1, 59, 60, 3725, 3600 * 12 + 30].map((step) => formatStepTime(step, 60))).toEqual([
    "0:00.00",
    "0:00.02",
    "0:00.98",
    "0:01.00",
    "1:02.08",
    "12:00.50",
  ]);
});

test("ticks are at round times with room between them, however long the game was played", () => {
  // 10 s on 600 px: a tick every fifth of a second, a long one every second.
  expect(scrubberTicks(0, 600, 600, 60)).toMatchObject({ every: 12, longEvery: 5 });
  // 30 min on 600 px: every 50 s, a long one every 100 s.
  const long = scrubberTicks(0, 108_000, 600, 60);
  expect([long.every, long.longEvery, long.steps.length]).toEqual([3000, 2, 37]);
  // A few steps: one tick for each.
  expect(scrubberTicks(0, 5, 600, 60).steps).toEqual([0, 1, 2, 3, 4, 5]);
  expect(scrubberTicks(0, 0, 600, 60).steps).toEqual([]);
  // After the beginning was dropped the ticks stay at round times.
  const later = scrubberTicks(70, 190, 240, 60);
  expect([later.every, later.steps[0], later.steps.at(-1)]).toEqual([6, 72, 186]);
});

test("the pointer is on the step that the thumb would be dragged to", () => {
  const track = { left: 100, width: 212 };
  expect([0, 106, 206, 306, 900].map((x) => stepAtPointer(x, track, 0, 400, 6))).toEqual([
    0, 0, 200, 400, 400,
  ]);
});

test("input hover includes the right edge of the completed step", () => {
  const track = { left: 100, width: 1012 };
  expect([175, 176, 177].map((x) => stepAtPointer(x, track, 0, 100, 6, "input"))).toEqual([
    7, 7, 8,
  ]);
});
