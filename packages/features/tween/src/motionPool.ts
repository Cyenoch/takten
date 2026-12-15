import { v2 } from "@takten/math";

import { sampleCurve, type Curve } from "./curve";
import { easeFns, easeNames, type EaseFn, type EaseName } from "./easing";
import {
  DEFAULT_SPRING_PRECISION,
  isSpringAtRest,
  springStep,
  validateSpringOptions,
  validateSpringPrecision,
  type SpringOptions,
  type SpringState,
} from "./spring";

export type MotionEase = EaseName | EaseFn | Curve;
export type ColorSpace = "oklab" | "srgb";
export type ColorTuple = readonly [r: number, g: number, b: number, a: number];
export type MutableColorTuple = [r: number, g: number, b: number, a: number];
export type ColorBuffer = MutableColorTuple | Float32Array;
export type ColorReadBuffer = ColorTuple | Float32Array;
export type ColorUpdate = (rgba: ColorReadBuffer) => void;

export interface MotionPoolOptions {
  /** Initial pre-allocated slot capacity. Grows dynamically if exceeded. Default: 64. */
  readonly capacity?: number;
}

export interface MotionTiming {
  /** Duration per iteration in seconds. */
  readonly duration: number;
  /** Built-in easing name, custom easing function, or `Curve`. Default: `"linear"`. */
  readonly ease?: MotionEase;
  /** Optional `Curve` (alias when not passing `ease`). */
  readonly curve?: Curve;
  /** Delay before starting in seconds. Default: 0. */
  readonly delay?: number;
  /** Extra iterations after the first; -1 repeats forever. Default: 0. */
  readonly repeat?: number;
  /** Alternate backwards on odd iterations. Default: false. */
  readonly yoyo?: boolean;
  /** Playback speed multiplier (`>= 0`). Default: 1. */
  readonly speed?: number;
}

export interface MotionSpringOptions extends SpringOptions {
  /** Initial velocity in units per second. Default: 0. */
  readonly velocity?: number;
  /** Delay before starting in seconds. Default: 0. */
  readonly delay?: number;
  /** Settlement threshold in target units. Default: 0.001. */
  readonly precision?: number;
  /** Playback speed multiplier (`>= 0`). Default: 1. */
  readonly speed?: number;
  /** Optional fixed duration in seconds; omit to settle automatically at rest. */
  readonly duration?: number;
}

export interface MotionColorTiming extends MotionTiming {
  /** Color interpolation space. Default: `"oklab"`. */
  readonly colorSpace?: ColorSpace;
  /**
   * Optional caller-owned mutable tuple or `Float32Array` (length >= 4) written in place on update.
   * When omitted, `onUpdate` receives a shared ephemeral `[r, g, b, a]` tuple that is overwritten on subsequent updates.
   */
  readonly out?: ColorBuffer;
}

export interface MotionHandle {
  pause(): void;
  resume(): void;
  setSpeed(rate: number): void;
  /** Seeks to `time` seconds along the local track/timeline clock. */
  seek(time: number): void;
  /**
   * Reverses playback direction. For delayed motions whose playhead is at or before `elapsed <= 0`,
   * the next positive step settles immediately at `from`.
   */
  reverse(): void;
  finish(): void;
  stop(): void;
  isActive(): boolean;
  /** Lazily allocates a Promise only when first accessed. */
  readonly finished: Promise<boolean>;
}

export interface SpringHandle extends MotionHandle {
  /**
   * Analytically retargets the spring to `newTo` while preserving instantaneous velocity (C1 continuous)
   * and rebasing the active segment clock. Ignored once the handle has completed or been stopped.
   */
  retarget(newTo: number, nextOptions?: Partial<SpringOptions>): void;
  readonly value: number;
  readonly velocity: number;
}

export type StepTime = number | `+${number}` | `-${number}` | "with";

export type MotionTimelineValueStep = MotionTiming & {
  readonly kind?: "to";
  readonly from: number;
  readonly to: number;
  readonly onUpdate: (value: number) => void;
  readonly at?: StepTime;
  readonly overlap?: number;
};

export interface MotionTimelineSpringStep {
  readonly kind: "spring";
  readonly from: number;
  readonly to: number;
  readonly onUpdate: (value: number) => void;
  readonly spring: SpringOptions;
  readonly velocity?: number;
  readonly precision?: number;
  readonly delay?: number;
  readonly speed?: number;
  readonly duration?: number;
  readonly at?: StepTime;
  readonly overlap?: number;
}

export type MotionTimelineColorStep = MotionColorTiming & {
  readonly kind: "color";
  readonly from: ColorTuple;
  readonly to: ColorTuple;
  readonly onUpdate: ColorUpdate;
  readonly at?: StepTime;
  readonly overlap?: number;
};

export interface MotionTimelineCallStep {
  readonly kind: "call";
  readonly call: () => void;
  readonly at?: StepTime;
  readonly overlap?: number;
}

export type MotionTimelineLeafStep =
  | MotionTimelineValueStep
  | MotionTimelineSpringStep
  | MotionTimelineColorStep
  | MotionTimelineCallStep;

export interface MotionTimelineStaggerStep {
  readonly kind: "stagger";
  readonly stagger: number | ((index: number, count: number) => number);
  readonly steps: readonly MotionTimelineLeafStep[];
  readonly at?: StepTime;
  readonly overlap?: number;
}

export type MotionTimelineStep = MotionTimelineLeafStep | MotionTimelineStaggerStep;

export interface MotionPool {
  to(
    from: number,
    to: number,
    onUpdate: (value: number) => void,
    timing: MotionTiming,
  ): MotionHandle;
  spring(
    from: number,
    to: number,
    onUpdate: (value: number) => void,
    springOpts: MotionSpringOptions,
  ): SpringHandle;
  /**
   * Interpolates RGBA color (`r/g/b` in `0..255`, `a` in `0..1`). When `timing.out` is omitted,
   * `onUpdate` receives a shared ephemeral buffer overwritten on subsequent updates.
   */
  color(
    fromRgba: ColorTuple,
    toRgba: ColorTuple,
    onUpdate: ColorUpdate,
    timing: MotionColorTiming,
  ): MotionHandle;
  timeline(steps: readonly MotionTimelineStep[]): MotionHandle;
  step(dt: number): void;
  clear(): void;
  readonly activeCount: number;
  readonly capacity: number;
}

const DEFAULT_CAPACITY = 64;
const MAX_REPEAT = 0x7fffffff;

const STATE_FREE = 0;
const STATE_ACTIVE = 1;

const FLAG_PAUSED = 1 << 0;
const FLAG_REVERSED = 1 << 1;
const FLAG_YOYO = 1 << 2;
const FLAG_SPRING = 1 << 3;
const FLAG_COLOR = 1 << 4;
const FLAG_OKLAB = 1 << 5;
const FLAG_FIXED_DURATION = 1 << 6;

const EASE_IDS = new Map<string, number>(easeNames.map((name, index) => [name, index]));

function resolveMotionEase(
  ease: MotionEase | undefined,
  curve: Curve | undefined,
): { readonly index: number; readonly custom: EaseFn | Curve | undefined } {
  if (ease !== undefined && curve !== undefined) {
    throw new Error("[motion] cannot specify both ease and curve");
  }
  if (curve !== undefined) {
    if (!Array.isArray(curve) || curve.length === 0) {
      throw new Error("[motion] curve must be a non-empty Curve array");
    }
    return { index: -1, custom: curve };
  }
  if (ease === undefined) return { index: 0, custom: undefined };
  if (typeof ease === "string") {
    const id = EASE_IDS.get(ease);
    if (id === undefined) {
      throw new Error(`[motion] unknown ease "${ease}"; one of ${easeNames.join(", ")}`);
    }
    return { index: id, custom: undefined };
  }
  if (typeof ease === "function") return { index: -1, custom: ease };
  if (Array.isArray(ease) && ease.length > 0) return { index: -1, custom: ease };
  throw new Error("[motion] ease must be an EaseName, EaseFn, or non-empty Curve");
}

