import { describe, expect, test } from "bun:test";

import { createApp } from "./index";
import { buildTestApp } from "./testing";

const FRAME = 1 / 60;

const setup = () => buildTestApp(createApp({ stepRate: 100, maxStepsPerFrame: 100 }));

describe("app.time", () => {
  test("a local pause excludes background time and resumes with the local frame limit", () => {
    const app = buildTestApp(createApp({ stepRate: 60, maxStepsPerFrame: 2 }));
    const pause = app.time.hold(0);
    expect(app.frame(10).steps).toBe(0);
    pause.release();
    expect(app.frame(1 / 60).steps).toBe(1);
    expect(app.frame(1).steps).toBe(2);
    expect(app.frame(0).steps).toBe(0);
  });
  test("a pause opened during a freeze outlasts it, and closing it restores full speed", () => {
    const app = setup();
    app.time.freeze({ seconds: 0.05 });
    const pause = app.time.hold(0);
    for (let i = 0; i < 30; i++) app.frame(FRAME);
    expect(app.stepIndex).toBe(0);
    expect(app.time.scale).toBe(0);
    expect(app.frame(FRAME)).toMatchObject({ dt: 0, realDt: FRAME });

    pause.release();
    expect(app.time.scale).toBe(1);
    expect(app.frame(FRAME).dt).toBe(FRAME);
  });

  test("a request that ends within a frame leaves the rest of the frame to the game", () => {
    const app = setup();
    app.time.freeze({ seconds: 0.02 });
    app.time.freeze({ seconds: 0.05 });
    expect(app.frame(0.1).dt).toBeCloseTo(0.05);

    app.time.slow({ scale: 0.5, seconds: 0.1, easeOut: 0.2 });
    app.time.slow({ scale: 0.8, seconds: 10 });
    // 0.1 s at 0.5, then up to 0.8 in 0.12 s, then the other one.
    expect(app.frame(0.3).dt).toBeCloseTo(0.1 * 0.5 + 0.12 * 0.65 + 0.08 * 0.8, 3);
    expect(app.time.scale).toBe(0.8);
  });

  test("freezes take at most 200 ms out of any second, wherever it starts", () => {
    const app = setup();
    const frames: number[] = [];
    for (let i = 0; i < 180; i++) {
      // A hail of hits that begins and stops in the middle of a second.
      if (i % 47 > 8) app.time.freeze({ seconds: 0.05 });
      frames.push(FRAME - app.frame(FRAME).dt);
    }
    const most = Math.max(
      ...frames.map((_, i) => frames.slice(i, i + 60).reduce((sum, f) => sum + f, 0)),
    );
    expect(most).toBeLessThanOrEqual(0.2 + 1e-6);
    expect(most).toBeGreaterThan(0.19);
  });

  test("releasing timed requests leaves overlapping requests running", () => {
    const app = setup();
    const freeze = app.time.freeze({ seconds: 0.08 });
    app.time.freeze({ seconds: 0.04 });
    const slow = app.time.slow({ scale: 0.25, seconds: 0.2 });
    app.time.slow({ scale: 0.75, seconds: 0.1 });

    freeze.release();
    slow.release();
    slow.release();
    expect(app.frame(0.06).dt).toBeCloseTo(0.015, 6);
    expect(app.time.scale).toBe(0.75);
    expect(app.frame(0.06).dt).toBeCloseTo(0.05, 6);
    expect(app.time.scale).toBe(1);
  });

  test("slow motion follows the recovery curve over real time", () => {
    const app = setup();
    app.time.slow({ scale: 0.5, seconds: 0.05, easeOut: 0.2, ease: (t) => t * t });
    const pause = app.time.hold(0);
    expect(app.frame(0.15).dt).toBe(0);
    pause.release();
    expect(app.time.scale).toBeCloseTo(0.625, 6);
    expect(app.frame(0.1).dt).toBeCloseTo(0.0791667, 5);
    expect(app.time.scale).toBe(1);
  });

  test("nothing holds back a simulation with its own stepper", () => {
    const app = setup();
    const seconds: number[] = [];
    app.setStepper((real) => {
      seconds.push(real);
      return { steps: 0, alpha: 0 };
    });
    app.time.hold(0);
    app.time.freeze({ seconds: 0.1 });
    expect(app.frame(FRAME).dt).toBe(FRAME);
    expect(app.time.scale).toBe(1);
    expect(seconds).toEqual([FRAME]);
  });
});
