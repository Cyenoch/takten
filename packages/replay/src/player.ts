import { EcsError, xxHash32Words, type RawResourceDef } from "@takten/ecs";
import type { App, SandboxSnapshot } from "@takten/core";
import { logStepsFrom } from "@takten/log";

import { diffWorlds, type EntityDifference } from "./diff";
import { layoutHash } from "./layout";
import {
  FORMAT_VERSION,
  ReplayError,
  hex,
  resolveInputs,
  writeInputs,
  type RecordedState,
  type Recording,
} from "./recording";
import { checkedState, packState, unpackStateBytes, unrestorable } from "./state";

export interface Divergence {
  /** Index of the first step whose result differs; the one before `firstStep` if the state already differed there. */
  readonly step: number;
  readonly expectedHash: number;
  readonly actualHash: number;
  /** What differs from the reference App at that step; only with `ReplayOptions.reference`. */
  readonly entities?: readonly EntityDifference[];
}

/** Default live-input step hooks auto-detected and disabled by `ReplayPlayer` when `inputHooks` is omitted. */
export const DEFAULT_INPUT_HOOKS = ["input.sample", "scenes.sample"] as const;

export interface ReplayOptions {
  /** The same raw resources the recording was made with, in the same order. */
  readonly inputs: readonly RawResourceDef[];
  /** Hashes of what the App runs now; compare with the recording's to explain a divergence. */
  readonly contentHash: string;
  readonly codeHash: string;
  /**
   * Step hooks that write live input, suspended until this player is disposed.
   * When omitted, defaults to `DEFAULT_INPUT_HOOKS` (`["input.sample", "scenes.sample"]`) and disables each default
   * hook only if registered on the App; passing an explicit list disables those exact hooks and throws if any named
   * hook is missing.
   */
  readonly inputHooks?: readonly string[];
  /**
   * When false (default), unregistered resources in `inputs` are skipped cleanly when matching `recording.inputs`
   * (e.g. minimal test Apps sharing a project's input list). Set true to throw `RESOURCE_NOT_REGISTERED` if any
   * resource in `inputs` is missing from the World.
   */
  readonly strictInputs?: boolean;
  /**
   * A fresh App that behaves as recorded, e.g. with the old content. It runs alongside, and the report
   * then says which components differ.
   */
  readonly reference?: App;
  /** Snapshots for `seek`, possibly filled by an earlier player. */
  readonly checkpoints?: ReplayCheckpoints;
  /** Set to false when a host publishes movement from before the player's initial restore. */
  readonly notifySeek?: boolean;
  /** Apply recorded effects once, after initial preparation or a step and before hashing and caching. */
  readonly onBoundary?: (step: number) => void;
  /** Effective evidence for a patched run. Undefined indicates an uncovered boundary. */
  readonly expectedHash?: (step: number) => number | undefined;
}

/**
 * Checkpoints are restored on the machine that made them and never compared: they skip the scan that makes NaN bit
 * patterns the same everywhere, which is most of the cost of a snapshot.
 */
const LOCAL_COPY = { canonicalNaN: false } as const;

/** Hard default memory ceiling (`128 MiB`) across L0 hot ring, L1 recent ring, and L2 compressed archive. */
export const DEFAULT_CHECKPOINT_MAX_BYTES = 128 * 1024 * 1024;
/** Default L0 cursor micro-ring capacity (`16` consecutive steps for `0`-recompute backward stepping). */
export const DEFAULT_HOT_CAPACITY = 16;
const DEFAULT_RECENT_WINDOW_STEPS = 1_800; // 30s at 60Hz
const DEFAULT_ARCHIVE_INTERVAL_STEPS = 300; // 5s at 60Hz
const COARSE_ANCHOR_STEPS = 1_800; // 30s coarse anchors kept longest under pressure

export interface ReplayCheckpointsOptions {
  /** L0 cursor micro-ring capacity (step spacing = 1). Defaults to `16`. */
  readonly hotCapacity?: number;
  /** Recent dense L1 window in steps (default `1800` = 30s at 60Hz). */
  readonly recentWindowSteps?: number;
  /** L2 `packState` sparse archive spacing in steps (default `300` = 5s at 60Hz). */
  readonly archiveIntervalSteps?: number;
  /** Hard total memory ceiling in bytes across L0 + L1 + L2 (default `128 MiB`). */
  readonly maxBytes?: number;
  /** Monotonic millisecond clock used to measure step cost EMA. */
  readonly now?: () => number;
  /**
   * Every recording that is replayed with these begins like the one before; only steps after the last checkpoint
   * differ. The owner drops what a new ending makes wrong (`dropAfter`), and may keep states of the game that is being
   * recorded (`record`). Without it, checkpoints of any other recording are dropped.
   */
  readonly sameBeginning?: boolean;
}

