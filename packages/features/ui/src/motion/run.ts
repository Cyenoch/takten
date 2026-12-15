import type { PaintKey, UiNode } from "../node";
import { removeTrack, reverseTrack, seekTrack, type Track } from "./track";

export interface Playback {
  /**
   * True when everything arrived. False when it was stopped, something else took one of its properties over, or a
   * node went away.
   */
  readonly finished: Promise<boolean>;
  /** Pauses advancement without losing current progress or velocity. */
  pause(): void;
  /** Resumes paused playback. */
  resume(): void;
  /** Sets playback speed multiplier (`>= 0`). */
  setSpeed(rate: number): void;
  /** Seeks to `time` seconds along the playback clock. */
  seek(time: number): void;
  /**
   * Toggles playback direction on active playbacks without abrupt jumps.
   * Terminal once settled (`finish`, `stop`, `cancel`, or natural arrival): calling `reverse()` after settlement is a no-op.
   * Calling `reverse()` at rest (`t = 0`) sets direction backward so the next positive step settles at the start pose.
   */
  reverse(): void;
  /** Jumps to the end. */
  finish(): void;
  /** Ends it where it is now. */
  stop(): void;
  /** Cancels playback (alias of `stop`). */
  cancel(): void;
}

/** A promise that the interface settles, allocated lazily when `.finished` is accessed. */
export class Ending {
  private outcome = -1;
  private promise: Promise<boolean> | undefined;
  private resolve: ((arrived: boolean) => void) | undefined;

  get settled(): boolean {
    return this.outcome !== -1;
  }

  get arrived(): boolean {
    return this.outcome === 1;
  }

  settle(arrived: boolean): void {
    if (this.outcome !== -1) return;
    this.outcome = arrived ? 1 : 0;
    if (this.resolve !== undefined) {
      const resolve = this.resolve;
      this.resolve = undefined;
      resolve(arrived);
    }
  }

  get finished(): Promise<boolean> {
    if (this.promise !== undefined) return this.promise;
    if (this.outcome !== -1) {
      this.promise = Promise.resolve(this.outcome === 1);
      return this.promise;
    }
    this.promise = new Promise<boolean>((resolve) => {
      this.resolve = resolve;
    });
    return this.promise;
  }
}

const freezeKeysScratch: PaintKey[] = [];

/** The tracks that one call started. */
export class Run implements Playback {
  private readonly ending = new Ending();
  private firstNode: UiNode | undefined;
  private extraNodes: Set<UiNode> | undefined;
  /** One more than there are tracks, until all of them were started. */
  private pending = 1;
  private arrived = true;
  private cut: "finish" | "stop" | undefined;
  private paused = false;
  private speed = 1;
  private reversed = false;
  private pendingSeek: number | undefined;

  /** `freeze` keeps properties where they are. `whole` is the timeline this is a part of. */
  constructor(
    private readonly freeze?: (node: UiNode, keys: readonly PaintKey[]) => void,
    readonly whole?: object,
  ) {}

  get finished(): Promise<boolean> {
    return this.ending.finished;
  }

  /** @internal */
  get isPaused(): boolean {
    return this.paused;
  }

  /** @internal */
  get playbackSpeed(): number {
    return this.speed;
  }

  /** @internal */
  get isReversed(): boolean {
    return this.reversed;
  }

  /** @internal */
  get initialSeek(): number | undefined {
    return this.pendingSeek;
  }

  /** @internal */
  markSkipStepOnce(): void {
    this.forEachTrack((track) => {
      track.skipStepOnce = true;
    });
  }

  /** @internal */
  isActive(): boolean {
    return this.pending > 0 && this.cut === undefined;
  }

  /** @internal */
  get didArrive(): boolean {
    return this.ending.arrived;
  }

  /** Ended before its nodes were ready for it. */
  get ended(): "finish" | "stop" | undefined {
    return this.cut;
  }

  started(node: UiNode): void {
    if (this.firstNode === undefined) {
      this.firstNode = node;
    } else if (this.firstNode !== node) {
      (this.extraNodes ??= new Set()).add(node);
    }
    this.pending++;
  }

  settled(arrived: boolean): void {
    this.arrived &&= arrived;
    if (--this.pending === 0) this.ending.settle(this.arrived);
  }

  pause(): void {
    if (this.cut !== undefined || this.ending.settled) return;
    this.paused = true;
    this.forEachTrack((track) => {
      track.paused = true;
      track.handle.pause();
    });
  }

  resume(): void {
    if (this.cut !== undefined || this.ending.settled) return;
    this.paused = false;
    this.forEachTrack((track) => {
      track.paused = false;
      track.handle.resume();
    });
  }

  setSpeed(rate: number): void {
    if (!Number.isFinite(rate) || rate < 0) {
      throw new Error(`[ui] playback speed must be a finite number >= 0, got ${rate}`);
    }
    if (this.cut !== undefined || this.ending.settled) return;
    this.speed = rate;
    this.forEachTrack((track) => {
      track.speed = rate;
      track.handle.setSpeed(rate);
    });
  }

  seek(time: number): void {
    if (!Number.isFinite(time)) {
      throw new Error(`[ui] seek time must be a finite number, got ${time}`);
    }
    if (this.cut !== undefined || this.ending.settled) return;
    const clamped = Math.max(0, time);
    this.pendingSeek = clamped;
    this.forEachTrack((track) => seekTrack(track, clamped));
  }

  reverse(): void {
    if (this.cut !== undefined || this.ending.settled) return;
    this.reversed = !this.reversed;
    this.forEachTrack((track) => reverseTrack(track));
  }

  finish(): void {
    this.end("finish", true);
  }

  stop(): void {
    this.end(this.freeze ? "stop" : "finish", false);
  }

  cancel(): void {
    this.stop();
  }

  private forEachTrack(fn: (track: Track) => void): void {
    if (this.firstNode !== undefined) this.visitNodeTracks(this.firstNode, fn);
    if (this.extraNodes !== undefined) {
      for (const node of this.extraNodes) this.visitNodeTracks(node, fn);
    }
  }

  private visitNodeTracks(node: UiNode, fn: (track: Track) => void): void {
    const { tracks } = node;
    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i]!;
      if (track.run === this) fn(track);
    }
  }

  private end(how: "finish" | "stop", arrived: boolean): void {
    this.cut ??= how;
    if (this.firstNode !== undefined) this.endNode(this.firstNode, how, arrived);
    if (this.extraNodes !== undefined) {
      for (const node of this.extraNodes) this.endNode(node, how, arrived);
    }
  }

  private endNode(node: UiNode, how: "finish" | "stop", arrived: boolean): void {
    const { tracks } = node;
    const shouldFreeze = how === "stop" && this.freeze !== undefined;
    freezeKeysScratch.length = 0;
    for (let i = tracks.length - 1; i >= 0; i--) {
      const track = tracks[i]!;
      if (track.run !== this) continue;
      if (shouldFreeze) freezeKeysScratch.push(track.key);
      removeTrack(node, track, how === "finish", false, arrived);
    }
    if (tracks.length === 0) node.ui.animating.delete(node);
    if (shouldFreeze && freezeKeysScratch.length > 0) {
      try {
        this.freeze!(node, freezeKeysScratch);
      } finally {
        freezeKeysScratch.length = 0;
      }
    }
  }
}
