import { detExp, v2 } from "@takten/math";
import type { ProjectionKind } from "./replicas";

/** Client monotonic milliseconds. The tick anchor is independent of the last drawn view. */
export class PredictionClock {
  private readonly stepMs: number;
  private readonly interval: number;
  private readonly samples: { rtt: number; offset: number }[] = [];
  private readonly ranked = new Float64Array(8);
  private readonly offsets = new Float64Array(8);
  private readonly delays = new Float64Array(128);
  private readonly arrivals = new Float64Array(128).fill(-Infinity);
  private readonly ordered = new Float64Array(128);
  private next = 0;
  private recomputeAt = Infinity;
  private targetOffset = 0;
  private anchor = 0;
  private sent = 0;
  private received = -Infinity;
  private sampled = -Infinity;
  private downlink = 0;
  private queue = 0;
  private adjusted = -Infinity;
  private outside = 0;
  private feedback = -Infinity;
  offsetMs?: number;
  inputSpeed = 1;
  serverTick = 0;
  displayTick = 0;
  bufferMs: number;
  private allowance = 0;
  private extraJitter = 0;
  constructor(stepRate: number, snapshotRate: number) {
    this.stepMs = 1000 / stepRate;
    this.interval = 1000 / snapshotRate;
    this.bufferMs = Math.min(120, 1.5 * this.interval);
  }
  reset(heldTick = 0) {
    this.displayTick = heldTick;
    this.samples.length = this.next = this.outside = this.serverTick = 0;
    this.offsetMs = undefined;
    this.recomputeAt = Infinity;
    this.arrivals.fill(-Infinity);
    this.allowance = this.extraJitter = 0;
    this.sampled = this.received = this.adjusted = this.feedback = -Infinity;
    this.inputSpeed = 1;
    this.bufferMs = Math.min(120, 1.5 * this.interval);
  }
  observe(sample: { rtt: number; offset: number }) {
    if (this.samples.length === 32) this.samples.shift();
    this.samples.push(sample);
    // Select the lowest RTT quartile, preferring newer samples in a tie.
    const count = Math.ceil(this.samples.length / 4);
    this.ranked.fill(Infinity);
    this.offsets.fill(Infinity);
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const current = this.samples[i]!;
      let j = count;
      while (j && current.rtt < this.ranked[j - 1]!) {
        if (j < count) {
          this.ranked[j] = this.ranked[j - 1]!;
          this.offsets[j] = this.offsets[j - 1]!;
        }
        j--;
      }
      if (j < count) {
        this.ranked[j] = current.rtt;
        this.offsets[j] = current.offset;
      }
    }
    this.offsets.sort();
    this.targetOffset = (this.offsets[(count - 1) >> 1]! + this.offsets[count >> 1]!) / 2;
    if (this.offsetMs === undefined) {
      this.offsetMs = this.targetOffset;
      this.downlink = sample.rtt / 2;
      if (this.received !== -Infinity) this.sent = this.received + this.offsetMs - this.downlink;
    }
  }
  snapshot(
    tick: number,
    sentAt: number,
    received: number,
    queuedTicks: number,
    projection: ProjectionKind = "delta",
  ) {
    // A baseline owns no samples before its tick. Within a timeline, an
    // extrapolated frame may already have advanced past that boundary.
    if (projection === "initial") this.displayTick = tick;
    if (projection === "resync") this.displayTick = Math.max(tick, this.displayTick);
    const elapsed = received - this.received;
    if (this.received !== -Infinity && tick > this.anchor) {
      const i = this.next++ & 127;
      this.arrivals[i] = received;
      this.recomputeAt = -Infinity;
      this.delays[i] = Math.max(0, elapsed - (tick - this.anchor) * this.stepMs);
    }
    this.queue =
      elapsed >= 250
        ? queuedTicks
        : this.queue + (queuedTicks - this.queue) * (1 - detExp(-elapsed / 250));
    this.anchor = tick;
    this.received = received;
    if (this.offsetMs !== undefined) {
      const local = received + this.offsetMs;
      this.sent = Math.floor(local) + ((sentAt - Math.floor(local)) | 0);
      const age = Math.max(0, local - this.sent);
      this.downlink += 0.1 * (age - this.downlink);
    }
    this.feedback = received;
    if (this.adjusted === -Infinity) this.adjusted = received;
  }
  estimate(now: number) {
    if (this.received === -Infinity) return 0;
    const age = this.offsetMs === undefined ? now - this.received : now + this.offsetMs - this.sent;
    return this.anchor + Math.max(0, age) / this.stepMs;
  }
  sample(now: number, reduced = false) {
    if (this.offsetMs !== undefined)
      this.offsetMs += v2.clamp(this.targetOffset - this.offsetMs, -0.5, 0.5);
    if (this.received === -Infinity) return;
    if (
      this.offsetMs !== undefined &&
      now - this.feedback <= 250 &&
      this.feedback > this.adjusted &&
      now - this.adjusted >= 100
    ) {
      const error = this.queue >= 1 && this.queue <= 2 ? 0 : 1.5 - this.queue;
      this.outside = error ? this.outside + 1 : 0;
      const limit = this.outside >= 3 ? 0.03 : 0.01;
      const target = 1 + v2.clamp(0.012 * error, -limit, limit);
      this.inputSpeed += v2.clamp(target - this.inputSpeed, -0.01, 0.01);
      this.adjusted = now;
    }
    if (now > this.recomputeAt) {
      let n = 0;
      this.recomputeAt = Infinity;
      for (let i = 0; i < Math.min(this.next, 128); i++) {
        const expires = this.arrivals[i]! + 2000;
        if (now > expires) continue;
        this.recomputeAt = Math.min(this.recomputeAt, expires);
        this.ordered[n++] = this.delays[i]!;
      }
      this.ordered.fill(Infinity, n);
      this.ordered.sort();
      const jitter = n ? this.ordered[Math.ceil(n * 0.95) - 1]! : 0;
      this.extraJitter = Math.min(35, jitter);
    }
    this.allowance = reduced ? 35 : Math.max(0, this.allowance - (now - this.sampled) * 0.035);
    this.bufferMs = Math.min(120, 1.5 * this.interval + Math.max(this.extraJitter, this.allowance));
    const locked = this.offsetMs !== undefined;
    this.serverTick = this.estimate(now);
    const target = Math.max(
      0,
      this.serverTick - (this.bufferMs + (locked ? this.downlink : 0)) / this.stepMs,
    );
    const elapsed = Math.max(0, now - this.sampled) / this.stepMs;
    this.displayTick =
      this.sampled === -Infinity || this.displayTick === 0
        ? Math.max(target, this.displayTick)
        : v2.clamp(target, this.displayTick + 0.95 * elapsed, this.displayTick + 1.05 * elapsed);
    this.sampled = now;
  }
}
