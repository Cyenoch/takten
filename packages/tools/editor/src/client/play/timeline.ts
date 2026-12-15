import { Physics2D } from "@takten/physics2d";
import {
  isNullEntity,
  NULL_ENTITY,
  type AnyDataComponentDef,
  type EntityId,
  type ScalarLogicalValue,
  SnapshotBuffer,
  type World,
  xxHash32Words,
} from "@takten/ecs";
import type { App, Plugin, SandboxChanges, SandboxSnapshot } from "@takten/core";
import { logStepsFrom } from "@takten/log";
import { mat2d } from "@takten/math";
import {
  createRecorder,
  packState,
  ReplayCheckpoints,
  ReplayPlayer,
  type RecordedState,
  type RecorderOptions,
  type ReplayCheckpointsOptions,
  type Recording,
} from "@takten/replay";
import {
  encodeScalarValue,
  own,
  SceneMember,
  type ComponentMap,
  type ComponentRegistry,
  type JsonValue,
  type ResolveAsset,
} from "@takten/scene";
import {
  ChildOf,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  Transform2D,
  worldMatrixNow,
} from "@takten/transform";

import {
  formatEntityRef,
  resolveEntityByKey,
  resolveEntityByRef,
  resolveEntityRefOf,
  trackerForWorld,
  type EntityRef,
} from "./entityRef";
import { captureEntityAabb, wakeDynamicInBounds, type Aabb2D } from "./physicsWake";
import {
  DEFAULT_MAX_GHOST_SAMPLES,
  GhostSampleCollector,
  MAX_GHOST_ENTITIES,
  MAX_GHOST_SCAN_STEPS,
  selectGhostSampleSteps,
  type GhostTrajectorySnapshot,
} from "./ghostTrajectory";

const INPUT_HOOK = "input.sample";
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
  readonly baseline: ScalarLogicalValue;
}

const readField = (world: World, entity: EntityId, component: AnyComponent, field: string) =>
  world.getField(entity, component, field as never) as ScalarLogicalValue;

const applyField = (
  world: World,
  entity: EntityId,
  { component, field, value }: Pick<Write, "component" | "field" | "value">,
) => world.setField(entity, component, field as never, value as never);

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

function destroyEntitySubtree(world: World, root: EntityId): void {
  if (isNullEntity(root) || !world.isAlive(root)) return;
  const children: EntityId[] = [];
  world.eachSource(root, ChildOf, (child) => children.push(child));
  for (const child of children) destroyEntitySubtree(world, child);
  world.destroyImmediate(root);
}

function spawnInitialEntity(
  app: App,
  op: Extract<InitialEntityOp, { kind: "create" }>,
  registry: ComponentRegistry | undefined,
  resolveAsset: ResolveAsset,
): void {
  const { world } = app;
  const tracker = trackerForWorld(world);
  const existing = resolveEntityByKey(world, op.entity);
  if (existing !== undefined && world.isAlive(existing)) return;

  const eid = world.spawn();
  tracker.registerSceneAlias(eid, op.entity);
  if (app.components.has(SceneMember.name)) {
    world.addTag(eid, SceneMember);
  }

  const presetComponents =
    op.preset !== undefined ? (registry?.preset(op.preset)?.components ?? {}) : {};
  const merged: Record<string, Readonly<Record<string, JsonValue>>> = {};
  for (const [name, fields] of Object.entries(presetComponents)) {
    merged[name] = { ...fields };
  }
  for (const [name, fields] of Object.entries(op.components)) {
    merged[name] = { ...merged[name], ...fields };
  }

  for (const [compName, fields] of Object.entries(merged)) {
    const type = registry?.get(compName);
    if (!type) continue;
    if (type.relation) {
      const targetKey = own(fields, "target");
      if (typeof targetKey === "string") {
        const target = resolveEntityByKey(world, targetKey);
        if (target !== undefined) world.relate(eid, type.def as never, target);
      }
      continue;
    }
    if (type.fields.size === 0) {
      world.addTag(eid, type.def as never);
      continue;
    }
    const init: Record<string, ScalarLogicalValue> = {};
    for (const [fieldName, fieldType] of type.fields) {
      const raw = own(fields, fieldName);
      if (raw === undefined || fieldType.kind === "list") continue;
      if (fieldType.kind === "entity") {
        const target = typeof raw === "string" ? resolveEntityByKey(world, raw) : undefined;
        init[fieldName] = target ?? NULL_ENTITY;
      } else {
        init[fieldName] = encodeScalarValue(fieldType, raw, resolveAsset);
      }
    }
    world.add(eid, type.def as never, init);
    if (compName === Transform2D.name) {
      if (!world.has(eid, GlobalTransform2D)) world.add(eid, GlobalTransform2D);
      if (!world.has(eid, PrevGlobalTransform2D)) world.add(eid, PrevGlobalTransform2D);
    }
  }

  if (op.parent !== undefined && op.parent !== null) {
    const parent = resolveEntityByKey(world, op.parent);
    if (parent !== undefined && world.isAlive(parent)) {
      world.relate(eid, ChildOf, parent);
    }
  }
  syncGlobalTransforms(world, eid);
  if (world.has(eid, GlobalTransform2D) && world.has(eid, PrevGlobalTransform2D)) {
    world.set(eid, PrevGlobalTransform2D, world.get(eid, GlobalTransform2D));
  }
}

