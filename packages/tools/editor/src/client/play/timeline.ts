import {
  applyInitialEntities,
  applyReproBoundary,
  applyReproInitial,
  applyResolvedFields,
} from "@takten/build/reproduction";
import type { SandboxStorage } from "@takten/platform";
import {
  type AnyDataComponentDef,
  type EntityId,
  type ScalarLogicalValue,
  SnapshotBuffer,
  type World,
  xxHash32Words,
} from "@takten/ecs";
import type { App, Plugin, SandboxChanges, SandboxSnapshot } from "@takten/core";
import { actionsForResource, POINTER_BUTTONS, readInputBlock, type ActionDef } from "@takten/input";
import { reproExpectedHash, type TaktenRepro } from "@takten/report";
import { ChildOf, Transform3D } from "@takten/transform";
import { logger, logStepsFrom } from "@takten/log";
import {
  checkRecordingCompatible,
  createRecorder,
  packState,
  ReplayCheckpoints,
  ReplayPlayer,
  resolveInputs,
  type RecordedState,
  type RecorderOptions,
  type ReplayOptions,
  type ReplayCheckpointsOptions,
  type Recording,
} from "@takten/replay";
import {
  currentScene,
  fieldWriteError,
  type ComponentMap,
  type ComponentRegistry,
  type JsonValue,
  type ResolveAsset,
} from "@takten/scene";
import {
  formatEntityRef,
  parseEntityRef,
  resolveEntityByRef,
  resolveEntityRefOf,
  trackerForWorld,
  type EntityRef,
} from "./entityRef";
import {
  DEFAULT_MAX_GHOST_SAMPLES,
  GhostSampleCollector,
  MAX_GHOST_ENTITIES,
  MAX_GHOST_SCAN_STEPS,
  selectGhostSampleSteps,
  type GhostTrajectorySnapshot,
} from "./ghostTrajectory";
import type { InputSpan } from "./inputTrack";

const DEFAULT_SLICE_BUDGET_MS = 12;

type AnyComponent = AnyDataComponentDef<Record<string, never>>;

/**
 * Dual-intent parameter editing scope during Play:
 * - `retroactive-initial`: patches the initial scene (`initialScenePatch`) and re-simulates along `masterInputs`.
 * - `step-override`: injects an explicit keyframe override at `step` without modifying initial scene config.
 */
export type PlayEditScope =
  | { readonly kind: "retroactive-initial" }
  | { readonly kind: "step-override"; readonly step: number };

export interface TimelineOptions extends RecorderOptions {
  readonly trial?: import("./actionTrial").ActionTrial;
  readonly registry?: ComponentRegistry;
  readonly resolveAsset?: ResolveAsset;
  /** How states are kept for scrubbing, e.g. with a clock of its own. Default: as often as the steps are slow. */
  readonly checkpoints?: Omit<ReplayCheckpointsOptions, "sameBeginning">;
}

/** Initial-scene entity addition or deletion applied retroactively at step 0 (`R-14`). */
export type InitialEntityOp =
  | {
      readonly kind: "create";
      readonly file: string;
      readonly entity: string;
      readonly parent?: string | null;
      readonly preset?: string;
      readonly components: ComponentMap;
    }
  | {
      readonly kind: "delete";
      readonly file: string;
      readonly entity: string;
    };

/** A value from outside of the game, as the component stores it. */
export interface Write {
  readonly entity: EntityId;
  /** Original authoring value and document, before encoding assets or entity references. */
  readonly documentValue?: JsonValue;
  readonly file?: string;
  readonly entityRef?: EntityRef;
  readonly component: AnyComponent;
  readonly field: string;
  readonly value: ScalarLogicalValue;
  readonly scope?: PlayEditScope;
}

/** Captured crash metadata when simulation throws during step `K`. */
export interface StepFault {
  readonly step: number;
  readonly restoredStep: number;
  readonly error: unknown;
}

/** Progress report for incremental frame-sliced seeking (`> 12ms`). */
export interface SeekSliceResult {
  readonly done: boolean;
  readonly current: number;
  readonly target: number;
  readonly fault: StepFault | null;
}

interface StoredStepWrite {
  readonly write: Write;
  /** A new historical override first sees its unmodified field when replay reaches it. */
  readonly baseline: ScalarLogicalValue | undefined;
}

interface PausedFrame {
  readonly step: number;
  readonly world: Uint8Array;
  readonly sandbox: SandboxSnapshot;
}

type SceneSwitch = { readonly step: number; readonly file: string };

// Five decimals distinguish adjacent quantized axis and gesture values.
const inputValue = (value: number) => Number(value.toFixed(5));

type BlockReader = ReturnType<typeof readInputBlock>;

function actionLabel(input: BlockReader, name: string, def: ActionDef): string | undefined {
  if (def.kind === "axis") {
    const value = input.axis(name);
    return value ? `${name} ${inputValue(value)}` : undefined;
  }
  if (def.kind === "vector" || def.kind === "delta") {
    const { x, y } = input[def.kind](name);
    return x || y ? `${name} (${inputValue(x)}, ${inputValue(y)})` : undefined;
  }
  if ("analog" in def) {
    const strength = input.strength(name);
    if (strength) return `${name} ${inputValue(strength)}`;
  }
  if (!input.pressed(name) && !input.justPressed(name)) return;
  if (def.kind === "button") {
    const count = input.presses(name);
    return count > 1 ? `${name} ×${count}` : name;
  }
  const gesture = input.gesture(name);
  if (def.gesture === "swipe") return `${name} (${gesture.dx}, ${gesture.dy})`;
  if (def.gesture === "pinch") return `${name} ×${inputValue(gesture.scale)}`;
  if (def.gesture === "rotate") return `${name} ${inputValue(gesture.angle)} rad`;
  return `${name} (${gesture.x}, ${gesture.y})`;
}

function inputLabels(app: App, options: TimelineOptions) {
  const players: {
    offset: number;
    block: Uint8Array;
    input: BlockReader;
    defs: [string, ActionDef][];
    spatial3D: boolean;
  }[] = [];
  let offset = 0;
  let commandOffset: number | undefined;
  for (const resource of resolveInputs(app.world, options.inputs, options.strictInputs)) {
    if (resource === options.trial?.resource) commandOffset = offset;
    const actions = actionsForResource(resource);
    if (actions) {
      const { stride } = actions.layout;
      const defs = Object.entries(actions.defs);
      const spatial3D = actions.layout.worldPointer3D >= 0;
      for (let i = 0; i < actions.players; i++) {
        const block = new Uint8Array(stride);
        players.push({
          offset: offset + i * stride,
          block,
          input: readInputBlock(actions, block),
          defs,
          spatial3D,
        });
      }
    }
    offset += resource.byteLength;
  }
  if (!players.length && commandOffset === undefined) return;
  let previous: Uint8Array | undefined;
  let label = "";
  return (bytes: Uint8Array) => {
    // Equal neighbouring samples share a buffer in both live and decoded recordings.
    if (bytes === previous) return label;
    previous = bytes;
    const labels: string[] = [];
    if (commandOffset !== undefined) {
      const code = new DataView(bytes.buffer, bytes.byteOffset + commandOffset, 4).getUint32(
        0,
        true,
      );
      const action = options.trial?.selection.fixture.actions[code - 1];
      if (action) labels.push(action);
    }
    for (const [index, { offset, block, input, defs, spatial3D }] of players.entries()) {
      block.set(bytes.subarray(offset, offset + block.length));
      const active: string[] = [];
      for (const [name, def] of defs) {
        const action = actionLabel(input, name, def);
        if (action) active.push(action);
      }
      const { pointer } = input;
      for (const button of POINTER_BUTTONS) {
        if (pointer.pressed(button) || pointer.justPressed(button))
          active.push(`pointer.${button} (${pointer.x}, ${pointer.y})`);
      }
      if (spatial3D) {
        const sample = pointer.worldPointer3D();
        if (sample.kind === "point") {
          const { x, y, z } = sample.position;
          active.push(`pointer3d.point (${inputValue(x)}, ${inputValue(y)}, ${inputValue(z)})`);
        } else if (sample.kind === "ray") {
          const { origin, direction } = sample.ray;
          active.push(
            `pointer3d.ray (${inputValue(origin.x)}, ${inputValue(origin.y)}, ${inputValue(origin.z)} -> ${inputValue(direction.x)}, ${inputValue(direction.y)}, ${inputValue(direction.z)})`,
          );
        } else if (sample.kind !== "absent") {
          active.push(`pointer3d.${sample.kind}`);
        }
      }
      if (active.length)
        labels.push((players.length > 1 ? `P${index + 1} · ` : "") + active.join(" + "));
    }
    label = labels.join(" / ");
    return label;
  };
}

