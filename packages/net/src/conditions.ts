export interface NetworkConditions {
  /** One way, in milliseconds. */
  readonly latency: number;
  /** Up to this many milliseconds more, different for each message. */
  readonly jitter: number;
  /** Share of unreliable messages that never arrive, 0 to 1. Reliable ones arrive late instead. */
  readonly loss: number;
  /** Share of unreliable messages that are held back until later ones have passed. */
  readonly reorder: number;
  /** Share of unreliable messages that arrive twice. */
  readonly duplicate: number;
  /** Bytes per second that get through. What is sent faster waits. */
  readonly bandwidth: number;
}

export const PERFECT: NetworkConditions = {
  latency: 0,
  jitter: 0,
  loss: 0,
  reorder: 0,
  duplicate: 0,
  bandwidth: Infinity,
};

/** One direction between two machines. Decides when messages arrive; reliable ones never overtake each other. */
export class Lane {
  /** When the last reliable message arrives. */
  private reliableUntil = 0;
  /** When everything sent so far has passed the narrowest place. */
  private busyUntil = 0;

  constructor(private readonly random: () => number) {}

  /** The times at which a message sent now arrives: none if it is lost, two if it is doubled. */
  arrivals(now: number, conditions: NetworkConditions, reliable: boolean, bytes: number): number[] {
    const { latency, jitter, loss, reorder, duplicate, bandwidth } = conditions;
    this.busyUntil = Math.max(this.busyUntil, now) + (bytes / bandwidth) * 1000;
    const lost = this.random() < loss;
    if (lost && !reliable) return [];
    let at = this.busyUntil + latency + this.random() * jitter;
    if (reliable) {
      // Sent again after the sender noticed; later reliable messages wait for it.
      if (lost) at += 2 * latency + jitter;
      this.reliableUntil = Math.max(at, this.reliableUntil);
      return [this.reliableUntil];
    }
    if (this.random() < reorder) at += latency + jitter + 20;
    return this.random() < duplicate ? [at + this.random() * 20, at] : [at];
  }
}

interface Waiting<T> {
  readonly at: number;
  readonly item: T;
}

/** What is on its way, in the order of arrival. Of two that arrive at the same time, the one added first comes first. */
export class ArrivalQueue<T> {
  private readonly waiting: Waiting<T>[] = [];

  /** When the next one arrives. */
  get next(): number | undefined {
    return this.waiting[0]?.at;
  }

  add(at: number, item: T): void {
    let index = this.waiting.length;
    while (index > 0 && (this.waiting[index - 1] as Waiting<T>).at > at) index--;
    this.waiting.splice(index, 0, { at, item });
  }

  /** Removes the next one if it has arrived by `now`. */
  take(now: number): Waiting<T> | undefined {
    return (this.next ?? Infinity) <= now ? this.waiting.shift() : undefined;
  }
}
