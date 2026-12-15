import { expect, test } from "bun:test";
import { DataReader } from "@takten/assets";

import {
  createMotionPool,
  curveStops,
  easings,
  readCurve,
  readGradient,
  sampleCurve,
  sampleGradient,
} from "./index";

const read = (value: unknown) => new DataReader(value, "test");

test("a curve holds its ends, hits its keys and eases in between", () => {
  const curve = readCurve(
    read([
      { t: 0.2, v: 1, ease: "quadIn" },
      { t: 0.6, v: 5 },
      { t: 1, v: 3 },
    ]),
  );
  expect([0, 0.2, 0.6, 1].map((t) => sampleCurve(curve, t))).toEqual([1, 1, 5, 3]);
  expect(sampleCurve(curve, 0.4)).toBeCloseTo(1 + 4 * easings.quadIn(0.5));
  expect(sampleCurve(curve, 0.8)).toBeCloseTo(4);
  expect(curveStops(curve).length).toBeGreaterThan(10);
});

test("a gradient mixes colour and alpha", () => {
  const g = readGradient(
    read([
      { t: 0, color: "#000000" },
      { t: 1, color: "#ff800000" },
    ]),
  );
  expect(sampleGradient(g, 0)).toBe(0x000000ff);
  expect(sampleGradient(g, 1)).toBe(0xff800000);
  expect(sampleGradient(g, 0.5)).toBe(0x80400080);
});

test("errors name the entry", () => {
  expect(() => readCurve(read([{ t: 0, v: 1, ease: "wobble" }]))).toThrow("test [0].ease");
  expect(() =>
    readCurve(
      read([
        { t: 1, v: 1 },
        { t: 0, v: 1 },
      ]),
    ),
  ).toThrow("ascending");
  expect(() => readGradient(read([{ t: 0, color: "red" }]))).toThrow("test [0].color");
});

test("MotionPool evaluates Curve assets consistently with sampleCurve", () => {
  const curve = readCurve(
    read([
      { t: 0, v: 0, ease: "quadOut" },
      { t: 0.5, v: 1 },
      { t: 1, v: 0.25 },
    ]),
  );
  const pool = createMotionPool();
  let value = 0;
  pool.to(10, 50, (v) => (value = v), { duration: 1, ease: curve });
  pool.step(0.25);
  expect(value).toBeCloseTo(10 + 40 * sampleCurve(curve, 0.25), 6);
  pool.step(0.75);
  expect(value).toBeCloseTo(10 + 40 * 0.25, 6);
});