interface ImportedHistory {
  readonly transitions?: readonly SceneSwitch[];
  readonly bundle: TaktenRepro;
  readonly storage?: SandboxStorage;
}

interface OriginalHistory {
  readonly inputSpans: InputSpan[];
  readonly imported: ImportedHistory | undefined;
  readonly incident: StepFault | null;
  readonly transitions: readonly SceneSwitch[];
  readonly checkpoints: ReplayCheckpoints;
  readonly recording: Recording;
  readonly cursor: PausedFrame;
  readonly tail: PausedFrame | null;
  readonly betweenSteps: Map<number, SandboxChanges[]>;
  readonly initialWrites: Map<string, Write>;
  readonly initialBaselines: Map<string, ScalarLogicalValue>;
  readonly initialOps: InitialEntityOp[];
  readonly stepWrites: Map<number, Map<string, StoredStepWrite>>;
  readonly firstMismatch: number | null;
}

const readField = (world: World, entity: EntityId, component: AnyComponent, field: string) =>
  world.getField(entity, component, field as never) as ScalarLogicalValue;

const writeKey = (ref: EntityRef, { component, field }: Pick<Write, "component" | "field">) =>
  `${formatEntityRef(ref)} ${component.name} ${field}`;

function resolveWriteRef(
  world: World,
  write: Pick<Write, "entity" | "entityRef">,
): EntityRef | null {
  return write.entityRef ?? resolveEntityRefOf(world, write.entity) ?? null;
}

function resolveWriteTarget(
  world: World,
  write: Pick<Write, "entity" | "entityRef">,
): EntityId | null {
  if (write.entityRef) {
    const found = resolveEntityByRef(world, write.entityRef);
    return found !== undefined && world.isAlive(found) ? found : null;
  }
  return world.isAlive(write.entity) ? write.entity : null;
}

function cloneRecordingForReplay(source: Recording): Recording {
  return {
    ...source,
    state: source.state ? { ...source.state, packed: source.state.packed.slice() } : null,
    steps: source.steps.slice(),
  };
}

/**
 * The steps of a running game: forward by playing, back and forth by replaying.
 * Decouples the permanent `masterInputs` track from derived simulation `ReplayCheckpoints` (L0/L1/L2)
 * so pause/scrub edits never truncate `timeline.end` (`R-6`), and guards steps with `SnapshotBuffer` (`R-11`).
 */
export class Timeline {
  readonly plugins: readonly Plugin[];
  /** Called only when resuming live play from `< end`, truncating recorded future after `step`. */
  onRewind: (step: number) => void = () => {};

  private readonly recorder;
  private derivedCheckpoints: ReplayCheckpoints;
  /** Permanent `retroactive-initial` patches applied at `firstStep`. */
  private initialWrites = new Map<string, Write>();
  /** Initial-scene entity additions/deletions applied at step 0 (`R-14`). */
  private initialOps: InitialEntityOp[] = [];
  /** Step-0 baseline field values captured before applying `initialWrites`, for clean Undo. */
  private initialBaselines = new Map<string, ScalarLogicalValue>();
  /** Explicit `step-override` keyframes keyed by step, then field key. */
  private stepWrites = new Map<number, Map<string, StoredStepWrite>>();
  /** Master recording decoupled from derived checkpoints; truncated only on explicit live branch resume. */
  private master: Recording | null = null;
  private liveBaseStep = 0;
  private replay: ReplayPlayer | null = null;
  /** The last frame as the game left it, taken when replaying began. Going back to `end` restores it. */
  private liveTail: PausedFrame | null = null;
  private original: OriginalHistory | null = null;
  private firstMismatch: number | null = null;
  private imported: ImportedHistory | undefined;
  private importedThrough = Infinity;
  private readonly sceneSwitches = new Map<number, string>();
  private labelInput: ReturnType<typeof inputLabels>;
  private spans: InputSpan[] = [];
  private switchesBeforeStep: number | undefined;

  get importedRepro(): TaktenRepro | null {
    return this.imported?.bundle ?? null;
  }

  hasRecomputedBoundary(step: number): boolean {
    return this.effectiveHashes.has(step);
  }

  get retainedImportEnd(): number {
    return this.importedThrough;
  }
  /** Only changed boundaries need their own evidence. The immutable prefix uses the recorder. */
  private readonly effectiveHashes = new Map<number, number>();
  private firstEditedStep = Infinity;
  private failedInput: Uint8Array | undefined;
  /**
   * What the sandbox held when the last played step ended, while the game is played and not replayed. What it holds
   * more before the next step was written outside of a step.
   */
  private afterLiveStep: SandboxSnapshot | null = null;
  /**
   * What the game wrote to the sandbox outside of a step, by the step count it had then. Like the inputs it is part
   * of what was played and no outcome of a step: a replay that comes to that step count makes it again.
   */
  private betweenSteps = new Map<number, SandboxChanges[]>();
  private running: {
    readonly app: App;
    readonly authoring: Pick<TimelineOptions, "registry" | "resolveAsset">;
    readonly start: Uint8Array;
    readonly startSandbox: SandboxSnapshot;
    readonly preStepBuffer: SnapshotBuffer;
  } | null = null;
  private preStep: {
    readonly step: number;
    readonly sandbox: SandboxSnapshot | undefined;
  } | null = null;
  private samplingGhost = false;
  private liveStepStartedAt = 0;
  private _fault: StepFault | null = null;
  private incident: StepFault | null = null;
  private watchedEntityKeys: string[] = [];
  private _ghost: GhostTrajectorySnapshot | null = null;
  private unregisterTracker: (() => void) | null = null;
  private stopTrackingSteps: (() => void) | null = null;

  constructor(private readonly options: TimelineOptions) {
    this.recorder = createRecorder(options);
    this.derivedCheckpoints = this.newCheckpoints();
    const writes: Plugin = {
      name: "editor.writes",
      build: (b) => b.beforeStep("editor.writes", () => (app) => this.beforeStep(app)),
    };
    this.plugins = [this.recorder.plugin, writes];
  }

  get trial() {
    return this.options.trial;
  }

  get recordingOptions(): RecorderOptions {
    return this.options;
  }