interface CheckpointMeta {
  readonly divergence: Divergence | null;
  readonly sandbox: SandboxSnapshot | undefined;
}

interface DenseEntry extends CheckpointMeta {
  readonly bytes: Uint8Array;
}

interface ArchiveEntry extends CheckpointMeta {
  readonly state: RecordedState;
}

export interface RestoredCheckpoint {
  readonly step: number;
  readonly bytes: Uint8Array;
  readonly divergence: Divergence | null;
  readonly sandbox: SandboxSnapshot | undefined;
}

const defaultClockNow = (): number =>
  (globalThis as { readonly performance?: { now(): number } }).performance?.now() ?? Date.now();

function captureSandbox(app: App): SandboxSnapshot | undefined {
  return app.sandbox.participants().length > 0 ? app.sandbox.captureAll() : undefined;
}

/**
 * Three-tier adaptive Checkpoint pyramid (`L0` 16-step cursor hot ring + `L1` recent EMA dense ring +
 * `L2` `packState` compressed sparse archive) bounded by `maxBytes` (`128 MiB` default).
 */
export class ReplayCheckpoints {
  readonly hotCapacity: number;
  readonly maxBytes: number;
  readonly recentWindowSteps: number;
  readonly archiveIntervalSteps: number;
  private readonly sameBeginning: boolean;
  private _interval = 60;
  private emaStepMs = 0.15;
  private readonly clockNow: () => number;

  private key = "";

  private readonly hot = new Map<number, DenseEntry>();
  private hotBytes = 0;

  private readonly dense = new Map<number, DenseEntry>();
  private denseBytes = 0;
  private lastDenseStep = -Infinity;

  private readonly archive = new Map<number, ArchiveEntry>();
  private archiveBytes = 0;
  private lastArchivedStep = -Infinity;
  private anchorFirstStep: number | undefined;

  constructor(options: ReplayCheckpointsOptions = {}) {
    this.hotCapacity = options.hotCapacity ?? DEFAULT_HOT_CAPACITY;
    this.recentWindowSteps = options.recentWindowSteps ?? DEFAULT_RECENT_WINDOW_STEPS;
    this.archiveIntervalSteps = options.archiveIntervalSteps ?? DEFAULT_ARCHIVE_INTERVAL_STEPS;
    this.maxBytes = options.maxBytes ?? DEFAULT_CHECKPOINT_MAX_BYTES;
    this.clockNow = options.now ?? defaultClockNow;
    this.sameBeginning = options.sameBeginning ?? false;
  }

  private owns(key: string): boolean {
    return this.sameBeginning || key === this.key;
  }

  /**
   * Keeps the state of a game that is being recorded, before the step that it runs next. `lastStepMs` is what its
   * last step took: slow steps are kept more often, so that a seek replays as little time as with fast ones.
   * Only with `sameBeginning`.
   */
  record(app: App, lastStepMs?: number): void {
    if (!this.sameBeginning) {
      throw new Error(
        "[replay] only checkpoints with `sameBeginning` keep states of a running game",
      );
    }
    if (lastStepMs !== undefined) this.observeStepMs(lastStepMs);
    this.capture(this.key, app, null, { captureHot: false });
  }

  /** Drops every checkpoint after `step`: the steps from there on are recorded anew. */
  dropAfter(step: number): void {
    for (const [at, entry] of this.hot) {
      if (at <= step) continue;
      this.hot.delete(at);
      this.hotBytes -= entry.bytes.byteLength;
    }
    for (const [at, entry] of this.dense) {
      if (at <= step) continue;
      this.dense.delete(at);
      this.denseBytes -= entry.bytes.byteLength;
    }
    for (const [at, entry] of this.archive) {
      if (at <= step) continue;
      this.archive.delete(at);
      this.archiveBytes -= entry.state.packed.byteLength;
    }
    this.lastDenseStep = Math.max(-Infinity, ...this.dense.keys());
    this.lastArchivedStep = Math.max(-Infinity, ...this.archive.keys());
  }

  get interval(): number {
    return this._interval;
  }