function evalEase(index: number, custom: EaseFn | Curve | undefined, t: number): number {
  if (index >= 0) return (easeFns[index] as EaseFn)(t);
  return Array.isArray(custom) ? sampleCurve(custom, t) : (custom as EaseFn)(t);
}

function checkFinite(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`[motion] ${name} must be a finite number, got ${value}`);
  }
  return value;
}

function checkNonNegFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`[motion] ${name} must be a finite number >= 0, got ${value}`);
  }
  return value;
}

function checkRepeat(repeat: number): number {
  if (!Number.isInteger(repeat) || repeat < -1 || repeat > MAX_REPEAT) {
    throw new Error(`[motion] repeat must be an integer in [-1, ${MAX_REPEAT}], got ${repeat}`);
  }
  return repeat;
}

function validateColorTuple(rgba: ColorTuple, name: string): void {
  if (!Array.isArray(rgba) && !ArrayBuffer.isView(rgba)) {
    throw new Error(`[motion] ${name} must be an RGBA tuple`);
  }
  if (rgba.length < 4) {
    throw new Error(`[motion] ${name} must have 4 channels, got ${rgba.length}`);
  }
  for (let i = 0; i < 4; i++) {
    if (!Number.isFinite(rgba[i]!)) {
      throw new Error(`[motion] ${name}[${i}] must be finite, got ${rgba[i]}`);
    }
  }
}

function validateColorOut(out: ColorBuffer | undefined): void {
  if (out !== undefined && out.length < 4) {
    throw new Error(`[motion] color out buffer must have at least 4 elements, got ${out.length}`);
  }
}

function signedCbrt(x: number): number {
  return x < 0 ? -((-x) ** (1 / 3)) : x ** (1 / 3);
}

function srgbToLinear(c: number): number {
  const n = c / 255;
  return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c: number): number {
  const clamped = c <= 0 ? 0 : c >= 1 ? 1 : c;
  const s = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return v2.clamp(s * 255, 0, 255);
}

function writeColorEndpoint(
  r: number,
  g: number,
  b: number,
  a: number,
  oklab: boolean,
  work: Float64Array,
  offset: number,
): void {
  if (!oklab) {
    work[offset] = r * a;
    work[offset + 1] = g * a;
    work[offset + 2] = b * a;
    work[offset + 3] = a;
    return;
  }
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const l = signedCbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = signedCbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = signedCbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const okL = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const okA = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const okB = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  work[offset] = okL * a;
  work[offset + 1] = okA * a;
  work[offset + 2] = okB * a;
  work[offset + 3] = a;
}

function writeClampedColorEndpoints(
  fromRgba: ColorTuple,
  toRgba: ColorTuple,
  oklab: boolean,
  fromArr: Float64Array,
  fromOff: number,
  toArr: Float64Array,
  toOff: number,
  workArr: Float64Array,
  workOff: number,
): void {
  const fr = v2.clamp(fromRgba[0]!, 0, 255);
  const fg = v2.clamp(fromRgba[1]!, 0, 255);
  const fb = v2.clamp(fromRgba[2]!, 0, 255);
  const fa = v2.clamp(fromRgba[3]!, 0, 1);
  const tr = v2.clamp(toRgba[0]!, 0, 255);
  const tg = v2.clamp(toRgba[1]!, 0, 255);
  const tb = v2.clamp(toRgba[2]!, 0, 255);
  const ta = v2.clamp(toRgba[3]!, 0, 1);
  fromArr[fromOff] = fr;
  fromArr[fromOff + 1] = fg;
  fromArr[fromOff + 2] = fb;
  fromArr[fromOff + 3] = fa;
  toArr[toOff] = tr;
  toArr[toOff + 1] = tg;
  toArr[toOff + 2] = tb;
  toArr[toOff + 3] = ta;
  writeColorEndpoint(fr, fg, fb, fa, oklab, workArr, workOff);
  writeColorEndpoint(tr, tg, tb, ta, oklab, workArr, workOff + 4);
}

function dispatchColor(
  onUpdate: ColorUpdate,
  out: ColorBuffer,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  out[0] = r;
  out[1] = g;
  out[2] = b;
  out[3] = a;
  onUpdate(out);
}

function interpolateAndDispatchColor(
  t: number,
  oklab: boolean,
  from: Float64Array,
  fromOff: number,
  to: Float64Array,
  toOff: number,
  work: Float64Array,
  workOff: number,
  onUpdate: ColorUpdate,
  out: ColorBuffer,
): void {
  if (t <= 0) {
    dispatchColor(
      onUpdate,
      out,
      from[fromOff]!,
      from[fromOff + 1]!,
      from[fromOff + 2]!,
      from[fromOff + 3]!,
    );
    return;
  }
  const tr = to[toOff]!;
  const tg = to[toOff + 1]!;
  const tb = to[toOff + 2]!;
  const ta = to[toOff + 3]!;
  if (t >= 1) {
    dispatchColor(onUpdate, out, tr, tg, tb, ta);
    return;
  }
  const alpha = v2.lerpScalar(work[workOff + 3]!, work[workOff + 7]!, t);
  if (alpha <= 0) {
    dispatchColor(onUpdate, out, tr, tg, tb, 0);
    return;
  }
  const invA = 1 / alpha;
  const c0 = v2.lerpScalar(work[workOff]!, work[workOff + 4]!, t) * invA;
  const c1 = v2.lerpScalar(work[workOff + 1]!, work[workOff + 5]!, t) * invA;
  const c2 = v2.lerpScalar(work[workOff + 2]!, work[workOff + 6]!, t) * invA;
  const clampedA = alpha >= 1 ? 1 : alpha;
  if (!oklab) {
    dispatchColor(
      onUpdate,
      out,
      v2.clamp(c0, 0, 255),
      v2.clamp(c1, 0, 255),
      v2.clamp(c2, 0, 255),
      clampedA,
    );
    return;
  }
  const l_ = c0 + 0.3963377774 * c1 + 0.2158037573 * c2;
  const m_ = c0 - 0.1055613458 * c1 - 0.0638541728 * c2;
  const s_ = c0 - 0.0894841775 * c1 - 1.291485548 * c2;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const lr = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  dispatchColor(onUpdate, out, linearToSrgb(lr), linearToSrgb(lg), linearToSrgb(lb), clampedA);
}

function computeProgress(elapsed: number, duration: number, yoyo: boolean): number {
  if (duration <= 0) return elapsed >= 0 ? 1 : 0;
  if (elapsed <= 0) return 0;
  const iteration = Math.max(0, Math.ceil(elapsed / duration) - 1);
  const local = elapsed - iteration * duration;
  const backwards = yoyo && iteration % 2 === 1;
  return (backwards ? duration - local : local) / duration;
}

class LazyHandleBase {
  _outcome = -1;
  _finalValue = 0;
  _promise: Promise<boolean> | undefined;
  _resolve: ((arrived: boolean) => void) | undefined;

  _settle(arrived: boolean): void {
    if (this._outcome !== -1) return;
    this._outcome = arrived ? 1 : 0;
    if (this._resolve !== undefined) {
      const resolve = this._resolve;
      this._resolve = undefined;
      resolve(arrived);
    }
  }