  /** Once the app, which was built with `plugins`, is ready. */
  begin(
    app: App,
    authoring: Pick<TimelineOptions, "registry" | "resolveAsset"> = this.options,
  ): void {
    this.dispose();
    const tracker = trackerForWorld(app.world);
    tracker.clear();
    tracker.setHasScenes(app.components.has("SceneOrigin"));
    tracker.setHasChildOf(app.relations.has("ChildOf"));
    tracker.syncWorld(app.world, app.stepIndex);
    this.unregisterTracker = app.sandbox.register(tracker);
    this.running = {
      app,
      authoring,
      start: app.world.snapshot(),
      startSandbox: app.sandbox.captureAll(),
      preStepBuffer: new SnapshotBuffer(),
    };
    this.liveBaseStep = app.stepIndex;
    this.labelInput = inputLabels(app, this.options);
    this.spans = [];
    this.sceneSwitches.clear();
    this.liveTail = null;
    this.afterLiveStep = this.running.startSandbox;
    this.derivedCheckpoints.record(app, 0);
    this.betweenSteps.clear();
    this.stopTrackingSteps = app.onAfterStep(() => {
      this.preStep = null;
      if (
        !this.samplingGhost &&
        !this.replay &&
        this.incident &&
        app.stepIndex >= this.incident.step
      ) {
        this.incident = null;
      }
      if (!this.samplingGhost && this.switchesBeforeStep !== undefined) {
        const { file, switches } = currentScene(app.world);
        if (file && switches !== this.switchesBeforeStep)
          this.sceneSwitches.set(app.stepIndex, file);
      }
      tracker.syncWorld(app.world, Math.max(0, app.stepIndex - 1));
      if (!this.replay && !this.samplingGhost && app.stepIndex >= this.firstEditedStep) {
        const hash = this.recorder.lastStepHash;
        if (hash !== undefined) this.effectiveHashes.set(app.stepIndex, hash);
        if (this.stepWrites.has(app.stepIndex)) {
          this.applyStepOverridesAt(app.stepIndex);
          this.effectiveHashes.set(app.stepIndex, app.world.stateHash());
        }
      }
      if (!this.replay && !this.samplingGhost) {
        const input = this.recorder.lastStepInput;
        if (input && this.labelInput) {
          this.trimInputs(this.first, app.stepIndex - 1);
          this.appendInput(app.stepIndex, input);
        }
        this.afterLiveStep = app.sandbox.captureChanging();
        // Scrubbing back later starts from the nearest of these, not from the first step. They are kept where a
        // replay keeps its own: after a step, before the next one samples its input.
        this.derivedCheckpoints.record(
          app,
          this.derivedCheckpoints.nowMs() - this.liveStepStartedAt,
          this.first,
        );
      }
    });
  }

  dispose(): void {
    this.releaseReplay();
    this.derivedCheckpoints.clear();
    this.original = null;
    this.liveTail = null;
    this.stopTrackingSteps?.();
    this.stopTrackingSteps = null;
    this.unregisterTracker?.();
    this.unregisterTracker = null;
    this._ghost = null;
  }

  private releaseReplay(): void {
    this.replay?.dispose();
    this.replay = null;
  }

  /** Steps done. */
  get step(): number {
    return this.app.stepIndex;
  }

  get first(): number {
    if (this.replay) return this.replay.recording.firstStep;
    if (this.master) return this.master.firstStep;
    return this.recorder.firstStep;
  }

  get end(): number {
    if (this.replay) return this.replay.end;
    const recorded = this.recorder.firstStep + this.recorder.length;
    return this.master
      ? Math.max(this.master.firstStep + this.master.steps.length, recorded)
      : recorded;
  }

  /**
   * Where replaying first ended a step in another state than the game did: something changed the World outside of the
   * steps, or a step is not deterministic. Frames from there on are not what was played. Null with edits, which make
   * the replay another timeline on purpose.
   */
  get divergence(): { readonly step: number } | null {
    if (this.hasEdits || !this.replay || this.liveTail?.step === this.step) return null;
    const mismatch = this.replay.divergence;
    // The player indexes the input; the timeline navigates to the resulting boundary.
    return mismatch && { ...mismatch, step: mismatch.step + 1 };
  }

  get firstDivergence(): number | null {
    return this.firstMismatch;
  }

  private rememberDivergence(): void {
    const mismatch = this.divergence;
    if (mismatch && (this.firstMismatch === null || mismatch.step < this.firstMismatch)) {
      this.firstMismatch = mismatch.step;
    }
  }

  private get hasEdits(): boolean {
    return (
      this.initialWrites.size > 0 ||
      this.stepWrites.size > 0 ||
      this.initialOps.length > 0 ||
      (this.original !== null && this.original.imported !== this.imported)
    );
  }

  /** Last uncaught simulation step fault, cleared when healed or rewound before fault step. */
  get fault(): StepFault | null {
    return this._fault;
  }

  /** Rewinding clears the active fault but keeps the location of the original incident. */
  get recordedFault(): StepFault | null {
    return this.incident;
  }

  get inputSpans(): readonly InputSpan[] | undefined {
    return this.labelInput ? this.spans : undefined;
  }

  private appendInput(step: number, input: Uint8Array): void {
    const label = this.labelInput?.(input);
    if (!label) return;
    const last = this.spans.at(-1);
    if (last && last.end === step - 1 && last.label === label)
      this.spans[this.spans.length - 1] = { ...last, end: step };
    else this.spans.push({ first: step, end: step, label });
  }

  private trimInputs(first: number, end: number): void {
    const spans = this.spans;
    let drop = 0;
    while (drop < spans.length && spans[drop]!.end <= first) drop++;
    if (drop) spans.splice(0, drop);
    if (spans[0] && spans[0].first <= first) spans[0] = { ...spans[0], first: first + 1 };
    while (spans.length && spans.at(-1)!.first > end) spans.pop();
    const last = spans.at(-1);
    if (last && last.end > end) spans[spans.length - 1] = { ...last, end };
  }

  transitions(): readonly SceneSwitch[] {
    const first = this.first;
    return Array.from(this.sceneSwitches, ([step, file]) => ({ step, file }))
      .filter((entry) => entry.step >= first)
      .sort((a, b) => a.step - b.step);
  }

  private truncateTransitions(after: number): void {
    for (const step of this.sceneSwitches.keys()) {
      if (step > after) this.sceneSwitches.delete(step);
    }
  }

  /** Steps holding explicit `step-override` keyframes (sorted ascending). */
  overrideSteps(): readonly number[] {
    const imported =
      this.imported?.bundle.stepOverrides
        .filter(({ step }) => step <= this.importedThrough)
        .map(({ step }) => step) ?? [];
    return [...new Set([...imported, ...this.stepWrites.keys()])].toSorted((a, b) => a - b);
  }

  /** Initial unpatched step-0 value if overridden by `retroactive-initial`. */
  initialBaseline(
    entity: EntityId,
    component: AnyComponent,
    field: string,
  ): ScalarLogicalValue | undefined {
    const ref = this.running ? resolveEntityRefOf(this.running.app.world, entity) : undefined;
    if (!ref) return undefined;
    return this.initialBaselines.get(`${formatEntityRef(ref)} ${component.name} ${field}`);
  }

  initialEntityOps(): readonly InitialEntityOp[] {
    return this.initialOps;
  }

  initialWriteEntries(): readonly Write[] {
    return [...this.initialWrites.values()];
  }

  stepOverrideEntries(): ReadonlyMap<number, readonly Write[]> {
    const out = new Map<number, Write[]>();
    for (const [step, map] of this.stepWrites) {
      if (map.size > 0) {
        out.set(
          step,
          [...map.values()].map((entry) => entry.write),
        );
      }
    }
    return out;
  }

  masterRecording(): Recording {
    return this.replay ? cloneRecordingForReplay(this.replay.recording) : this.recording();
  }

