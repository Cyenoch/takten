import { expect, test } from "bun:test";
import { gerstnerWaves, sampleGerstner } from "./index";

const swell = { dirX: 2, dirZ: 0, amplitude: 0.5, wavelength: 4, steepness: 0.4, speed: 1 };

test("a crest advances by one metre per second and the slope follows the full orbit", () => {
  const waves = gerstnerWaves([swell]);
  const crest = sampleGerstner(waves, 2, 3, 1);
  expect(crest.y).toBeCloseTo(0.5, 6);
  expect(crest.x).toBeCloseTo(2, 6);
  expect(crest.z).toBe(3);
  expect(crest.normalY).toBeCloseTo(1, 6);
  const crossing = sampleGerstner(waves, 0, 0, 0);
  expect(crossing.x).toBeCloseTo(0.8 / Math.PI, 6);
  expect(crossing.normalX / crossing.normalY).toBeCloseTo(-Math.PI / 4, 6);
  expect(crossing.normalZ).toBe(0);
  expect(sampleGerstner([], 2, 4, 0)).toEqual({
    x: 2,
    y: 0,
    z: 4,
    normalX: 0,
    normalY: 1,
    normalZ: 0,
  });
});

test("aligned swells with excessive steepness retain an upright normal and never fold", () => {
  const waves = gerstnerWaves(Array(4).fill({ ...swell, steepness: 1 }));
  const left = sampleGerstner(waves, 0.999, 0, 0);
  const right = sampleGerstner(waves, 1.001, 0, 0);
  expect(right.x - left.x).toBeCloseTo(0.0002, 7);
  expect(left.normalY).toBeGreaterThan(0.99);
  expect(() => gerstnerWaves([{ ...swell, dirX: 0 }])).toThrow(/direction/);
  expect(() => gerstnerWaves([{ ...swell, wavelength: 0 }])).toThrow(/wavelength/);
  expect(() => gerstnerWaves(Array(5).fill(swell))).toThrow(/4/);
});

test("the analytic normal is perpendicular to both displaced tangents of a choppy sea", () => {
  const waves = gerstnerWaves([swell, { ...swell, dirX: -1, dirZ: 2, wavelength: 2 }]);
  const at = (x: number, z: number) => sampleGerstner(waves, x, z, 320.2);
  const p = at(1, 3);
  const slope = (a: typeof p, b: typeof p) =>
    ((a.x - b.x) * p.normalX + (a.y - b.y) * p.normalY + (a.z - b.z) * p.normalZ) / 0.0002;
  expect(slope(at(1.0001, 3), at(0.9999, 3))).toBeCloseTo(0, 6);
  expect(slope(at(1, 3.0001), at(1, 2.9999))).toBeCloseTo(0, 6);
  expect(at(1, 3)).toEqual(p);
});
