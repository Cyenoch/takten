import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import { detAtan2, detHypot, mat2d, multiplyColors, WHITE, type Mat2d } from "@takten/math";

import { readColors, type ParticleEffect } from "./effect";
import { paramAt, Roll, roll, windAt, type ParticleColumns } from "./kernel";
import { heightAt, liftVelocityAt } from "./lift";
import type { ParticleLift } from "./playEffect";
import type { ParticleTrails } from "./trails";

/** One group of particles as a renderer needs it. The object stays the same from frame to frame. */
export interface ParticleView {
  /** The emitter, for draw order and parallax. It may be gone already. */
  entity: EntityId;
  effect: ParticleEffect;
  columns: ParticleColumns;
  base: number;
  count: number;
  /** Particle units to world units. */
  matrix: Readonly<Mat2d>;
  /** Size of the emitter, for particles that live in world space. */
  scale: number;
  /** Size multiplier applied to the particle picture. */
  sizeScale: number;
  /** Seconds the positions are ahead of what this frame shows. */
  ahead: number;
  /** `EmitterState.clock`, and the emitter in the particles' units: only needed if `ahead` is not 0. */
  clock: number;
  originX: number;
  originY: number;
  tint: number;
  alpha: number;
  layer: number;
  zIndex: number;
  visible: boolean;
  /** The ribbons of an effect with `trail`. They can be there when `count` is 0. */
  trails: ParticleTrails | undefined;
  /** Optional vertical projection for presentation bursts. */
  lift?: ParticleLift;
}

export const IDENTITY: Readonly<Mat2d> = mat2d.identity();

export function createView(effect: ParticleEffect, columns: ParticleColumns): ParticleView {
  return {
    entity: NULL_ENTITY,
    effect,
    columns,
    base: 0,
    count: 0,
    matrix: IDENTITY,
    scale: 1,
    sizeScale: 1,
    ahead: 0,
    clock: 0,
    originX: 0,
    originY: 0,
    tint: 0xffffff,
    alpha: 1,
    layer: 0,
    zIndex: 0,
    visible: true,
    trails: undefined,
  };
}

/** Mean scale of a matrix. */
export const sizeOf = (m: Readonly<Mat2d>): number => Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));

export interface ParticleLook {
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
  /** 0xRRGGBBAA. */
  color: number;
  /** Index into `effect.textures`. */
  frame: number;
}

/** Turns the colour wheel by `turns`, keeping the brightness. */
function shiftHue(color: number, turns: number): number {
  const angle = turns * 2 * Math.PI;
  const cos = Math.cos(angle);
  const third = (1 - cos) / 3;
  const root = Math.sin(angle) / Math.sqrt(3);
  const r = color >>> 24;
  const g = (color >>> 16) & 0xff;
  const b = (color >>> 8) & 0xff;
  const mix = (p: number, q: number, s: number) => {
    const value = p * (cos + third) + q * (third - root) + s * (third + root);
    return Math.min(255, Math.max(0, Math.round(value)));
  };
  return ((mix(r, g, b) << 24) | (mix(g, b, r) << 16) | (mix(b, r, g) << 8) | (color & 0xff)) >>> 0;
}

function frameOf(e: ParticleEffect, seed: number, age: number, t: number): number {
  const n = e.textures.length;
  if (n <= 1) return 0;
  if (e.frames === "life") return Math.min(n - 1, Math.floor(t * n));
  const first = Math.floor(roll(seed, Roll.Frame) * n);
  return e.frames === "random" ? first : Math.floor(age * e.frames) % n;
}

const wind = { x: 0, y: 0 };