  /** Total resident bytes across L0, L1, and L2 compressed archive. */
  get byteLength(): number {
    return this.hotBytes + this.denseBytes + this.archiveBytes;
  }

  /** @internal Number of pre-target steps to warm into L0 during `seek`, bounded by `maxBytes`. */
  effectiveHotWindow(arenaByteLength: number): number {
    if (this.hotCapacity <= 0) return 0;
    const maxSlotsByBudget = Math.floor(this.maxBytes / Math.max(1, arenaByteLength));
    return Math.max(0, Math.min(this.hotCapacity, maxSlotsByBudget) - 1);
  }

  /** Number of sparse compressed checkpoints currently held in L2. */
  get archivedCount(): number {
    return this.archive.size;
  }

  /** The clock that step costs are measured with, for an owner that passes them to `record`. */
  nowMs(): number {
    return this.clockNow();
  }

  /** @internal Updates adaptive L1 interval from observed single-step execution cost. */
  observeStepMs(stepMs: number): void {
    if (!Number.isFinite(stepMs) || stepMs < 0) return;
    const clamped = Math.max(0.01, Math.min(50, stepMs));
    this.emaStepMs = this.emaStepMs * 0.9 + clamped * 0.1;
    const raw = Math.floor(8.0 / Math.max(this.emaStepMs, 0.1)) - Math.max(0, this.hotCapacity - 1);
    this._interval = Math.max(5, Math.min(60, raw));
  }

  /** @internal Drops everything that belongs to another replay. */
  claim(key: string): void {
    if (this.owns(key)) return;
    this.key = key;
    this.hot.clear();
    this.hotBytes = 0;
    this.dense.clear();
    this.denseBytes = 0;
    this.lastDenseStep = -Infinity;
    this.archive.clear();
    this.archiveBytes = 0;
    this.lastArchivedStep = -Infinity;
    this.anchorFirstStep = undefined;
  }

  /** @internal Records a hot L0 snapshot at `app.stepIndex` when L0 is enabled and within `maxBytes`. */
  captureHot(key: string, app: App, divergence: Divergence | null): void {
    if (!this.owns(key) || this.hotCapacity <= 0) return;
    const { world, stepIndex } = app;
    if (this.hot.has(stepIndex)) return;
    const snap = world.snapshot(undefined, LOCAL_COPY);
    if (snap.byteLength > this.maxBytes) return;
    this.insertHot(stepIndex, snap, divergence, captureSandbox(app));
  }

  private insertHot(
    stepIndex: number,
    bytes: Uint8Array,
    divergence: Divergence | null,
    sandbox: SandboxSnapshot | undefined,
  ): void {
    while (this.hot.size >= this.hotCapacity) {
      const oldest = this.hot.keys().next();
      if (oldest.done) break;
      const entry = this.hot.get(oldest.value)!;
      this.hot.delete(oldest.value);
      this.hotBytes -= entry.bytes.byteLength;
    }
    this.hot.set(stepIndex, { bytes, divergence, sandbox });
    this.hotBytes += bytes.byteLength;
    this.enforceBudget();
  }

  /** @internal Exact L0 lookup (`0` `app.step()` fast path). */
  getHot(key: string, step: number): RestoredCheckpoint | null {
    if (!this.owns(key)) return null;
    const entry = this.hot.get(step);
    if (!entry) return null;
    return {
      step,
      bytes: entry.bytes,
      divergence: entry.divergence,
      sandbox: entry.sandbox,
    };
  }

  /** @internal Captures L1 (and promotes aged L1 snapshots to L2 `packState` archive) before a step runs. */
  capture(
    key: string,
    app: App,
    divergence: Divergence | null,
    options?: { readonly captureHot?: boolean },
  ): void {
    if (!this.owns(key)) return;
    const { world, stepIndex } = app;

    if (this.anchorFirstStep === undefined) {
      this.anchorFirstStep = stepIndex;
    }

    if (options?.captureHot !== false && this.hotCapacity > 0) {
      this.captureHot(key, app, divergence);
    }

    const due =
      !this.dense.has(stepIndex) &&
      !this.archive.has(stepIndex) &&
      (stepIndex === this.anchorFirstStep ||
        stepIndex - this.lastDenseStep >= this._interval ||
        stepIndex % this._interval === 0);
    if (!due) return;

    const snap = world.snapshot(undefined, LOCAL_COPY);
    const entry: DenseEntry = {
      bytes: snap,
      divergence,
      sandbox: captureSandbox(app),
    };
    if (snap.byteLength > this.maxBytes) {
      this.lastDenseStep = Math.max(this.lastDenseStep, stepIndex);
      this.promoteToArchive(stepIndex, entry);
      this.enforceBudget();
      return;
    }
    this.dense.set(stepIndex, entry);
    this.denseBytes += snap.byteLength;
    this.lastDenseStep = Math.max(this.lastDenseStep, stepIndex);

    this.evictAgedDense(stepIndex);
    this.enforceBudget();
  }