  get finished(): Promise<boolean> {
    if (this._promise !== undefined) return this._promise;
    if (this._outcome !== -1) {
      this._promise = Promise.resolve(this._outcome === 1);
      return this._promise;
    }
    this._promise = new Promise<boolean>((resolve) => {
      this._resolve = resolve;
    });
    return this._promise;
  }
}

class SlotMotionHandle extends LazyHandleBase implements SpringHandle {
  constructor(
    private readonly pool: MotionPoolImpl,
    readonly slot: number,
    readonly gen: number,
  ) {
    super();
  }

  isActive(): boolean {
    return this.pool._isSlotActive(this.slot, this.gen);
  }

  pause(): void {
    this.pool._pauseSlot(this.slot, this.gen);
  }

  resume(): void {
    this.pool._resumeSlot(this.slot, this.gen);
  }

  setSpeed(rate: number): void {
    this.pool._setSlotSpeed(this.slot, this.gen, rate);
  }

  seek(time: number): void {
    this.pool._seekSlot(this.slot, this.gen, time);
  }

  reverse(): void {
    this.pool._reverseSlot(this.slot, this.gen);
  }

  finish(): void {
    this.pool._finishSlot(this.slot, this.gen);
  }

  stop(): void {
    this.pool._stopSlot(this.slot, this.gen);
  }

  retarget(newTo: number, nextOptions?: Partial<SpringOptions>): void {
    this.pool._retargetSlot(this.slot, this.gen, newTo, nextOptions);
  }

  get value(): number {
    return this.pool._isSlotActive(this.slot, this.gen)
      ? this.pool._slotValue(this.slot)
      : this._finalValue;
  }

  get velocity(): number {
    return this.pool._isSlotActive(this.slot, this.gen) ? this.pool._slotVelocity(this.slot) : 0;
  }
}

function estimateSpringDuration(
  from: number,
  to: number,
  velocity: number,
  opts: SpringOptions,
  precision: number,
): number {
  const scratch: SpringState = { value: from, velocity };
  const dt = 1 / 60;
  const maxSeconds = 15;
  for (let elapsed = dt; elapsed <= maxSeconds; elapsed += dt) {
    springStep(scratch, to, opts, dt);
    if (isSpringAtRest(scratch.value, to, scratch.velocity, precision)) return elapsed;
  }
  return maxSeconds;
}

function resolveCueStart(
  at: StepTime | undefined,
  overlap: number | undefined,
  previous: { start: number; end: number },
): number {
  if (at === "with") return previous.start;
  if (typeof at === "number") return checkNonNegFinite(at, "timeline step 'at'");
  if (typeof at === "string") {
    const offset = Number(at);
    if (!Number.isFinite(offset)) {
      throw new Error(`[motion] timeline step 'at' must be finite, got "${at}"`);
    }
    return checkNonNegFinite(Math.max(0, previous.end + offset), "timeline cue start");
  }
  if (overlap !== undefined) {
    return checkNonNegFinite(
      Math.max(0, previous.end - checkFinite(overlap, "timeline step 'overlap'")),
      "timeline cue start",
    );
  }
  return previous.end;
}

type TimelineCue =
  | {
      readonly kind: "call";
      readonly start: number;
      readonly end: number;
      readonly call: () => void;
    }
  | {
      readonly kind: "value";
      readonly start: number;
      readonly delay: number;
      readonly end: number;
      readonly duration: number;
      readonly speed: number;
      readonly repeat: number;
      readonly yoyo: boolean;
      readonly easeIndex: number;
      readonly customEase: EaseFn | Curve | undefined;
      readonly from: number;
      readonly to: number;
      readonly onUpdate: (value: number) => void;
    }
  | {
      readonly kind: "spring";
      readonly start: number;
      readonly delay: number;
      readonly end: number;
      readonly speed: number;
      readonly from: number;
      readonly to: number;
      readonly frequency: number;
      readonly damping: number;
      readonly initialVelocity: number;
      readonly onUpdate: (value: number) => void;
    }
  | {
      readonly kind: "color";
      readonly start: number;
      readonly delay: number;
      readonly end: number;
      readonly duration: number;
      readonly speed: number;
      readonly repeat: number;
      readonly yoyo: boolean;
      readonly easeIndex: number;
      readonly customEase: EaseFn | Curve | undefined;
      readonly oklab: boolean;
      readonly colorData: Float64Array;
      readonly out: ColorBuffer | undefined;
      readonly onUpdate: ColorUpdate;
    };

