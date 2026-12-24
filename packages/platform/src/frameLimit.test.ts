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

test("limited clock binds rAF callback timestamp and shared cycleId without mixing clock.now()", () => {
  let nowMs = 1000;
  let nextHandle = 1;
  const pending = new Map<number, (time: number) => void>();
  const clock = createLimitedClock({
    now: () => nowMs,
    request(cb) {
      const id = nextHandle++;
      pending.set(id, cb);
      return id;
    },
    cancel: (id) => {
      pending.delete(id);
    },
  });
  const events: { kind: string; owner: string; timestampMs: number; cycleId?: number }[] = [];
  const off = clock.onFrameEvent!((ev) => {
    events.push({
      kind: ev.kind,
      owner: ev.owner,
      timestampMs: ev.timestampMs,
      cycleId: ev.cycleId,
    });
  });

  let seenFrameTs: number | undefined;
  let seenFrameCycle: number | undefined;
  const app = buildTestApp(
    createApp().use({
      name: "probe",
      build(b) {
        b.frame("probe", (a) => () => {
          seenFrameTs = a.frameTimestampMs;
          seenFrameCycle = a.frameCycleId;
        });
      },
    }),
  );

  const stop = startLoop(app, clock, "web.loop");
  clock.requestFrame(() => {}, "platform.orientation");

  // Simulate rAF timestamp (1016.5) differing from performance.now() (1021.25).
  nowMs = 1021.25;
  const due = [...pending.values()];
  pending.clear();
  for (const cb of due) cb(1016.5);

  const callbacks = events.filter((e) => e.kind === "callback");
  expect(callbacks).toHaveLength(2);
  expect(callbacks[0]!.timestampMs).toBe(1016.5);
  expect(callbacks[1]!.timestampMs).toBe(1016.5);
  expect(callbacks[0]!.cycleId).toBe(callbacks[1]!.cycleId);
  expect(seenFrameTs).toBe(1016.5);
  expect(seenFrameCycle).toBe(callbacks[0]!.cycleId);

  stop();
  off();
});
