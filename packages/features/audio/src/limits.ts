import type { VoiceId } from "./device";

/**
 * Many equal sounds at once are not heard as many, only as loud and distorted. Beyond `count` starts within `seconds`
 * a new one is not started; the last one becomes louder instead.
 */
export interface SoundLimit {
  /** Default 4. */
  readonly count?: number;
  /** Default 0.05. */
  readonly seconds?: number;
  /** How much louder than the loudest of them the last one gets at most, default 1.6. */
  readonly boost?: number;
}

/** The starts that count against one limit. */
export class LimitWindow {
  private readonly count: number;
  private readonly seconds: number;
  private readonly boost: number;
  private starts: number[] = [];
  private latest: VoiceId | undefined;
  private loudest = 0;
  /** Of the latest voice and what was merged into it: unrelated sounds add up by the square of their volume. */
  private energy = 0;

  constructor(name: string, { count = 4, seconds = 0.05, boost = 1.6 }: SoundLimit) {
    if (!(count >= 1 && seconds > 0 && boost >= 1)) {
      throw new Error(
        `[audio] limit of ${name}: count and boost must be at least 1 and seconds above 0, got ${count}, ${boost}, ${seconds}`,
      );
    }
    this.count = count;
    this.seconds = seconds;
    this.boost = boost;
  }

  isFull(now: number): boolean {
    this.starts = this.starts.filter((at) => now - at < this.seconds);
    return this.starts.length >= this.count;
  }

  started(now: number, voice: VoiceId, volume: number): void {
    this.starts.push(now);
    this.latest = voice;
    this.loudest = volume;
    this.energy = volume ** 2;
  }

  /** The voice that stands for the new sound, and how loud it is now. */
  merge(volume: number): { readonly voice: VoiceId; readonly volume: number } | undefined {
    if (this.latest === undefined) return undefined;
    this.loudest = Math.max(this.loudest, volume);
    this.energy += volume ** 2;
    const merged = Math.min(Math.sqrt(this.energy), this.loudest * this.boost);
    return { voice: this.latest, volume: merged };
  }

  reset(): void {
    this.starts.length = 0;
    this.latest = undefined;
    this.loudest = 0;
    this.energy = 0;
  }
}