function compileTimelineSteps(steps: readonly MotionTimelineStep[]): {
  readonly cues: readonly TimelineCue[];
  readonly finishOrder: readonly number[];
  readonly totalDuration: number;
} {
  const entries: Array<{ readonly cue: TimelineCue; readonly order: number }> = [];
  let previous = { start: 0, end: 0 };
  let nextOrder = 0;

  const scheduleLeaf = (leaf: MotionTimelineLeafStep, start: number): number => {
    checkNonNegFinite(start, "timeline cue start");
    if (leaf.kind === "call") {
      entries.push({
        cue: { kind: "call", start, end: start, call: leaf.call },
        order: nextOrder++,
      });
      return start;
    }
    if (leaf.kind === "spring") {
      checkFinite(leaf.from, "from");
      checkFinite(leaf.to, "to");
      validateSpringOptions(leaf.spring, "[motion]");
      const delay = checkNonNegFinite(leaf.delay ?? 0, "delay");
      const speed = checkNonNegFinite(leaf.speed ?? 1, "speed");
      if (!(speed > 0)) {
        throw new Error(`[motion] timeline step speed must be > 0, got ${speed}`);
      }
      const initialVelocity = checkFinite(leaf.velocity ?? 0, "velocity");
      const precision = validateSpringPrecision(
        leaf.precision ?? DEFAULT_SPRING_PRECISION,
        "[motion]",
      );
      if (leaf.duration === undefined && leaf.spring.damping === 0) {
        throw new Error("[motion] timeline spring without duration requires damping > 0");
      }
      const rawDuration =
        leaf.duration !== undefined
          ? checkNonNegFinite(leaf.duration, "duration")
          : estimateSpringDuration(leaf.from, leaf.to, initialVelocity, leaf.spring, precision);
      const scaledDuration = rawDuration / speed;
      const end = start + delay + scaledDuration;
      if (!Number.isFinite(scaledDuration) || !Number.isFinite(end)) {
        throw new Error(
          `[motion] timeline spring cue interval must be finite (start=${start}, end=${end})`,
        );
      }
      entries.push({
        cue: {
          kind: "spring",
          start,
          delay,
          end,
          speed,
          from: leaf.from,
          to: leaf.to,
          frequency: leaf.spring.frequency,
          damping: leaf.spring.damping,
          initialVelocity,
          onUpdate: leaf.onUpdate,
        },
        order: nextOrder++,
      });
      return end;
    }

    const duration = checkNonNegFinite(leaf.duration, "duration");
    const delay = checkNonNegFinite(leaf.delay ?? 0, "delay");
    const speed = checkNonNegFinite(leaf.speed ?? 1, "speed");
    if (!(speed > 0)) {
      throw new Error(`[motion] timeline step speed must be > 0, got ${speed}`);
    }
    const repeat = checkRepeat(leaf.repeat ?? 0);
    if (repeat < 0) {
      throw new Error("[motion] timeline step repeat must be finite (>= 0)");
    }
    if (duration === 0 && repeat !== 0) {
      throw new Error("[motion] instant motion (duration === 0) cannot use repeat");
    }
    const resolved = resolveMotionEase(leaf.ease, leaf.curve);
    const activeDuration = duration * (repeat + 1);
    const scaledDuration = activeDuration / speed;
    const end = start + delay + scaledDuration;
    if (
      !Number.isFinite(activeDuration) ||
      !Number.isFinite(scaledDuration) ||
      !Number.isFinite(end)
    ) {
      throw new Error(`[motion] timeline cue interval must be finite (start=${start}, end=${end})`);
    }
    const yoyo = leaf.yoyo ?? false;

    if (leaf.kind === "color") {
      validateColorTuple(leaf.from, "fromRgba");
      validateColorTuple(leaf.to, "toRgba");
      validateColorOut(leaf.out);
      const oklab = (leaf.colorSpace ?? "oklab") === "oklab";
      const colorData = new Float64Array(16);
      writeClampedColorEndpoints(
        leaf.from,
        leaf.to,
        oklab,
        colorData,
        0,
        colorData,
        4,
        colorData,
        8,
      );
      entries.push({
        cue: {
          kind: "color",
          start,
          delay,
          end,
          duration,
          speed,
          repeat,
          yoyo,
          easeIndex: resolved.index,
          customEase: resolved.custom,
          oklab,
          colorData,
          out: leaf.out,
          onUpdate: leaf.onUpdate,
        },
        order: nextOrder++,
      });
      return end;
    }

    checkFinite(leaf.from, "from");
    checkFinite(leaf.to, "to");
    entries.push({
      cue: {
        kind: "value",
        start,
        delay,
        end,
        duration,
        speed,
        repeat,
        yoyo,
        easeIndex: resolved.index,
        customEase: resolved.custom,
        from: leaf.from,
        to: leaf.to,
        onUpdate: leaf.onUpdate,
      },
      order: nextOrder++,
    });
    return end;
  };

  for (const step of steps) {
    if (step.kind === "stagger") {
      const groupStart = resolveCueStart(step.at, step.overlap, previous);
      let groupEnd = groupStart;
      const count = step.steps.length;
      for (let i = 0; i < count; i++) {
        const wait = checkFinite(
          typeof step.stagger === "number" ? step.stagger * i : step.stagger(i, count),
          "stagger",
        );
        const childStart = checkNonNegFinite(Math.max(0, groupStart + wait), "timeline cue start");
        const childEnd = scheduleLeaf(step.steps[i]!, childStart);
        if (childEnd > groupEnd) groupEnd = childEnd;
      }
      previous = { start: groupStart, end: groupEnd };
      continue;
    }
    const start = resolveCueStart(step.at, step.overlap, previous);
    const end = scheduleLeaf(step, start);
    previous = { start, end };
  }

  entries.sort((a, b) => a.cue.start - b.cue.start || a.order - b.order);
  const cues = entries.map((e) => e.cue);
  const finishOrder = cues.map((_, i) => i).sort((a, b) => cues[a]!.end - cues[b]!.end || a - b);
  let totalDuration = 0;
  for (let i = 0; i < cues.length; i++) {
    if (cues[i]!.end > totalDuration) totalDuration = cues[i]!.end;
  }
  return { cues, finishOrder, totalDuration };
}

class TimelineHandle extends LazyHandleBase implements MotionHandle {
  readonly totalDuration: number;
  private time = 0;
  private speed = 1;
  private paused = false;
  private reversed = false;
  private active = true;
  private started = false;
  private epoch = 0;
  _activeIndex = -1;
  private readonly springScratch: SpringState = { value: 0, velocity: 0 };
  private readonly springOptsScratch: { frequency: number; damping: number } = {
    frequency: 0,
    damping: 0,
  };

  constructor(
    private readonly pool: MotionPoolImpl,
    private readonly cues: readonly TimelineCue[],
    private readonly finishOrder: readonly number[],
    totalDuration: number,
    private readonly scratchColor: MutableColorTuple,
  ) {
    super();
    this.totalDuration = totalDuration;
  }

  _completeEmpty(): void {
    this.active = false;
    this._settle(true);
  }

  isActive(): boolean {
    return this.active;
  }

  pause(): void {
    if (this.active) this.paused = true;
  }

  resume(): void {
    if (this.active) this.paused = false;
  }

  setSpeed(rate: number): void {
    if (this.active) this.speed = checkNonNegFinite(rate, "speed");
  }

  reverse(): void {
    if (this.active) this.reversed = !this.reversed;
  }

  seek(time: number): void {
    if (!this.active) return;
    const clamped = Math.min(this.totalDuration, checkNonNegFinite(time, "seek time"));
    const prev = this.time;
    const firstTick = !this.started;
    this.started = true;
    const epoch = ++this.epoch;
    this._sampleAt(prev, clamped, firstTick, epoch);
    if (this.active && this.epoch === epoch) this.time = clamped;
  }

  finish(): void {
    if (!this.active) return;
    const prev = this.time;
    const target = this.reversed ? 0 : this.totalDuration;
    const firstTick = !this.started;
    this.started = true;
    const epoch = ++this.epoch;
    this._advance(prev, target, firstTick, epoch, false, this.reversed);
    if (this.active && this.epoch === epoch) this._close(true);
  }

  stop(): void {
    if (!this.active) return;
    this._close(false);
  }

  _step(dt: number): void {
    if (!this.active || this.paused || this.speed === 0) return;
    const prev = this.time;
    const delta = dt * this.speed;
    const firstTick = !this.started;
    this.started = true;
    const epoch = this.epoch;
    const wasReversed = this.reversed;
    const target = wasReversed
      ? Math.max(0, prev - delta)
      : Math.min(this.totalDuration, prev + delta);
    const arrived = wasReversed ? target <= 0 : target >= this.totalDuration;

    this._advance(prev, target, firstTick, epoch, true, wasReversed);

    if (
      arrived &&
      this.active &&
      this.epoch === epoch &&
      this.reversed === wasReversed &&
      !this.paused &&
      this.speed > 0 &&
      (wasReversed ? this.time <= 0 : this.time >= this.totalDuration)
    ) {
      this._close(true);
    }
  }

  private _close(arrived: boolean): void {
    this.active = false;
    this.epoch++;
    this.pool._removeTimeline(this);
    this._settle(arrived);
  }

  private _halted(epoch: number, stopOnControl: boolean, wasReversed: boolean): boolean {
    if (!this.active || this.epoch !== epoch) return true;
    return stopOnControl && (this.paused || this.speed === 0 || this.reversed !== wasReversed);
  }

  private _advance(
    prev: number,
    target: number,
    firstTick: boolean,
    epoch: number,
    stopOnControl: boolean,
    wasReversed: boolean,
  ): void {
    const backward = target < prev;
    const n = this.cues.length;
    let cursor = prev;
    let cursorFirstTick = firstTick && !backward;
    for (let step = 0; step < n; step++) {
      const cue = this.cues[backward ? n - 1 - step : step]!;
      if (cue.kind !== "call") continue;
      const start = cue.start;
      const crossed = backward
        ? start < prev && start >= target
        : (firstTick && start === 0 && target >= 0) || (start > prev && start <= target);
      if (!crossed) continue;
      if (backward ? start < cursor : start > cursor || cursorFirstTick) {
        this._sampleAt(cursor, start, cursorFirstTick, epoch);
        if (!this.active || this.epoch !== epoch) return;
        this.time = start;
        cursor = start;
        cursorFirstTick = false;
        if (this._halted(epoch, stopOnControl, wasReversed)) return;
      }
      cue.call();
      if (this._halted(epoch, stopOnControl, wasReversed)) return;
    }
    if (backward ? cursor > target : cursor < target || cursorFirstTick) {
      this._sampleAt(cursor, target, cursorFirstTick, epoch);
      if (!this.active || this.epoch !== epoch) return;
    }
    this.time = target;
  }