  /** Capture unseen edited boundaries without moving the active player or its checkpoint cache. */
  private completeEvidence(master: Recording): {
    fault?: StepFault;
    checkpoint?: { initialHash: number; state: RecordedState };
  } {
    const end = master.firstStep + master.steps.length;
    const fill =
      this.replay && !this._fault && this.firstEditedStep <= end && !this.effectiveHashes.has(end);
    // A retained recording begins after the checkpoint's writes. The file format
    // can only carry later overrides, so include edits at this step in its state.
    const rebase = master.firstStep > 0 && this.stepWrites.has(master.firstStep);
    if (!fill && !rebase) return {};
    const { app, start, startSandbox } = this.begun;
    const world = app.world.snapshot();
    const sandbox = app.sandbox.captureAll();
    const { inputs, contentHash, codeHash } = this.options;
    return app.withExecutionPhase("scrub_resim", () => {
      let player: ReplayPlayer | undefined;
      try {
        app.world.restore(start);
        app.sandbox.restoreAll(startSandbox);
        player = new ReplayPlayer(app, master, {
          inputs,
          contentHash,
          codeHash,
          notifySeek: false,
          ...this.replayBoundaries(master),
        });
        const evidence = rebase
          ? {
              checkpoint: {
                initialHash: app.world.stateHash(),
                state: packState(app.world.snapshot()),
              },
            }
          : {};
        while (fill && !player.atEnd) {
          const restoredStep = player.position;
          try {
            player.step();
          } catch (error) {
            return { ...evidence, fault: { step: restoredStep + 1, restoredStep, error } };
          }
        }
        return evidence;
      } finally {
        player?.dispose();
        this.preStep = null;
        app.world.restore(world);
        app.sandbox.restoreAll(sandbox);
      }
    });
  }

  exportReproHistory(): {
    readonly fault?: StepFault;
    readonly checkpoint?: { initialHash: number; state: RecordedState };
    readonly selection: "original" | "attempt";
    readonly hashes: readonly number[];
    readonly changes: ReadonlyMap<number, readonly SandboxChanges[]>;
    readonly failingInput?: Uint8Array;
  } {
    if (!this.replay) this.keepWritesBetweenSteps(this.app.sandbox.captureChanging());
    const master = this.masterRecording();
    const { firstStep, steps } = master;
    const { fault, checkpoint } = this.completeEvidence(master);
    const hashes: number[] = [];
    for (let index = 0; index <= steps.length; index++) {
      const hash = this.expectedHash(master, firstStep + index);
      if (hash === undefined) break;
      hashes.push(hash);
    }
    return {
      selection: this.inAttempt || this.hasEdits ? "attempt" : "original",
      hashes,
      changes: this.betweenSteps,
      ...(checkpoint && { checkpoint }),
      ...(fault && { fault, failingInput: steps[fault.restoredStep - firstStep]!.input }),
      ...(this._fault && this.failedInput && { failingInput: this.failedInput.slice() }),
    };
  }

  private expectedHash(master: Recording, step: number): number | undefined {
    if (step >= this.firstEditedStep) return this.effectiveHashes.get(step);
    if (this.imported && step <= this.importedThrough)
      return reproExpectedHash(this.imported.bundle, master, step);
    return step === master.firstStep
      ? master.initialHash
      : master.steps[step - master.firstStep - 1]?.hash;
  }

  private invalidateEvidence(at: number): void {
    if (this.incident && at < this.incident.step) this.incident = null;
    if (this.firstMismatch !== null && this.firstMismatch >= at) this.firstMismatch = null;
    this.truncateTransitions(at);
    this.firstEditedStep = Math.min(this.firstEditedStep, at);
    for (const step of this.effectiveHashes.keys()) {
      if (step >= at) this.effectiveHashes.delete(step);
    }
  }

  /**
   * Returns a packed World snapshot at or before `targetStep` from derived checkpoints so a front-trimmed
   * export still carries an exact runnable starting snapshot for `firstStep`.
   */
  snapshotAtOrBefore(targetStep: number): {
    readonly step: number;
    readonly initialHash: number;
    readonly state: RecordedState;
    readonly sandbox?: SandboxSnapshot;
  } | null {
    const cp = this.derivedCheckpoints.latest("", targetStep);
    if (!cp) return null;
    const words = new Uint32Array(
      cp.bytes.buffer,
      cp.bytes.byteOffset,
      Math.floor(cp.bytes.byteLength / 4),
    );
    return {
      step: cp.step,
      initialHash: xxHash32Words(words),
      state: packState(cp.bytes),
      ...(cp.sandbox && { sandbox: cp.sandbox }),
    };
  }

  /** Replaces the timeline's master recording with an imported recording and prepares deterministic playback. */
  loadReplayRecording(master: Recording, imported?: ImportedHistory): void {
    if (!this.running) throw new Error("[editor] the timeline has not begun");
    // Validate layout and input compatibility before mutating any timeline or World state.
    checkRecordingCompatible(
      this.running.app,
      master,
      this.options.inputs,
      this.options.strictInputs,
    );
    const cloned = cloneRecordingForReplay(master);
    this.imported = imported;
    this.incident = null;
    this.sceneSwitches.clear();
    for (const { step, file } of imported?.transitions ?? []) this.sceneSwitches.set(step, file);
    this.importedThrough = master.firstStep + master.steps.length;
    this.original = null;
    this.firstMismatch = null;
    this.firstEditedStep = Infinity;
    this.effectiveHashes.clear();
    this.initialWrites.clear();
    this.initialBaselines.clear();
    this.initialOps = [];
    this.stepWrites.clear();
    this._ghost = null;
    this._fault = null;
    this.master = cloned;
    this.liveTail = null;
    this.betweenSteps.clear();
    this.dropDerived();
    this.afterLiveStep = null;
    this.createReplayFromStart(cloned);
    this.spans = [];
    if (this.labelInput) {
      for (const [index, step] of cloned.steps.entries())
        this.appendInput(cloned.firstStep + index + 1, step.input);
    }
    this.rememberDivergence();
    this.liveBaseStep = cloned.firstStep > 0 ? cloned.firstStep : 0;
  }

  clearFault(): void {
    this._fault = null;
  }

  /** Selects entity keys whose pre-edit baseline trajectory is recorded during parameter edits. */
  setGhostWatchedEntities(keys: readonly string[]): void {
    const next = [...new Set(keys)].slice(0, MAX_GHOST_ENTITIES);
    this.watchedEntityKeys = next;
  }

  ghostTrajectory(): GhostTrajectorySnapshot | null {
    return this._ghost;
  }

  clearGhostTrajectory(): void {
    this._ghost = null;
  }

  /** Drops local parameter/step overrides when reconnecting cleanly to Live Dev tail. */
  clearEditsForLiveReconnect(): boolean {
    this._ghost = null;
    if (!this.hasEdits) return false;
    this.initialWrites.clear();
    this.initialBaselines.clear();
    this.initialOps = [];
    this.stepWrites.clear();
    this.dropDerived();
    this.releaseReplay();
    return true;
  }

  /** Pause enters replay view cleanly if any future steps exist; otherwise keeps current live tail. */
  pause(): void {
    this.preStep = null;
  }

  get inHistory(): boolean {
    return this.replay !== null;
  }

  get hasLiveTail(): boolean {
    return this.liveTail !== null;
  }

  get inAttempt(): boolean {
    return this.original !== null;
  }

  /** Retain one immutable source, sharing input bytes and copy-on-write sandbox snapshots. */
  beginAttempt(): void {
    if (this.original) return;
    const cursor = {
      step: this.step,
      world: this.app.world.snapshot(),
      sandbox: this.app.sandbox.captureAll(),
    };
    if (!this.replay) this.keepWritesBetweenSteps(cursor.sandbox);
    const checkpoints = this.derivedCheckpoints;
    this.derivedCheckpoints = checkpoints.fork();
    this.original = {
      inputSpans: this.spans,
      imported: this.imported,
      incident: this.incident,
      transitions: this.transitions(),
      checkpoints,
      recording: this.masterRecording(),
      cursor,
      tail: this.replay ? this.liveTail : cursor,
      initialWrites: new Map(this.initialWrites),
      initialBaselines: new Map(this.initialBaselines),
      initialOps: this.initialOps.slice(),
      stepWrites: new Map([...this.stepWrites].map(([step, writes]) => [step, new Map(writes)])),
      betweenSteps: new Map(
        [...this.betweenSteps].map(([step, changes]) => [step, changes.slice()]),
      ),
      firstMismatch: this.firstMismatch,
    };
    this.spans = this.spans.slice();
    this.firstMismatch = null;
  }

