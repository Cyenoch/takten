import { DataReader } from "@takten/assets";

import { readEffect, type ParticleEffect, type ParticleEffectDef } from "./effect";
import { checkedNames } from "./namedCurves";

/** Ages are rounded, so a particle can still be there in the frame in which the next one takes its place. */
const ROUNDING = 1e-6;

/** How many of something that comes every `every` seconds are alive at once if each stays `life` seconds. */
const overlapping = (life: number, every: number): number =>
  life + ROUNDING < 0 ? 0 : Math.floor((life + ROUNDING) / every) + 1;

/** Particles alive at once, whatever `max` is, if each lives its longest and the emitter's `amount` is 1. */
export function mostAlive(effect: ParticleEffect, countScale = 1): number {
  const { lifetime, duration, loop } = effect;
  const rate = effect.rate * countScale;
  const life = lifetime.min + Math.max(0, lifetime.span);
  const steady = rate > 0 ? overlapping(life, 1 / rate) : 0;
  const bursts = effect.bursts.flatMap(({ at, count, times, every }) =>
    Array.from({ length: times }, (_, i) => ({
      at: at + i * every,
      count: Math.round(count * countScale),
    })),
  );
  const played = bursts.filter(({ at }) => at < duration);
  /** Those from `start` on that come before the first of them is gone. */
  const together = (start: number) =>
    played.reduce((sum, { at, count }) => {
      if (!loop && at < start) return sum;
      const wait = at < start ? at + duration - start : at - start;
      return sum + count * overlapping(life - wait, loop ? duration : Infinity);
    }, 0);
  const most = Math.max(0, ...played.map(({ at }) => together(at)));
  return most + (loop ? steady : Math.min(steady, Math.floor(rate * duration + ROUNDING)));
}

/** The `max` with which an effect never leaves out a particle; its own if the rate follows from it. */
export function neededMax(def: ParticleEffectDef): number {
  if (def.rate === undefined && !def.bursts?.length) return def.max;
  return mostAlive(readEffect(new DataReader(def, "effect"), checkedNames, true));
}