  private promoteToArchive(step: number, entry: DenseEntry): void {
    if (this.archive.has(step)) return;
    const isAnchor = step === this.anchorFirstStep;
    const due =
      isAnchor ||
      this.lastArchivedStep === -Infinity ||
      step - this.lastArchivedStep >= this.archiveIntervalSteps;
    if (!due) return;
    const packed = packState(entry.bytes);
    if (packed.packed.byteLength > this.maxBytes) return;
    if (this.byteLength + packed.packed.byteLength > this.maxBytes && !isAnchor) return;
    this.archive.set(step, {
      state: packed,
      divergence: entry.divergence,
      sandbox: entry.sandbox,
    });
    this.archiveBytes += packed.packed.byteLength;
    if (step > this.lastArchivedStep) this.lastArchivedStep = step;
  }

  private evictAgedDense(currentStep: number): void {
    const cutoff = currentStep - this.recentWindowSteps;
    for (const [step, entry] of this.dense) {
      if (step >= cutoff) continue;
      this.dense.delete(step);
      this.denseBytes -= entry.bytes.byteLength;
      this.promoteToArchive(step, entry);
    }
  }

  /** Retain the dormant source and share immutable snapshots with its independently evictable attempt. */
  fork(reservedBytes: number): ReplayCheckpoints {
    if (!this.sameBeginning || reservedBytes < 0 || reservedBytes > this.maxBytes)
      throw new RangeError("[replay] insufficient checkpoint budget for an attempt");
    const available = this.maxBytes - reservedBytes;
    this.enforceBudget(Math.floor(available / 2));
    const attempt = new ReplayCheckpoints({
      sameBeginning: true,
      maxBytes: available - this.byteLength,
      hotCapacity: this.hotCapacity,
      recentWindowSteps: this.recentWindowSteps,
      archiveIntervalSteps: this.archiveIntervalSteps,
      now: this.clockNow,
    });
    for (const [step, entry] of this.hot) attempt.hot.set(step, entry);
    for (const [step, entry] of this.dense) attempt.dense.set(step, entry);
    for (const [step, entry] of this.archive) attempt.archive.set(step, entry);
    attempt.hotBytes = this.hotBytes;
    attempt.denseBytes = this.denseBytes;
    attempt.archiveBytes = this.archiveBytes;
    attempt.anchorFirstStep = this.anchorFirstStep;
    attempt.lastDenseStep = this.lastDenseStep;
    attempt.lastArchivedStep = this.lastArchivedStep;
    return attempt;
  }

  private enforceBudget(limit = this.maxBytes): void {
    if (this.byteLength <= limit) return;

    // Evict non-coarse L2 entries first, preserving the earliest anchor step.
    for (const [step, entry] of this.archive) {
      if (this.byteLength <= limit) return;
      if (step === this.anchorFirstStep) continue;
      if (step % COARSE_ANCHOR_STEPS === 0) continue;
      this.archive.delete(step);
      this.archiveBytes -= entry.state.packed.byteLength;
    }
    // Evict remaining L2 entries except anchorFirstStep if still over budget.
    for (const [step, entry] of this.archive) {
      if (this.byteLength <= limit) return;
      if (step === this.anchorFirstStep) continue;
      this.archive.delete(step);
      this.archiveBytes -= entry.state.packed.byteLength;
    }
    // Evict oldest L1 entries if still over budget.
    for (const [step, entry] of this.dense) {
      if (this.byteLength <= limit) return;
      this.dense.delete(step);
      this.denseBytes -= entry.bytes.byteLength;
      this.promoteToArchive(step, entry);
    }
    // Evict oldest L0 hot entries so L0 + L1 + L2 strictly respects maxBytes even on large Arenas.
    for (const [step, entry] of this.hot) {
      if (this.byteLength <= limit) return;
      this.hot.delete(step);
      this.hotBytes -= entry.bytes.byteLength;
    }
    // Finally, if even anchorFirstStep in L2 exceeds maxBytes, evict it (ReplayPlayer retains `this.start`).
    for (const [step, entry] of this.archive) {
      if (this.byteLength <= limit) return;
      this.archive.delete(step);
      this.archiveBytes -= entry.state.packed.byteLength;
    }
  }

