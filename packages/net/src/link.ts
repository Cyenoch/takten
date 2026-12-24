import { MalformedMessage } from "./bytes";
import { MAX_MESSAGE_BYTES, type Timing } from "./protocol";

const CLOCK_MASK = 0xffffffff;
/** Weight of a new sample in the smoothed round trip. */
const SMOOTHING = 0.1;

/** Allows `perSecond` of something, and ten times as much at once after a pause or a network hiccup. */
export class RateLimit {
  private tokens: number;
  private refilledAt: number;

  constructor(
    readonly perSecond: number,
    now: number,
  ) {
    this.tokens = perSecond * 10;
    this.refilledAt = now;
  }

  /** False if it is too much. */
  take(now: number): boolean {
    const earned = ((now - this.refilledAt) / 1000) * this.perSecond;
    this.tokens = Math.min(this.perSecond * 10, this.tokens + earned) - 1;
    this.refilledAt = now;
    return this.tokens >= 0;
  }
}

/** What both ends track about the machine at the other end. */
export class Link {
  /** Smoothed round trip in milliseconds, including the time a message waits for a frame. */
  rtt: number | undefined;
  /** Seconds of our own frames without a message. A pause of this machine does not count against the peer. */
  silentFor = 0;
  /** Per seat: the first step the peer still needs, and the first one not sent yet. */
  readonly acked: number[];
  readonly sent: number[];
  private readonly messages: RateLimit;
  private lastSentAt: number | undefined;
  private lastReceivedAt = 0;
  private echoes?: Float64Array;
  measurement?: { rtt: number; offset: number };
  private nextEcho = 0;
  private matched = -Infinity;

  /** Only accepted predicted packets participate in the four-timestamp estimator. */
  sentTiming(now: number) {
    this.echoes ??= new Float64Array(64).fill(NaN);
    this.echoes[this.nextEcho++ & 63] = Math.floor(now);
  }
  resetTiming() {
    this.echoes?.fill(NaN);
    this.measurement = undefined;
    this.matched = -Infinity;
    this.lastSentAt = this.rtt = undefined;
  }
  matchTiming(timing: Timing, received: number) {
    if (!this.echoes || timing.echoAge >= 0xffff) return;
    const c3 = Math.floor(received);
    const elapsed = (c3 - timing.echo) | 0;
    const c0 = c3 - elapsed;
    if (elapsed < timing.echoAge || elapsed >= 60000 || c0 <= this.matched) return;
    const index = this.echoes.indexOf(c0);
    if (index < 0 || this.echoes.indexOf(c0, index + 1) >= 0) return;
    const fromClient = (timing.sentAt - timing.echoAge - c0) | 0;
    const toClient = (timing.sentAt - c3) | 0;
    const rtt = elapsed - timing.echoAge;
    if (fromClient - toClient !== rtt || toClient === -0x80000000) return;
    this.matched = c0;
    return { rtt, offset: (fromClient + toClient) / 2 };
  }

  constructor(seats: number, messagesPerSecond: number, now: number) {
    this.acked = Array.from({ length: seats }, () => 0);
    this.sent = Array.from({ length: seats }, () => 0);
    this.messages = new RateLimit(messagesPerSecond, now);
  }

  /** Call it for every message before reading it. */
  accept(bytes: Uint8Array, now: number): void {
    this.silentFor = 0;
    if (!this.messages.take(now)) throw new MalformedMessage("too many messages");
    if (bytes.length > MAX_MESSAGE_BYTES) throw new MalformedMessage("the message is too large");
  }

  resetStreams(step: number): void {
    this.acked.fill(step);
    this.sent.fill(step);
  }

  /** Where to continue sending: lost messages are repeated until acknowledged, a lossless transport repeats nothing. */
  sendFrom(seat: number, lossy: boolean): number {
    const acked = this.acked[seat] as number;
    return lossy ? acked : Math.max(acked, this.sent[seat] as number);
  }

  acknowledge(seat: number, step: number): void {
    this.acked[seat] = Math.max(this.acked[seat] as number, step);
  }

  timing(step: number, now: number): Timing {
    return {
      step,
      sentAt: now & CLOCK_MASK,
      echo: this.lastSentAt ?? 0,
      echoAge: this.lastSentAt === undefined ? 0xffff : Math.min(0xffff, now - this.lastReceivedAt),
    };
  }

  /** Returns false for a message that a newer one has overtaken. */
  receiveTiming(timing: Timing, now: number, matchedOnly = false): boolean {
    this.measurement = undefined;
    if (this.lastSentAt !== undefined && ((timing.sentAt - this.lastSentAt) | 0) < 0) return false;
    this.lastSentAt = timing.sentAt;
    this.lastReceivedAt = now;
    this.measurement = matchedOnly ? this.matchTiming(timing, now) : undefined;
    const sample = matchedOnly
      ? (this.measurement?.rtt ?? -1)
      : ((now & CLOCK_MASK) - timing.echo - timing.echoAge) | 0;
    if (timing.echoAge < 0xffff && sample >= 0 && sample < 60_000) {
      this.rtt = this.rtt === undefined ? sample : this.rtt + (sample - this.rtt) * SMOOTHING;
    }
    return true;
  }
}