const isPhysicsRelated = (write: Write): boolean =>
  write.component.name === Transform2D.name ||
  write.component.name === "Collider2D" ||
  write.component.name === "RigidBody2D";

/** Refreshes `GlobalTransform2D` (only) down a hierarchy so `alpha = 1` paused presentation sees immediate poses. */
function syncGlobalTransforms(world: World, entity: EntityId): void {
  if (!world.isAlive(entity) || !world.has(entity, Transform2D)) return;
  if (world.has(entity, GlobalTransform2D)) {
    const matrix = worldMatrixNow(world, entity, mat2d.identity());
    world.set(entity, GlobalTransform2D, matrix);
  }
  world.eachSource(entity, ChildOf, (child) => syncGlobalTransforms(world, child));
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
  private readonly initialWrites = new Map<string, Write>();
  /** Initial-scene entity additions/deletions applied at step 0 (`R-14`). */
  private initialOps: InitialEntityOp[] = [];
  /** Step-0 baseline field values captured before applying `initialWrites`, for clean Undo. */
  private readonly initialBaselines = new Map<string, ScalarLogicalValue>();
  /** Explicit `step-override` keyframes keyed by step, then field key. */
  private readonly stepWrites = new Map<number, Map<string, StoredStepWrite>>();
  /** Master recording decoupled from derived checkpoints; truncated only on explicit live branch resume. */
  private master: Recording | null = null;
  private liveBaseStep = 0;
  private replay: ReplayPlayer | null = null;
  /** The last frame as the game left it, taken when replaying began. Going back to `end` restores it. */
  private liveTail: {
    readonly step: number;
    readonly world: Uint8Array;
    readonly sandbox: SandboxSnapshot;
  } | null = null;
  /**
   * What the sandbox held when the last played step ended, while the game is played and not replayed. What it holds
   * more before the next step was written outside of a step.
   */
  private afterLiveStep: SandboxSnapshot | null = null;
  /**
   * What the game wrote to the sandbox outside of a step, by the step count it had then. Like the inputs it is part
   * of what was played and no outcome of a step: a replay that comes to that step count makes it again.
   */
  private readonly betweenSteps = new Map<number, SandboxChanges[]>();
  private running: {
    readonly app: App;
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
  private watchedEntityKeys: string[] = [];
  private _ghost: GhostTrajectorySnapshot | null = null;
  private unregisterTracker: (() => void) | null = null;

  constructor(private readonly options: TimelineOptions) {
    this.recorder = createRecorder(options);
    this.derivedCheckpoints = this.newCheckpoints();
    const writes: Plugin = {
      name: "editor.writes",
      build: (b) => b.beforeStep("editor.writes", () => (app) => this.beforeStep(app)),
    };
    this.plugins = [this.recorder.plugin, writes];
  }

  /** Once the app, which was built with `plugins`, is ready. */
  begin(app: App): void {
    this._ghost = null;
    this.unregisterTracker?.();
    const tracker = trackerForWorld(app.world);
    tracker.clear();
    tracker.setHasScenes(app.components.has("SceneOrigin"));
    tracker.setHasChildOf(app.relations.has("ChildOf"));
    tracker.syncWorld(app.world, app.stepIndex);
    this.unregisterTracker = app.sandbox.register(tracker);
    this.running = {
      app,
      start: app.world.snapshot(),
      startSandbox: app.sandbox.captureAll(),
      preStepBuffer: new SnapshotBuffer(),
    };
    this.liveBaseStep = app.stepIndex;
    this.liveTail = null;
    this.afterLiveStep = this.running.startSandbox;
    this.derivedCheckpoints.record(app, 0);
    this.betweenSteps.clear();
    app.onAfterStep(() => {
      this.preStep = null;
      tracker.syncWorld(app.world, Math.max(0, app.stepIndex - 1));
      if (!this.replay && !this.samplingGhost) {
        this.afterLiveStep = app.sandbox.captureChanging();
        // Scrubbing back later starts from the nearest of these, not from the first step. They are kept where a
        // replay keeps its own: after a step, before the next one samples its input.
        this.derivedCheckpoints.record(
          app,
          this.derivedCheckpoints.nowMs() - this.liveStepStartedAt,
        );
      }
    });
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
    return this.hasEdits ? null : (this.replay?.divergence ?? null);
  }

  private get hasEdits(): boolean {
    return this.initialWrites.size > 0 || this.stepWrites.size > 0 || this.initialOps.length > 0;
  }

  /** Last uncaught simulation step fault, cleared when healed or rewound before fault step. */
  get fault(): StepFault | null {
    return this._fault;
  }

  /** Steps holding explicit `step-override` keyframes (sorted ascending). */
  overrideSteps(): readonly number[] {
    return [...this.stepWrites.keys()]
      .filter((step) => (this.stepWrites.get(step)?.size ?? 0) > 0)
      .toSorted((a, b) => a - b);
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

  /**
   * Returns a packed World snapshot at or before `targetStep` from derived checkpoints so a front-trimmed
   * export still carries an exact runnable starting snapshot for `firstStep`.
   */
  snapshotAtOrBefore(targetStep: number): {
    readonly step: number;
    readonly initialHash: number;
    readonly state: RecordedState;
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
    };
  }

  /** Replaces the timeline's master recording with an imported recording and prepares deterministic playback. */
  loadReplayRecording(master: Recording): void {
    if (!this.running) throw new Error("[editor] the timeline has not begun");
    const { startSandbox } = this.running;
    const cloned = cloneRecordingForReplay(master);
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
    this.leaveLive(startSandbox);
    this.createReplayFromStart(cloned);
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
    this.replay = null;
    return true;
  }

  /** Pause enters replay view cleanly if any future steps exist; otherwise keeps current live tail. */
  pause(): void {
    this.preStep = null;
    if (this.replay) {
      this.applyStepOverridesAt(this.step);
    }
  }

  /**
   * Resumes live play forward from current `step`. Drops future master steps only when `< end`. From a frame that
   * the replay could not reproduce there is nothing real to go on from, so that resumes at the last frame.
   */
  resume(): void {
    this.preStep = null;
    this._fault = null;
    this._ghost = null;
    if (!this.replay) return;
    if (this.divergence && this.liveTail) {
      this.restoreLiveTail();
      return;
    }
    const at = this.step;
    const { atEnd } = this.replay;
    const master = cloneRecordingForReplay(this.replay.recording);
    if (!atEnd) {
      const keep = Math.max(0, at - master.firstStep);
      this.master = { ...master, steps: master.steps.slice(0, keep) };
      for (const step of this.stepWrites.keys()) {
        if (step > at) this.stepWrites.delete(step);
      }
      this.derivedCheckpoints.dropAfter(at);
    } else {
      this.master = master;
    }
    this.enterLive();
    if (!atEnd) this.onRewind(at);
  }

  /** Executes one step forward (from master replay if present, else live). Restores `K - 1` on fault (`R-11`). */
  next(): StepFault | null {
    this._fault = null;
    if (this.replay?.atEnd) {
      this.resume();
    }
    const fault = this.runGuardedStep(() => {
      if (this.replay) {
        this.replay.step();
      } else {
        this.app.step();
      }
    });
    if (!fault && this.replay) this.writeBetweenStepsAgain(this.step);
    return fault;
  }

  /** Seeks to `targetStep` synchronously along `masterInputs` with fault recovery. */
  seek(targetStep: number): StepFault | null {
    this._fault = null;
    const clamped = this.clampStep(targetStep);
    if (this.restoreLiveTailAt(clamped)) return null;
    const replay = this.ensureReplay();
    const fault = this.runGuardedStep(() => {
      replay.seek(clamped);
    });
    if (!fault) {
      this.arrive();
    }
    return fault;
  }

  /**
   * Frame-sliced seek bounded by `budgetMs` (12ms default) so heavy re-simulation yields cleanly across rAF frames
   * while remaining in `scrub_resim` (`scrub-slice` lifecycle).
   */
  seekSlice(targetStep: number, budgetMs = DEFAULT_SLICE_BUDGET_MS): SeekSliceResult {
    this._fault = null;
    const clamped = this.clampStep(targetStep);
    let done = this.restoreLiveTailAt(clamped);
    let fault: StepFault | null = null;
    if (!done) {
      const replay = this.ensureReplay();
      fault = this.runGuardedStep(() => {
        done = replay.seekWithin(clamped, budgetMs);
      });
    }
    if (done && fault === null) {
      this.arrive();
    }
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
      this.maybeCaptureGhostBaseline("retroactive-initial", this.first, paused);
    } else if (perStep.size > 0) {
      this.maybeCaptureGhostBaseline("step-override", Math.min(...perStep.keys()), paused);
    }

    let fault: StepFault | null = null;
    if (perStep.size > 0) {
      this.applyStepWrites(perStep, paused);
    }

    if (retroactive.length > 0) {
      fault = this.applyRetroactiveInitialWrites(retroactive, paused);
    }

    if (
      this.initialWrites.size === 0 &&
      this.stepWrites.size === 0 &&
      this.initialOps.length === 0
    ) {
      this._ghost = null;
    }

    return fault;
  }

  /** Sets the active retroactive initial entity additions/deletions and replays to current step (`R-14`). */
  setInitialEntityOps(
    ops: readonly InitialEntityOp[],
    { paused = true }: { readonly paused?: boolean } = {},
  ): StepFault | null {
    this.maybeCaptureGhostBaseline("retroactive-initial", this.first, paused);
    this.initialOps = [...ops];
    const fault = this.applyRetroactiveInitialWrites([], paused);
    if (
      this.initialWrites.size === 0 &&
      this.stepWrites.size === 0 &&
      this.initialOps.length === 0
    ) {
      this._ghost = null;
    }
    return fault;
  }

  createInitialEntity(
    op: Omit<Extract<InitialEntityOp, { kind: "create" }>, "kind">,
    options?: { readonly paused?: boolean },
  ): StepFault | null {
    const next = this.initialOps.filter(
      (existing) => !(existing.file === op.file && existing.entity === op.entity),
    );
    next.push({ kind: "create", ...op });
    return this.setInitialEntityOps(next, options);
  }

  deleteInitialEntity(
    op: Omit<Extract<InitialEntityOp, { kind: "delete" }>, "kind">,
    options?: { readonly paused?: boolean },
  ): StepFault | null {
    const hadCreate = this.initialOps.some(
      (existing) =>
        existing.kind === "create" && existing.file === op.file && existing.entity === op.entity,
    );
    const next = this.initialOps.filter(
      (existing) => !(existing.file === op.file && existing.entity === op.entity),
    );
    if (!hadCreate) {
      next.push({ kind: "delete", ...op });
    }
    // Remove initial field patches & baselines targeting the deleted entity so recreating the name never mis-diffs.
    const prefix = `${op.entity} `;
    for (const key of this.initialWrites.keys()) {
      if (key.startsWith(prefix)) this.initialWrites.delete(key);
    }
    for (const key of this.initialBaselines.keys()) {
      if (key.startsWith(prefix)) this.initialBaselines.delete(key);
    }
    return this.setInitialEntityOps(next, options);
  }

  private maybeCaptureGhostBaseline(
    scopeKind: "retroactive-initial" | "step-override",
    forkStep: number,
    paused: boolean,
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
    if (paused && this.replay === null) {
      // Enter replay mode cleanly so stepping during baseline sampling never mutates live recorder state.
      this.ensureReplay();
    }
    const wasReplayActive = this.replay !== null;
    if (!wasReplayActive) {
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
      try {
        this.restoreInitialState(app, start, startSandbox);
        const tempPlayer = new ReplayPlayer(app, master, {
          inputs: this.options.inputs,
          contentHash: this.options.contentHash,
          codeHash: this.options.codeHash,
        });
        while (app.stepIndex < forkStep && tempPlayer.step()) {
          // Advance cleanly to forkStep with existing pre-edit overrides.
        }
        collector.record(app.world, app.stepIndex);
        while (app.stepIndex < endLimit && tempPlayer.step()) {
          collector.record(app.world, app.stepIndex);
        }
      } catch {
        // Partial baseline up to fault step is still valid if simulation throws later.
      } finally {
        this.samplingGhost = false;
        this.preStep = null;
        app.world.restore(savedWorld);
        app.sandbox.restoreAll(savedSandbox);
        if (!wasReplayActive) {
          app.setStepHookEnabled(INPUT_HOOK, true);
        }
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
    const from = this.step;
    this.preStep = null;
    this.app.world.restore(tail.world);
    this.app.sandbox.restoreAll(tail.sandbox);
    this.enterLive();
    if (from !== tail.step) this.app.notifyTimelineSeek(tail.step - from);
  }

  /** The next step is played, not replayed. */
  private enterLive(): void {
    this.liveBaseStep = this.step;
    this.replay = null;
    this.liveTail = null;
    for (const step of this.betweenSteps.keys()) {
      if (step > this.step) this.betweenSteps.delete(step);
    }
    this.afterLiveStep = this.app.sandbox.captureChanging();
    logStepsFrom(this.app, this.step);
    this.app.setStepHookEnabled(INPUT_HOOK, true);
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
    const { app, start, startSandbox } = this.begun;
    this.restoreInitialState(app, start, startSandbox);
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
    });
    return this.replay;
  }

  private restoreInitialState(app: App, start: Uint8Array, startSandbox: SandboxSnapshot): void {
    app.world.restore(start);
    app.sandbox.restoreAll(startSandbox);
    if (this.initialOps.length > 0) {
      const tracker = trackerForWorld(app.world);
      const resolveAsset = this.options.resolveAsset ?? (() => 0);
      for (const op of this.initialOps) {
        if (op.kind === "delete") {
          const eid = resolveEntityByKey(app.world, op.entity);
          if (eid !== undefined) destroyEntitySubtree(app.world, eid);
          tracker.markSceneDeleted(op.entity);
        }
      }
      const createOps = this.initialOps.filter(
        (op): op is Extract<InitialEntityOp, { kind: "create" }> => op.kind === "create",
      );
      const depthOf = (
        op: Extract<InitialEntityOp, { kind: "create" }>,
        seen = new Set<string>(),
      ): number => {
        if (!op.parent || seen.has(op.entity)) return 0;
        const parentOp = createOps.find(
          (candidate) => candidate.file === op.file && candidate.entity === op.parent,
        );
        if (!parentOp) return 0;
        seen.add(op.entity);
        return 1 + depthOf(parentOp, seen);
      };
      createOps.sort((a, b) => depthOf(a) - depthOf(b));
      for (const op of createOps) {
        spawnInitialEntity(app, op, this.options.registry, resolveAsset);
      }
    }
    if (this.initialWrites.size === 0) return;
    this.applyResolvedWrites(app, this.initialWrites.values());
  }

  private applyResolvedWrites(app: App, writes: Iterable<Write>): void {
    const { world } = app;
    const physics = app.tryGet(Physics2D);
    const beforeBounds = new Map<EntityId, Aabb2D | null>();
    const moved = new Set<EntityId>();
    const touched = new Set<EntityId>();

    for (const write of writes) {
      const target = resolveWriteTarget(world, write);
      if (target === null) continue;
      if (physics && isPhysicsRelated(write) && !beforeBounds.has(target)) {
        beforeBounds.set(target, captureEntityAabb(world, target));
      }
      applyField(world, target, write);
      if (write.component.name === Transform2D.name) moved.add(target);
      if (physics && isPhysicsRelated(write)) touched.add(target);
    }

    for (const entity of moved) syncGlobalTransforms(world, entity);
    if (physics) {
      for (const entity of touched) {
        wakeDynamicInBounds(world, physics, entity, beforeBounds.get(entity) ?? null);
      }
    }
  }

  private applyRetroactiveInitialWrites(
    writes: readonly Write[],
    paused: boolean,
  ): StepFault | null {
    const targetStep = this.step;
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
    this.replay = null;
    this._fault = null;

    if (master.steps.length === 0 && targetStep === this.first) {
      this.restoreInitialState(app, start, startSandbox);
      this.writeBetweenStepsAgain(this.step);
      this.afterLiveStep = app.sandbox.captureChanging();
      return null;
    }

    const replay = this.createReplayFromStart(master);
    const clampedTarget = Math.min(targetStep, replay.end);
    const fault = this.runGuardedStep(() => {
      replay.seek(clampedTarget);
    });
    if (!fault) {
      this.arrive();
      if (!paused) {
        // Re-enter live recording after running-mode retroactive edit without firing onRewind.
        this.master = cloneRecordingForReplay(replay.recording);
        this.enterLive();
      }
    }
    return fault;
  }

  private applyStepWrites(perStep: ReadonlyMap<number, readonly Write[]>, paused: boolean): void {
    const master = this.replay ? cloneRecordingForReplay(this.replay.recording) : this.recording();
    this.master = master;

    const { world } = this.app;
    const physics = this.app.tryGet(Physics2D);

    for (const [at, writes] of perStep) {
      const map = this.stepWrites.get(at) ?? new Map<string, StoredStepWrite>();
      const beforeBounds = new Map<EntityId, Aabb2D | null>();
      const moved = new Set<EntityId>();
      const touched = new Set<EntityId>();

      for (const write of writes) {
        const ref = resolveWriteRef(world, write);
        if (!ref) continue;
        const stored: Write = { ...write, entityRef: ref };
        const key = writeKey(ref, stored);
        const target = resolveWriteTarget(world, stored);
        if (at === this.step && target !== null) {
          if (physics && isPhysicsRelated(stored) && !beforeBounds.has(target)) {
            beforeBounds.set(target, captureEntityAabb(world, target));
          }
          const existing = map.get(key);
          const baseline = existing
            ? existing.baseline
            : readField(world, target, stored.component, stored.field);
          applyField(world, target, stored);
          if (stored.component.name === Transform2D.name) moved.add(target);
          if (physics && isPhysicsRelated(stored)) touched.add(target);
          if (stored.value === baseline) {
            map.delete(key);
          } else {
            map.set(key, { write: stored, baseline });
          }
        } else {
          const existing = map.get(key);
          const baseline = existing ? existing.baseline : stored.value;
          map.set(key, { write: stored, baseline });
        }
      }

      if (map.size > 0) this.stepWrites.set(at, map);
      else this.stepWrites.delete(at);

      for (const entity of moved) syncGlobalTransforms(world, entity);
      if (physics) {
        for (const entity of touched) {
          wakeDynamicInBounds(world, physics, entity, beforeBounds.get(entity) ?? null);
        }
      }
    }

    this._fault = null;
    // What was kept up to the first of these steps is the game as it was: only what came after is another one now.
    const firstEdited = Math.min(...perStep.keys());
    this.derivedCheckpoints.dropAfter(firstEdited);
    if (this.liveTail && firstEdited < this.liveTail.step) this.liveTail = null;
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
  }

  /** A replay has come to the frame that is shown. */
  private arrive(): void {
    this.writeBetweenStepsAgain(this.step);
    this.applyStepOverridesAt(this.step);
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

  private applyStepOverridesAt(stepIndex: number): void {
    const entries = this.stepWrites.get(stepIndex);
    if (!entries || entries.size === 0) return;
    this.applyResolvedWrites(
      this.app,
      [...entries.values()].map((entry) => entry.write),
    );
  }

  /** Recovers `World` + `SandboxRegistry` back to `restoredStep = K - 1` when an uncaught step/seek throws (`R-11`). */
  recoverFromUncaughtStep(error: unknown): StepFault {
    const prevStep = this.step;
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
      this.app.notifyTimelineSeek(fault.restoredStep - prevStep);
      return fault;
    }
    const at = this.step;
    const fault: StepFault = { step: at + 1, restoredStep: at, error };
    this._fault = fault;
    this.app.notifyTimelineSeek(0);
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

  private runGuardedStep(fn: () => void): StepFault | null {
    this.capturePreStep(this.app);
    try {
      fn();
      return null;
    } catch (error) {
      if (this.preStep) {
        return this.recoverFromUncaughtStep(error);
      }
      throw error;
    } finally {
      this.preStep = null;
    }
  }

  private beforeStep(app: App): void {
    if (this.samplingGhost) {
      this.applyStepOverridesAt(app.stepIndex);
      return;
    }
    if (this.replay) this.writeBetweenStepsAgain(app.stepIndex);
    this.capturePreStep(app);
    if (!this.replay) {
      if (this.preStep?.sandbox) this.keepWritesBetweenSteps(this.preStep.sandbox);
      for (const step of this.stepWrites.keys()) {
        if (step > app.stepIndex) this.stepWrites.delete(step);
      }
    }
    this.applyStepOverridesAt(app.stepIndex);
    this.liveStepStartedAt = this.derivedCheckpoints.nowMs();
  }
}
