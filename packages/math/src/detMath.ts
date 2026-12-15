/**
 * Cross-engine bit-exact transcendental functions for combat simulation and procedural map generation.
 *
 * ECMAScript only requires basic arithmetic (+, -, *, /) and Math.sqrt to follow IEEE 754 exact rounding;
 * Math.sin, cos, atan2, exp, log, and hypot are approximated by each engine and can differ in the last bit
 * between V8 and JavaScriptCore. Implemented using only basic arithmetic, Math.sqrt / abs / floor / trunc,
 * and integer bitwise operations, so results are engine-independent.
 *
 * Algorithms and coefficients are derived from FreeBSD msun (successor to fdlibm): k_sin.c, k_cos.c,
 * s_atan.c, e_atan2.c, e_exp.c, and e_log.c.
 * Modulo reduction for sin/cos uses a Cody-Waite reduction splitting pi/2 into 19-bit chunks (see reduceQuadrant)
 * to cover large oscillation phase arguments (up to ~8.4e9 rad when id reaches 0x7fffffff for splitting mobs).
 *
 * Measured across Bun/JSC and Node/V8 (bit-identical): within 1 ulp of Math.* on both engines over game input ranges;
 * the only exception is V8's Math.hypot, which itself differs by up to 2 ulp from exact rounding, while detHypot
 * stays within 1 ulp of exact rounding.
 * Input ranges and pinned bit patterns are in detMath.test.ts.
 *
 * Upstream notices (preserved verbatim):
 *
 * k_sin.c, k_cos.c, e_atan2.c, e_log.c:
 *   Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
 *   Developed at SunSoft, a Sun Microsystems, Inc. business.
 *   Permission to use, copy, modify, and distribute this software is freely granted,
 *   provided that this notice is preserved.
 *
 * s_atan.c:
 *   Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
 *   Developed at SunPro, a Sun Microsystems, Inc. business.
 *   Permission to use, copy, modify, and distribute this software is freely granted,
 *   provided that this notice is preserved.
 *
 * e_exp.c:
 *   Copyright (C) 2004 by Sun Microsystems, Inc. All rights reserved.
 *   Permission to use, copy, modify, and distribute this software is freely granted,
 *   provided that this notice is preserved.
 */

/** Read/write binary64 high and low words (DataView endianness is explicit and platform-independent). */
const words = new DataView(new ArrayBuffer(8));

// ── sin / cos ───────────────────────────────────────────

/** Maximum |x| accepted by detSin / detCos: 2^34. Quotient n < 2^34 keeps n * 19-bit chunk products exact within 53 bits. */
export const DET_TRIG_MAX = 17179869184;

/** fdlibm no-reduction threshold: high word <= 0x3fe921fb, i.e. |x| < 0x3fe921fc_00000000. */
const PIO4_BOUND = 0.7853984832763672;
/** 2^-27: for |x| smaller than this, sin x = x and cos x = 1 are already rounded to nearest. */
const TINY = 7.450580596923828e-9;
/** 2/pi, 0x3fe45f30_6dc9c883 */
const INV_PIO2 = 6.36619772367581382433e-1;
/** 1.5 * 2^52: (v + ROUND_SHIFT) - ROUND_SHIFT rounds |v| < 2^51 to nearest even integer. */
const ROUND_SHIFT = 6755399441055744;
/** First 6 chunks of pi/2, each with at most 19 significant bits aligned on bit boundaries; PIO2_TAIL is the rounded remainder. */
const PIO2_HEAD = 1.5707931518554688; // 0x3ff921f8_00000000
const PIO2_CHUNKS = [
  3.1749368645250797e-6, // 0x3ecaa220_00000000
  2.5633384304057927e-12, // 0x3d868c20_00000000
  5.721178163110765e-18, // 0x3c5a6260_00000000
  1.05629611168797e-23, // 0x3b298a28_00000000
  3.7950064368161605e-29, // 0x3a080dc0_00000000
] as const;
const PIO2_TAIL = 4.3359050650618903e-35; // 0x38ccd129_024e088a

/** Output of reduceQuadrant: x - n * pi/2 = reducedHi + reducedLo, with |reducedHi| <= ~pi/4. */
let reducedHi = 0;
let reducedLo = 0;

