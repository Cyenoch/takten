import { MalformedMessage } from "./bytes";

/** States go out this fast, for all peers together: other traffic has to get through, and a relay has its limits. */
export const STATE_BYTES_PER_SECOND = 512 * 1024;
const PART_BYTES = 2 * 1024;
/** Each part is one message, and so is its confirmation. */
export const STATE_PARTS_PER_SECOND = STATE_BYTES_PER_SECOND / PART_BYTES;
const FIRST_BURST = 4 * PART_BYTES;
const LARGEST_BURST = 64 * 1024;
/** Milliseconds from one burst to the next. */
const EVERY = 100;
/** A frame that comes a little early still counts. */
const EARLY = 8;
/** A burst that takes up to `QUICK` milliseconds to pass is followed by a larger one, others by one that takes `WANTED`. */
const QUICK = 60;
const WANTED = 70;
/** A burst that takes longer holds up nobody else: the peer is gone, or does not confirm. */
const GIVES_WAY_AFTER = 1000;

interface Burst {
  readonly bytes: number;
  /** Bytes of the state up to its end. */
  readonly end: number;
  readonly sentAt: number;
  /** When its first part was confirmed. */
  beganAt: number | undefined;
}

/**
 * Sends a state in bursts that pass before the next one. Input waits behind a burst, and when it waits for long everybody
 * stands still. How long a burst takes shows in the time between the confirmations of its first and its last part. The
 * time until they arrive says less, because jitter and loss look the same as a full line.
 */
export class StateTransfer {
  private sent = 0;
  private arrived = 0;
  private burstBytes = FIRST_BURST;
  /** What is left to send of the current burst. */
  private left = 0;
  private lastBurstAt = -Infinity;
  private readonly onTheWay: Burst[] = [];
  /** The shortest time until a part was confirmed. */
  private quickest = Infinity;

  private readonly length: number;
  /** Gone as soon as everything was sent. */
  private packed: Uint8Array | undefined;

  constructor(packed: Uint8Array) {
    this.packed = packed;
    this.length = packed.length;
  }

  /** Something was sent and not confirmed. */
  get isWaiting(): boolean {
    return this.sent > this.arrived;
  }

  /**
   * All transfers share the line of this machine, so their bursts pass one by one. The one with the largest goes first:
   * slow lines make bursts small, and would hold up all others for as long as they take.
   */
  goesBefore(other: StateTransfer, now: number): boolean {
    const newest = this.onTheWay.at(-1);
    if (newest && now - newest.sentAt < GIVES_WAY_AFTER) return true;
    return other.left === 0 && this.hasNext && this.burstBytes > other.burstBytes;
  }

  /** It has another burst, and no more on the way than the distance explains: those would wait somewhere. */
  private get hasNext(): boolean {
    const most = Math.min(5, this.quickest / EVERY) + 0.5;
    return this.packed !== undefined && this.onTheWay.length <= most;
  }

  get hasArrived(): boolean {
    return this.arrived === this.length;
  }

  /** The next part, or undefined if it has to wait. */
  next(now: number): Uint8Array | undefined {
    const { packed } = this;
    if (!packed) return undefined;
    if (this.left === 0) {
      if (now - this.lastBurstAt < EVERY - EARLY || !this.hasNext) return undefined;
      const bytes = Math.min(this.burstBytes, this.length - this.sent);
      this.left = bytes;
      this.lastBurstAt = now;
      this.onTheWay.push({ bytes, end: this.sent + bytes, sentAt: now, beganAt: undefined });
    }
    const length = Math.min(PART_BYTES, this.left);
    const part = packed.subarray(this.sent, this.sent + length);
    this.sent += length;
    this.left -= length;
    if (this.sent === this.length) this.packed = undefined;
    return part;
  }

  /** The other end has this many bytes. Returns whether that is more than before. */
  confirm(bytes: number, now: number): boolean {
    if (bytes > this.sent || bytes < this.arrived) {
      throw new MalformedMessage(`it confirms ${bytes} bytes of a state, ${this.sent} were sent`);
    }
    if (bytes === this.arrived) return false;
    this.arrived = bytes;
    const { onTheWay } = this;
    for (let burst = onTheWay[0]; burst; burst = onTheWay[0]) {
      if (bytes <= burst.end - burst.bytes) break;
      if (burst.beganAt === undefined) {
        burst.beganAt = now;
        this.quickest = Math.min(this.quickest, now - burst.sentAt);
      }
      if (bytes < burst.end) break;
      onTheWay.shift();
      const took = now - burst.beganAt;
      const change = took <= QUICK ? 1.5 : Math.max(0.5, WANTED / took);
      const next = Math.ceil(burst.bytes * change);
      this.burstBytes = Math.min(LARGEST_BURST, Math.max(PART_BYTES, next));
    }
    return true;
  }
}

const LONGEST_PAUSE = 1;
/**
 * The game still waits so many seconds after the last part has arrived, or after the pause began: the parts are not why.
 * Input that has piled up behind them needs a moment too.
 */
const HELPS_WITHIN = 1;
const HELPS_AT_ALL_WITHIN = 3;
/** Seconds without another pause when the last one did not help. */
const NO_PAUSE_FOR = 3;

/**
 * Holds back states while the game waits for input, because their parts may be what delays it. One transfer only sees its
 * own line, and several together can fill the one they share.
 */
export class StatePause {
  private left = 0;
  private lasted = 0;
  /** Seconds of the pause with nothing on the way. */
  private clear = 0;
  private notFor = 0;

  get isOn(): boolean {
    return this.left > 0;
  }

  /** In a frame of `seconds`, the game had to wait for `waited` of them. `isSent`: parts of a state are on the way. */
  update(waited: number, seconds: number, isSent: boolean): void {
    this.notFor -= seconds;
    if (this.isOn) {
      this.left -= seconds;
      this.lasted += seconds;
      this.clear = isSent ? 0 : this.clear + seconds;
    } else this.lasted = this.clear = 0;
    if (waited === 0 || this.notFor > 0) return;
    if (this.clear > HELPS_WITHIN || this.lasted > HELPS_AT_ALL_WITHIN) {
      // The players are far apart, or one of them is slow.
      this.left = 0;
      this.notFor = NO_PAUSE_FOR;
    } else this.left = Math.min(LONGEST_PAUSE, Math.max(0, this.left) + 4 * waited);
  }
}