  /** @internal The latest checkpoint across L0, L1, and L2 at or before `step`. */
  latest(key: string, step: number): RestoredCheckpoint | null {
    if (!this.owns(key)) return null;

    let bestStep = -1;
    let bestTier: "hot" | "dense" | "archive" | null = null;

    for (const at of this.hot.keys()) {
      if (at <= step && at > bestStep) {
        bestStep = at;
        bestTier = "hot";
      }
    }
    for (const at of this.dense.keys()) {
      if (at <= step && at > bestStep) {
        bestStep = at;
        bestTier = "dense";
      }
    }
    for (const at of this.archive.keys()) {
      if (at <= step && at > bestStep) {
        bestStep = at;
        bestTier = "archive";
      }
    }

    if (bestTier === "hot") {
      const entry = this.hot.get(bestStep)!;
      return {
        step: bestStep,
        bytes: entry.bytes,
        divergence: entry.divergence,
        sandbox: entry.sandbox,
      };
    }
    if (bestTier === "dense") {
      const entry = this.dense.get(bestStep)!;
      return {
        step: bestStep,
        bytes: entry.bytes,
        divergence: entry.divergence,
        sandbox: entry.sandbox,
      };
    }
    if (bestTier === "archive") {
      const entry = this.archive.get(bestStep)!;
      return {
        step: bestStep,
        bytes: unpackStateBytes(entry.state),
        divergence: entry.divergence,
        sandbox: entry.sandbox,
      };
    }
    return null;
  }
}

/** Identifies the inputs and the expected hashes, since a checkpoint also remembers the first divergence. */
function hashSteps(recording: Recording): number {
  let hash = recording.initialHash;
  let last: Uint8Array | null = null;
  let inputHash = 0;
  for (const step of recording.steps) {
    if (step.input !== last) {
      const words = new Uint32Array(Math.ceil(step.input.length / 4));
      new Uint8Array(words.buffer).set(step.input);
      last = step.input;
      inputHash = xxHash32Words(words);
    }
    hash = xxHash32Words(new Uint32Array([hash, inputHash, step.hash]));
  }
  return hash;
}

/** Validate the whole selection before suspending any live sampler on either App. */
export function suspendInputHooks(
  app: App,
  inputHooks?: readonly string[],
  reference?: App,
): () => void {
  const targets: [App, string][] = [];
  for (const target of reference ? [app, reference] : [app]) {
    for (const name of inputHooks ?? DEFAULT_INPUT_HOOKS) {
      if (target.stepHookEnabled(name) !== undefined) targets.push([target, name]);
      else if (inputHooks) throw new Error(`[app] no step hook named "${name}"`);
    }
  }
  const releases = targets.map(([target, name]) => target.suspendStepHook(name));
  return () => {
    for (const release of releases) release();
  };
}

/** Check resource boundaries and owner-defined formats before restoring an imported recording. */
export function validateRecordingInputs(
  recording: Recording,
  inputs: readonly RawResourceDef[],
): void {
  const expected = inputs.reduce((sum, def) => sum + def.byteLength, 0);
  let previous: Uint8Array | undefined;
  for (let i = 0; i < recording.steps.length; i++) {
    const bytes = recording.steps[i]?.input;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== expected) {
      throw new ReplayError(
        "BAD_FORMAT",
        `invalid masterInputs at step ${recording.firstStep + i}: expected ${expected} input bytes, got ${bytes?.byteLength ?? typeof bytes}`,
      );
    }
    if (bytes === previous) continue;
    previous = bytes;
    let offset = 0;
    for (const def of inputs) {
      if (def.isValid && !def.isValid(bytes.subarray(offset, offset + def.byteLength))) {
        throw new ReplayError(
          "BAD_FORMAT",
          `invalid input at step ${recording.firstStep + i} for ${def.name}`,
        );
      }
      offset += def.byteLength;
    }
  }
}

