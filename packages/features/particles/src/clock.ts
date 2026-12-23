import { HZ } from "./program/emission";

/** One requested sample can drive several batches at different completed ticks. */
export class ParticleClock {
  target = -1;
  private sampleTicks = 0;
  private rate = 1;

  sample(
    seconds: number,
    boundary: "inclusive" | "exclusive",
    clockRate: number,
    maxTick = Number.MAX_SAFE_INTEGER,
    stoppedAt?: number,
  ) {
    const exact = seconds * HZ;
    const tick = boundary === "exclusive" ? Math.ceil(exact - 1e-9) - 1 : Math.floor(exact + 1e-9);
    if (stoppedAt !== undefined && tick < stoppedAt)
      throw new Error("Cannot rewind a stopped particle scene");
    if (seconds < 0 || !Number.isSafeInteger(tick) || tick > maxTick)
      throw new RangeError("[particles] invalid sample time in seconds: " + seconds);
    if (!Number.isFinite(clockRate) || clockRate <= 0)
      throw new RangeError("[particles] expected positive finite clock rate");
    this.target = tick;
    this.sampleTicks = exact;
    this.rate = clockRate;
  }

  /** Real ticks from the next update to this sample, plus one so zero means idle. */
  pending(tick: number): number {
    if (tick >= this.target) return 0;
    return 1 + Math.max(0, this.sampleTicks - (tick + 1)) / this.rate;
  }
}
