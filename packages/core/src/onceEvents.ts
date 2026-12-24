import type { EventDef, World } from "@takten/ecs";

/**
 * How many steps back presentation follows a correction. Events older than that are too late to show, and going back
 * further is a new timeline (a replay seek, a restart) whose events are shown again. Netcode must not correct more.
 */
export const ROLLBACK_WINDOW = 40;

export type OnceHandler<T> = (ev: Readonly<T>, step: number, nth: number) => void;

export interface OnceOptions {
  /**
   * A correction often moves an event by a step or two: the late input makes the impact come a little earlier. Up to
   * this many steps from where it was shown it is still the same one and not shown again. Default 3; 0 for never.
   */
  readonly tolerance?: number;
}

type Key = string | number;

interface PendingEvent<T> {
  readonly ev: T;
  readonly step: number;
  readonly key: Key;
  readonly nth: number;
  shown?: Shown;
}

/** An event the player has seen or heard. */
class Shown {
  active = true;
  private readonly timeline: number;
  /** The step it had when it was shown. */
  readonly shownAt: number;

  constructor(
    private readonly owner: Readonly<{ timeline: number }>,
    readonly key: Key,
    /** The step it has now, after corrections. */
    public step: number,
  ) {
    this.timeline = owner.timeline;
    this.shownAt = step;
  }

  /** A committed event can outlive the rollback window, but never its timeline. */
  get live(): boolean {
    return this.active && this.timeline === this.owner.timeline;
  }
}

/**
 * Carries one listener's events from the steps to the frame, and remembers what the last steps showed.
 *
 * Going back to a step releases what was shown from there on: it no longer happened, until a step that runs again
 * claims it. An event first claims one of its own step and key, so what still happens keeps its match. Only then do the
 * others claim what is left over within the tolerance, and each can be claimed once. Events that claim nothing are new.
 *
 * Not in the Arena: it describes what the player has already seen and heard, which a restore cannot undo.
 */
export class OnceListener<T extends object> {
  private pending: PendingEvent<T>[] = [];
  private readonly fresh: PendingEvent<T>[] = [];
  timeline = 0;
  /** What happened in the current timeline, by step. */
  private shown: Shown[] = [];
  /** What does not, or not yet. */
  private readonly released = new Map<Key, Shown[]>();
  delivery: Readonly<Pick<Shown, "live" | "step">> | undefined;
  private newestStep = -1;
  private readonly tolerance: number;

  constructor(
    private readonly def: EventDef<string, T>,
    private readonly keyOf: (ev: Readonly<T>) => Key,
    private readonly fn: OnceHandler<T>,
    /** Without rollback no step runs twice, and nothing is remembered. */
    private readonly rollback: boolean,
    { tolerance = 3 }: OnceOptions,
  ) {
    if (!Number.isInteger(tolerance) || tolerance < 0 || tolerance >= ROLLBACK_WINDOW) {
      throw new RangeError(
        `[app] onceEvent "${def.name}": tolerance must be a whole number from 0 to ${ROLLBACK_WINDOW - 1}, got ${tolerance}`,
      );
    }
    this.tolerance = tolerance;
  }

  /** At the end of a step, also of one without events: what it emitted before no longer happened. */
  collect(world: World, step: number, silent = false): void {
    this.goBackTo(step);
    this.newestStep = Math.max(this.newestStep, step);
    if (silent) {
      const oldest = this.newestStep - ROLLBACK_WINDOW + 1;
      this.forget(oldest);
      world.events.peek(this.def, (pooled) => {
        if (!this.rollback || step < oldest) return;
        const key = this.keyOf(pooled);
        this.show(new Shown(this, key, step));
      });
      return;
    }
    // Without frames (a headless run) nobody takes the events.
    const first = this.pending[0];
    if (first && first.step <= step - 2 * ROLLBACK_WINDOW) {
      this.pending = this.pending.filter((p) => p.step > step - ROLLBACK_WINDOW);
    }
    let counts: Map<Key, number> | undefined;
    world.events.peek(this.def, (pooled) => {
      const ev = { ...pooled };
      const key = this.keyOf(ev);
      counts ??= new Map();
      const nth = (counts.get(key) ?? 0) + 1;
      counts.set(key, nth);
      this.pending.push({ ev, step, key, nth });
    });
  }

