import { type BusId, type SoundLevel, soundTrim } from "@takten/audio";
import { logger } from "@takten/log";
import type { PlatformApi as Platform, PlatformAudioStream } from "@takten/platform";
import { Effect, type Scope } from "effect";

const log = logger("audio");

export interface StreamStart {
  readonly bus: BusId;
  readonly volume: number;
  readonly fadeIn: number;
  readonly loop: boolean;
  readonly loopStart: number;
  /** Undefined is the end of the file. */
  readonly loopEnd: number | undefined;
  /** Seconds into the file to start at, default 0. */
  readonly from?: number;
  readonly loopPosition?: (duration: number) => number;
  readonly level?: SoundLevel;
  /** Seconds into the file at which it ends if it does not loop; undefined is the end of the file. */
  readonly end?: number | undefined;
  /** Reached the end, or broke; not called after `stop`. */
  onEnded(): void;
}

interface BusGain {
  gain: number;
  to: number;
  /** Left until `to`. */
  seconds: number;
}

/** Streams have no audio graph, so their volume is computed here, and fades and loop points run on display frames. */
export class Streams {
  private readonly platform: Pick<Platform, "clock" | "createAudioStream">;
  private readonly busParents: readonly BusId[];
  readonly buses: readonly BusGain[];
  private readonly open = new Set<Stream>();
  private frame: number | undefined;
  private lastTick = 0;
  private paused = false;

  constructor(
    platform: Pick<Platform, "clock" | "createAudioStream">,
    busParents: readonly BusId[],
  ) {
    this.platform = platform;
    this.busParents = busParents;
    this.buses = busParents.map(() => ({ gain: 1, to: 1, seconds: 0 }));
  }

  get suspended(): boolean {
    return this.paused;
  }

  create(path: string, onClose?: () => void): Stream {
    const stream = new Stream(this, this.platform.createAudioStream(), path, onClose);
    this.open.add(stream);
    return stream;
  }

  acquire(path: string, onClose?: () => void): Effect.Effect<Stream, never, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.sync(() => this.create(path, onClose)),
      (stream) => Effect.sync(() => stream.close()),
    );
  }

  setBusGain(bus: BusId, gain: number, seconds: number): void {
    const state = this.buses[bus];
    if (!state) return;
    state.to = gain;
    state.seconds = seconds;
    if (seconds === 0) {
      state.gain = gain;
      for (const stream of this.open) stream.applyVolume();
    }
    this.schedule();
  }

  /** With the buses it feeds, up to the master. */
  gainOf(bus: BusId): number {
    const gain = this.buses[bus]?.gain ?? 1;
    const parent = this.busParents[bus] ?? bus;
    return parent === bus ? gain : gain * this.gainOf(parent);
  }

  setSuspended(suspended: boolean): void {
    if (suspended === this.paused) return;
    this.paused = suspended;
    for (const stream of this.open) stream.syncPlaying();
    this.schedule();
  }

  /** @internal */
  closed(stream: Stream): void {
    this.open.delete(stream);
  }

  /** @internal Runs `tick` on every frame while a stream needs it; suspended time does not count. */
  schedule(): void {
    const gliding = this.buses.some((bus) => bus.seconds > 0);
    const wanted = !this.paused && (gliding || [...this.open].some((stream) => stream.needsTick));
    if (!wanted && this.frame !== undefined) {
      this.platform.clock.cancelFrame(this.frame);
      this.frame = undefined;
    } else if (wanted && this.frame === undefined) {
      this.lastTick = this.platform.clock.now();
      this.frame = this.platform.clock.requestFrame(this.tick);
    }
  }

  dispose(): void {
    for (const stream of this.open) stream.close();
    for (const bus of this.buses) bus.seconds = 0;
    this.schedule();
  }

  private glideBuses(seconds: number): void {
    const gliding = this.buses.filter((bus) => bus.seconds > 0);
    if (gliding.length === 0) return;
    for (const bus of gliding) {
      bus.gain += (bus.to - bus.gain) * Math.min(1, seconds / bus.seconds);
      bus.seconds = Math.max(0, bus.seconds - seconds);
    }
    for (const stream of this.open) stream.applyVolume();
  }

  private readonly tick = () => {
    const now = this.platform.clock.now();
    const seconds = (now - this.lastTick) / 1000;
    this.frame = undefined;
    this.glideBuses(seconds);
    for (const stream of this.open) stream.tick(seconds);
    this.schedule();
  };
}

export class Stream {
  /** Resolves once it can play or was closed; rejects when the host reports an error first. */
  readonly ready: Promise<void>;
  private readonly owner: Streams;
  private readonly output: PlatformAudioStream;
  private readonly path: string;
  private readonly onClose: (() => void) | undefined;
  private settleReady: { resolve(): void; reject(error: Error): void } | undefined;
  private started: StreamStart | undefined;
  private closed = false;
  private level = 0;
  private fade: { readonly to: number; seconds: number; readonly thenClose: boolean } | undefined;
  /** Waits for the file to seek to `from`; played before that, its beginning would be heard. */
  private waiting = false;
  /** A seek back to the loop start is under way; `currentTime` still shows the old place. */
  private seeking = false;
  private trackPaused = false;

