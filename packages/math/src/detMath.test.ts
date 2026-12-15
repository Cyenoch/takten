import { describe, expect, test } from "bun:test";

import { DET_TRIG_MAX, detAtan2, detCos, detExp, detHypot, detLog, detSin } from "./detMath";
import { createRng } from "./rng";

const words = new DataView(new ArrayBuffer(8));

function hexBits(x: number): string {
  words.setFloat64(0, x);
  return words.getBigUint64(0).toString(16).padStart(16, "0");
}

/** Numeric ordinal of a binary64 value: adjacent doubles differ by 1, +0 and -0 share the same ordinal (0). */
function ordinal(x: number): bigint {
  words.setFloat64(0, x);
  const i = words.getBigInt64(0);
  return i >= 0n ? i : -(i & 0x7fffffffffffffffn);
}

function fromOrdinal(o: bigint): number {
  words.setBigInt64(0, o >= 0n ? o : -o | -0x8000000000000000n);
  return words.getFloat64(0);
}

function ulpDistance(a: number, b: number): number {
  const d = ordinal(a) - ordinal(b);
  return Number(d < 0n ? -d : d);
}

/** Bit-exact FNV-1a digest of outputs: any 1-bit difference changes the digest. */
function digest(values: readonly number[]): string {
  let h = 0x811c9dc5;
  for (const v of values) {
    words.setFloat64(0, v);
    for (let i = 0; i < 8; i++) h = Math.imul(h ^ words.getUint8(i), 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Input ranges actually used by the game (from simulation and map-gen call sites):
 * - Angles: atan2 + spread, ring distribution, slot angles in [-pi, 3*pi], plus 3 adjacent doubles around k*pi/2;
 * - Oscillation phase 2*pi*(hz*t + id*0.618): spawn tables, summons, splitting mob ids up to 0x7fffffff,
 *   plus k*pi/2 neighborhoods with quotient > 2^31;
 * - Pixel vectors: coordinate deltas in [-2000, 2000], including near-zero on one axis;
 * - Decay exponents: -damping * dt and [-20, 20];
 * - Map weights and weight sums: [0.01, 10000], including adjacent doubles around 1.
 */
function gameInputs() {
  const rng = createRng(0x5eed);
  const between = (a: number, b: number) => a + (b - a) * rng();
  const N = 20000;
  const angles: number[] = [];
  for (let i = 0; i < N; i++) angles.push(between(-Math.PI, 3 * Math.PI));
  for (let k = -4; k <= 12; k++) {
    const o = ordinal(k * (Math.PI / 2));
    for (let d = -3n; d <= 3n; d++) angles.push(fromOrdinal(o + d));
  }
  const phases: number[] = [];
  for (let i = 0; i < N; i++) {
    const t = between(0, 600);
    const band = rng();
    const id =
      band < 1 / 3
        ? 1 + Math.floor(rng() * 2000)
        : band < 2 / 3
          ? 1_000_000 + Math.floor(rng() * 10_000)
          : 1_000_000_000 + Math.floor(rng() * 1_147_483_647);
    phases.push(2 * Math.PI * (1.3 * t + id * 0.618));
  }
  // Around k*pi/2 where quotient exceeds int32: worst reduction cancellation and where quadrant cannot truncate to int32.
  for (const k of [2_147_483_649, 4_294_967_297, 6_442_450_945]) {
    for (const sign of [1, -1]) {
      const o = ordinal(sign * k * (Math.PI / 2));
      for (let d = -3n; d <= 3n; d++) phases.push(fromOrdinal(o + d));
    }
  }
  const vectors: [number, number][] = [];
  for (let i = 0; i < N; i++) vectors.push([between(-2000, 2000), between(-2000, 2000)]);
  for (let i = 0; i < N / 10; i++) vectors.push([between(-1e-6, 1e-6), between(-2000, 2000)]);
  for (let i = 0; i < N / 10; i++) vectors.push([between(-2000, 2000), between(-1e-6, 1e-6)]);
  const exponents: number[] = [];
  for (let d = 0; d <= 600; d++) exponents.push(-d / 10 / 60);
  for (let i = 0; i < N; i++) exponents.push(between(-20, 20));
  const positives: number[] = [];
  for (let i = 0; i < N; i++) positives.push(between(0.01, 20));
  for (let i = 0; i < N; i++) positives.push(between(20, 10000));
  for (let d = -500n; d <= 500n; d++) positives.push(fromOrdinal(ordinal(1) + d));
  return { angles, phases, vectors, exponents, positives };
}

const inputs = gameInputs();

function maxUlp<T>(xs: readonly T[], det: (x: T) => number, ref: (x: T) => number): number {
  let max = 0;
  for (const x of xs) max = Math.max(max, ulpDistance(det(x), ref(x)));
  return max;
}

describe("detMath vs Math.* difference (game input ranges)", () => {
  test("sin / cos: within 1 ulp on angles and oscillation phases", () => {
    for (const xs of [inputs.angles, inputs.phases]) {
      expect(maxUlp(xs, detSin, Math.sin)).toBeLessThanOrEqual(1);
      expect(maxUlp(xs, detCos, Math.cos)).toBeLessThanOrEqual(1);
    }
  });

  test("atan2 / hypot: atan2 within 1 ulp and hypot within 2 ulp on pixel vectors", () => {
    expect(
      maxUlp(
        inputs.vectors,
        ([y, x]) => detAtan2(y, x),
        ([y, x]) => Math.atan2(y, x),
      ),
    ).toBeLessThanOrEqual(1);
    // detHypot is within 1 ulp of exact rounding; V8's Math.hypot itself differs by up to 2 ulp (observed 1 on JSC).
    expect(
      maxUlp(
        inputs.vectors,
        ([a, b]) => detHypot(a, b),
        ([a, b]) => Math.hypot(a, b),
      ),
    ).toBeLessThanOrEqual(2);
  });

  test("exp / log: within 1 ulp on decay exponents and weights", () => {
    expect(maxUlp(inputs.exponents, detExp, Math.exp)).toBeLessThanOrEqual(1);
    expect(maxUlp(inputs.positives, detLog, Math.log)).toBeLessThanOrEqual(1);
  });

  test("atan2 zeroes and axes are bit-identical to Math.atan2 (including signed zero)", () => {
    for (const y of [0, -0, 1, -1]) {
      for (const x of [0, -0, 1, -1]) {
        expect(Object.is(detAtan2(y, x), Math.atan2(y, x))).toBe(true);
      }
    }
    expect(Object.is(detSin(-0), -0)).toBe(true);
  });
});

describe("detMath bit-exact pinning (fails on any 1-bit divergence across engines)", () => {
  test("bit patterns for representative inputs", () => {
    const maxPhase = 2 * Math.PI * (1.3 * 600 + 0x7fffffff * 0.618);
    expect({
      knockbackDecay: hexBits(detExp(-0.2)),
      sin1: hexBits(detSin(1)),
      cos1: hexBits(detCos(1)),
      sinPi: hexBits(detSin(Math.PI)),
      cosHalfPi: hexBits(detCos(Math.PI / 2)),
      sinMaxPhase: hexBits(detSin(maxPhase)),
      cosMaxPhase: hexBits(detCos(maxPhase)),
      atan2: hexBits(detAtan2(3, -4)),
      atan2NegZero: hexBits(detAtan2(-0, -1)),
      hypot: hexBits(detHypot(3, 4)),
      log: hexBits(detLog(6.1)),
      logSmall: hexBits(detLog(0.03)),
    }).toEqual({
      knockbackDecay: "3fea330ad6166159",
      sin1: "3feaed548f090cee",
      cos1: "3fe14a280fb5068c",
      sinPi: "3ca1a62633145c07",
      cosHalfPi: "3c91a62633145c07",
      sinMaxPhase: "bfea5a61c1227beb",
      cosMaxPhase: "3fe227102a63164f",
      atan2: "4003fc176b7a8560",
      atan2NegZero: "c00921fb54442d18",
      hypot: "4014000000000000",
      log: "3ffceec034df0608",
      logSmall: "c00c0d6e3a1428a6",
    });
  });

  test("output digest over full game input suite", () => {
    const { angles, phases, vectors, exponents, positives } = inputs;
    expect({
      sin: digest([...angles, ...phases].map(detSin)),
      cos: digest([...angles, ...phases].map(detCos)),
      atan2: digest(vectors.map(([y, x]) => detAtan2(y, x))),
      hypot: digest(vectors.map(([a, b]) => detHypot(a, b))),
      exp: digest(exponents.map(detExp)),
      log: digest(positives.map(detLog)),
    }).toEqual({
      sin: "c7d1f8af",
      cos: "8bda2480",
      atan2: "9e40a9da",
      hypot: "a9b1f872",
      exp: "a2975c5f",
      log: "4f4b426a",
    });
  });
});

test("throws RangeError outside domain instead of returning wrong values", () => {
  expect(() => detSin(DET_TRIG_MAX * 2)).toThrow(RangeError);
  expect(() => detCos(Number.NaN)).toThrow(RangeError);
  expect(() => detExp(710)).toThrow(RangeError);
  expect(() => detLog(0)).toThrow(RangeError);
});