  /** Clears queued unshown events without invoking listener callbacks (used in `paused_idle` / `scrub_resim`). */
  discardPending(): void {
    this.pending = [];
  }

  /** Aligns shown/pending watermarks to an intentional timeline jump so scrubbing never replays past bursts. */
  onTimelineSeek(stepIndex: number): void {
    this.resetTimeline(stepIndex);
    while ((this.shown.at(-1)?.step ?? -1) >= stepIndex) this.shown.pop();
  }

  /** `stepIndex` is the number of steps completed. */
  reconcile(stepIndex: number): void {
    this.fresh.length = 0;
    this.goBackTo(stepIndex);
    const oldest = this.newestStep - ROLLBACK_WINDOW + 1;
    this.forget(oldest);
    if (this.pending.length === 0) return;

    const batch = this.pending.filter(({ step }) => step >= oldest);
    this.pending = [];
    for (const event of batch) {
      event.shown = this.claim(event.key, (s) => s.step === event.step);
    }
    for (const event of batch) {
      const { key, step } = event;
      const isNear = (s: Shown) => Math.abs(s.shownAt - step) <= this.tolerance;
      // The oldest first: events that all moved the same way then match in order.
      const claimed = event.shown ?? this.claim(key, (s) => s.step < stepIndex && isNear(s));
      if (!claimed && this.released.get(key)?.some(isNear)) {
        // A frame in the middle of a correction: the step of that one may still have it when it runs again.
        this.pending.push(event);
        continue;
      }
      if (claimed) claimed.step = step;
      if (this.rollback) {
        event.shown = claimed ?? new Shown(this, key, step);
        this.show(event.shown);
      }
      if (!claimed) this.fresh.push(event);
    }
  }

  dispatch(): void {
    if (this.fresh.length === 0) return;
    try {
      for (const { ev, step, nth, shown } of this.fresh) {
        this.delivery = shown;
        this.fn(ev, step, nth);
      }
    } finally {
      this.delivery = undefined;
      this.fresh.length = 0;
    }
  }

  /** Keeps `shown` in order: an event that had to wait comes after those of later steps. */
  private show(shown: Shown): void {
    shown.active = true;
    let at = this.shown.length;
    while (at > 0 && (this.shown[at - 1] as Shown).step > shown.step) at--;
    this.shown.splice(at, 0, shown);
  }

  /** Takes the released one that was shown first among those that fit. */
  private claim(key: Key, fits: (shown: Shown) => boolean): Shown | undefined {
    const list = this.released.get(key);
    if (!list) return undefined;
    let best: Shown | undefined;
    for (const s of list) if (fits(s) && (!best || s.shownAt < best.shownAt)) best = s;
    if (best) list.splice(list.indexOf(best), 1);
    return best;
  }

  private resetTimeline(step: number): void {
    this.timeline++;
    this.newestStep = step - 1;
    this.pending.length = 0;
    this.fresh.length = 0;
    this.released.clear();
  }

  private goBackTo(step: number): void {
    if (step <= this.newestStep - ROLLBACK_WINDOW) {
      this.resetTimeline(step);
      this.shown.length = 0;
      return;
    }
    while ((this.pending.at(-1)?.step ?? -1) >= step) this.pending.pop();
    while ((this.shown.at(-1)?.step ?? -1) >= step) {
      const shown = this.shown.pop() as Shown;
      shown.active = false;
      const list = this.released.get(shown.key);
      if (list) list.push(shown);
      else this.released.set(shown.key, [shown]);
    }
  }

  private forget(oldest: number): void {
    if ((this.shown[0]?.step ?? oldest) < oldest) {
      this.shown = this.shown.filter((s) => s.step >= oldest);
    }
    for (const [key, list] of this.released) {
      const kept = list.filter((s) => s.step >= oldest);
      if (kept.length === 0) this.released.delete(key);
      else if (kept.length < list.length) this.released.set(key, kept);
    }
  }
}
