import { DET_EXP_MIN, detAtan2, detCos, detExp, detSin, v2, type Mat2d } from "@takten/math";

import { readTable, type Param, type ParticleEffect } from "./effect";
import { turbulenceAt } from "./turbulence";

/**
 * One value per particle. An emitter owns the rows from `base` on: its own arrays in the presentation, a
 * component's in the simulation.
 */
export interface ParticleColumns {
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly rotation: Float32Array;
  /** Last visible heading of presentation particles, when their look follows velocity. */
  readonly heading?: Float64Array;
  readonly age: Float32Array;
  readonly life: Float32Array;
  /** Every other random property of a particle follows from this. */
  readonly seed: Uint32Array;
}

/** Everything else an emitter has to remember. */
export interface EmitterState {
  /** Particles alive; they are the first rows, oldest first. */
  count: number;
  /** Seconds into the emission cycle. */
  time: number;
  /** Part of the next particle already due. */
  carry: number;
  /** Seconds played in all, for turbulence that drifts. */
  clock: number;
}

export interface ParticleRandom {
  nextU32(): number;
}

/** Where a particle met a wall, and the wall's unit normal, pointing back at the particle. */
export interface ParticleHit {
  x: number;
  y: number;
  nx: number;
  ny: number;
}

/** Walls of the world that particles bounce off. Only reads: it never changes what it is asked about. */
export interface ParticleWalls {
  /** The first wall on the way from (x0, y0) to (x1, y1), in world units: fills `hit` and returns true. */
  cast(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    layers: number | undefined,
    hit: ParticleHit,
  ): boolean;
}

/** What an emitter needs besides its effect and state. */
export interface KernelOptions {
  /** Asked before each new particle; the simulation passes none, so it never loses one. */
  readonly allow?: () => boolean;
  readonly release?: () => void;
  /** For effects with `collision.walls`. */
  readonly walls?: ParticleWalls;
  readonly speedScale?: number;
  readonly velocityScaleX?: number;
  readonly velocityScaleY?: number;
  /** Overrides `effect.spread` half-angle in radians when defined. */
  readonly spread?: number;
  readonly spreadScale?: number;
  /** A single presentation burst can drop remaining requests as soon as its capacity is exhausted. */
  readonly stopOnFull?: boolean;
  /** Presentation-only observer of a particle's movement. */
  readonly onMove?: (row: number, age: number, dt: number, fromX: number, fromY: number) => void;
}

/** How far from a wall a particle that hit it is put, so that the next cast does not start inside it. */
const SKIN = 1e-3;

/** Called with the place and velocity of every particle that ends. */
export type DeathSink = (x: number, y: number, vx: number, vy: number, row: number) => void;

export interface EmissionCopy {
  readonly kernel: ParticleKernel;
  readonly at: Readonly<Mat2d>;
  readonly previous: Mat2d;
  readonly onDeath: DeathSink | undefined;
}

/** Copies share one emission clock. Each still has its own motion, seed and deaths. */
export interface EmissionBatch {
  readonly copies: readonly EmissionCopy[];
  admit(count: number): readonly EmissionCopy[];
}

/** Which random number of a particle is meant. The order is part of how effects look; append only. */
export const Roll = {
  Lifetime: 0,
  ShapeA: 1,
  ShapeB: 2,
  Spread: 3,
  Speed: 4,
  Acceleration: 5,
  Radial: 6,
  Tangential: 7,
  Damping: 8,
  Orbit: 9,
  Rotation: 10,
  Spin: 11,
  Scale: 12,
  Alpha: 13,
  Hue: 14,
  StartColor: 15,
  Frame: 16,
  ScaleX: 17,
  ScaleY: 18,
  Turbulence: 19,
  Lift: 20,
} as const;