  returnToOriginal(): void {
    const original = this.original;
    if (!original) return;
    const from = this.step;
    const { recording, cursor } = original;
    this.spans = original.inputSpans;
    this.master = recording;
    this.imported = original.imported;
    this.importedThrough = recording.firstStep + recording.steps.length;
    this.initialOps = original.initialOps;
    this.initialWrites = original.initialWrites;
    this.initialBaselines = original.initialBaselines;
    this.stepWrites = original.stepWrites;
    this.betweenSteps = original.betweenSteps;
    this.firstMismatch = original.firstMismatch;
    this.incident = original.incident;
    this.sceneSwitches.clear();
    for (const { step, file } of original.transitions) this.sceneSwitches.set(step, file);
    this.firstEditedStep = Infinity;
    this.effectiveHashes.clear();
    this._ghost = null;
    this.preStep = null;
    this._fault = null;
    this.afterLiveStep = null;
    this.derivedCheckpoints = original.checkpoints;
    this.createReplayFromStart(recording);
    this.app.world.restore(cursor.world);
    this.app.sandbox.restoreAll(cursor.sandbox);
    this.liveTail = original.tail;
    this.original = null;
    this.trial?.restore();
    this.app.notifyTimelineSeek(cursor.step - from);
  }

  /** Only an explicit return to the captured tail restores live sampling. */
  returnToLive(): void {
    if (!this.liveTail) return;
    const from = this.step;
    this.restoreLiveTail();
    this.enterLive();
    if (this.step !== from) this.app.notifyTimelineSeek(this.step - from);
  }

  takeOver(trialInputs?: Map<number, number>): void {
    if (!this.replay || this.divergence || this._fault) return;
    this.beginAttempt();
    this.preStep = null;
    this._fault = null;
    this._ghost = null;
    const at = this.step;
    const { atEnd } = this.replay;
    this.importedThrough = Math.min(this.importedThrough, at);
    this.incident = null;
    this.truncateTransitions(at);
    this.trimInputs(this.first, at);
    const master = cloneRecordingForReplay(this.replay.recording);
    if (!atEnd) {
      const keep = Math.max(0, at - master.firstStep);
      for (const step of this.effectiveHashes.keys()) {
        if (step > at) this.effectiveHashes.delete(step);
      }
      this.master = { ...master, steps: master.steps.slice(0, keep) };
      for (const step of this.stepWrites.keys()) {
        if (step > at) this.stepWrites.delete(step);
      }
      this.derivedCheckpoints.dropAfter(at);
    } else {
      this.master = master;
    }
    if (trialInputs) this.trial?.branch(trialInputs, at);
    this.enterLive();
    if (!atEnd) this.onRewind(at);
  }

  /** Executes one step forward (from master replay if present, else live). Restores `K - 1` on fault (`R-11`). */
  next(): StepFault | null {
    this._fault = null;
    if (this.replay?.atEnd) return null;
    const fault = this.runGuardedStep(() => {
      if (this.replay) {
        this.replay.step();
      } else {
        this.app.step();
      }
    });
    if (!fault && this.replay) {
      this.rememberDivergence();
      if (!this.restoreLiveTailAt(this.step)) this.arrive();
    }
    return fault;
  }

  /** Seeks to `targetStep` synchronously along `masterInputs` with fault recovery. */
  seek(targetStep: number): StepFault | null {
    return this.moveTo(targetStep).fault;
  }

  /**
   * Frame-sliced seek bounded by `budgetMs` (12ms default) so heavy re-simulation yields cleanly across rAF frames
   * while remaining in `scrub_resim` (`scrub-slice` lifecycle).
   */
  seekSlice(targetStep: number, budgetMs = DEFAULT_SLICE_BUDGET_MS): SeekSliceResult {
    return this.moveTo(targetStep, budgetMs);
  }

  private moveTo(targetStep: number, budgetMs?: number): SeekSliceResult {
    // Constructing a player can itself restore the destination, including a retained first step.
    const from = this.step;
    const clamped = this.clampStep(targetStep);
    if (from === clamped && !this._fault) {
      return { done: true, current: from, target: clamped, fault: null };
    }
    this._fault = null;
    let done = this.restoreLiveTailAt(clamped);
    let fault: StepFault | null = null;
    if (!done) {
      const replay = this.ensureReplay();
      fault = this.runGuardedStep(() => {
        if (budgetMs === undefined) {
          replay.seek(clamped);
          done = true;
        } else {
          done = replay.seekWithin(clamped, budgetMs);
        }
      }, from);
      if (done && !fault) this.arrive();
    }
    if (!fault && this.step !== from) this.app.notifyTimelineSeek(this.step - from);
    return { done: done || fault !== null, current: this.step, target: clamped, fault };
  }

  /**
   * Applies writes either via `retroactive-initial` (patches initial scene and replays `masterInputs` up to current step)
   * or `step-override` (explicit keyframe at `scope.step`). Never truncates `masterInputs` / `timeline.end` (`R-6`).
   */
  write(
    writes: readonly Write[],
    { paused, scope }: { readonly paused: boolean; readonly scope?: PlayEditScope },
  ): StepFault | null {
    if (writes.length === 0) return null;

    const retroactive: Write[] = [];
    const perStep = new Map<number, Write[]>();

    for (const write of writes) {
      const effectiveScope = write.scope ?? scope ?? { kind: "step-override", step: this.step };
      const type = this.begun.authoring.registry?.get(write.component.name);
      if (type) {
        const denied = fieldWriteError(
          type,
          write.field,
          effectiveScope.kind === "step-override" ? "step" : "initial",
        );
        if (denied) throw new Error(`[editor] entity ${write.entity}: ${denied}`);
      }
      if (effectiveScope.kind === "retroactive-initial") {
        retroactive.push({ ...write, scope: effectiveScope });
      } else {
        const at = effectiveScope.step;
        const bucket = perStep.get(at) ?? [];
        bucket.push({ ...write, scope: effectiveScope });
        perStep.set(at, bucket);
      }
    }

    if (retroactive.length > 0) {
      this.maybeCaptureGhostBaseline("retroactive-initial", this.first);
    } else if (perStep.size > 0) {
      this.maybeCaptureGhostBaseline("step-override", Math.min(...perStep.keys()));
    }

    let fault: StepFault | null = null;
    if (perStep.size > 0) {
      fault = this.applyStepWrites(perStep, paused);
    }

    if (!fault && retroactive.length > 0) {
      fault = this.applyRetroactiveInitialWrites(retroactive, paused);
    }

    if (!this.hasEdits) this._ghost = null;

    return fault;
  }

  /** Resolve the whole proposed hierarchy at boundary zero before changing the active attempt. */
  private atInitialBoundary<T>(
    inspect: (app: App) => T,
    ops = this.initialOps,
    imported = this.imported,
  ): T {
    const { app, start, startSandbox } = this.begun;
    const world = app.world.snapshot();
    const sandbox = app.sandbox.captureAll();
    try {
      app.world.restore(start);
      app.sandbox.restoreAll(startSandbox);
      this.applyHierarchy(app, ops, imported);
      return inspect(app);
    } finally {
      app.world.restore(world);
      app.sandbox.restoreAll(sandbox);
    }
  }