/** Returns quadrant n mod 4 (0-3) and writes remainder into reducedHi / reducedLo. Caller guarantees |x| <= DET_TRIG_MAX. */
function reduceQuadrant(x: number): number {
  const n = x * INV_PIO2 + ROUND_SHIFT - ROUND_SHIFT;
  // n * PIO2_HEAD is exact and within a factor of 2 of x, so subtraction is exact (Sterbenz).
  let hi = x - n * PIO2_HEAD;
  let lo = 0;
  for (let i = 0; i < PIO2_CHUNKS.length; i++) {
    // Product is exact; extract subtraction rounding error via TwoSum and accumulate into lo.
    const p = n * PIO2_CHUNKS[i]!;
    const s = hi - p;
    const b = s - hi;
    lo += hi - (s - b) - (p + b);
    hi = s;
  }
  lo -= n * PIO2_TAIL;
  reducedHi = hi + lo;
  reducedLo = hi - reducedHi + lo;
  return n - 4 * Math.floor(n * 0.25);
}

const S1 = -1.66666666666666324348e-1; // 0xbfc55555_55555549
const S2 = 8.33333333332248946124e-3; // 0x3f811111_1110f8a6
const S3 = -1.98412698298579493134e-4; // 0xbf2a01a0_19c161d5
const S4 = 2.75573137070700676789e-6; // 0x3ec71de3_57b1fe7d
const S5 = -2.50507602534068634195e-8; // 0xbe5ae5e6_8a2b9ceb
const S6 = 1.58969099521155010221e-10; // 0x3de5d93a_5acfd57c

/** k_sin.c: sin(x + y) for |x| <= ~pi/4, where y is the low-order tail of x. */
function kernelSin(x: number, y: number, hasTail: boolean): number {
  const z = x * x;
  const w = z * z;
  const r = S2 + z * (S3 + z * S4) + z * w * (S5 + z * S6);
  const v = z * x;
  if (!hasTail) return x + v * (S1 + z * r);
  return x - (z * (0.5 * y - v * r) - y - v * S1);
}

const C1 = 4.16666666666666019037e-2; // 0x3fa55555_5555554c
const C2 = -1.38888888888741095749e-3; // 0xbf56c16c_16c15177
const C3 = 2.48015872894767294178e-5; // 0x3efa01a0_19cb1590
const C4 = -2.75573143513906633035e-7; // 0xbe927e4f_809c52ad
const C5 = 2.0875723212981748279e-9; // 0x3e21ee9e_bdb4b1c4
const C6 = -1.13596475577881948265e-11; // 0xbda8fae9_be8838d4

/** k_cos.c: cos(x + y) for |x| <= ~pi/4. */
function kernelCos(x: number, y: number): number {
  const z = x * x;
  const w = z * z;
  const r = z * (C1 + z * (C2 + z * C3)) + w * w * (C4 + z * (C5 + z * C6));
  const hz = 0.5 * z;
  const v = 1 - hz;
  return v + (1 - v - hz + (z * r - x * y));
}

function assertTrigDomain(name: string, x: number) {
  if (!(Math.abs(x) <= DET_TRIG_MAX)) {
    throw new RangeError(`${name}: argument ${x} is outside |x| <= ${DET_TRIG_MAX}`);
  }
}

/** sin x for |x| <= DET_TRIG_MAX; throws RangeError outside domain (including NaN, +/-Infinity). */
export function detSin(x: number): number {
  const ax = Math.abs(x);
  if (ax < PIO4_BOUND) return ax < TINY ? x : kernelSin(x, 0, false);
  assertTrigDomain("detSin", x);
  switch (reduceQuadrant(x)) {
    case 0:
      return kernelSin(reducedHi, reducedLo, true);
    case 1:
      return kernelCos(reducedHi, reducedLo);
    case 2:
      return -kernelSin(reducedHi, reducedLo, true);
    default:
      return -kernelCos(reducedHi, reducedLo);
  }
}

/** cos x for |x| <= DET_TRIG_MAX; throws RangeError outside domain (including NaN, +/-Infinity). */
export function detCos(x: number): number {
  const ax = Math.abs(x);
  if (ax < PIO4_BOUND) return ax < TINY ? 1 : kernelCos(x, 0);
  assertTrigDomain("detCos", x);
  switch (reduceQuadrant(x)) {
    case 0:
      return kernelCos(reducedHi, reducedLo);
    case 1:
      return -kernelSin(reducedHi, reducedLo, true);
    case 2:
      return -kernelCos(reducedHi, reducedLo);
    default:
      return kernelSin(reducedHi, reducedLo, true);
  }
}

// ── atan2 ───────────────────────────────────────────────