/** A number in [0, 1) that depends only on the particle and what it is for, so it need not be stored. */
export function roll(seed: number, what: number): number {
  let h = Math.imul(seed ^ Math.imul(what + 1, 0x9e3779b9), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function paramAt(p: Param, seed: number, what: number, t: number): number {
  const value = p.span === 0 ? p.min : p.min + p.span * roll(seed, what);
  return p.table ? value * readTable(p.table, t) : value;
}

/** Velocity that turbulence adds to a particle at (x, y). */
export function windAt(
  out: { x: number; y: number },
  { strength, size, driftX, driftY }: NonNullable<ParticleEffect["turbulence"]>,
  seed: number,
  t: number,
  x: number,
  y: number,
  clock: number,
): void {
  turbulenceAt(out, (x - driftX * clock) / size, (y - driftY * clock) / size);
  const speed = paramAt(strength, seed, Roll.Turbulence, t);
  out.x *= speed;
  out.y *= speed;
}

const isZero = (p: Param): boolean => p.min === 0 && p.span === 0;

/** Longest stretch moved at once; longer ones are split so that fast particles do not overshoot walls. */
const MAX_TICK = 1 / 20;
export function prewarmTicks(seconds: number): number {
  return Math.ceil(seconds / (1 / 30));
}

/**
 * Emits and moves the particles of one emitter at a time. The presentation and the simulation run this same code,
 * so it uses only deterministic math and takes its random numbers from outside.
 */
export class ParticleKernel {
  private effect!: ParticleEffect;
  private base = 0;
  private state!: EmitterState;
  private random!: ParticleRandom;
  private allow: (() => boolean) | undefined;
  private release: (() => void) | undefined;
  private walls: ParticleWalls | undefined;
  private onMove: KernelOptions["onMove"];
  private speedScale = 1;
  private velocityScaleX = 1;
  private velocityScaleY = 1;
  private spread: number | undefined;
  private spreadScale = 1;
  private stopOnFull = false;
  private readonly hit: ParticleHit = { x: 0, y: 0, nx: 0, ny: 0 };
  /** Velocity of the particle being moved, while it bounces. */
  private readonly velocity = { x: 0, y: 0 };
  private forces = false;
  private readonly planes: number[] = [];
  /** x, y, strength, radius in the particles' units. */
  private readonly attractors: number[] = [];
  private readonly wind = { x: 0, y: 0 };
  private readonly start = { x: 0, y: 0, nx: 1, ny: 0 };

  constructor(private readonly columns: ParticleColumns) {}

  get remaining(): number {
    return this.effect.max - this.state.count;
  }

  select(
    effect: ParticleEffect,
    base: number,
    state: EmitterState,
    random: ParticleRandom,
    {
      allow,
      release,
      walls,
      onMove,
      speedScale = 1,
      velocityScaleX = 1,
      velocityScaleY = 1,
      spread,
      spreadScale = 1,
      stopOnFull = false,
    }: KernelOptions = {},
  ): this {
    this.effect = effect;
    this.base = base;
    this.state = state;
    this.random = random;
    this.allow = allow;
    this.release = release;
    this.walls = effect.walls ? walls : undefined;
    this.onMove = onMove;
    this.speedScale = speedScale;
    this.velocityScaleX = velocityScaleX;
    this.velocityScaleY = velocityScaleY;
    this.spread = spread;
    this.spreadScale = spreadScale;
    this.stopOnFull = stopOnFull;
    this.forces = !(
      isZero(effect.acceleration) &&
      isZero(effect.radial) &&
      isZero(effect.tangential)
    );
    return this;
  }

  /** Runs `prewarm` seconds with the emitter standing still at `at`. */
  prewarm(at: Readonly<Mat2d>, amount: number, onDeath?: DeathSink, batch?: EmissionBatch): void {
    const ticks = prewarmTicks(this.effect.prewarm);
    for (let i = 0; i < ticks; i++) {
      this.tick(this.effect.prewarm / ticks, at, at, 0, 1, amount, onDeath, batch);
    }
  }

  /**
   * Advances by `dt` while the emitter goes from `from` to `to` (both unused in `local` space).
   * `amount` scales the emission; 0 only lets the living particles finish.
   */
  advance(
    dt: number,
    from: Readonly<Mat2d>,
    to: Readonly<Mat2d>,
    amount: number,
    onDeath?: DeathSink,
    batch?: EmissionBatch,
  ): void {
    const ticks = Math.ceil(dt / MAX_TICK);
    for (let i = 0; i < ticks; i++) {
      this.tick(dt / ticks, from, to, i / ticks, (i + 1) / ticks, amount, onDeath, batch);
    }
    if (batch)
      for (const copy of batch.copies)
        if (copy.previous !== copy.at) Object.assign(copy.previous, copy.at);
  }

  /** Emits the bursts due at the start, where `at` is and with age 0, so they show before any time passes. */
  emitStart(at: Readonly<Mat2d>, amount: number, batch?: EmissionBatch): void {
    const { effect, state } = this;
    if (state.time !== 0 || amount <= 0) return;
    let total = 0;
    for (const burst of effect.bursts) {
      if (burst.at !== 0) continue;
      const times = burst.every === 0 ? burst.times : 1;
      const count = Math.round(burst.count * amount) * times;
      if (batch) {
        total += count;
        continue;
      }
      for (let i = 0; i < count; i++) {
        const row = this.spawn();
        if (row < 0 && this.stopOnFull) break;
        if (row >= 0 && !effect.local) this.toWorld(row, at, at, 1, 0, 0);
      }
    }
    if (batch && total > 0) this.emitBatch(batch, total, 0);
    // Just after the start, so that the next tick does not emit them again.
    state.time = Number.MIN_VALUE;
  }

  /** Emits `count` particles at a point, apart from the emission cycle. */
  emitAt(x: number, y: number, vx: number, vy: number, count: number): void {
    for (let i = 0; i < count; i++) {
      const at = this.spawn();
      if (at < 0) return;
      this.columns.x[at] = (this.columns.x[at] as number) + x;
      this.columns.y[at] = (this.columns.y[at] as number) + y;
      this.columns.vx[at] = (this.columns.vx[at] as number) + vx;
      this.columns.vy[at] = (this.columns.vy[at] as number) + vy;
    }
  }

  private tick(
    dt: number,
    from: Readonly<Mat2d>,
    to: Readonly<Mat2d>,
    f0: number,
    f1: number,
    amount: number,
    onDeath: DeathSink | undefined,
    batch?: EmissionBatch,
  ): void {
    const { effect } = this;
    const ox = effect.local ? 0 : v2.lerpScalar(from.tx, to.tx, f1);
    const oy = effect.local ? 0 : v2.lerpScalar(from.ty, to.ty, f1);
    if (batch) {
      for (const copy of batch.copies) {
        const { at } = copy;
        copy.kernel.moveRows(
          dt,
          at,
          effect.local ? 0 : at.tx,
          effect.local ? 0 : at.ty,
          copy.onDeath,
        );
      }
    } else {
      this.moveRows(dt, to, ox, oy, onDeath);
    }
    if (amount > 0) this.emit(dt, from, to, f0, f1, amount, ox, oy, batch);
  }

  private moveRows(
    dt: number,
    to: Readonly<Mat2d>,
    ox: number,
    oy: number,
    onDeath?: DeathSink,
  ): void {
    const { state, base, columns: c } = this;
    state.clock += dt;
    this.placePlanes(to, ox, oy);
    this.placeAttractors(to, ox, oy);

    // Survivors move up and keep their order, so the drawing order does not jump.
    let kept = base;
    for (let i = base, end = base + state.count; i < end; i++) {
      if (!this.move(i, dt, ox, oy)) {
        this.release?.();
        onDeath?.(c.x[i] as number, c.y[i] as number, c.vx[i] as number, c.vy[i] as number, i);
        continue;
      }
      if (kept !== i) this.copyRow(i, kept);
      kept++;
    }
    state.count = kept - base;
  }

  private emit(
    dt: number,
    from: Readonly<Mat2d>,
    to: Readonly<Mat2d>,
    f0: number,
    f1: number,
    amount: number,
    ox: number,
    oy: number,
    batch?: EmissionBatch,
  ): void {
    const { effect, state } = this;
    const { duration, loop, bursts } = effect;
    const rate = effect.rate * amount;
    const inherit = effect.local ? 0 : effect.inheritVelocity / dt;
    const evx = (to.tx - from.tx) * (f1 - f0) * inherit;
    const evy = (to.ty - from.ty) * (f1 - f0) * inherit;

    // Bursts may be unsorted, repeated or coincide with each other and the steady rate.
    let waves: Map<number, number> | undefined;
    let left = dt;
    while (left > 0 && (loop || state.time < duration)) {
      const step = Math.min(left, duration - state.time);
      const t0 = state.time;
      const t1 = step < left ? duration : t0 + step;
      for (const burst of bursts) {
        for (let k = 0; k < burst.times; k++) {
          const at = burst.at + k * burst.every;
          if (at < t0 || at >= t1) continue;
          const asked = Math.round(burst.count * amount);
          const count = this.stopOnFull ? Math.min(effect.max, asked) : asked;
          const late = left - (at - t0);
          if (batch) {
            if (count > 0) {
              waves ??= new Map();
              waves.set(late, (waves.get(late) ?? 0) + count);
            }
            continue;
          }
          const fraction = v2.lerpScalar(f1, f0, late / dt);
          for (let i = 0; i < count; i++) {
            if (!this.emitOne(late, from, to, fraction, evx, evy, ox, oy) && this.stopOnFull) break;
          }
        }
      }
      if (rate > 0) {
        const due = state.carry + rate * step;
        const whole = Math.floor(due);
        const count = this.stopOnFull ? Math.min(whole, effect.max) : whole;
        for (let i = 1; i <= count; i++) {
          const late = Math.max(0, left - (i - state.carry) / rate);
          if (batch) {
            if (waves) waves.set(late, (waves.get(late) ?? 0) + 1);
            else
              this.emitBatch(batch, 1, late, v2.lerpScalar(f1, f0, late / dt), inherit * (f1 - f0));
            continue;
          }
          if (
            !this.emitOne(late, from, to, v2.lerpScalar(f1, f0, late / dt), evx, evy, ox, oy) &&
            this.stopOnFull
          )
            break;
        }
        state.carry = due - whole;
      }
      left -= step;
      state.time = loop && t1 >= duration ? 0 : t1;
    }
    if (batch && waves) {
      for (const [late, count] of [...waves].sort(([a], [b]) => b - a)) {
        this.emitBatch(batch, count, late, v2.lerpScalar(f1, f0, late / dt), inherit * (f1 - f0));
      }
    }
  }

  private emitBatch(
    batch: EmissionBatch,
    count: number,
    late: number,
    fraction = 1,
    inherit = 0,
  ): void {
    const { local } = this.effect;
    for (const { kernel, at, previous } of batch.admit(count)) {
      const births = Math.min(kernel.remaining, count);
      const vx = (at.tx - previous.tx) * inherit;
      const vy = (at.ty - previous.ty) * inherit;
      for (let j = 0; j < births; j++) {
        kernel.emitOne(late, previous, at, fraction, vx, vy, local ? 0 : at.tx, local ? 0 : at.ty);
      }
    }
  }

  /** Emits a particle where the emitter was `late` seconds before the end of this tick. */
  private emitOne(
    late: number,
    from: Readonly<Mat2d>,
    to: Readonly<Mat2d>,
    fraction: number,
    evx: number,
    evy: number,
    ox: number,
    oy: number,
  ): boolean {
    const at = this.spawn();
    if (at < 0) return false;
    if (!this.effect.local) this.toWorld(at, from, to, fraction, evx, evy);
    if (late > 0 && !this.move(at, late, ox, oy)) {
      this.state.count--;
      this.release?.();
    }
    return true;
  }

  /** Adds a particle in the emitter's own units and returns its row, or -1 when there is no room. */
  private spawn(): number {
    const { effect: e, state, columns: c, start } = this;
    // The seed is drawn even without room, so `max` does not change the particles after this one.
    const seed = this.random.nextU32();
    if (state.count >= e.max || (this.allow && !this.allow())) return -1;
    const i = this.base + state.count++;
    this.pickStart(seed);
    const spread = this.spread ?? e.spread;
    const turn = e.direction + (2 * roll(seed, Roll.Spread) - 1) * spread * this.spreadScale;
    const cos = detCos(turn);
    const sin = detSin(turn);
    const speed = paramAt(e.speed, seed, Roll.Speed, 0) * this.speedScale;
    const dx = e.outward ? start.nx : 1;
    const dy = e.outward ? start.ny : 0;
    c.seed[i] = seed;
    c.x[i] = start.x;
    c.y[i] = start.y;
    c.vx[i] = (dx * cos - dy * sin) * speed * (e.local ? this.velocityScaleX : 1);
    c.vy[i] = (dx * sin + dy * cos) * speed * (e.local ? this.velocityScaleY : 1);
    c.rotation[i] = paramAt(e.rotation, seed, Roll.Rotation, 0);
    if (c.heading) c.heading[i] = NaN;
    c.age[i] = 0;
    c.life[i] = paramAt(e.lifetime, seed, Roll.Lifetime, 0);
    return i;
  }

  /** Picks a point of the shape and the direction away from it there. */
  private pickStart(seed: number): void {
    const { start: s } = this;
    const { shape, lineLengths } = this.effect;
    const a = roll(seed, Roll.ShapeA);
    const b = roll(seed, Roll.ShapeB);
    switch (shape.kind) {
      case "point":
      case "circle": {
        const angle = a * 2 * Math.PI;
        s.nx = detCos(angle);
        s.ny = detSin(angle);
        const outer = shape.kind === "circle" ? shape.radius : 0;
        const inner = shape.kind === "circle" ? (shape.inner ?? 0) : 0;
        // The root spreads them evenly over the area instead of crowding the middle.
        const radius = Math.sqrt(v2.lerpScalar(inner * inner, outer * outer, b));
        s.x = s.nx * radius;
        s.y = s.ny * radius;
        return;
      }
      case "rect": {
        const { width: w, height: h } = shape;
        if (shape.edge) {
          const along = a * 2 * (w + h);
          const onX = along < 2 * w;
          const side = along < w || (!onX && along - 2 * w < h) ? -1 : 1;
          const t = (onX ? along % w : (along - 2 * w) % h) - (onX ? w : h) / 2;
          s.x = onX ? t : (side * w) / 2;
          s.y = onX ? (side * h) / 2 : t;
          s.nx = onX ? 0 : side;
          s.ny = onX ? side : 0;
          return;
        }
        s.x = (a - 0.5) * w;
        s.y = (b - 0.5) * h;
        const length = Math.sqrt(s.x * s.x + s.y * s.y);
        s.nx = length > 0 ? s.x / length : 1;
        s.ny = length > 0 ? s.y / length : 0;
        return;
      }
      case "line": {
        const { points } = shape;
        const at = a * (lineLengths[lineLengths.length - 1] as number);
        let i = 0;
        while (i < lineLengths.length - 1 && (lineLengths[i] as number) <= at) i++;
        const before = i === 0 ? 0 : (lineLengths[i - 1] as number);
        const length = (lineLengths[i] as number) - before;
        const [x0, y0, x1, y1] = points.slice(2 * i, 2 * i + 4) as [number, number, number, number];
        const t = length > 0 ? (at - before) / length : 0;
        s.x = v2.lerpScalar(x0, x1, t);
        s.y = v2.lerpScalar(y0, y1, t);
        // To the left of the way the line runs, which is outside for a clockwise outline.
        s.nx = length > 0 ? (y1 - y0) / length : 1;
        s.ny = length > 0 ? (x0 - x1) / length : 0;
        return;
      }
      case "points": {
        const { points, normals = points } = shape;
        const i = 2 * Math.floor((a * points.length) / 2);
        s.x = points[i] as number;
        s.y = points[i + 1] as number;
        s.nx = normals[i] as number;
        s.ny = normals[i + 1] as number;
      }
    }
  }

  private toWorld(
    i: number,
    from: Readonly<Mat2d>,
    to: Readonly<Mat2d>,
    f: number,
    evx: number,
    evy: number,
  ): void {
    const { columns: c } = this;
    const x = c.x[i] as number;
    const y = c.y[i] as number;
    const vx = c.vx[i] as number;
    const vy = c.vy[i] as number;
    c.x[i] = to.a * x + to.c * y + v2.lerpScalar(from.tx, to.tx, f);
    c.y[i] = to.b * x + to.d * y + v2.lerpScalar(from.ty, to.ty, f);
    c.vx[i] = (to.a * vx + to.c * vy) * this.velocityScaleX + evx;
    c.vy[i] = (to.b * vx + to.d * vy) * this.velocityScaleY + evy;
    if (to.b !== 0 || to.a < 0) c.rotation[i] = (c.rotation[i] as number) + detAtan2(to.b, to.a);
  }

  /** Moves one particle; false when it has ended. (ox, oy) is the emitter in the particle's units. */
  private move(i: number, dt: number, ox: number, oy: number): boolean {
    const { effect: e, columns: c } = this;
    const before = c.age[i] as number;
    const life = c.life[i] as number;
    const expires = before + dt >= life;
    if (expires) {
      if (!this.onMove) return false;
      dt = life - before;
      if (dt <= 0) return false;
    }
    const age = before + dt;
    c.age[i] = age;
    const t = age / life;
    const seed = c.seed[i] as number;
    const fromX = c.x[i] as number;
    const fromY = c.y[i] as number;
    let x = fromX;
    let y = fromY;
    let vx = c.vx[i] as number;
    let vy = c.vy[i] as number;

    let ax = e.gravityX;
    let ay = e.gravityY;
    if (this.forces) {
      const speed = Math.sqrt(vx * vx + vy * vy);
      if (speed > 0) {
        const along = paramAt(e.acceleration, seed, Roll.Acceleration, t) / speed;
        ax += vx * along;
        ay += vy * along;
      }
      const rx = x - ox;
      const ry = y - oy;
      const distance = Math.sqrt(rx * rx + ry * ry);
      if (distance > 0) {
        const radial = paramAt(e.radial, seed, Roll.Radial, t) / distance;
        const tangential = paramAt(e.tangential, seed, Roll.Tangential, t) / distance;
        ax += rx * radial - ry * tangential;
        ay += ry * radial + rx * tangential;
      }
    }
    const { attractors } = this;
    for (let k = 0; k < attractors.length; k += 4) {
      const dx = (attractors[k] as number) - x;
      const dy = (attractors[k + 1] as number) - y;
      const distance = Math.sqrt(dx * dx + dy * dy);
      const radius = attractors[k + 3] as number;
      if (distance === 0 || distance >= radius) continue;
      const pull = ((attractors[k + 2] as number) * (1 - distance / radius)) / distance;
      ax += dx * pull;
      ay += dy * pull;
    }
    const damping = isZero(e.damping) ? 0 : paramAt(e.damping, seed, Roll.Damping, t);
    let dx: number;
    let dy: number;
    if (e.dampingMode === "exponential") {
      const rate = Math.max(0, damping);
      const decay = rate * dt;
      // Below this exponent the velocity underflows its float32 storage.
      const keep = -decay < DET_EXP_MIN ? 0 : detExp(-decay);
      let travel: number;
      let accelerationTravel: number;
      if (decay < 1e-3) {
        // Taylor expansions avoid cancellation and include the zero-drag limit.
        travel = dt * (1 - decay * (1 / 2 - decay * (1 / 6 - decay / 24)));
        accelerationTravel = dt * dt * (1 / 2 - decay * (1 / 6 - decay * (1 / 24 - decay / 120)));
      } else {
        travel = (1 - keep) / rate;
        accelerationTravel = (dt - travel) / rate;
      }
      dx = vx * travel + ax * accelerationTravel;
      dy = vy * travel + ay * accelerationTravel;
      vx = vx * keep + ax * travel;
      vy = vy * keep + ay * travel;
    } else {
      vx += ax * dt;
      vy += ay * dt;
      if (damping !== 0) {
        const lost = damping * dt;
        const speed = Math.sqrt(vx * vx + vy * vy);
        const keep = speed > lost ? 1 - lost / speed : 0;
        vx *= keep;
        vy *= keep;
      }
      dx = vx * dt;
      dy = vy * dt;
    }
    if (!isZero(e.orbit)) {
      const angle = paramAt(e.orbit, seed, Roll.Orbit, t) * 2 * Math.PI * dt;
      const cos = detCos(angle);
      const sin = detSin(angle);
      const rx = x - ox;
      const ry = y - oy;
      x = ox + rx * cos - ry * sin;
      y = oy + rx * sin + ry * cos;
    }
    x += dx;
    y += dy;
    if (e.turbulence) {
      const { wind } = this;
      windAt(wind, e.turbulence, seed, t, fromX, fromY, this.state.clock);
      x += wind.x * dt;
      y += wind.y * dt;
    }

    let alive = true;
    const v = this.velocity;
    v.x = vx;
    v.y = vy;
    for (let k = 0; k < this.planes.length; k += 4) {
      const nx = this.planes[k + 2] as number;
      const ny = this.planes[k + 3] as number;
      const depth =
        (x - (this.planes[k] as number)) * nx + (y - (this.planes[k + 1] as number)) * ny;
      if (depth >= 0) continue;
      x -= depth * nx;
      y -= depth * ny;
      if (e.kill) alive = false;
      this.bounce(nx, ny);
    }
    const { hit } = this;
    if (this.walls?.cast(fromX, fromY, x, y, e.layers, hit)) {
      x = hit.x + hit.nx * SKIN;
      y = hit.y + hit.ny * SKIN;
      if (e.kill) alive = false;
      this.bounce(hit.nx, hit.ny);
    }
    c.x[i] = x;
    c.y[i] = y;
    c.vx[i] = v.x;
    c.vy[i] = v.y;
    if (!isZero(e.spin)) {
      c.rotation[i] = (c.rotation[i] as number) + paramAt(e.spin, seed, Roll.Spin, t) * dt;
    }
    this.onMove?.(i, before, dt, fromX, fromY);
    return alive && !expires;
  }

  /** Turns `velocity` away from a wall with this normal, if it goes into it. */
  private bounce(nx: number, ny: number): void {
    const { effect: e, velocity: v } = this;
    const into = v.x * nx + v.y * ny;
    if (into >= 0) return;
    const slide = 1 - e.friction;
    v.x = (v.x - into * nx) * slide - into * e.bounce * nx;
    v.y = (v.y - into * ny) * slide - into * e.bounce * ny;
  }

  /** The effect's walls as x, y, normal x, normal y in the particles' units. */
  private placePlanes(to: Readonly<Mat2d>, ox: number, oy: number): void {
    const { planes, effect } = this;
    planes.length = 0;
    for (const { x, y, normal } of effect.planes) {
      const [nx, ny] = normal;
      if (effect.local) {
        planes.push(x, y, nx, ny);
        continue;
      }
      // Normals turn with the inverse transpose, or they would lean over under an uneven scale.
      const side = to.a * to.d - to.b * to.c < 0 ? -1 : 1;
      const wx = (to.d * nx - to.b * ny) * side;
      const wy = (to.a * ny - to.c * nx) * side;
      const length = Math.sqrt(wx * wx + wy * wy);
      // An emitter scaled to nothing has no walls.
      if (length === 0) continue;
      planes.push(to.a * x + to.c * y + ox, to.b * x + to.d * y + oy, wx / length, wy / length);
    }
  }

  private placeAttractors(to: Readonly<Mat2d>, ox: number, oy: number): void {
    const { attractors, effect } = this;
    attractors.length = 0;
    for (const { x, y, strength, radius } of effect.attractors) {
      if (effect.local) attractors.push(x, y, strength, radius);
      else {
        const size = Math.sqrt(Math.abs(to.a * to.d - to.b * to.c));
        const [px, py] = [to.a * x + to.c * y + ox, to.b * x + to.d * y + oy];
        attractors.push(px, py, strength, radius * size);
      }
    }
  }

  private copyRow(from: number, to: number): void {
    const { columns: c } = this;
    c.x[to] = c.x[from] as number;
    c.y[to] = c.y[from] as number;
    c.vx[to] = c.vx[from] as number;
    c.vy[to] = c.vy[from] as number;
    c.rotation[to] = c.rotation[from] as number;
    if (c.heading) c.heading[to] = c.heading[from]!;
    c.age[to] = c.age[from] as number;
    c.life[to] = c.life[from] as number;
    c.seed[to] = c.seed[from] as number;
  }
}