  /** Sets the active retroactive initial entity additions/deletions and replays to current step (`R-14`). */
  private setInitialEntityOps(
    ops: readonly InitialEntityOp[],
    { paused = true }: { readonly paused?: boolean } = {},
  ): StepFault | null {
    this.initialOps = [...ops];
    const fault = this.applyRetroactiveInitialWrites([], paused);
    if (!this.hasEdits) this._ghost = null;
    return fault;
  }

  /** Already verified during import. A new hierarchy assigns new slots to surviving stable references. */
  private editedImport(
    keep: (patch: { file?: string; entity: string }) => boolean,
  ): ImportedHistory | undefined {
    if (!this.imported) return;
    const { bundle } = this.imported;
    const { entityOps, fieldEdits } = bundle.initialScenePatch;
    return {
      ...this.imported,
      bundle: {
        ...bundle,
        initialScenePatch: {
          entityOps: entityOps.filter(keep),
          fieldEdits: fieldEdits.filter(keep).map(({ lifetime: _slot, ...patch }) => patch),
        },
        stepOverrides: bundle.stepOverrides
          .filter(keep)
          .map(({ lifetime: _slot, ...patch }) => patch),
      },
    };
  }

  createInitialEntity(
    op: Omit<Extract<InitialEntityOp, { kind: "create" }>, "kind">,
    options?: { readonly paused?: boolean; readonly beforeEdit?: (() => void) | undefined },
  ): StepFault | null {
    const next = this.initialOps.filter(
      (existing) => !(existing.file === op.file && existing.entity === op.entity),
    );
    next.push({ kind: "create", ...op });
    const imported = this.editedImport(() => true);
    this.atInitialBoundary(() => {}, next, imported);
    options?.beforeEdit?.();
    this.maybeCaptureGhostBaseline("retroactive-initial", this.first);
    this.imported = imported;
    return this.setInitialEntityOps(next, options);
  }

  deleteInitialEntity(
    op: Omit<Extract<InitialEntityOp, { kind: "delete" }>, "kind">,
    options?: { readonly paused?: boolean; readonly beforeEdit?: (() => void) | undefined },
  ): { fault: StepFault | null; removed: ReadonlySet<string> } {
    const removed = this.atInitialBoundary((app) => {
      const { world } = app;
      const root = resolveEntityByRef(world, { kind: "scene", sceneId: op.entity });
      if (root === undefined) throw new Error(`[editor] ${op.file}: missing entity "${op.entity}"`);
      const ids = new Set([op.entity]);
      const nodes = [root];
      for (const node of nodes) {
        if (!app.relations.has("ChildOf")) break;
        world.eachSource(node, ChildOf, (child) => {
          nodes.push(child);
          const ref = resolveEntityRefOf(world, child);
          if (ref?.kind === "scene") ids.add(ref.sceneId);
        });
      }
      return ids;
    });
    const keep = (patch: { file?: string; entity: string }) => {
      if (patch.file && patch.file !== op.file) return true;
      const ref = parseEntityRef(patch.entity);
      return !removed.has(ref?.kind === "spawned" ? ref.spawnerSceneId : patch.entity);
    };
    const fromBundle = this.imported?.bundle.initialScenePatch.entityOps ?? [];
    const created = [...this.initialOps, ...fromBundle].some(
      (entry) => entry.kind === "create" && entry.file === op.file && entry.entity === op.entity,
    );
    const next = this.initialOps.filter(keep);
    if (!created) next.push({ kind: "delete", ...op });
    const imported = this.editedImport(keep);
    this.atInitialBoundary(() => {}, next, imported);
    options?.beforeEdit?.();
    this.maybeCaptureGhostBaseline("retroactive-initial", this.first);
    this.imported = imported;
    const prefixes = [...removed].map((id) => `${id} `);
    const deleted = (key: string) => prefixes.some((prefix) => key.startsWith(prefix));
    for (const key of this.initialBaselines.keys()) {
      if (deleted(key)) {
        this.initialWrites.delete(key);
        this.initialBaselines.delete(key);
      }
    }
    for (const [step, writes] of this.stepWrites) {
      for (const [key, { write }] of writes) {
        const ref = write.entityRef;
        if (
          (!write.file || write.file === op.file) &&
          (ref?.kind === "spawned" ? removed.has(ref.spawnerSceneId) : deleted(key))
        )
          writes.delete(key);
      }
      if (!writes.size) this.stepWrites.delete(step);
    }
    return { fault: this.setInitialEntityOps(next, options), removed };
  }

  private maybeCaptureGhostBaseline(
    scopeKind: "retroactive-initial" | "step-override",
    forkStep: number,
  ): void {
    if (this.watchedEntityKeys.length === 0) return;
    if (
      this._ghost !== null &&
      this._ghost.scopeKind === scopeKind &&
      this._ghost.forkStep === forkStep &&
      this.watchedEntityKeys.every((key) =>
        this._ghost!.tracks.some((track) => track.entityKey === key),
      )
    ) {
      return;
    }
    const master = this.replay ? cloneRecordingForReplay(this.replay.recording) : this.recording();
    const maxRecorded = master.firstStep + master.steps.length;
    const endLimit =
      this._fault !== null
        ? Math.min(maxRecorded, this._fault.restoredStep, forkStep + MAX_GHOST_SCAN_STEPS)
        : Math.min(maxRecorded, forkStep + MAX_GHOST_SCAN_STEPS);
    if (master.steps.length === 0 || endLimit < forkStep) return;
    if (scopeKind === "step-override" && forkStep >= endLimit) return;

    const { app, start, startSandbox } = this.begun;
    const savedWorld = app.world.snapshot();
    const savedSandbox = app.sandbox.captureAll();
    const savedStep = this.step;
    // Sampling has its own player. Preserve the live track without moving a paused game into history.
    if (!this.replay) {
      this.master = cloneRecordingForReplay(master);
      this.liveBaseStep = savedStep;
    }
    const sampleSteps = selectGhostSampleSteps(
      forkStep,
      endLimit,
      DEFAULT_MAX_GHOST_SAMPLES,
      savedStep,
    );
    const collector = new GhostSampleCollector(this.watchedEntityKeys, sampleSteps);

    app.withExecutionPhase("scrub_resim", () => {
      this.samplingGhost = true;
      let tempPlayer: ReplayPlayer | undefined;
      try {
        app.world.restore(start);
        app.sandbox.restoreAll(startSandbox);
        tempPlayer = new ReplayPlayer(app, master, {
          ...this.replayBoundaries(master),
          inputs: this.options.inputs,
          contentHash: this.options.contentHash,
          codeHash: this.options.codeHash,
        });
        collector.record(app.world, app.stepIndex);
        while (app.stepIndex < endLimit) {
          // A fault in a later step still leaves a useful prefix of the trajectory.
          try {
            if (!tempPlayer.step()) break;
          } catch (error) {
            logger("editor").warn("Ghost sampling stopped at step {step}", {
              step: app.stepIndex,
              error,
            });
            break;
          }
          collector.record(app.world, app.stepIndex);
        }
      } finally {
        tempPlayer?.dispose();
        this.samplingGhost = false;
        this.preStep = null;
        app.world.restore(savedWorld);
        app.sandbox.restoreAll(savedSandbox);
      }
    });

    this._ghost = collector.build(scopeKind, forkStep);
  }

  private get begun() {
    if (!this.running) throw new Error("[editor] the timeline has not begun");
    return this.running;
  }

  private get app(): App {
    return this.begun.app;
  }

  private clampStep(targetStep: number): number {
    return Math.max(this.first, Math.min(this.end, Math.round(targetStep)));
  }

