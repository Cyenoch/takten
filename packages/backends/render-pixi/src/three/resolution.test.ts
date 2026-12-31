import { expect, test } from "bun:test";
import { ViewResolution, worldRatio } from "./resolution";

test("adaptive resolution changes on sustained display samples, ignoring excluded frames", () => {
  const c = new ViewResolution({
    mode: "adaptive",
    minScale: 0.5,
    maxScale: 1,
    maxDpr: 2,
    maxPixels: 4_200_000,
    targetMs: 10,
  });
  const run = (frames: number, ms?: number) => {
    for (let i = 0; i < frames; i++) {
      if (ms !== undefined) c.complete(ms);
      c.advance();
    }
    return c.scale;
  };
  expect(c.samples("playing", false, true)).toBeTrue();
  expect(c.samples("paused_idle", false, true)).toBeFalse();
  expect(c.samples("stepping_once", false, true)).toBeFalse();
  expect(c.samples("playing", true, true)).toBeFalse();
  expect(c.samples("playing", false, false)).toBeFalse();
  expect(run(1, 14)).toBe(1);
  expect(run(1, 10)).toBe(1);
  expect(run(7, 12)).toBe(1);
  expect(run(100)).toBe(1);
  expect(run(1, 12)).toBe(15 / 16);
  expect(run(30, 13)).toBe(15 / 16);
  expect(run(59, 7)).toBe(15 / 16);
  expect(run(1, 7)).toBe(1);
  const ratio = worldRatio(2706, 1522, 2, 8192, "high", c);
  expect(Math.floor(2706 * ratio) * Math.floor(1522 * ratio)).toBeLessThanOrEqual(4_200_000);
  expect(worldRatio(200, 100, 2, 8192, "low")).toBe(1);
  expect(worldRatio(200, 100, 2, 8192, "medium")).toBe(1.5);
});
