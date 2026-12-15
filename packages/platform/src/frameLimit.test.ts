import { expect, test } from "bun:test";
import { createApp, startLoop } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import { createLimitedClock } from "./frameLimit";

/** A display with `hz` frames per second that shows `seconds` of a running game. */
function play(hz: number, fps: number | undefined, seconds: number) {
  let time = 1000;
  let nextHandle = 1;
  let requests = new Map<number, (time: number) => void>();
  const clock = createLimitedClock({
    now: () => time,
    request(callback) {
      requests.set(nextHandle, callback);
      return nextHandle++;
    },
    cancel: (handle) => void requests.delete(handle),
  });
  if (fps) clock.setFrameRate(fps);
  let frames = 0;
  const app = buildTestApp(
    createApp().use({
      name: "count",
      build: (b) => void b.frame("count", () => () => void frames++),
    }),
  );
  const stop = startLoop(app, clock);
  for (let i = 1; i <= hz * seconds; i++) {
    time = 1000 + (i * 1000) / hz;
    const due = requests;
    requests = new Map();
    for (const callback of due.values()) callback(time);
  }
  stop();
  return { frames, steps: app.stepIndex, waiting: requests.size };
}

test("a still menu at 30 frames makes the steps of one at 60", () => {
  const full = play(60, undefined, 10);
  const half = play(60, 30, 10);
  expect(Math.abs(half.steps - full.steps)).toBeLessThanOrEqual(1);
  expect(full.frames).toBeGreaterThan(590);
  expect(half.frames / 10).toBeCloseTo(30, 0);
});

test.each([
  [144, 60],
  [120, 60],
  [90, 60],
  [60, 45],
])("a %i Hz display shows %i frames per second on average", (hz, fps) => {
  expect(play(hz, fps, 10).frames / 10).toBeCloseTo(fps, 0);
});

test("stopping the loop leaves no request, also one the limit holds back", () => {
  expect(play(60, 10, 1).waiting).toBe(0);
});
