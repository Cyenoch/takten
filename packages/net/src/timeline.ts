import { SnapshotBuffer, SnapshotRing, xxHash32Words } from "@takten/ecs";
import type { App } from "@takten/core";

import { writeSeats, type NetConfig } from "./plugin";
import { InputStream, MAX_AHEAD, sameBytes } from "./stream";

/** The state at the start of a step. */
export interface Checkpoint {
  readonly step: number;
  readonly hash: number;
  readonly bytes: Uint8Array;
}

interface StoredCheckpoint extends Checkpoint {
  readonly buffer: SnapshotBuffer;
}

/**
 * Runs the App's steps on the input of all seats: final where it is known, guessed where it is not. When input turns
 * out different from the guess, `reconcile` goes back and runs the steps again. Knows nothing about the network.
 */
export class Timeline {
  readonly streams: readonly InputStream[];
  /** Corrections so far, and the steps they ran again. */
  rollbacks = 0;
  resimulated = 0;
  private readonly ring: SnapshotRing;
  /** What the last `maxPrediction` steps used, guesses included: one entry per seat and step. */
  private readonly used: Uint8Array;
  private readonly usedSteps: number;
  /** Steps before this one ran on final input. */
  private verified: number;
  private readonly checkpoints: StoredCheckpoint[] = [];
  /** Of checkpoints that a correction took back: new ones for each would be most of the garbage of a correction. */
  private readonly spareBuffers: SnapshotBuffer[] = [];
  private readonly checkpointCount: number;
  private readonly keptSteps: number;

  constructor(
    private readonly app: App,
    private readonly config: NetConfig,
    private readonly maxPrediction = config.maxPrediction,
  ) {
    const { seats, input, checkpointEvery, maxCatchUp } = config;
    // On top of the time to catch up: what is there before it begins, and what comes ahead of its step.
    this.keptSteps = Math.ceil(maxCatchUp / app.stepDt) + 2 * MAX_AHEAD;
    this.streams = Array.from(
      { length: seats },
      () => new InputStream(input.byteLength, this.keptSteps),
    );
    // The two shortest windows cannot amortize the capture scratch and a staged image.
    const storage = maxPrediction < 3 ? "full" : "pages";
    this.ring = new SnapshotRing(app.world, maxPrediction + 1, config.history ?? { storage });
    this.usedSteps = maxPrediction + 1;
    this.used = new Uint8Array(this.usedSteps * seats * (1 + input.byteLength));
    this.checkpointCount = Math.ceil(Math.max(60, maxPrediction) / checkpointEvery) + 2;
    this.verified = app.stepIndex;
    for (const stream of this.streams) stream.reset(app.stepIndex);
  }

  get history() {
    return this.ring.stats();
  }

  /** The step that runs next. */
  get step(): number {
    return this.app.stepIndex;
  }

  /** The input of every step before this one is final. */
  get confirmed(): number {
    let end = Infinity;
    for (const stream of this.streams) end = Math.min(end, stream.end);
    return end;
  }

  /** States up to the start of this step can no longer be corrected. */
  get settled(): number {
    return Math.min(this.verified, this.confirmed);
  }

  get canAdvance(): boolean {
    return this.stepsLeft > 0;
  }

  /** Input from this step on would push out some that is needed to run from `oldest` on. */
  inputLimit(oldest: number): number {
    return oldest + this.keptSteps - MAX_AHEAD;
  }

  /** Steps that can run before more input is needed. */
  get stepsLeft(): number {
    return this.confirmed + this.maxPrediction - this.step;
  }

  /** Runs the next step. */
  advance(): void {
    const { step } = this;
    const { world } = this.app;
    if (step < this.confirmed) {
      if (this.verified === step) this.verified++;
    } else if (this.ring.latestTick !== world.tick) {
      this.ring.capture(world);
    }
    this.writeInput(step);
    this.app.step();
    if (this.step % this.config.checkpointEvery === 0) this.saveCheckpoint();
  }