const ATAN_HI = [
  4.63647609000806093515e-1, // atan(0.5)  0x3fddac67_0561bb4f
  7.85398163397448278999e-1, // atan(1)    0x3fe921fb_54442d18
  9.82793723247329054082e-1, // atan(1.5)  0x3fef730b_d281f69b
  1.570796326794896558, //    atan(inf)  0x3ff921fb_54442d18
] as const;
const ATAN_LO = [
  2.26987774529616870924e-17, // 0x3c7a2b7f_222f65e2
  3.06161699786838301793e-17, // 0x3c81a626_33145c07
  1.39033110312309984516e-17, // 0x3c700788_7af0cbbd
  6.12323399573676603587e-17, // 0x3c91a626_33145c07
] as const;
const AT0 = 3.33333333333329318027e-1; // 0x3fd55555_5555550d
const AT1 = -1.99999999998764832476e-1; // 0xbfc99999_9998ebc4
const AT2 = 1.42857142725034663711e-1; // 0x3fc24924_920083ff
const AT3 = -1.1111110405462355788e-1; // 0xbfbc71c6_fe231671
const AT4 = 9.09088713343650656196e-2; // 0x3fb745cd_c54c206e
const AT5 = -7.69187620504482999495e-2; // 0xbfb3b0f2_af749a6d
const AT6 = 6.66107313738753120669e-2; // 0x3fb10d66_a0d03d51
const AT7 = -5.83357013379057348645e-2; // 0xbfadde2d_52defd9a
const AT8 = 4.97687799461593236017e-2; // 0x3fa97b4b_24760deb
const AT9 = -3.6531572744216915527e-2; // 0xbfa2b444_2c6a6c2f
const AT10 = 1.62858201153657823623e-2; // 0x3f90ad3a_e322da11
/** s_atan.c, for 0 <= q <= 2^60 only (larger ratios are handled directly as +/-pi/2 by detAtan2). */
function atanNonNegative(q: number): number {
  let x = q;
  let id: number;
  if (q < 0.4375) {
    if (q < TINY) return q;
    id = -1;
  } else if (q < 1.1875) {
    if (q < 0.6875) {
      id = 0;
      x = (2 * q - 1) / (2 + q);
    } else {
      id = 1;
      x = (q - 1) / (q + 1);
    }
  } else if (q < 2.4375) {
    id = 2;
    x = (q - 1.5) / (1 + 1.5 * q);
  } else {
    id = 3;
    x = -1 / q;
  }
  const z = x * x;
  const w = z * z;
  const s1 = z * (AT0 + w * (AT2 + w * (AT4 + w * (AT6 + w * (AT8 + w * AT10)))));
  const s2 = w * (AT1 + w * (AT3 + w * (AT5 + w * (AT7 + w * AT9))));
  if (id < 0) return x - x * (s1 + s2);
  return ATAN_HI[id]! - (x * (s1 + s2) - ATAN_LO[id]! - x);
}

const PI = 3.141592653589793116; // 0x400921fb_54442d18
const PI_LO = 1.2246467991473532e-16; // 0x3ca1a626_33145c07
const PIO2 = 1.570796326794896558; // 0x3ff921fb_54442d18
/** 2^60: when |y/x| exceeds this, return +/-pi/2 directly. */
const ATAN2_STEEP = 1152921504606846976;

/** atan2(y, x) for finite inputs; signed-zero behavior matches Math.atan2 (atan2(+/-0, -0) = +/-pi). */
export function detAtan2(y: number, x: number): number {
  const xNegative = x < 0 || (x === 0 && 1 / x < 0);
  if (y === 0) return xNegative ? (1 / y < 0 ? -PI : PI) : y;
  if (x === 0) return y < 0 ? -PIO2 : PIO2;
  const q = Math.abs(y / x);
  let z: number;
  if (q > ATAN2_STEEP) z = PIO2 + 0.5 * PI_LO;
  else {
    z = atanNonNegative(q);
    if (xNegative) z = PI - (z - PI_LO);
  }
  return y < 0 ? -z : z;
}

// ── hypot ───────────────────────────────────────────────

/** sqrt(x^2 + y^2); uses only multiply-add and sqrt, will not overflow at coordinate magnitudes. */
export function detHypot(x: number, y: number): number {
  return Math.sqrt(x * x + y * y);
}

// ── exp ─────────────────────────────────────────────────

/** Accepted range for detExp: both the result and 2^k are normal numbers. */
export const DET_EXP_MIN = -708;
export const DET_EXP_MAX = 709;

const LN2_HI = 6.9314718036912381649e-1; // 0x3fe62e42_fee00000
const LN2_LO = 1.90821492927058770002e-10; // 0x3dea39ef_35793c76
const INV_LN2 = 1.442695040888963387; // 0x3ff71547_652b82fe
const P1 = 1.66666666666666019037e-1; // 0x3fc55555_5555553e
const P2 = -2.77777777770155933842e-3; // 0xbf66c16c_16bebd93
const P3 = 6.61375632143793436117e-5; // 0x3f11566a_af25de2c
const P4 = -1.6533902205465251539e-6; // 0xbebbbd41_c5d26bf1
const P5 = 4.13813679705723846039e-8; // 0x3e663769_72bea4d0
/** Branch thresholds from e_exp.c (converted from high-word checks to equivalent double comparisons). */
const EXP_HALF_LN2 = 0.3465735912322998; // 0x3fd62e43_00000000
const EXP_THREE_HALF_LN2 = 1.0397205352783203; // 0x3ff0a2b2_00000000
const EXP_TINY = 3.725290298461914e-9; // 2^-28