  private _sampleAt(prev: number, target: number, firstTick: boolean, epoch: number): void {
    const n = this.cues.length;
    const backwardOrSame = target <= prev;
    if (target < prev) {
      for (let i = n - 1; i >= 0; i--) {
        if (!this.active || this.epoch !== epoch) return;
        const cue = this.cues[i]!;
        if (cue.kind !== "call" && target < cue.start && cue.start <= prev) {
          this._evaluateCue(cue, target);
        }
      }
    }

    for (let k = 0; k < n; k++) {
      if (!this.active || this.epoch !== epoch) return;
      const cue = this.cues[this.finishOrder[k]!]!;
      if (cue.end >= target) break;
      if (cue.kind !== "call" && (backwardOrSame || firstTick || prev <= cue.end)) {
        this._evaluateCue(cue, target);
      }
    }

    for (let i = 0; i < n; i++) {
      if (!this.active || this.epoch !== epoch) return;
      const cue = this.cues[i]!;
      if (cue.start > target) break;
      if (cue.kind !== "call" && target <= cue.end) {
        this._evaluateCue(cue, target);
      }
    }
  }

  private _evaluateCue(cue: TimelineCue, time: number): void {
    if (cue.kind === "call") return;
    const activeStart = cue.start + cue.delay;

    if (cue.kind === "spring") {
      if (time >= cue.end) {
        cue.onUpdate(cue.to);
        return;
      }
      if (time <= activeStart) {
        cue.onUpdate(cue.from);
        return;
      }
      const s = this.springScratch;
      s.value = cue.from;
      s.velocity = cue.initialVelocity;
      const opts = this.springOptsScratch;
      opts.frequency = cue.frequency;
      opts.damping = cue.damping;
      springStep(s, cue.to, opts, (time - activeStart) * cue.speed);
      cue.onUpdate(s.value);
      return;
    }

    let progress: number;
    if (time < activeStart) {
      progress = 0;
    } else if (cue.duration <= 0) {
      progress = 1;
    } else {
      const localElapsed = (Math.min(cue.end, time) - activeStart) * cue.speed;
      const total = cue.duration * (cue.repeat + 1);
      progress = computeProgress(Math.min(localElapsed, total), cue.duration, cue.yoyo);
    }

    const eased = evalEase(cue.easeIndex, cue.customEase, progress);
    if (cue.kind === "value") {
      const val =
        eased === 1 ? cue.to : eased === 0 ? cue.from : v2.lerpScalar(cue.from, cue.to, eased);
      cue.onUpdate(val);
      return;
    }

    const out = cue.out ?? this.scratchColor;
    interpolateAndDispatchColor(
      eased,
      cue.oklab,
      cue.colorData,
      0,
      cue.colorData,
      4,
      cue.colorData,
      8,
      cue.onUpdate,
      out,
    );
  }
}

class MotionPoolImpl implements MotionPool {
  private _capacity: number;
  private _activeCount = 0;
  private freeHead = 0;
  private stepping = false;

  private slotFrom!: Float64Array;
  private slotTo!: Float64Array;
  private slotValue!: Float64Array;
  private slotVelocity!: Float64Array;
  private initialVelocity!: Float64Array;
  private elapsed!: Float64Array;
  private duration!: Float64Array;
  private delay!: Float64Array;
  private endTime!: Float64Array;
  private speed!: Float64Array;
  private frequency!: Float64Array;
  private damping!: Float64Array;
  private precision!: Float64Array;
  private repeat!: Int32Array;
  private flags!: Uint8Array;
  private slotState!: Uint8Array;
  private easeIndex!: Int32Array;
  private generation!: Uint32Array;

  private colorFrom!: Float64Array;
  private colorTo!: Float64Array;
  private colorWork!: Float64Array;

  private freeNext!: Int32Array;
  private activeSlots!: Uint32Array;
  private densePos!: Int32Array;
  private stepSlots!: Uint32Array;
  private stepGens!: Uint32Array;

  private onUpdateRefs: Array<((...args: any[]) => void) | undefined> = [];
  private customEaseRefs: Array<EaseFn | Curve | undefined> = [];
  private colorOutRefs: Array<ColorBuffer | undefined> = [];
  private handleRefs: Array<SlotMotionHandle | undefined> = [];

  private activeTimelines: Array<TimelineHandle | undefined> = Array.from({ length: 8 });
  private _timelineCount = 0;
  private _liveTimelineCount = 0;
  private dirtyTimelineCompaction = false;
  private stepTimelines: Array<TimelineHandle | undefined> = Array.from({ length: 8 });

  private readonly scratchColor: MutableColorTuple = [0, 0, 0, 1];
  private readonly springScratch: SpringState = { value: 0, velocity: 0 };
  private readonly springOptsScratch: { frequency: number; damping: number } = {
    frequency: 0,
    damping: 0,
  };

  constructor(initialCapacity: number) {
    if (!Number.isInteger(initialCapacity) || initialCapacity < 1) {
      throw new Error(`[motion] capacity must be a positive integer, got ${initialCapacity}`);
    }
    this._capacity = initialCapacity;
    this._allocateStorage(initialCapacity, 0);
  }

  get activeCount(): number {
    return this._activeCount + this._liveTimelineCount;
  }

  get capacity(): number {
    return this._capacity;
  }

  private _allocateStorage(newCap: number, oldCap: number): void {
    const growF64 = (prev?: Float64Array, mult = 1) => {
      const next = new Float64Array(newCap * mult);
      if (prev !== undefined) next.set(prev);
      return next;
    };
    const growI32 = (prev?: Int32Array, fill = 0) => {
      const next = new Int32Array(newCap);
      if (fill !== 0) next.fill(fill, oldCap);
      if (prev !== undefined) next.set(prev);
      return next;
    };
    const growU32 = (prev?: Uint32Array) => {
      const next = new Uint32Array(newCap);
      if (prev !== undefined) next.set(prev);
      return next;
    };
    const growU8 = (prev?: Uint8Array) => {
      const next = new Uint8Array(newCap);
      if (prev !== undefined) next.set(prev);
      return next;
    };

    this.slotFrom = growF64(this.slotFrom);
    this.slotTo = growF64(this.slotTo);
    this.slotValue = growF64(this.slotValue);
    this.slotVelocity = growF64(this.slotVelocity);
    this.initialVelocity = growF64(this.initialVelocity);
    this.elapsed = growF64(this.elapsed);
    this.duration = growF64(this.duration);
    this.delay = growF64(this.delay);
    this.endTime = growF64(this.endTime);
    this.speed = growF64(this.speed);
    this.frequency = growF64(this.frequency);
    this.damping = growF64(this.damping);
    this.precision = growF64(this.precision);
    this.repeat = growI32(this.repeat);
    this.flags = growU8(this.flags);
    this.slotState = growU8(this.slotState);
    this.easeIndex = growI32(this.easeIndex);
    this.generation = growU32(this.generation);

    this.colorFrom = growF64(this.colorFrom, 4);
    this.colorTo = growF64(this.colorTo, 4);
    this.colorWork = growF64(this.colorWork, 8);

    this.freeNext = growI32(this.freeNext);
    for (let i = oldCap; i < newCap - 1; i++) this.freeNext[i] = i + 1;
    this.freeNext[newCap - 1] = oldCap === 0 ? -1 : this.freeHead;
    if (oldCap > 0) this.freeHead = oldCap;

    this.activeSlots = growU32(this.activeSlots);
    this.densePos = growI32(this.densePos, -1);
    this.stepSlots = growU32(this.stepSlots);
    this.stepGens = growU32(this.stepGens);

    this.onUpdateRefs.length = newCap;
    this.customEaseRefs.length = newCap;
    this.colorOutRefs.length = newCap;
    this.handleRefs.length = newCap;
  }