  /** Corrects steps whose input was guessed wrong. Returns how many ran again. */
  reconcile(): number {
    const present = this.step;
    const from = this.firstWrongStep();
    if (from === present) return 0;
    // The tick and the step index both advance once per step, and both are restored.
    const { world } = this.app;
    const again = () => {
      if (!this.ring.restore(world, world.tick - (present - from))) {
        throw new Error(
          `[net] step ${from} cannot be corrected at step ${present}: no copy is left`,
        );
      }
      while (this.step < present) this.advance();
    };
    const observers = this.config.corrections;
    const clock = observers.size ? this.app.profilerClock : undefined;
    const started = clock?.();
    this.config.correct(again);
    if (clock && started !== undefined) {
      const elapsed = clock() - started;
      for (const observe of observers) observe(present - from, elapsed);
    }
    this.rollbacks++;
    this.resimulated += present - from;
    return present - from;
  }

  /** Continues from a state of the host. */
  load(step: number, bytes: Uint8Array): void {
    this.app.world.restore(bytes);
    if (this.step !== step) {
      throw new Error(`[net] the state for step ${step} contains step ${this.step}`);
    }
    this.ring.clear();
    this.config.finalEvents.clear();
    this.config.loaded();
    this.verified = step;
    this.saveCheckpoint();
  }

  saveCheckpoint(): void {
    const { step, checkpoints } = this;
    const { world } = this.app;
    // Those from here on belong to a timeline that was corrected.
    while ((checkpoints.at(-1)?.step ?? -1) >= step) {
      this.spareBuffers.push((checkpoints.pop() as StoredCheckpoint).buffer);
    }
    const isFull = checkpoints.length >= this.checkpointCount;
    const buffer =
      (isFull ? checkpoints.shift()?.buffer : this.spareBuffers.pop()) ?? new SnapshotBuffer();
    // Spectators and other hosts always receive a canonical, self-contained image.
    const bytes = buffer.capture(world);
    const hash = xxHash32Words(
      new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4),
    );
    checkpoints.push({ step, hash, buffer, bytes });
  }

  /** A checkpoint that can no longer be corrected: that of `step`, or the newest one. */
  finalCheckpoint(step?: number): Checkpoint | undefined {
    const { settled } = this;
    const final = this.checkpoints.filter((c) => c.step <= settled);
    return step === undefined ? final.at(-1) : final.find((c) => c.step === step);
  }

  /** Final checkpoints after `step`, oldest first. */
  finalCheckpointsAfter(step: number): Checkpoint[] {
    const { settled } = this;
    return this.checkpoints.filter((c) => c.step > step && c.step <= settled);
  }

  private firstWrongStep(): number {
    const present = this.step;
    const until = Math.min(present, this.confirmed);
    let wrong = present;
    this.streams.forEach((stream, seat) => {
      for (let step = this.verified; step < Math.min(wrong, stream.end); step++) {
        if (!sameBytes(this.usedEntry(step, seat), stream.at(step))) wrong = step;
      }
    });
    this.verified = Math.max(this.verified, until);
    return wrong;
  }

  private usedEntry(step: number, seat: number): Uint8Array {
    const { entryBytes } = this.streams[seat] as InputStream;
    const at = ((step % this.usedSteps) * this.streams.length + seat) * entryBytes;
    return this.used.subarray(at, at + entryBytes);
  }

  private writeInput(step: number): void {
    const { input } = this.config;
    let taken = 0;
    this.streams.forEach((stream, seat) => {
      const entry = this.usedEntry(step, seat);
      if (step < stream.end) {
        entry.set(stream.at(step));
      } else {
        this.predict(stream, seat, step, entry);
      }
      if (entry[0] === 1) taken |= 1 << seat;
      input.write(this.app, seat, entry.subarray(1));
    });
    writeSeats(this.app, taken);
  }

  private predict(stream: InputStream, seat: number, step: number, out: Uint8Array): void {
    const before = step === stream.end ? stream.at(step - 1) : this.usedEntry(step - 1, seat);
    out.set(before);
    if (out[0] === 1) this.config.input.predict?.(before.subarray(1), out.subarray(1));
  }
}