  private recording(): Recording {
    const recent = this.recorder.recording();
    if (!this.master) {
      return cloneRecordingForReplay(recent);
    }
    const recentEnd = recent.firstStep + recent.steps.length;
    const masterEnd = this.master.firstStep + this.master.steps.length;
    if (recentEnd <= this.liveBaseStep && masterEnd >= recentEnd) {
      return cloneRecordingForReplay(this.master);
    }
    const keepCount = Math.max(0, this.liveBaseStep - this.master.firstStep);
    const tailOffset = Math.max(0, this.liveBaseStep - recent.firstStep);
    const clonedMaster = cloneRecordingForReplay(this.master);
    return {
      ...clonedMaster,
      steps: [...clonedMaster.steps.slice(0, keepCount), ...recent.steps.slice(tailOffset)],
    };
  }

  private ensureReplay(): ReplayPlayer {
    if (this.replay) return this.replay;
    const master = this.recording();
    this.master = master;
    const { app } = this.begun;
    const sandbox = app.sandbox.captureAll();
    this.leaveLive(sandbox);
    this.liveTail = { step: app.stepIndex, world: app.world.snapshot(), sandbox };
    return this.createReplayFromStart(master);
  }

  /** At `end` the game is where it was left, whatever the replay made of the steps before. */
  private restoreLiveTailAt(step: number): boolean {
    if (!this.liveTail || step !== this.liveTail.step || !this.replay) return false;
    this.restoreLiveTail();
    return true;
  }

  private restoreLiveTail(): void {
    const tail = this.liveTail;
    if (!tail) throw new Error("[editor] the timeline has no last frame to go back to");
    this.preStep = null;
    this.app.world.restore(tail.world);
    this.app.sandbox.restoreAll(tail.sandbox);
  }

  /** The next step is played, not replayed. */
  private enterLive(): void {
    this.liveBaseStep = this.step;
    this.releaseReplay();
    this.liveTail = null;
    for (const step of this.betweenSteps.keys()) {
      if (step > this.step) this.betweenSteps.delete(step);
    }
    this.afterLiveStep = this.app.sandbox.captureChanging();
    logStepsFrom(this.app, this.step);
  }

  private newCheckpoints(): ReplayCheckpoints {
    return new ReplayCheckpoints({ ...this.options.checkpoints, sameBeginning: true });
  }

  /** What was replayed so far does not hold any more. */
  private dropDerived(): void {
    this.derivedCheckpoints = this.newCheckpoints();
    this.liveTail = null;
  }

  private createReplayFromStart(master: Recording): ReplayPlayer {
    this.releaseReplay();
    const { app, start, startSandbox } = this.begun;
    app.world.restore(start);
    app.sandbox.restoreAll(startSandbox);
    const { inputs, contentHash, codeHash } = this.options;
    const effectiveMaster =
      master.firstStep === 0 && (this.initialWrites.size > 0 || this.initialOps.length > 0)
        ? { ...master, state: null }
        : master;
    this.replay = new ReplayPlayer(app, effectiveMaster, {
      inputs,
      contentHash,
      codeHash,
      checkpoints: this.derivedCheckpoints,
      ...this.replayBoundaries(master),
      notifySeek: false,
    });
    return this.replay;
  }

  private replayBoundaries(master: Recording): Pick<ReplayOptions, "onBoundary" | "expectedHash"> {
    const imported = this.imported;
    return {
      expectedHash: (step) => this.expectedHash(master, step),
      onBoundary: (step) => {
        if (step === master.firstStep) this.applyInitialEdits(this.app);
        this.applyStepOverridesAt(step, step <= this.importedThrough ? imported : undefined);
        if (
          !this.samplingGhost &&
          step >= this.firstEditedStep &&
          !this.effectiveHashes.has(step)
        ) {
          this.effectiveHashes.set(step, this.app.world.stateHash());
        }
      },
    };
  }

  private restoreInitialState(app: App, start: Uint8Array, startSandbox: SandboxSnapshot): void {
    app.world.restore(start);
    app.sandbox.restoreAll(startSandbox);
    this.applyInitialEdits(app);
  }

  private applyHierarchy(
    app: App,
    ops: readonly InitialEntityOp[],
    imported: ImportedHistory | undefined,
  ): void {
    if (!imported && !ops.length) return;
    const { registry, resolveAsset } = this.begun.authoring;
    if (!registry) throw new Error("[editor] entity operations require a component registry");
    const resolve =
      resolveAsset ??
      ((kind, path) => {
        throw new Error(`[editor] missing asset resolver for ${kind} "${path}"`);
      });
    if (imported) {
      const { bundle } = imported;
      const patch = bundle.initialScenePatch;
      // Replay and export must both delete before allocating any new entity.
      const active = ops.length
        ? {
            ...bundle,
            initialScenePatch: { ...patch, entityOps: [...patch.entityOps, ...ops] },
          }
        : bundle;
      applyReproInitial(app, active, registry, resolve, imported.storage);
      return;
    }
    applyInitialEntities(app, ops, registry, resolve);
  }

  private applyInitialEdits(app: App): void {
    this.applyHierarchy(app, this.initialOps, this.imported);
    if (this.initialWrites.size === 0) return;
    applyResolvedFields(app, this.resolvedWrites(app));
  }

  /** Structural edits can move a stable target to another slot. Keep its lifetime at the written boundary. */
  private *resolvedWrites(app: App, overrides?: Map<string, StoredStepWrite>): Iterable<Write> {
    for (const [key, entry] of overrides ?? this.initialWrites) {
      const write = "write" in entry ? entry.write : entry;
      const entity = resolveWriteTarget(app.world, write);
      if (entity === null) continue;
      const current = entity === write.entity ? write : { ...write, entity };
      if (!this.samplingGhost && overrides && "write" in entry) {
        if (current !== write || entry.baseline === undefined) {
          const baseline =
            entry.baseline ?? readField(app.world, entity, write.component, write.field);
          overrides.set(key, { write: current, baseline });
        }
      } else if (!this.samplingGhost && current !== write) this.initialWrites.set(key, current);
      yield current;
    }
  }

  private applyRetroactiveInitialWrites(
    writes: readonly Write[],
    paused: boolean,
  ): StepFault | null {
    const targetStep = this.step;
    const editingLiveTail = !this.inHistory;
    const master = this.replay ? cloneRecordingForReplay(this.replay.recording) : this.recording();
    this.master = master;
    const { app, start, startSandbox } = this.begun;
    if (!this.replay) this.leaveLive(app.sandbox.captureAll());

    // Resolve step-0 refs against initial scene (+ initialOps) so newly created or slot-shifted entities resolve cleanly.
    this.restoreInitialState(app, start, startSandbox);
    for (const write of writes) {
      const ref = resolveWriteRef(app.world, write);
      const target = ref ? resolveEntityByRef(app.world, ref) : undefined;
      if (!ref || target === undefined || !app.world.isAlive(target)) continue;
      const stored: Write = { ...write, entity: target, entityRef: ref };
      const key = writeKey(ref, stored);
      if (!this.initialBaselines.has(key)) {
        this.initialBaselines.set(
          key,
          readField(app.world, target, stored.component, stored.field),
        );
      }
      const baseValue = this.initialBaselines.get(key);
      if (stored.value === baseValue) {
        this.initialWrites.delete(key);
      } else {
        this.initialWrites.set(key, stored);
      }
    }

    this.dropDerived();
    this.releaseReplay();
    this._fault = null;

    if (editingLiveTail && master.steps.length === 0 && targetStep === this.first) {
      this.restoreInitialState(app, start, startSandbox);
      this.applyStepOverridesAt(this.step, this.imported);
      this.writeBetweenStepsAgain(this.step);
      this.invalidateEvidence(this.step);
      this.effectiveHashes.set(this.step, app.world.stateHash());
      this.afterLiveStep = app.sandbox.captureChanging();
      return null;
    }

    return this.replayEdits(master, targetStep, editingLiveTail || !paused, this.first);
  }

