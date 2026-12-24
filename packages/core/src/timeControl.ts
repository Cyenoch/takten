/** Real seconds that freezes may take out of any second, so that a hail of hits does not stop the game. */
const FREEZE_BUDGET = 0.2;
const EPSILON = 1e-9;
/** Real seconds over which an easing scale counts as even. */
const EASE_PART = 1 / 240;

export interface TimeHold {
  release(): void;
}

export interface SlowMotion {
  /** 0 to 1. */
  readonly scale: number;
  /** Real seconds at `scale`. */
  readonly seconds: number;
  /** Real seconds after that until time runs normally again. Default 0. */
  readonly easeOut?: number;
  /** Pure curve from 0 to 1 over recovery, returning a value in [0, 1]. Default linear. */
  readonly ease?: (progress: number) => number;
}

interface TimedRequest {
  /** Real seconds until the end, recovery included. */
  left: number;
}

interface RunningSlow extends TimedRequest {
  readonly scale: number;
  readonly easeOut: number;
  readonly ease: SlowMotion["ease"];
}

function request<T>(requests: Set<T>, value: T): TimeHold {
  requests.add(value);
  return { release: () => void requests.delete(value) };
}

const expired: TimeHold = { release() {} };

/**
 * How fast the simulation runs. Pause, hit-stop and slow motion each make a request with its own end; the slowest one
 * applies. A request ends by real time, also while the game stands still.
 *
 * For single player. With a stepper of its own (netcode) the simulation always runs at full speed.
 */
export class TimeControl {
  private readonly holds = new Set<{ readonly scale: number }>();
  private readonly slows = new Set<RunningSlow>();
  private readonly freezes = new Set<TimedRequest>();
  /** Real seconds so far. */
  private now = 0;
  /** When time stood still because of `freeze`, during the last second. */
  private frozen: { readonly from: number; readonly to: number }[] = [];
  private ignored = false;
  private readonly frameParts: number[] = [];
  private framePartsUsed = 0;

  private recordPart(real: number, scaled: number): void {
    this.frameParts[this.framePartsUsed++] = real;
    this.frameParts[this.framePartsUsed++] = scaled;
  }

  /** Visit constant-speed intervals of the last playing frame in chronological order.
   * A freeze consumes real time with zero scaled time. No requests are re-evaluated.
   */
  forEachFramePart(visit: (real: number, scaled: number, last: boolean) => void): void {
    const parts = this.frameParts;
    const end = this.framePartsUsed;
    for (let i = 0; i < end; i += 2) visit(parts[i]!, parts[i + 1]!, i + 2 === end);
  }

  /** The scale that applies now, 0 to 1. */
  get scale(): number {
    if (this.ignored) return 1;
    return this.freezes.size > 0 && this.freezeBudget() > EPSILON ? 0 : this.slowest(0);
  }

  private pauses = 0;
  private pauseHolds = 0;

  /** Changes on entering or leaving an explicit pause, including between frames. */
  get pauseGeneration(): number {
    return this.pauses;
  }

  /** Until `release()`: 0 pauses the game. */
  hold(scale: number): TimeHold {
    if (scale !== 0) return request(this.holds, { scale: checked("hold: scale", scale, 1) });
    const pause = { scale };
    if (this.pauseHolds++ === 0 && !this.ignored) this.pauses++;
    this.holds.add(pause);
    return {
      release: () => {
        if (this.holds.delete(pause) && --this.pauseHolds === 0 && !this.ignored) this.pauses++;
      },
    };
  }

  /**
   * Stands still for a moment, e.g. 0.05 seconds on a hit. Requests that overlap do not add up, and together they take
   * at most 0.2 seconds out of any second: whatever exceeds that is cut off.
   */
  freeze({ seconds }: { readonly seconds: number }): TimeHold {
    const left = checked("freeze: seconds", seconds);
    return left > EPSILON ? request(this.freezes, { left }) : expired;
  }

  slow({ scale, seconds, easeOut = 0, ease }: SlowMotion): TimeHold {
    checked("slow: easeOut", easeOut);
    const slow = {
      scale: checked("slow: scale", scale, 1),
      easeOut,
      ease,
      left: checked("slow: seconds", seconds) + easeOut,
    };
    return slow.left > EPSILON ? request(this.slows, slow) : expired;
  }

  /** @internal A stepper decides how many steps run, so requests have no effect. */
  ignore(ignored: boolean): void {
    this.ignored = ignored;
  }

  /** @internal Real time passes. Returns how much of it the game gets; a request may end in the middle. */
  advance(realSeconds: number): number {
    this.framePartsUsed = 0;
    if (this.ignored || realSeconds === 0) this.recordPart(realSeconds, realSeconds);
    let left = realSeconds;
    let scaled = 0;
    while (left > 0) {
      let freezeLeft = 0;
      for (const freeze of this.freezes) freezeLeft = Math.max(freezeLeft, freeze.left);
      const freeze = freezeLeft > 0 ? Math.min(freezeLeft, this.freezeBudget()) : 0;
      if (freeze > EPSILON) {
        const part = Math.min(left, freeze);
        if (!this.ignored) this.recordPart(part, 0);
        this.frozen.push({ from: this.now, to: this.now + part });
        this.pass(part);
        left -= part;
        continue;
      }
      this.freezes.clear();
      let part = left;
      for (const slow of this.slows) {
        const untilEase = slow.left - slow.easeOut;
        part = Math.min(part, untilEase > EPSILON ? untilEase : Math.min(slow.left, EASE_PART));
      }
      const gameSeconds = part * this.slowest(part / 2);
      if (!this.ignored) this.recordPart(part, gameSeconds);
      scaled += gameSeconds;
      this.pass(part);
      left -= part;
    }
    return this.ignored ? realSeconds : scaled;
  }

  /** The slowest hold or slow motion, `later` seconds from now. */
  private slowest(later: number): number {
    let scale = 1;
    for (const hold of this.holds) scale = Math.min(scale, hold.scale);
    for (const slow of this.slows) {
      const left = slow.left - later;
      const progress = left < slow.easeOut ? 1 - left / slow.easeOut : 0;
      const eased =
        progress > 0 && slow.ease ? checked("slow: ease result", slow.ease(progress), 1) : progress;
      scale = Math.min(scale, slow.scale + (1 - slow.scale) * eased);
    }
    return scale;
  }

  private freezeBudget(): number {
    const since = this.now - 1;
    this.frozen = this.frozen.filter(({ to }) => to > since);
    let used = 0;
    for (const { from, to } of this.frozen) used += to - Math.max(from, since);
    return FREEZE_BUDGET - used;
  }

  private pass(seconds: number): void {
    this.now += seconds;
    for (const freeze of this.freezes) {
      freeze.left -= seconds;
      if (freeze.left <= EPSILON) this.freezes.delete(freeze);
    }
    for (const slow of this.slows) {
      slow.left -= seconds;
      if (slow.left <= EPSILON) this.slows.delete(slow);
    }
  }
}

function checked(name: string, value: number, max = Infinity): number {
  if (!Number.isFinite(value) || value < 0 || value > max) {
    const range = max === Infinity ? "0 or more" : `from 0 to ${max}`;
    throw new RangeError(`[app] time.${name} must be ${range}, got ${value}`);
  }
  return value;
}