/** Validates recording metadata and input layout compatibility before modifying any World or history state. */
export function checkRecordingCompatible(
  app: App,
  recording: Recording,
  inputs: readonly RawResourceDef[],
  strictInputs = false,
): readonly RawResourceDef[] {
  if (recording.formatVersion !== FORMAT_VERSION) {
    throw new ReplayError(
      "BAD_FORMAT",
      `recording format ${String(recording.formatVersion)} is not supported (expected ${FORMAT_VERSION})`,
    );
  }
  const mismatch = (what: string, recorded: unknown, actual: unknown, hint = "") => {
    if (recorded === actual) return;
    const message = `${what} is ${String(actual)}, the recording has ${String(recorded)}${hint}`;
    throw new ReplayError("SETUP_MISMATCH", message);
  };
  // The layout hash also depends on these two, so they get their own message.
  mismatch("seed", recording.seed, app.options.seed ?? 1);
  mismatch("step rate", recording.stepRate, app.options.stepRate ?? 60);
  const activeInputs = resolveInputs(app.world, inputs, strictInputs);
  const describe = (list: readonly { name: string; byteLength: number }[]) =>
    list.map((r) => `${r.name}:${r.byteLength}`).join(", ");
  const recordedInputs = describe(recording.inputs);
  const expectedInputs = describe(activeInputs);
  const layout = layoutHash(app);
  if (layout !== recording.layoutHash) {
    const inputDetail =
      recordedInputs !== expectedInputs
        ? ` (expected input layout ${expectedInputs}, received ${recordedInputs}; record a matching recording)`
        : "";
    throw new ReplayError(
      "LAYOUT_MISMATCH",
      `the recording was made with component layout ${recording.layoutHash}, this build has ${layout}${inputDetail}: components, relations, resources or maxEntities changed, so its state hashes cannot be compared. Re-record / regenerate the recording with this build (recording format ${recording.formatVersion}).`,
    );
  }
  mismatch(
    "input",
    recordedInputs,
    expectedInputs,
    "; record a matching recording before replaying",
  );
  validateRecordingInputs(recording, activeInputs);
  if (recording.state) checkCanRestore(app);
  return activeInputs;
}

function prepare(app: App, recording: Recording): void {
  const mismatch = (what: string, recorded: unknown, actual: unknown) => {
    if (recorded === actual) return;
    const message = `${what} is ${String(actual)}, the recording has ${String(recorded)}`;
    throw new ReplayError("SETUP_MISMATCH", message);
  };
  if (recording.state) {
    const { world } = app;
    const bytes = checkedState(world, recording, recording.state);
    const before = world.restoreCount;
    try {
      world.restore(bytes);
    } catch (error) {
      if (world.restoreCount !== before || !(error instanceof EcsError)) throw error;
      if (error.code === "SNAPSHOT_CORRUPT") {
        throw new ReplayError("BAD_FORMAT", `damaged initial state: ${error.message}`);
      }
      throw error;
    }
  }
  mismatch("the App's step", recording.firstStep, app.stepIndex);
  mismatch("the World's tick", recording.firstStep, app.world.tick);
}

function checkCanRestore(app: App): void {
  const fixed = unrestorable(app);
  if (!fixed) return;
  throw new ReplayError(
    "CANNOT_RESTORE",
    `backend "${fixed.backend}" for "${fixed.service.key}" cannot be restored to a state; a replay without one needs a fresh App`,
  );
}

/** Replays a recording in a fresh App whose scene is already spawned. A state in the recording replaces that scene. */
export class ReplayPlayer {
  readonly recording: Recording;
  /** The documents or the code changed since the recording, so a divergence is no surprise. */
  readonly contentChanged: boolean;
  readonly codeChanged: boolean;
  private readonly checkpointKey: string;
  private readonly activeInputs: readonly RawResourceDef[];
  private readonly start: Uint8Array;
  private readonly startSandbox: SandboxSnapshot | undefined;
  private readonly initialDivergence: Divergence | null;
  private firstDivergence: Divergence | null;
  private referenceActive: boolean;
  private readonly releaseInput: () => void;