  private replayEdits(
    master: Recording,
    targetStep: number,
    resumeLive: boolean,
    changedAt: number,
  ) {
    this.invalidateEvidence(changedAt);
    const replay = this.createReplayFromStart(master);
    const clampedTarget = Math.min(targetStep, replay.end);
    const fault = this.runGuardedStep(() => {
      replay.seek(clampedTarget);
    }, targetStep);
    if (!fault) {
      this.arrive();
      this.app.notifyTimelineSeek(this.step - targetStep);
      if (resumeLive) {
        // A paused live game stays live after rebuilding an edited boundary.
        this.master = cloneRecordingForReplay(replay.recording);
        this.enterLive();
      }
    }
    return fault;
  }

  private applyStepWrites(
    perStep: ReadonlyMap<number, readonly Write[]>,
    paused: boolean,
  ): StepFault | null {
    const master = this.replay ? cloneRecordingForReplay(this.replay.recording) : this.recording();
    this.master = master;
    // A restore after the edit can start a fresh recorder track at this boundary.
    if (!this.replay) this.liveBaseStep = this.step;

    const { world } = this.app;
    const firstEdited = Math.min(...perStep.keys());
    // A second pose edit (including Undo) replaces the first teleport. Rebuild that
    // boundary from its recorded fields so no superseded requests survive in the Arena.
    const rebuild =
      firstEdited < this.step ||
      (this.begun.authoring.registry?.geometry3D &&
        (this.stepWrites.has(this.step) || (this.imported && this.step <= this.importedThrough)) &&
        perStep.get(this.step)?.some((next) => next.component.name === Transform3D.name));

    for (const [at, writes] of perStep) {
      const map = this.stepWrites.get(at) ?? new Map<string, StoredStepWrite>();
      const resolved: Write[] = [];
      for (const write of writes) {
        const ref = resolveWriteRef(world, write);
        if (!ref) continue;
        const stored: Write = { ...write, entityRef: ref };
        const key = writeKey(ref, stored);
        const target = at === this.step ? resolveWriteTarget(world, stored) : null;
        const existing = map.get(key);
        const baseline =
          existing?.baseline ??
          (target === null ? undefined : readField(world, target, stored.component, stored.field));
        if (stored.value === baseline) {
          map.delete(key);
          if (!existing && stored.component.name === Transform3D.name) continue;
        } else map.set(key, { write: stored, baseline });
        if (target !== null && !rebuild) resolved.push({ ...stored, entity: target });
      }

      if (map.size > 0) this.stepWrites.set(at, map);
      else this.stepWrites.delete(at);

      if (resolved.length) applyResolvedFields(this.app, resolved);
    }

    this._fault = null;
    // What was kept up to the first of these steps is the game as it was: only what came after is another one now.
    this.derivedCheckpoints.dropAfter(firstEdited - 1);
    if (this.liveTail && firstEdited <= this.liveTail.step) this.liveTail = null;
    if (rebuild) {
      if (!this.replay) this.leaveLive(this.app.sandbox.captureAll());
      return this.replayEdits(master, this.step, !this.replay || !paused, firstEdited);
    }
    this.invalidateEvidence(firstEdited);
    if (this.step === firstEdited) this.effectiveHashes.set(firstEdited, world.stateHash());
    if (this.replay !== null) {
      if (!paused && this.step >= master.firstStep + master.steps.length) {
        this.enterLive();
      } else {
        const snapshotNow = this.app.world.snapshot();
        const sandboxNow = this.app.sandbox.captureAll();
        this.createReplayFromStart(master);
        this.app.world.restore(snapshotNow);
        this.app.sandbox.restoreAll(sandboxNow);
      }
    }
    return null;
  }

  /** A replay has come to the frame that is shown. */
  private arrive(): void {
    this.rememberDivergence();
    this.writeBetweenStepsAgain(this.step);
  }

  /** From here on steps are replayed: what was written since the last played one is kept with its step count. */
  private leaveLive(sandbox: SandboxSnapshot): void {
    this.keepWritesBetweenSteps(sandbox);
    this.afterLiveStep = null;
  }

  private keepWritesBetweenSteps(now: SandboxSnapshot): void {
    if (!this.afterLiveStep) return;
    const changes = this.app.sandbox.changesBetween(this.afterLiveStep, now);
    this.afterLiveStep = now;
    if (!changes) return;
    const kept = this.betweenSteps.get(this.step);
    if (kept) kept.push(changes);
    else this.betweenSteps.set(this.step, [changes]);
  }

  private writeBetweenStepsAgain(step: number): void {
    const kept = this.betweenSteps.get(step);
    if (!kept) return;
    for (const changes of kept) this.app.sandbox.applyChanges(changes);
  }

  private applyStepOverridesAt(stepIndex: number, imported?: ImportedHistory): void {
    const entries = this.stepWrites.get(stepIndex);
    const writes = entries && this.resolvedWrites(this.app, entries);
    if (imported) {
      const { registry, resolveAsset } = this.begun.authoring;
      if (!registry) throw new Error("[editor] replay edits require a component registry");
      applyReproBoundary(
        this.app,
        imported.bundle,
        stepIndex,
        registry,
        imported.storage,
        resolveAsset,
        writes,
      );
    } else if (writes) applyResolvedFields(this.app, writes);
  }

  /** Recovers `World` + `SandboxRegistry` back to `restoredStep = K - 1` when an uncaught step/seek throws (`R-11`). */
  recoverFromUncaughtStep(error: unknown, prevStep = this.step): StepFault {
    this.failedInput = this.recorder.pendingInput;
    const snapshot = this.preStep;
    this.preStep = null;
    if (snapshot) {
      this.app.world.restore(this.begun.preStepBuffer.bytes);
      if (snapshot.sandbox) {
        this.app.sandbox.restoreAll(snapshot.sandbox);
      }
      const fault: StepFault = {
        step: snapshot.step + 1,
        restoredStep: snapshot.step,
        error,
      };
      this._fault = fault;
      this.incident = fault;
      this.app.notifyTimelineSeek(fault.restoredStep - prevStep);
      return fault;
    }
    const at = this.step;
    const fault: StepFault = { step: at + 1, restoredStep: at, error };
    this._fault = fault;
    this.incident = fault;
    this.app.notifyTimelineSeek(at - prevStep);
    return fault;
  }

  private capturePreStep(app: App): void {
    // Taken before every step, replayed ones too, and only ever restored here: without the scan for NaNs.
    this.begun.preStepBuffer.capture(app.world, { canonicalNaN: false });
    this.preStep = {
      step: app.stepIndex,
      sandbox: app.sandbox.participants().length > 0 ? app.sandbox.captureAll() : undefined,
    };
  }

  private runGuardedStep(fn: () => void, from?: number): StepFault | null {
    this.capturePreStep(this.app);
    try {
      fn();
      return null;
    } catch (error) {
      if (this.preStep) {
        return this.recoverFromUncaughtStep(error, from);
      }
      throw error;
    } finally {
      this.preStep = null;
    }
  }

  private beforeStep(app: App): void {
    if (this.samplingGhost) return;
    this.switchesBeforeStep =
      app.components.has("SceneOrigin") &&
      (!this.replay ||
        app.stepIndex >= this.firstEditedStep ||
        (this.imported && !this.imported.transitions))
        ? currentScene(app.world).switches
        : undefined;
    if (this.replay) this.writeBetweenStepsAgain(app.stepIndex);
    this.capturePreStep(app);
    if (!this.replay) {
      if (this.preStep?.sandbox) this.keepWritesBetweenSteps(this.preStep.sandbox);
      for (const step of this.stepWrites.keys()) {
        if (step > app.stepIndex) this.stepWrites.delete(step);
      }
    }
    this.liveStepStartedAt = this.derivedCheckpoints.nowMs();
  }
}