  constructor(owner: Streams, output: PlatformAudioStream, path: string, onClose?: () => void) {
    this.owner = owner;
    this.output = output;
    this.path = path;
    this.onClose = onClose;
    this.ready = new Promise((resolve, reject) => {
      this.settleReady = { resolve, reject };
    });
    output.onEvent((event) => {
      if (event.type === "canplay") this.becomeReady();
      else if (event.type === "ended") this.reachEnd();
      else this.fail(event.message);
    });
    output.src = path;
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  /** Seconds; hosts that do not know yet say 0. */
  get duration(): number {
    return this.output.duration || Infinity;
  }

  get position(): number {
    return this.output.currentTime;
  }

  get needsTick(): boolean {
    const { fade, started } = this;
    if (this.trackPaused) return false;
    if (fade || !started) return fade !== undefined;
    return (started.loop ? started.loopEnd : started.end) !== undefined;
  }

  start(options: StreamStart): void {
    if (this.closed) return;
    this.started = options;
    // The host's own loop has the shortest gap, but only covers whole files.
    this.output.loop = options.loop && options.loopStart === 0 && options.loopEnd === undefined;
    this.level = options.fadeIn > 0 ? 0 : options.volume;
    this.applyVolume();
    const { from = 0 } = options;
    if (from > 0 || options.loopPosition) {
      this.waiting = true;
      // Hosts ignore a seek before the file is there. `ready` is handled by whoever opened the stream.
      this.ready.then(
        () => {
          if (this.closed) return;
          this.waiting = false;
          const trim = soundTrim(options.level, this.duration);
          if (trim) {
            this.started = {
              ...options,
              loopStart: trim.start,
              loopEnd: trim.start + trim.duration,
            };
            this.output.loop = false;
            this.owner.schedule();
          }
          const offset =
            (options.loopPosition?.(trim?.duration ?? this.duration) ?? from) + (trim?.start ?? 0);
          if (offset > 0) this.output.seek(offset);
          this.syncPlaying();
        },
        () => {},
      );
    }
    this.syncPlaying();
    if (options.fadeIn > 0) this.moveTo(options.volume, options.fadeIn);
    this.owner.schedule();
  }

  moveTo(volume: number, seconds: number): void {
    this.startFade(volume, seconds, false);
  }

  seek(seconds: number): void {
    if (this.closed) return;
    this.output.seek(Math.max(0, seconds));
  }

  pauseTrack(): void {
    if (this.closed || this.trackPaused) return;
    this.trackPaused = true;
    this.syncPlaying();
    this.owner.schedule();
  }

  resumeTrack(): void {
    if (this.closed || !this.trackPaused) return;
    this.trackPaused = false;
    this.syncPlaying();
    this.owner.schedule();
  }

  stop(seconds: number): void {
    if (this.closed) return;
    if (
      this.started &&
      !this.settleReady &&
      !this.waiting &&
      seconds > 0 &&
      !this.owner.suspended &&
      !this.trackPaused
    ) {
      this.startFade(0, seconds, true);
    } else {
      this.close();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fade = undefined;
    this.started = undefined;
    this.owner.closed(this);
    this.output.destroy();
    this.becomeReady();
    this.onClose?.();
  }

  applyVolume(): void {
    if (this.started) this.output.volume = this.level * this.owner.gainOf(this.started.bus);
  }

  syncPlaying(): void {
    if (!this.started || this.waiting) return;
    if (this.owner.suspended || this.trackPaused) {
      if (this.fade?.thenClose) return this.close();
      this.output.pause();
    } else this.output.play();
  }

  tick(seconds: number): void {
    if (this.trackPaused) return;
    const { fade } = this;
    if (fade) {
      const part = Math.min(1, seconds / fade.seconds);
      this.level += (fade.to - this.level) * part;
      fade.seconds -= seconds;
      this.applyVolume();
      if (part === 1) {
        this.fade = undefined;
        if (fade.thenClose) return this.close();
      }
    }
    const { started } = this;
    if (started && !started.loop && started.end !== undefined) {
      if (this.output.currentTime >= started.end) this.finish();
      return;
    }
    if (!started?.loop || started.loopEnd === undefined) return;
    if (this.output.currentTime < started.loopEnd) {
      this.seeking = false;
    } else if (!this.seeking) {
      this.seeking = true;
      this.output.seek(started.loopStart);
    }
  }

  private startFade(to: number, seconds: number, thenClose: boolean): void {
    // A stream on its way out is not brought back.
    if (this.closed || this.fade?.thenClose) return;
    if (seconds > 0) {
      this.fade = { to, seconds, thenClose };
    } else {
      this.fade = undefined;
      this.level = to;
      this.applyVolume();
    }
    this.owner.schedule();
  }

  private becomeReady(): void {
    this.settleReady?.resolve();
    this.settleReady = undefined;
  }

  private reachEnd(): void {
    const { started } = this;
    if (!started || this.output.loop) return;
    if (started.loop) {
      this.output.seek(started.loopStart);
      this.syncPlaying();
      return;
    }
    this.finish();
  }

  private fail(message: string): void {
    if (this.settleReady) {
      this.settleReady.reject(new Error(message));
      this.settleReady = undefined;
      this.close();
      return;
    }
    log.error("{path} stopped: {message}", { path: this.path, message });
    this.finish();
  }

  private finish(): void {
    const { started, fade } = this;
    this.close();
    if (!fade?.thenClose) started?.onEnded();
  }
}