/** 2^k for k in [-1022, 1023]. */
function twoPow(k: number): number {
  words.setUint32(0, (0x3ff + k) << 20);
  words.setUint32(4, 0);
  return words.getFloat64(0);
}

/** e^x for x in [DET_EXP_MIN, DET_EXP_MAX]; throws RangeError outside domain (including NaN). */
export function detExp(x: number): number {
  if (!(x >= DET_EXP_MIN && x <= DET_EXP_MAX)) {
    throw new RangeError(`detExp: argument ${x} is outside [${DET_EXP_MIN}, ${DET_EXP_MAX}]`);
  }
  const ax = Math.abs(x);
  let hi = 0;
  let lo = 0;
  let k = 0;
  let r = x;
  if (ax >= EXP_HALF_LN2) {
    if (ax < EXP_THREE_HALF_LN2) {
      k = x < 0 ? -1 : 1;
      hi = x - k * LN2_HI;
      lo = k * LN2_LO;
    } else {
      k = Math.trunc(INV_LN2 * x + (x < 0 ? -0.5 : 0.5));
      hi = x - k * LN2_HI;
      lo = k * LN2_LO;
    }
    r = hi - lo;
  } else if (ax < EXP_TINY) {
    return 1 + x;
  }
  const t = r * r;
  const c = r - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  if (k === 0) return 1 - ((r * c) / (c - 2) - r);
  return (1 - (lo - (r * c) / (2 - c) - hi)) * twoPow(k);
}

// ── log ─────────────────────────────────────────────────

/** Minimum normal number 2^-1022; detLog only accepts finite positive normal numbers. */
const MIN_NORMAL = 2.2250738585072014e-308;
const LG1 = 6.66666666666673513e-1; // 0x3fe55555_55555593
const LG2 = 3.999999999940941908e-1; // 0x3fd99999_9997fa04
const LG3 = 2.857142874366239149e-1; // 0x3fd24924_94229359
const LG4 = 2.222219843214978396e-1; // 0x3fcc71c5_1d8e78af
const LG5 = 1.818357216161805012e-1; // 0x3fc74664_96cb03de
const LG6 = 1.531383769920937332e-1; // 0x3fc39a09_d078c69f
const LG7 = 1.479819860511658591e-1; // 0x3fc2f112_df3e5244

/** ln x for finite positive normal x; throws RangeError otherwise (including 0, negative, NaN, Infinity, subnormal). */
export function detLog(x: number): number {
  if (!(x >= MIN_NORMAL && x < Infinity)) {
    throw new RangeError(`detLog: argument ${x} is not a finite positive normal number`);
  }
  words.setFloat64(0, x);
  let hx = words.getInt32(0);
  if (hx === 0x3ff00000 && words.getUint32(4) === 0) return 0;
  let k = (hx >> 20) - 1023;
  hx &= 0x000fffff;
  // Normalize mantissa into [sqrt(2)/2, sqrt(2)): update only high word; low word remains in words.
  const i = (hx + 0x95f64) & 0x100000;
  words.setInt32(0, hx | (i ^ 0x3ff00000));
  k += i >> 20;
  const f = words.getFloat64(0) - 1;
  const dk = k;
  if ((0x000fffff & (2 + hx)) < 3) {
    // -2^-20 ≤ f < 2^-20
    if (f === 0) return k === 0 ? 0 : dk * LN2_HI + dk * LN2_LO;
    const rr = f * f * (0.5 - 0.3333333333333333 * f);
    if (k === 0) return f - rr;
    return dk * LN2_HI - (rr - dk * LN2_LO - f);
  }
  const s = f / (2 + f);
  const z = s * s;
  const w = z * z;
  const t1 = w * (LG2 + w * (LG4 + w * LG6));
  const t2 = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)));
  const r = t2 + t1;
  if (((hx - 0x6147a) | (0x6b851 - hx)) > 0) {
    const hfsq = 0.5 * f * f;
    if (k === 0) return f - (hfsq - s * (hfsq + r));
    return dk * LN2_HI - (hfsq - (s * (hfsq + r) + dk * LN2_LO) - f);
  }
  if (k === 0) return f - s * (f - r);
  return dk * LN2_HI - (s * (f - r) - dk * LN2_LO - f);
}
