/**
 * An AudioParam that moves to its target: in a straight line, or by equal ratios (`exponential`), which is how pitch is
 * heard. Computes its own current value: browsers disagree on whether `param.value` follows a running automation, and a
 * fade that starts from the wrong value is an audible jump.
 */
export class Ramp {
  private readonly param: AudioParam;
  private readonly exponential: boolean;
  private from: number;
  private to: number;
  private startAt = 0;
  private endAt = 0;

  constructor(param: AudioParam, value: number, exponential = false) {
    this.param = param;
    this.exponential = exponential;
    this.from = value;
    this.to = value;
    param.value = value;
  }

  reset(value: number) {
    this.param.cancelScheduledValues(0);
    this.param.value = this.from = this.to = value;
    this.startAt = this.endAt = 0;
  }

  /** A future move preserves any glide already in progress. */
  moveTo(value: number, at: number, seconds: number): void {
    const current = this.valueAt(at);
    const { param } = this;
    param.cancelScheduledValues(at);
    // Cancelling took the end of the old move with it.
    if (at > this.startAt && at <= this.endAt) this.rampTo(current, at);
    param.setValueAtTime(current, at);
    this.from = current;
    this.to = value;
    this.startAt = at;
    this.endAt = at + seconds;
    this.rampTo(value, this.endAt);
  }

  /** Amount accumulated under a linear ramp between two times. */
  area(from: number, to: number): number {
    const middle = Math.max(from, Math.min(to, this.endAt));
    return (
      (middle - from) * (this.valueAt(from) + this.valueAt(middle)) * 0.5 + (to - middle) * this.to
    );
  }

  /** Time to accumulate `amount` on a linear ramp of nonnegative rates. */
  timeFor(amount: number, now: number): number {
    if (amount <= 0) return now;
    const left = Math.max(0, this.endAt - now);
    const initial = this.valueAt(now);
    const during = left * (initial + this.to) * 0.5;
    if (amount >= during) {
      if (amount === during) return now + left;
      return now + left + (amount - during) / this.to;
    }
    const acceleration = (this.to - initial) / left;
    // Solve the integrated linear ramp for elapsed time without subtracting nearly equal speeds.
    const final = Math.sqrt(initial * initial + 2 * acceleration * amount);
    return now + (2 * amount) / (initial + final);
  }

  /** Reschedules a separate trim envelope without changing the voice's volume ramp. */
  endBy(end: number, now: number, seconds: number): void {
    const start = end - seconds;
    if (start > now) this.moveTo(1, now, Math.min(seconds, start - now));
    if (Number.isFinite(end)) this.moveTo(0, Math.max(now, start), Math.min(seconds, end - now));
  }

  private rampTo(value: number, at: number): void {
    if (this.exponential) this.param.exponentialRampToValueAtTime(value, at);
    else this.param.linearRampToValueAtTime(value, at);
  }

  private valueAt(at: number): number {
    if (at >= this.endAt) return this.to;
    if (at <= this.startAt) return this.from;
    const part = (at - this.startAt) / (this.endAt - this.startAt);
    if (this.exponential) return this.from * (this.to / this.from) ** part;
    return this.from + (this.to - this.from) * part;
  }
}