/** Takes back the part of the last step that this frame does not show yet. */
function goBack(out: ParticleLook, view: ParticleView, row: number, seed: number, t: number): void {
  const { effect: e, columns: c, ahead } = view;
  const { x, y } = out;
  let vx = c.vx[row] as number;
  let vy = c.vy[row] as number;
  // Both move particles without being part of their velocity.
  if (e.turbulence) {
    windAt(wind, e.turbulence, seed, t, x, y, view.clock);
    vx += wind.x;
    vy += wind.y;
  }
  const turn = paramAt(e.orbit, seed, Roll.Orbit, t) * 2 * Math.PI;
  out.x = x - (vx - turn * (y - view.originY)) * ahead;
  out.y = y - (vy + turn * (x - view.originX)) * ahead;
}

const velocity = { x: 0, y: 0 };

function projectedVelocity(view: ParticleView, row: number): void {
  const { columns, lift, matrix } = view;
  velocity.x = columns.vx[row]!;
  velocity.y = columns.vy[row]!;
  if (!lift) return;
  const { a, b, c, d } = matrix;
  const determinant = a * d - b * c;
  if (determinant === 0) return;
  const vertical = liftVelocityAt(lift, columns.seed[row]!, columns.age[row]!);
  velocity.x += (c * vertical) / determinant;
  velocity.y -= (a * vertical) / determinant;
}

/** Stopped particles retain the last moving pose, even across ticks that nobody renders. */
export function rememberHeadings(view: ParticleView): void {
  const { heading } = view.columns;
  if (!heading) return;
  for (let i = view.base; i < view.base + view.count; i++) {
    projectedVelocity(view, i);
    if (velocity.x !== 0 || velocity.y !== 0) heading[i] = detAtan2(velocity.y, velocity.x);
  }
}

/** Everything about particle `i` (0 to `count` - 1) that follows from its age and seed. */
export function particleLook(out: ParticleLook, view: ParticleView, i: number): ParticleLook {
  const { effect: e, columns: c } = view;
  const row = view.base + i;
  const age = c.age[row] as number;
  const t = age / (c.life[row] as number);
  const seed = c.seed[row] as number;
  out.x = c.x[row] as number;
  out.y = c.y[row] as number;
  if (view.ahead !== 0) goBack(out, view, row, seed, t);
  if (view.lift) {
    const height = heightAt(view.lift, seed, age);
    // Convert the world-up offset back into the particle's local coordinates.
    const { a, b, c, d } = view.matrix;
    const determinant = a * d - b * c;
    if (determinant !== 0) {
      out.x += (c * height) / determinant;
      out.y -= (a * height) / determinant;
    }
  }
  let stretch = 0;
  const rotation = c.rotation[row]!;
  out.rotation = rotation;
  if (e.faceVelocity || e.velocityStretch > 0) {
    // Simulation particles have no presentation history.
    let heading = c.heading?.[row] ?? NaN;
    if (!c.heading || e.velocityStretch > 0) {
      projectedVelocity(view, row);
      if (!c.heading && (velocity.x !== 0 || velocity.y !== 0)) {
        heading = detAtan2(velocity.y, velocity.x);
      }
      if (e.velocityStretch > 0) stretch = detHypot(velocity.x, velocity.y) * e.velocityStretch;
    }
    if (!Number.isNaN(heading)) out.rotation = e.velocityStretch > 0 ? heading : rotation + heading;
  }
  const scale = paramAt(e.scale, seed, Roll.Scale, t) * view.scale * view.sizeScale;
  out.scaleX = scale * paramAt(e.scaleX, seed, Roll.ScaleX, t) * (1 + stretch);
  out.scaleY = scale * paramAt(e.scaleY, seed, Roll.ScaleY, t);
  let color = e.color ? readColors(e.color, t) : WHITE;
  if (e.startColor) {
    color = multiplyColors(color, readColors(e.startColor, roll(seed, Roll.StartColor)));
  }
  const hue = paramAt(e.hue, seed, Roll.Hue, t);
  if (hue !== 0) color = shiftHue(color, hue);
  const alpha = Math.min(1, paramAt(e.alpha, seed, Roll.Alpha, t));
  out.color = ((color & 0xffffff00) | Math.round((color & 0xff) * alpha)) >>> 0;
  out.frame = frameOf(e, seed, age, t);
  return out;
}