  private _allocSlot(): number {
    if (this.freeHead < 0) {
      const oldCap = this._capacity;
      const nextCap = oldCap * 2;
      this._capacity = nextCap;
      this._allocateStorage(nextCap, oldCap);
    }
    const slot = this.freeHead;
    this.freeHead = this.freeNext[slot]!;
    const pos = this._activeCount++;
    this.activeSlots[pos] = slot;
    this.densePos[slot] = pos;
    const gen = (this.generation[slot]! + 1) >>> 0 || 1;
    this.generation[slot] = gen;
    this.slotState[slot] = STATE_ACTIVE;
    return slot;
  }

  private _freeSlot(slot: number, arrived: boolean): void {
    const pos = this.densePos[slot]!;
    if (pos < 0) return;
    const lastPos = --this._activeCount;
    if (pos !== lastPos) {
      const moved = this.activeSlots[lastPos]!;
      this.activeSlots[pos] = moved;
      this.densePos[moved] = pos;
    }
    this.densePos[slot] = -1;
    this.flags[slot] = 0;
    this.slotState[slot] = STATE_FREE;
    this.generation[slot] = (this.generation[slot]! + 1) >>> 0 || 1;
    this.freeNext[slot] = this.freeHead;
    this.freeHead = slot;

    const handle = this.handleRefs[slot];
    if (handle !== undefined) handle._finalValue = this.slotValue[slot]!;
    this.handleRefs[slot] = undefined;
    this.onUpdateRefs[slot] = undefined;
    this.customEaseRefs[slot] = undefined;
    this.colorOutRefs[slot] = undefined;
    handle?._settle(arrived);
  }

  to(
    from: number,
    to: number,
    onUpdate: (value: number) => void,
    timing: MotionTiming,
  ): MotionHandle {
    checkFinite(from, "from");
    checkFinite(to, "to");
    const duration = checkNonNegFinite(timing.duration, "duration");
    const delay = checkNonNegFinite(timing.delay ?? 0, "delay");
    const speed = checkNonNegFinite(timing.speed ?? 1, "speed");
    const repeat = checkRepeat(timing.repeat ?? 0);
    if (duration === 0 && repeat !== 0) {
      throw new Error("[motion] instant motion (duration === 0) cannot use repeat");
    }
    const yoyo = timing.yoyo ?? false;
    const resolved = resolveMotionEase(timing.ease, timing.curve);

    if (duration <= 0 && delay <= 0) {
      onUpdate(to);
      const handle = new SlotMotionHandle(this, 0, 0);
      handle._finalValue = to;
      handle._settle(true);
      return handle;
    }

    const slot = this._allocSlot();
    this.slotFrom[slot] = from;
    this.slotTo[slot] = to;
    this.slotValue[slot] = from;
    this.slotVelocity[slot] = 0;
    this.initialVelocity[slot] = 0;
    this.elapsed[slot] = -delay;
    this.duration[slot] = duration;
    this.delay[slot] = delay;
    this.speed[slot] = speed;
    this.repeat[slot] = repeat;
    this.easeIndex[slot] = resolved.index;
    this.flags[slot] = yoyo ? FLAG_YOYO : 0;
    this.onUpdateRefs[slot] = onUpdate;
    this.customEaseRefs[slot] = resolved.custom;
    const handle = new SlotMotionHandle(this, slot, this.generation[slot]!);
    this.handleRefs[slot] = handle;
    return handle;
  }

  spring(
    from: number,
    to: number,
    onUpdate: (value: number) => void,
    springOpts: MotionSpringOptions,
  ): SpringHandle {
    checkFinite(from, "from");
    checkFinite(to, "to");
    validateSpringOptions(springOpts, "[motion]");
    const delay = checkNonNegFinite(springOpts.delay ?? 0, "delay");
    const speed = checkNonNegFinite(springOpts.speed ?? 1, "speed");
    const initialVelocity = checkFinite(springOpts.velocity ?? 0, "velocity");
    const precision = validateSpringPrecision(
      springOpts.precision ?? DEFAULT_SPRING_PRECISION,
      "[motion]",
    );
    const hasDuration = springOpts.duration !== undefined;
    const duration = hasDuration ? checkNonNegFinite(springOpts.duration!, "duration") : 0;
    const endTime = hasDuration ? delay + duration : Infinity;
    if (hasDuration && !Number.isFinite(endTime)) {
      throw new Error(`[motion] spring endTime must be finite, got ${endTime}`);
    }
    if (hasDuration && duration <= 0 && delay <= 0) {
      onUpdate(to);
      const handle = new SlotMotionHandle(this, 0, 0);
      handle._finalValue = to;
      handle._settle(true);
      return handle;
    }

    const slot = this._allocSlot();
    this.slotFrom[slot] = from;
    this.slotTo[slot] = to;
    this.slotValue[slot] = from;
    this.slotVelocity[slot] = initialVelocity;
    this.initialVelocity[slot] = initialVelocity;
    this.elapsed[slot] = 0;
    this.duration[slot] = duration;
    this.delay[slot] = delay;
    this.endTime[slot] = endTime;
    this.speed[slot] = speed;
    this.frequency[slot] = springOpts.frequency;
    this.damping[slot] = springOpts.damping;
    this.precision[slot] = precision;
    this.repeat[slot] = 0;
    this.easeIndex[slot] = 0;
    this.flags[slot] = FLAG_SPRING | (hasDuration ? FLAG_FIXED_DURATION : 0);
    this.onUpdateRefs[slot] = onUpdate;
    const handle = new SlotMotionHandle(this, slot, this.generation[slot]!);
    this.handleRefs[slot] = handle;
    return handle;
  }