  constructor(
    private readonly app: App,
    recording: Recording,
    private readonly options: ReplayOptions,
  ) {
    const { inputs, strictInputs, reference, checkpoints } = options;
    this.recording = recording;
    this.contentChanged = options.contentHash !== recording.contentHash;
    this.codeChanged = options.codeHash !== recording.codeHash;
    this.activeInputs = checkRecordingCompatible(app, recording, inputs, strictInputs);
    if (reference) checkRecordingCompatible(reference, recording, inputs, strictInputs);
    this.releaseInput = suspendInputHooks(app, options.inputHooks, reference);
    try {
      // The reference only runs along; its log would repeat every line.
      if (reference) logStepsFrom(reference, Infinity);
      prepare(app, recording);
      if (reference) prepare(reference, recording);
      this.checkpointKey = JSON.stringify([
        options.contentHash,
        options.codeHash,
        recording.layoutHash,
        recording.seed,
        recording.stepRate,
        recording.firstStep,
        recording.steps.length,
        hashSteps(recording),
      ]);
      checkpoints?.claim(this.checkpointKey);
      options.onBoundary?.(recording.firstStep);
      this.start = app.world.snapshot();
      this.startSandbox = captureSandbox(app);
      this.referenceActive = reference !== undefined;
      this.initialDivergence = this.compare(recording.firstStep - 1, recording.initialHash);
      this.firstDivergence = this.initialDivergence;
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /** Release this player's input suspension once playback or inspection is over. */
  dispose(): void {
    this.releaseInput();
  }

  /** `app.stepIndex`, from `recording.firstStep` to `end`. */
  get position(): number {
    return this.app.stepIndex;
  }

  /** `app.stepIndex` after the last recorded step. */
  get end(): number {
    return this.recording.firstStep + this.recording.steps.length;
  }

  get atEnd(): boolean {
    return this.position >= this.end;
  }

  /** The first step up to `position` that did not end as recorded. Later ones say nothing new. */
  get divergence(): Divergence | null {
    return this.firstDivergence;
  }

  /** Replays one step; false at the end of the recording. */
  step(): boolean {
    return this.stepInternal(true);
  }

  private stepInternal(captureHot: boolean): boolean {
    const index = this.position;
    const recorded = this.recording.steps[index - this.recording.firstStep];
    if (!recorded) return false;
    const checkpoints = this.options.checkpoints;
    checkpoints?.capture(this.checkpointKey, this.app, this.firstDivergence, { captureHot });
    const t0 = checkpoints ? checkpoints.nowMs() : 0;
    this.advance(this.app, recorded.input);
    this.options.onBoundary?.(this.position);
    if (checkpoints) {
      checkpoints.observeStepMs(checkpoints.nowMs() - t0);
    }
    if (this.options.reference && this.referenceActive) {
      this.advance(this.options.reference, recorded.input);
    }
    this.firstDivergence ??= this.compare(index, recorded.hash);
    if (captureHot) {
      checkpoints?.captureHot(this.checkpointKey, this.app, this.firstDivergence);
    }
    return true;
  }

  /** Replays to the end, or only up to the first divergence, and returns it. */
  run(options: { readonly stopAtDivergence?: boolean } = {}): Divergence | null {
    while (!(options.stopAtDivergence && this.firstDivergence) && this.step());
    return this.firstDivergence;
  }

  /** Goes to where `app.stepIndex` is `step`, from the nearest checkpoint if there is one. */
  seek(step: number): void {
    this.checkRange(step);
    const prevPosition = this.position;
    if (step === prevPosition || this.restoreHot(step, prevPosition)) return;

    const checkpoints = this.options.checkpoints;
    const warmWindow = checkpoints
      ? checkpoints.effectiveHotWindow(this.app.world.arenaByteLength)
      : 0;
    const hotFrom = Math.max(this.recording.firstStep, step - warmWindow);
    // The steps before `step` are replayed too, so that going back through them one by one costs nothing.
    this.restoreBefore(
      warmWindow > 0 ? hotFrom : step,
      step < prevPosition || prevPosition > hotFrom,
    );
    this.replayTo(step, warmWindow > 0 ? hotFrom : Infinity, Infinity);
    this.notifySeek(prevPosition);
  }

  /**
   * Like `seek`, but gives up after `budgetMs` and says whether it arrived; call it again to go on. For following a
   * pointer, which is somewhere else in the next frame: it replays no step that `step` does not need and keeps none
   * of the states on the way for stepping back, and one call always gets at least one step further.
   */
  seekWithin(step: number, budgetMs: number): boolean {
    this.checkRange(step);
    const prevPosition = this.position;
    if (step === prevPosition || this.restoreHot(step, prevPosition)) return true;
    this.restoreBefore(step, step < prevPosition);
    this.replayTo(step, Infinity, budgetMs);
    this.notifySeek(prevPosition);
    return this.position === step;
  }

  private notifySeek(from: number): void {
    if (this.options.notifySeek !== false && this.position !== from) {
      this.app.notifyTimelineSeek(this.position - from);
    }
  }

  private checkRange(step: number): void {
    const { firstStep } = this.recording;
    if (!Number.isInteger(step) || step < firstStep || step > this.end) {
      throw new RangeError(
        `[replay] cannot seek to step ${step}; the recording goes from ${firstStep} to ${this.end}`,
      );
    }
  }

  private restoreHot(step: number, prevPosition: number): boolean {
    const hot = this.options.checkpoints?.getHot(this.checkpointKey, step) ?? null;
    if (!hot) return false;
    this.restore(hot.bytes, hot.divergence, hot.sandbox);
    this.notifySeek(prevPosition);
    return true;
  }

  /** Jumps to the latest checkpoint up to `step`. Without `back`, only when that is ahead of where the App is. */
  private restoreBefore(step: number, back: boolean): void {
    const checkpoint = this.options.checkpoints?.latest(this.checkpointKey, step) ?? null;
    // A rolling recorder can evict inputs while its shared cache still holds older snapshots.
    if (
      checkpoint &&
      checkpoint.step >= this.recording.firstStep &&
      (back || checkpoint.step > this.position)
    ) {
      this.restore(checkpoint.bytes, checkpoint.divergence, checkpoint.sandbox);
    } else if (back) {
      this.restore(this.start, this.initialDivergence, this.startSandbox);
    }
  }

  /** Steps to `step`, keeping every state from `hotFrom` on. Stops early once `budgetMs` are spent. */
  private replayTo(step: number, hotFrom: number, budgetMs: number): void {
    const checkpoints = this.options.checkpoints;
    const startedAt = budgetMs === Infinity ? 0 : defaultClockNow();
    this.app.withExecutionPhase("scrub_resim", () => {
      if (this.position >= hotFrom) {
        checkpoints?.captureHot(this.checkpointKey, this.app, this.firstDivergence);
      }
      while (this.position < step) {
        if (!this.stepInternal(this.position + 1 >= hotFrom)) {
          throw new RangeError(
            `[replay] missing input at step ${this.position} while seeking to ${step}`,
          );
        }
        if (budgetMs !== Infinity && defaultClockNow() - startedAt >= budgetMs) return;
      }
    });
  }

  private advance(app: App, input: Uint8Array): void {
    writeInputs(app.world, this.activeInputs, input);
    app.step();
  }

  private compare(step: number, recordedHash: number): Divergence | null {
    const expectedHash = this.options.expectedHash
      ? this.options.expectedHash(step + 1)
      : recordedHash;
    if (expectedHash === undefined) return null;
    const actualHash = this.app.world.stateHash();
    if (actualHash === expectedHash) return null;
    const { reference } = this.options;
    const entities =
      reference && this.referenceActive
        ? { entities: diffWorlds(reference.world, this.app.world) }
        : {};
    return { step, expectedHash, actualHash, ...entities };
  }

  private restore(
    bytes: Uint8Array,
    divergence: Divergence | null,
    sandbox?: SandboxSnapshot,
  ): void {
    checkCanRestore(this.app);
    this.app.world.restore(bytes);
    if (sandbox) this.app.sandbox.restoreAll(sandbox);
    this.firstDivergence = divergence;
    // The reference only ever runs forward; after a jump the two are no longer at the same step.
    this.referenceActive = false;
  }
}

/** One line for logs and the command line. */
export function formatDivergence(player: ReplayPlayer): string {
  const { divergence, recording } = player;
  const { firstStep, state, steps } = recording;
  if (!divergence) {
    const from = firstStep === 0 ? "" : ` from step ${firstStep}`;
    const old =
      state && player.contentChanged
        ? "; the content changed since the recording, which brings its own state: changed scenes were not tested"
        : "";
    return `no divergence in ${player.position - firstStep} of ${steps.length} steps${from}${old}`;
  }
  const { step, expectedHash, actualHash, entities } = divergence;
  const where = step < firstStep ? "before the first step" : `at step ${step}`;
  const why = [
    player.contentChanged ? "the content changed since the recording" : "",
    player.codeChanged ? "the code changed since the recording" : "",
  ].filter((s) => s !== "");
  const first = entities?.[0];
  const field = first?.fields[0];
  const what = first
    ? `; entity ${first.entity}${field ? ` ${field.component}${field.field ? `.${field.field}` : ""}: expected ${JSON.stringify(field.expected)}, got ${JSON.stringify(field.actual)}` : ` only exists in the ${first.in} World`}`
    : "";
  return `diverged ${where}: expected ${hex(expectedHash)}, got ${hex(actualHash)}${what}${why.length > 0 ? ` (${why.join(", ")})` : ""}`;
}
