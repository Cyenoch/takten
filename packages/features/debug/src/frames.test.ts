import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { Primitive2D, shapesPlugin } from "@takten/shapes";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import { Debug, debugPlugin, FRAME_HISTORY } from "./index";

function makeApp(options: {
  readonly withDebug: boolean;
  readonly spikeEvery?: number;
  readonly spikeMs?: number;
  readonly baseMs?: number;
}) {
  const platform = headlessForTests({ viewport: { width: 400, height: 300 } });
  const mover: Plugin = {
    name: "mover",
    requires: ["transform"],
    build(b) {
      b.system("update", "mover", (app) => {
        const q = app.world.query(Primitive2D);
        return (world) => {
          if (options.baseMs) platform.clock.advance(options.baseMs);
          for (let i = 0, n = q.count(); i < n; i++) {
            world.setField(q.seek(i), Transform2D, "x", world.rng.nextFloat() * 10);
          }
        };
      });
      if (options.spikeEvery) {
        b.system("update", "spiky", (app) => () => {
          if ((app.stepIndex + 1) % options.spikeEvery! === 0) {
            platform.clock.advance(options.spikeMs ?? 20);
          }
        });
      }
    },
  };
  const builder = createApp({ seed: 11, rollback: true })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(shapesPlugin())
    .use(headlessRender({ size: { width: 400, height: 300, pixelRatio: 1 } }))
    .use(mover);
  if (options.withDebug) builder.use(debugPlugin({ platform }));
  const app = buildTestApp(builder);
  const e = app.world.spawn();
  addTransform(app.world, e, { x: 0, y: 0 });
  app.world.add(e, Primitive2D, { width: 20, height: 20 });
  app.world.flush();
  return { app, platform };
}

test("600 steps with and without debug recording produce identical state hashes", () => {
  const plain = makeApp({ withDebug: false });
  const recorded = makeApp({ withDebug: true });
  for (let i = 0; i < FRAME_HISTORY; i++) {
    plain.platform.clock.advance(1000 / 60);
    recorded.platform.clock.advance(1000 / 60);
    plain.app.frame(1 / 60 + 1e-9);
    recorded.app.frame(1 / 60 + 1e-9);
    expect(recorded.app.stepIndex).toBe(plain.app.stepIndex);
    expect(recorded.app.world.stateHash()).toBe(plain.app.world.stateHash());
  }
  expect(recorded.app.stepIndex).toBe(FRAME_HISTORY);
  expect(recorded.app.get(Debug).timings.frames.length).toBe(FRAME_HISTORY);
});

test("keeps the last 600 frames and ranks a periodic 20 ms system first on its spike frame", () => {
  const { app, platform } = makeApp({
    withDebug: true,
    spikeEvery: 100,
    spikeMs: 20,
    baseMs: 0.5,
  });
  const total = FRAME_HISTORY + 50;
  for (let i = 0; i < total; i++) {
    platform.clock.advance(1000 / 60);
    app.frame(1 / 60 + 1e-9);
  }
  const { frames } = app.get(Debug).timings;
  expect(frames.length).toBe(FRAME_HISTORY);
  expect(frames.total).toBe(total);
  expect(frames.stepAt(0)).toBe(51);
  expect(frames.stepAt(frames.length - 1)).toBe(total);

  const spikeIndex = frames.indexOfStep(200);
  expect(spikeIndex).toBeGreaterThanOrEqual(0);
  const spike = frames.frameAt(spikeIndex);
  expect(spike.step).toBe(200);
  expect(spike.steps).toBe(1);
  expect(spike.cpuMs).toBeCloseTo(20.5, 2);

  const rows = frames.timingsAt(spikeIndex);
  expect(rows[0]?.name).toBe("spiky");
  expect(rows[0]?.ms).toBeCloseTo(20, 2);
  // 6 spikes of 20 ms across 600 frames -> 0.2 ms usual cost.
  expect(rows[0]?.usualMs).toBeCloseTo(0.2, 2);
  expect(rows[1]?.name).toBe("mover");
  expect(rows[1]?.ms).toBeCloseTo(0.5, 2);
  expect(rows[1]?.usualMs).toBeCloseTo(0.5, 2);
});

test("a frame with multiple steps sums system times and records the last step", () => {
  const { app, platform } = makeApp({ withDebug: true, baseMs: 1.25 });
  platform.clock.advance(50);
  // 3 steps at 60 Hz (50 ms / 16.67 ms = 3).
  app.frame(3 / 60 + 1e-6);
  const { frames } = app.get(Debug).timings;
  expect(frames.length).toBe(1);
  const record = frames.frameAt(0);
  expect(record.step).toBe(3);
  expect(record.steps).toBe(3);
  expect(record.cpuMs).toBeCloseTo(3.75, 2);
  const mover = frames.timingsAt(0).find((t) => t.name === "mover");
  expect(mover?.ms).toBeCloseTo(3.75, 2);
  platform.clock.advance(50);
  app.frame(3 / 60 + 1e-6);
  expect(frames.frameAt(1).step).toBe(6);
  expect([1, 2, 3, 4, 5, 6].map((step) => frames.indexOfStep(step))).toEqual([0, 0, 0, 1, 1, 1]);
});

test("recomputed steps while paused/seeking do not count and resuming has no interval spike", () => {
  const { app, platform } = makeApp({ withDebug: true, baseMs: 1 });
  const start = app.world.snapshot();
  for (let i = 0; i < 10; i++) {
    platform.clock.advance(16);
    app.frame(1 / 60 + 1e-9);
  }
  const { timings } = app.get(Debug);
  expect(timings.frames.length).toBe(10);

  // Pause and replay steps 0..5, plus draw paused frames for 5 seconds.
  timings.recording = false;
  app.world.restore(start);
  for (let i = 0; i < 5; i++) app.step();
  for (let i = 0; i < 5; i++) {
    platform.clock.advance(1000);
    app.frame(0);
  }
  expect(timings.frames.length).toBe(10);

  // Rewind marks frames after step 5 stale; resuming records new frames with a normal interval.
  timings.frames.markRewound(5);
  expect(timings.frames.isStaleAt(4)).toBe(false);
  expect(timings.frames.isStaleAt(5)).toBe(true);
  timings.recording = true;
  platform.clock.advance(16);
  app.frame(1 / 60 + 1e-9);
  expect(timings.frames.length).toBe(11);
  const resumed = timings.frames.frameAt(10);
  expect(resumed.step).toBe(6);
  expect(resumed.stale).toBe(false);
  expect(resumed.intervalMs).toBeLessThan(20);
  expect(resumed.cpuMs).toBeCloseTo(1, 2);
});

test("adding debugPlugin twice throws an error", () => {
  const platform = headlessForTests({ viewport: { width: 400, height: 300 } });
  const builder = createApp()
    .use(transformPlugin)
    .use(headlessRender({ size: { width: 400, height: 300, pixelRatio: 1 } }))
    .use(debugPlugin({ platform }));
  expect(builder.has("debug")).toBe(true);
  expect(() => builder.use(debugPlugin({ platform }))).toThrow(/debug/);
});