  color(
    fromRgba: ColorTuple,
    toRgba: ColorTuple,
    onUpdate: ColorUpdate,
    timing: MotionColorTiming,
  ): MotionHandle {
    validateColorTuple(fromRgba, "fromRgba");
    validateColorTuple(toRgba, "toRgba");
    validateColorOut(timing.out);
    const duration = checkNonNegFinite(timing.duration, "duration");
    const delay = checkNonNegFinite(timing.delay ?? 0, "delay");
    const speed = checkNonNegFinite(timing.speed ?? 1, "speed");
    const repeat = checkRepeat(timing.repeat ?? 0);
    if (duration === 0 && repeat !== 0) {
      throw new Error("[motion] instant motion (duration === 0) cannot use repeat");
    }
    const yoyo = timing.yoyo ?? false;
    const oklab = (timing.colorSpace ?? "oklab") === "oklab";
    const resolved = resolveMotionEase(timing.ease, timing.curve);

    if (duration <= 0 && delay <= 0) {
      const out = timing.out ?? this.scratchColor;
      dispatchColor(
        onUpdate,
        out,
        v2.clamp(toRgba[0]!, 0, 255),
        v2.clamp(toRgba[1]!, 0, 255),
        v2.clamp(toRgba[2]!, 0, 255),
        v2.clamp(toRgba[3]!, 0, 1),
      );
      const handle = new SlotMotionHandle(this, 0, 0);
      handle._settle(true);
      return handle;
    }

    const slot = this._allocSlot();
    this.slotFrom[slot] = 0;
    this.slotTo[slot] = 1;
    this.slotValue[slot] = 0;
    this.slotVelocity[slot] = 0;
    this.initialVelocity[slot] = 0;
    this.elapsed[slot] = -delay;
    this.duration[slot] = duration;
    this.delay[slot] = delay;
    this.speed[slot] = speed;
    this.repeat[slot] = repeat;
    this.easeIndex[slot] = resolved.index;
    this.flags[slot] = FLAG_COLOR | (oklab ? FLAG_OKLAB : 0) | (yoyo ? FLAG_YOYO : 0);

    const cOff = slot * 4;
    writeClampedColorEndpoints(
      fromRgba,
      toRgba,
      oklab,
      this.colorFrom,
      cOff,
      this.colorTo,
      cOff,
      this.colorWork,
      slot * 8,
    );

    this.onUpdateRefs[slot] = onUpdate;
    this.customEaseRefs[slot] = resolved.custom;
    this.colorOutRefs[slot] = timing.out;
    const handle = new SlotMotionHandle(this, slot, this.generation[slot]!);
    this.handleRefs[slot] = handle;
    return handle;
  }

  timeline(steps: readonly MotionTimelineStep[]): MotionHandle {
    const compiled = compileTimelineSteps(steps);
    const tl = new TimelineHandle(
      this,
      compiled.cues,
      compiled.finishOrder,
      compiled.totalDuration,
      this.scratchColor,
    );
    if (compiled.cues.length === 0) {
      tl._completeEmpty();
      return tl;
    }
    if (this._timelineCount === this.activeTimelines.length) {
      const nextCap = Math.max(8, this.activeTimelines.length * 2);
      this.activeTimelines.length = nextCap;
      this.stepTimelines.length = nextCap;
    }
    tl._activeIndex = this._timelineCount;
    this.activeTimelines[this._timelineCount++] = tl;
    this._liveTimelineCount++;
    return tl;
  }

  step(dt: number): void {
    if (this.stepping) {
      throw new Error("[motion] nested pool.step() calls are not allowed");
    }
    if (!(dt > 0) || !Number.isFinite(dt)) return;

    this.stepping = true;
    const slotCount = this._activeCount;
    for (let i = 0; i < slotCount; i++) {
      const slot = this.activeSlots[i]!;
      this.stepSlots[i] = slot;
      this.stepGens[i] = this.generation[slot]!;
    }

    const tlCount = this._timelineCount;
    for (let i = 0; i < tlCount; i++) {
      this.stepTimelines[i] = this.activeTimelines[i];
    }

    try {
      for (let i = 0; i < slotCount; i++) {
        const slot = this.stepSlots[i]!;
        const gen = this.stepGens[i]!;
        if (this.generation[slot] !== gen || this.slotState[slot] !== STATE_ACTIVE) continue;
        const f = this.flags[slot]!;
        if ((f & FLAG_PAUSED) !== 0) continue;
        const spd = this.speed[slot]!;
        if (spd === 0) continue;
        const delta = dt * spd;

        if ((f & FLAG_SPRING) !== 0) {
          this._stepSpringSlot(slot, delta);
        } else {
          this._stepEasedSlot(slot, delta, f);
        }
      }

      for (let i = 0; i < tlCount; i++) {
        this.stepTimelines[i]?._step(dt);
      }
    } finally {
      for (let i = 0; i < tlCount; i++) {
        this.stepTimelines[i] = undefined;
      }
      if (this.dirtyTimelineCompaction) {
        this._compactTimelines();
      }
      this.stepping = false;
    }
  }

  private _completeSpringSlot(slot: number, goal: number): void {
    this.slotValue[slot] = goal;
    this.slotVelocity[slot] = 0;
    const onUpdate = this.onUpdateRefs[slot];
    this._freeSlot(slot, true);
    onUpdate?.(goal);
  }

  private _stepSpringSlot(slot: number, delta: number): void {
    const before = this.elapsed[slot]!;
    const localTime = before + delta;
    const f = this.flags[slot]!;
    const fixed = (f & FLAG_FIXED_DURATION) !== 0;
    const delay = this.delay[slot]!;
    const endTime = this.endTime[slot]!;
    const goal = this.slotTo[slot]!;

    if (fixed && localTime >= endTime) {
      this.elapsed[slot] = endTime;
      this._completeSpringSlot(slot, goal);
      return;
    }

    this.elapsed[slot] = localTime;
    if (localTime <= delay) return;

    const activeDt = Math.max(0, localTime - Math.max(delay, before));
    const s = this.springScratch;
    s.value = this.slotValue[slot]!;
    s.velocity = this.slotVelocity[slot]!;
    if (activeDt > 0) {
      const opts = this.springOptsScratch;
      opts.frequency = this.frequency[slot]!;
      opts.damping = this.damping[slot]!;
      springStep(s, goal, opts, activeDt);
    }

    if (!fixed && isSpringAtRest(s.value, goal, s.velocity, this.precision[slot]!)) {
      this._completeSpringSlot(slot, goal);
      return;
    }

    this.slotValue[slot] = s.value;
    this.slotVelocity[slot] = s.velocity;
    this.onUpdateRefs[slot]?.(s.value);
  }

  private _stepEasedSlot(slot: number, delta: number, f: number): void {
    const reversed = (f & FLAG_REVERSED) !== 0;
    const yoyo = (f & FLAG_YOYO) !== 0;
    const duration = this.duration[slot]!;
    const repeat = this.repeat[slot]!;
    const total = repeat < 0 ? Infinity : duration * (repeat + 1);

    if (!reversed) {
      const elapsed = this.elapsed[slot]! + delta;
      const ended = elapsed >= total;
      if (!ended && elapsed <= 0) {
        this.elapsed[slot] = elapsed;
        return;
      }
      if (ended) {
        this.elapsed[slot] = total;
        const progress = yoyo && repeat % 2 === 1 ? 0 : 1;
        this._emitSlotProgress(slot, progress, f, true);
        return;
      }
      this.elapsed[slot] = elapsed;
      this._emitSlotProgress(slot, computeProgress(elapsed, duration, yoyo), f, false);
      return;
    }

    const elapsed = this.elapsed[slot]! - delta;
    if (elapsed <= 0) {
      this.elapsed[slot] = 0;
      this._emitSlotProgress(slot, 0, f, true);
      return;
    }
    this.elapsed[slot] = elapsed;
    this._emitSlotProgress(slot, computeProgress(elapsed, duration, yoyo), f, false);
  }

  private _emitSlotProgress(slot: number, progress: number, f: number, complete: boolean): void {
    const eased = evalEase(this.easeIndex[slot]!, this.customEaseRefs[slot], progress);
    const onUpdate = this.onUpdateRefs[slot];
    if ((f & FLAG_COLOR) === 0) {
      const from = this.slotFrom[slot]!;
      const to = this.slotTo[slot]!;
      const val = eased === 1 ? to : eased === 0 ? from : v2.lerpScalar(from, to, eased);
      this.slotValue[slot] = val;
      if (complete) this._freeSlot(slot, true);
      onUpdate?.(val);
      return;
    }
    const out = this.colorOutRefs[slot] ?? this.scratchColor;
    if (complete) this._freeSlot(slot, true);
    if (onUpdate !== undefined) {
      const cOff = slot * 4;
      interpolateAndDispatchColor(
        eased,
        (f & FLAG_OKLAB) !== 0,
        this.colorFrom,
        cOff,
        this.colorTo,
        cOff,
        this.colorWork,
        slot * 8,
        onUpdate as ColorUpdate,
        out,
      );
    }
  }

