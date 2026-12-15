import type { SoundLevel } from "@takten/audio";

/** Seconds. */
export interface Trim {
  readonly start: number;
  readonly duration: number;
}

/** Where the sound lies in its buffer; undefined if it fills it. Encoders put silence around it, which some hosts keep. */
export function trimOf(level: SoundLevel | undefined, buffer: AudioBuffer): Trim | undefined {
  if (!level || buffer.duration <= level.duration + 0.001) return undefined;
  const { duration, delay } = level;
  return { start: Math.min(delay, buffer.duration - duration), duration };
}