  clear(): void {
    for (let i = this._activeCount - 1; i >= 0; i--) {
      this._freeSlot(this.activeSlots[i]!, false);
    }
    for (let i = this._timelineCount - 1; i >= 0; i--) {
      this.activeTimelines[i]?.stop();
    }
    this._compactTimelines();
  }

  _removeTimeline(tl: TimelineHandle): void {
    if (tl._activeIndex < 0) return;
    tl._activeIndex = -1;
    this._liveTimelineCount--;
    if (this.stepping) {
      this.dirtyTimelineCompaction = true;
      return;
    }
    this._compactTimelines();
  }

  private _compactTimelines(): void {
    let write = 0;
    for (let read = 0; read < this._timelineCount; read++) {
      const item = this.activeTimelines[read];
      if (item !== undefined && item._activeIndex >= 0) {
        this.activeTimelines[write] = item;
        item._activeIndex = write;
        write++;
      }
    }
    for (let i = write; i < this._timelineCount; i++) {
      this.activeTimelines[i] = undefined;
    }
    this._timelineCount = write;
    this.dirtyTimelineCompaction = false;
  }

  _isSlotActive(slot: number, gen: number): boolean {
    return this.generation[slot] === gen && this.slotState[slot] === STATE_ACTIVE;
  }

  _pauseSlot(slot: number, gen: number): void {
    if (!this._isSlotActive(slot, gen)) return;
    this.flags[slot]! |= FLAG_PAUSED;
  }

  _resumeSlot(slot: number, gen: number): void {
    if (!this._isSlotActive(slot, gen)) return;
    this.flags[slot]! &= ~FLAG_PAUSED;
  }

  _setSlotSpeed(slot: number, gen: number, rate: number): void {
    if (!this._isSlotActive(slot, gen)) return;
    this.speed[slot] = checkNonNegFinite(rate, "speed");
  }

  _reverseSlot(slot: number, gen: number): void {
    if (!this._isSlotActive(slot, gen)) return;
    const f = this.flags[slot]!;
    if ((f & FLAG_SPRING) !== 0) {
      const oldFrom = this.slotFrom[slot]!;
      this.slotFrom[slot] = this.slotValue[slot]!;
      this.initialVelocity[slot] = this.slotVelocity[slot]!;
      this.slotTo[slot] = oldFrom;
      if (this.elapsed[slot]! >= this.delay[slot]!) {
        this.delay[slot] = 0;
        this.elapsed[slot] = 0;
        if ((f & FLAG_FIXED_DURATION) !== 0) {
          this.endTime[slot] = this.duration[slot]!;
        }
      }
      return;
    }
    this.flags[slot] = f ^ FLAG_REVERSED;
  }

  _seekSlot(slot: number, gen: number, time: number): void {
    if (!this._isSlotActive(slot, gen)) return;
    const t = checkNonNegFinite(time, "seek time");
    const f = this.flags[slot]!;
    const delay = this.delay[slot]!;

    if ((f & FLAG_SPRING) !== 0) {
      this.elapsed[slot] = t;
      const fixed = (f & FLAG_FIXED_DURATION) !== 0;
      const endTime = this.endTime[slot]!;
      const goal = this.slotTo[slot]!;
      if (fixed && t >= endTime) {
        this.slotValue[slot] = goal;
        this.slotVelocity[slot] = 0;
        this.onUpdateRefs[slot]?.(goal);
        return;
      }
      if (t <= delay) {
        const from = this.slotFrom[slot]!;
        const vel = this.initialVelocity[slot]!;
        this.slotValue[slot] = from;
        this.slotVelocity[slot] = vel;
        this.onUpdateRefs[slot]?.(from);
        return;
      }
      const s = this.springScratch;
      s.value = this.slotFrom[slot]!;
      s.velocity = this.initialVelocity[slot]!;
      const opts = this.springOptsScratch;
      opts.frequency = this.frequency[slot]!;
      opts.damping = this.damping[slot]!;
      springStep(s, goal, opts, t - delay);
      this.slotValue[slot] = s.value;
      this.slotVelocity[slot] = s.velocity;
      this.onUpdateRefs[slot]?.(s.value);
      return;
    }

    const duration = this.duration[slot]!;
    const repeat = this.repeat[slot]!;
    const total = repeat < 0 ? Infinity : duration * (repeat + 1);
    const clampedElapsed = Math.min(t - delay, total);
    this.elapsed[slot] = clampedElapsed;
    if (clampedElapsed < 0 || (duration > 0 && clampedElapsed === 0)) {
      this._emitSlotProgress(slot, 0, f, false);
      return;
    }
    const yoyo = (f & FLAG_YOYO) !== 0;
    this._emitSlotProgress(slot, computeProgress(clampedElapsed, duration, yoyo), f, false);
  }

  _finishSlot(slot: number, gen: number): void {
    if (!this._isSlotActive(slot, gen)) return;
    const f = this.flags[slot]!;

    if ((f & FLAG_SPRING) !== 0) {
      this._completeSpringSlot(slot, this.slotTo[slot]!);
      return;
    }

    const reversed = (f & FLAG_REVERSED) !== 0;
    const yoyo = (f & FLAG_YOYO) !== 0;
    const repeat = this.repeat[slot]!;
    const progress = reversed ? 0 : yoyo && repeat % 2 === 1 ? 0 : 1;
    this._emitSlotProgress(slot, progress, f, true);
  }

  _stopSlot(slot: number, gen: number): void {
    if (!this._isSlotActive(slot, gen)) return;
    this._freeSlot(slot, false);
  }

  _retargetSlot(
    slot: number,
    gen: number,
    newTo: number,
    nextOptions?: Partial<SpringOptions>,
  ): void {
    if (!this._isSlotActive(slot, gen)) return;
    if ((this.flags[slot]! & FLAG_SPRING) === 0) {
      throw new Error("[motion] retarget() is only supported on spring handles");
    }
    checkFinite(newTo, "newTo");
    if (nextOptions !== undefined) {
      const freq = nextOptions.frequency ?? this.frequency[slot]!;
      const damp = nextOptions.damping ?? this.damping[slot]!;
      validateSpringOptions({ frequency: freq, damping: damp }, "[motion]");
      this.frequency[slot] = freq;
      this.damping[slot] = damp;
    }
    // Preserve instantaneous position and velocity for exact C1 continuity and rebase the segment clock.
    this.slotFrom[slot] = this.slotValue[slot]!;
    this.initialVelocity[slot] = this.slotVelocity[slot]!;
    this.slotTo[slot] = newTo;
    if (this.elapsed[slot]! >= this.delay[slot]!) {
      this.delay[slot] = 0;
      this.elapsed[slot] = 0;
      if ((this.flags[slot]! & FLAG_FIXED_DURATION) !== 0) {
        this.endTime[slot] = this.duration[slot]!;
      }
    }
  }

  _slotValue(slot: number): number {
    return this.slotValue[slot]!;
  }

  _slotVelocity(slot: number): number {
    return this.slotVelocity[slot]!;
  }
}

/** Creates a zero-GC SoA presentation motion pool for non-ECS tweens, springs, colors, and timelines. */
export function createMotionPool(options: MotionPoolOptions = {}): MotionPool {
  return new MotionPoolImpl(options.capacity ?? DEFAULT_CAPACITY);
}
