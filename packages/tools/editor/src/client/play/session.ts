import type { EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { Physics2D } from "@takten/physics2d";
import { Debug } from "@takten/debug";
import type { SandboxClipboard, SandboxFileStore, SandboxStorage } from "@takten/platform";
import type { Recording } from "@takten/replay";
import type { ComponentRegistry, ResolveAsset, ResolvedDocument } from "@takten/scene";
import type { Scope } from "effect";

import { Store } from "../store";
import { isSpawned } from "../tree";
import { RunEdits, type EditScopeMode, type PlayEdits } from "./edits";
import { liveDocument, sceneNames } from "./live";
import {
  createLiveDevGuard,
  defaultRunEnvState,
  type EditorRunEnvState,
  type LiveDevGuard,
  type NetworkCallRecord,
} from "./liveDevGuard";
import {
  FakeServicesControl,
  Saves,
  type FakeServicesController,
  type SavesServiceApi,
} from "./sandboxDeps";
import {
  applyContractOutcomePreset,
  buildVirtualRpcOverrides,
  snapshotOutcomeDefaults,
  type NetworkEndpointRule,
  type OutcomeDefaults,
  type PlatformContractId,
  type SandboxDbBridge,
  type ServiceOutcomePreset,
} from "./sandboxDevtools";
import { spawnedEntity } from "./spawned";
import {
  buildTaktenRepro,
  serializeTaktenRepro,
  type ReproLogInput,
  type TaktenRepro,
} from "./reproExport";
import type {
  NetworkSliderConditions,
  RemoteRoomReplayController,
  RemoteRoomReplayState,
  TwoPlayerRollbackSandbox,
  TwoPlayerSandboxSnapshot,
} from "./multiplayerSandbox";
import type { GhostTrajectorySnapshot } from "./ghostTrajectory";
import {
  detectPausedOverlaps,
  pushOutEntityByMtv,
  type MtvPushOutResult,
  type PausedOverlapReport,
} from "./physicsOverlap";
import { Timeline, type StepFault } from "./timeline";

/** How often live play state snapshots are published to inspector stores, in ms. */
const SHOW_EVERY = 100;
/** How long `stepping_once` stays active for audio audition before returning to `paused_idle`. */
const STEP_AUDITION_MS = 120;
/** How long the sandbox of the service gets to follow a jump before the run says that it does not. */
const SEEK_HOOK_TIMEOUT_MS = 5000;
/** Time-slice budget per rAF frame when re-simulating scrubs (`scrub-slice`). */
const SCRUB_SLICE_BUDGET_MS = 12;

/**
 * Explicit crash-resilient lifecycle state machine (`R-11`).
 * - `scrubbing`: the pointer holds the scrubber and the game follows `target`.
 * - `scrub-slice`: nothing holds it any more, and the game is still on its way to `target`.
 */
export type PlayRunLifecycle =
  | { readonly kind: "running" }
  | { readonly kind: "paused" }
  | { readonly kind: "scrubbing"; readonly target: number; readonly current: number }
  | { readonly kind: "scrub-slice"; readonly target: number; readonly current: number }
  | {
      readonly kind: "faulted";
      readonly fault: StepFault;
      /** The pointer holds the scrubber: once it is before the fault, the game follows it as in any drag. */
      readonly held: boolean;
    };

export type PlayLifecycleEvent =
  | { readonly type: "PAUSE" }
  | { readonly type: "RESUME" }
  | { readonly type: "BEGIN_SCRUB"; readonly step: number }
  | { readonly type: "END_SCRUB" }
  | { readonly type: "START_SCRUB_SLICE"; readonly target: number; readonly current: number }
  | { readonly type: "SLICE_PROGRESS"; readonly current: number }
  | { readonly type: "SLICE_DONE"; readonly step: number }
  | { readonly type: "STEP_FAULT"; readonly fault: StepFault }
  | { readonly type: "SCRUB_BEFORE_FAULT"; readonly step: number }
  | { readonly type: "PARAMETER_EDITED" }
  | { readonly type: "RESTART" };

/** Single pure exhaustive transition entry point for `PlayRunLifecycle`. */
export function transitionPlayLifecycle(
  state: PlayRunLifecycle,
  event: PlayLifecycleEvent,
): PlayRunLifecycle {
  switch (event.type) {
    case "STEP_FAULT":
      return {
        kind: "faulted",
        fault: event.fault,
        held: state.kind === "scrubbing" || (state.kind === "faulted" && state.held),
      };
    case "SCRUB_BEFORE_FAULT":
      if (state.kind !== "faulted" || event.step >= state.fault.step) return state;
      // Where the game is, until it is sent somewhere.
      return state.held
        ? { kind: "scrubbing", target: state.fault.restoredStep, current: state.fault.restoredStep }
        : { kind: "paused" };
    case "PARAMETER_EDITED":
      return state.kind === "faulted" ? { kind: "paused" } : state;
    case "RESTART":
      return { kind: "paused" };
    case "PAUSE":
      return state.kind === "faulted" ? state : { kind: "paused" };
    case "RESUME":
      return state.kind === "faulted" ? state : { kind: "running" };
    case "BEGIN_SCRUB":
      // A fault stays in sight until the scrubber is before it.
      if (state.kind === "faulted") return { ...state, held: true };
      return state.kind === "scrub-slice"
        ? { ...state, kind: "scrubbing" }
        : { kind: "scrubbing", target: event.step, current: event.step };
    case "END_SCRUB":
      if (state.kind === "faulted") return { ...state, held: false };
      if (state.kind !== "scrubbing") return state;
      return state.current === state.target
        ? { kind: "paused" }
        : { ...state, kind: "scrub-slice" };
    case "START_SCRUB_SLICE":
      if (state.kind === "faulted" && event.target >= state.fault.step) return state;
      return {
        kind: state.kind === "scrubbing" ? "scrubbing" : "scrub-slice",
        target: event.target,
        current: event.current,
      };
    case "SLICE_PROGRESS":
      return state.kind === "scrub-slice" || state.kind === "scrubbing"
        ? { ...state, current: event.current }
        : state;
    case "SLICE_DONE":
      // Where the game is now, also when something else than the pointer sent it there.
      if (state.kind === "scrubbing") return { ...state, target: event.step, current: event.step };
      return state.kind === "scrub-slice" ? { kind: "paused" } : state;
  }
}

type SandboxSync =
  | { readonly kind: "ready"; readonly epoch: number }
  | { readonly kind: "following"; readonly epoch: number; readonly abort: AbortController }
  | { readonly kind: "failed"; readonly epoch: number; readonly error: unknown };

/** Async seek readiness context for `/_sandbox/ctl` sync hooks. */
export interface SeekPreparationContext {
  readonly targetStep: number;
  readonly timelineEpoch: number;
  readonly checkpointReady: boolean;
  /** Aborted when the hooks ran out of time, or a later jump made this one pointless. */
  readonly signal: AbortSignal;
}

export type PrepareSeekHook = (context: SeekPreparationContext) => Promise<void> | void;

export interface PlayState {
  readonly mode: "running" | "paused";
  readonly lifecycle: PlayRunLifecycle;
  readonly runEnv: EditorRunEnvState;
  readonly remoteRoom: RemoteRoomReplayState | null;
  readonly twoPlayer: TwoPlayerSandboxSnapshot | null;
  readonly scope: EditScopeMode;
  readonly fault: StepFault | null;
  /** The first step that replaying could not reproduce, when the frame that is shown comes after it. */
  readonly divergedAt: number | null;
  /** Why the sandbox of the service is not where the game is, while that keeps the run from going on. */
  readonly sandboxError: unknown;
  readonly overrideSteps: readonly number[];
  readonly step: number;
  readonly first: number;
  readonly end: number;
  readonly overlapCount: number;
  readonly activeScene?: string;
  readonly revision: number;
}

export interface SandboxHandles {
  readonly storage: SandboxStorage;
  readonly fileStore: SandboxFileStore;
  readonly clipboard: SandboxClipboard;
  readonly liveDevGuard?: LiveDevGuard;
  readonly dbBridge?: SandboxDbBridge;
}

export interface PlaySessionHost {
  readonly registry: ComponentRegistry;
  readonly resolveAsset: ResolveAsset;
  readonly hasProjectServer?: boolean;
  readonly initialRunEnv?: EditorRunEnvState;
  /** Milliseconds the seek hooks get for one jump. Default 5000. */
  readonly seekHookTimeoutMs?: number;
  sceneAtStart(file: string): ResolvedDocument;
  currentSceneFile(): string;
  onLiveUpdated(
    resolved: ResolvedDocument,
    before: ResolvedDocument,
    edits: RunEdits,
    entities: ReadonlyMap<string, EntityId>,
  ): void;
  onRewindLog(step: number): void;
  onReportError(error: unknown): void;
  onDrawPaused?(): void;
  watchedEntities?(): readonly string[];
  onReconnectLive?(): void;
  onRestartLive?(): void;
  onReplayNetworkCall?(record: NetworkCallRecord): Promise<void> | void;
  closeScope(scope: Scope.Closeable): void;
}

/** The sandbox of the service did not follow a jump in time. */
export class SeekHookTimeout extends Error {
  constructor(
    readonly targetStep: number,
    readonly afterMs: number,
  ) {
    super(
      `[editor] the sandbox of the service did not follow the jump to step ${targetStep} within ${afterMs} ms; ` +
        "the run is stopped so that it does not go on against another time than its own",
    );
    this.name = "SeekHookTimeout";
  }
}

const nowMs = (): number =>
  (globalThis as { readonly performance?: { now(): number } }).performance?.now() ?? Date.now();

/** Headless core runtime coordinator for Editor Play: Timeline, PlayRunLifecycle, SandboxRegistry & ExecutionPhase. */
export class PlaySession {
  readonly state: Store<PlayState>;
  readonly edits: RunEdits;
  readonly sandboxStorage: SandboxStorage;
  readonly sandboxFileStore: SandboxFileStore;
  readonly sandboxClipboard: SandboxClipboard;
  readonly liveDevGuard: LiveDevGuard;
  readonly dbBridge: SandboxDbBridge | undefined;
  readonly defaultSandboxBackend: "schema-mock" | "inproc-fullstack";

  private readonly seekHooks = new Set<PrepareSeekHook>();
  private last = nowMs();
  private shownAt = 0;
  /** The step that panels show, and when the scrubber was last sent somewhere. */
  private shownStep = -1;
  private requestedAt = 0;
  private stepAuditionUntil = 0;

  /** Where the game is on its way to, if it is: said by the lifecycle alone. */
  private get pendingSeekTarget(): number | null {
    const state = this.lifecycle;
    if (state.kind === "scrub-slice") return state.target;
    return state.kind === "scrubbing" && state.current !== state.target ? state.target : null;
  }
  /** The jump that the seek hooks last ran for, and the generation of those that still run. */
  /** Single steps asked for while the seek hooks run, taken once they have finished. */
  private stepsOwed = 0;
  /**
   * Whether the sandbox of the service is where the game is. It follows every jump through the seek hooks; until it
   * has, no step and no gameplay frame callback runs, because either could ask it for something.
   */
  private sandbox: SandboxSync = { kind: "ready", epoch: -1 };
  private seekDeferred: { readonly promise: Promise<void>; readonly resolve: () => void } | null =
    null;
  private seekReadyPromise: Promise<void> = Promise.resolve();
  private lifecycle: PlayRunLifecycle = { kind: "running" };
  private serviceDefaults: OutcomeDefaults | null = null;
  private servicePresets: Readonly<Partial<Record<PlatformContractId, ServiceOutcomePreset>>> = {};
  private networkRules: readonly NetworkEndpointRule[] = [];
  private remoteRoomObserver: RemoteRoomReplayController | null = null;
  private twoPlayerSandbox: TwoPlayerRollbackSandbox | null = null;
  private disposed = false;
  private readonly frameErrors = new Set<string>();
  private readonly startScene: string;

  constructor(
    private readonly host: PlaySessionHost,
    readonly app: App,
    private readonly scope: Scope.Closeable,
    readonly timeline: Timeline,
    editsStore: PlayEdits,
    sandbox: SandboxHandles,
  ) {
    this.sandboxStorage = sandbox.storage;
    this.sandboxFileStore = sandbox.fileStore;
    this.sandboxClipboard = sandbox.clipboard;
    this.dbBridge = sandbox.dbBridge;
    this.defaultSandboxBackend = host.hasProjectServer ? "inproc-fullstack" : "schema-mock";
    this.liveDevGuard =
      sandbox.liveDevGuard ??
      createLiveDevGuard({
        initialState: host.initialRunEnv ?? defaultRunEnvState(Boolean(host.hasProjectServer)),
        currentStep: () => this.timeline.step,
        currentEpoch: () => this.app.timelineEpoch,
        externalWriteBlocker: () => this.remoteRoomObserver?.readOnlyReason() ?? null,
        onRecord: () => {
          if (!this.disposed) this.bumpRevision();
        },
        onStateChange: () => {
          if (!this.disposed) this.show();
        },
      });
    this.serviceDefaults = this.fakeServices ? snapshotOutcomeDefaults(this.fakeServices) : null;
    this.startScene = host.currentSceneFile();
    timeline.begin(app);
    app.setExecutionPhase("playing");

    this.state = new Store<PlayState>({
      mode: "running",
      lifecycle: this.lifecycle,
      runEnv: this.liveDevGuard.getState(),
      remoteRoom: null,
      twoPlayer: null,
      scope: "retroactive-initial",
      fault: null,
      divergedAt: null,
      sandboxError: null,
      overrideSteps: [],
      step: timeline.step,
      first: timeline.first,
      end: timeline.end,
      overlapCount: 0,
      activeScene: host.currentSceneFile(),
      revision: 0,
    });

    this.edits = new RunEdits({
      world: app.world,
      registry: host.registry,
      resolveAsset: host.resolveAsset,
      timeline,
      edits: editsStore,
      initialDocument: () => host.sceneAtStart(host.currentSceneFile()),
      live: () => this.live(),
      isPaused: () => this.state.state.mode === "paused",
      changed: () => {
        if (this.lifecycle.kind === "faulted" && !this.timeline.fault) {
          this.transition({ type: "PARAMETER_EDITED" });
        }
        if (this.liveDevGuard.getState().mode === "live-dev") {
          this.liveDevGuard.transition({ type: "DIVERGE_AT_STEP", step: this.timeline.step });
        }
        this.show();
      },
      onFault: (fault) => this.enterFaulted(fault),
      readOnlyReason: () => this.remoteRoomObserver?.readOnlyReason() ?? null,
    });

    const onEditsRewind = timeline.onRewind;
    timeline.onRewind = (step) => {
      onEditsRewind(step);
      host.onRewindLog(step);
      this.dbBridge?.discardAfter(step);
      this.app.tryGet(Debug)?.timings.frames.markRewound(step);
    };
  }

  get fakeServices(): FakeServicesController | undefined {
    return this.app.tryGet(FakeServicesControl);
  }

  get saves(): SavesServiceApi | undefined {
    return this.app.tryGet(Saves);
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  attachRemoteRoomObserver(observer: RemoteRoomReplayController | null): void {
    this.remoteRoomObserver = observer;
    this.liveDevGuard.setExternalWriteBlocker?.(observer ? () => observer.readOnlyReason() : null);
    this.show();
  }

  isRemoteReadOnly(): boolean {
    return this.remoteRoomObserver?.readOnlyReason() != null;
  }

  catchUpRemoteRoom(): boolean {
    if (!this.remoteRoomObserver) return false;
    this.resolveSeekDeferred();
    this.timeline.clearEditsForLiveReconnect();
    this.edits.clearActiveEdits();
    this.timeline.clearGhostTrajectory();
    this.remoteRoomObserver.catchUpLive();
    this.transition({ type: "RESUME" });
    this.show();
    return true;
  }

  attachTwoPlayerSandbox(sandbox: TwoPlayerRollbackSandbox | null): void {
    this.twoPlayerSandbox = sandbox;
    this.show();
  }

  setTwoPlayerNetworkConditions(conditions: Partial<NetworkSliderConditions>): void {
    this.twoPlayerSandbox?.setNetworkConditions(conditions);
    this.show();
  }

  exportRepro(logs: readonly ReproLogInput[] = []): {
    readonly bundle: TaktenRepro;
    readonly json: string;
    readonly filename: string;
  } {
    const sceneFile = this.startScene;
    const multiplayerMode = this.twoPlayerSandbox
      ? "2p-rollback"
      : this.remoteRoomObserver
        ? "remote-room-replay"
        : "solo";
    const bundle = buildTaktenRepro({
      app: this.app,
      timeline: this.timeline,
      sceneFile,
      runEnv: this.liveDevGuard.getState(),
      multiplayerMode,
      networkCalls: this.liveDevGuard.records(),
      logs,
      fault: this.lifecycle.kind === "faulted" ? this.lifecycle.fault : this.timeline.fault,
    });
    const base =
      sceneFile
        .split("/")
        .pop()
        ?.replace(/\.scene$/, "") || "session";
    return {
      bundle,
      json: serializeTaktenRepro(bundle),
      filename: `${base}-step${bundle.currentStep}.takten-repro`,
    };
  }

  /** Loads an imported `.takten-repro` recording and seeks paused to the bundle's `currentStep`. */
  importReproRecording(repro: TaktenRepro, recording: Recording): StepFault | null {
    this.pause();
    this.edits.reset();
    this.timeline.loadReplayRecording(recording);
    const target = Math.max(
      recording.firstStep,
      Math.min(recording.firstStep + recording.steps.length, Math.round(repro.currentStep)),
    );
    const fault = this.seek(target);
    this.show();
    return fault;
  }

  setGhostWatchedEntities(keys: readonly string[]): void {
    this.timeline.setGhostWatchedEntities(keys);
  }

  ghostTrajectory(): GhostTrajectorySnapshot | null {
    return this.timeline.ghostTrajectory();
  }

  clearGhostTrajectory(): void {
    this.timeline.clearGhostTrajectory();
    this.bumpRevision();
  }

  pausedOverlaps(): PausedOverlapReport {
    if (this.lifecycle.kind === "running") return { items: [] };
    const physics = this.app.tryGet(Physics2D);
    if (!physics) return { items: [] };
    const watchedKeys = this.host.watchedEntities?.() ?? [];
    const { world } = this.app;
    const entities = watchedKeys.flatMap((key) => {
      const eid = isSpawned(key) ? spawnedEntity(world, key) : this.resolveSceneEntity(key);
      return eid !== undefined ? [eid] : [];
    });
    return detectPausedOverlaps(world, physics, entities);
  }

  pushOutOverlaps(): readonly MtvPushOutResult[] {
    if (this.lifecycle.kind === "running" || this.isRemoteReadOnly()) return [];
    const physics = this.app.tryGet(Physics2D);
    if (!physics) return [];
    const report = this.pausedOverlaps();
    if (report.items.length === 0) return [];
    const keyByEntity = new Map<EntityId, string>();
    const { world } = this.app;
    for (const key of this.host.watchedEntities?.() ?? []) {
      const eid = isSpawned(key) ? spawnedEntity(world, key) : this.resolveSceneEntity(key);
      if (eid !== undefined) keyByEntity.set(eid, key);
    }
    const results: MtvPushOutResult[] = [];
    for (const item of report.items) {
      const key = keyByEntity.get(item.entity);
      const res = pushOutEntityByMtv(world, physics, item.entity, (writes) => {
        if (key !== undefined) {
          const fields: Record<string, number> = {};
          for (const w of writes) fields[w.field] = Number(w.value);
          this.edits.set([{ entity: key, component: "Transform2D", fields }]);
        } else {
          this.timeline.write(writes, { paused: this.state.state.mode === "paused" });
        }
      });
      results.push(res);
    }
    this.show();
    return results;
  }

  private resolveSceneEntity(id: string): EntityId | undefined {
    for (const [eid, name] of sceneNames(this.app.world)) {
      if (name === id) return eid;
    }
    return undefined;
  }

  registerSeekHook(hook: PrepareSeekHook): () => void {
    this.seekHooks.add(hook);
    return () => {
      this.seekHooks.delete(hook);
    };
  }

  whenSeekReady(): Promise<void> {
    return this.seekReadyPromise;
  }

  setEditScope(mode: EditScopeMode): void {
    this.edits.setScope(mode);
    this.show();
  }

  switchToLiveDev(): void {
    this.liveDevGuard.transition({ type: "ATTACH_LIVE_DEV" });
    this.show();
  }

  switchToSandbox(rpcBackend: "schema-mock" | "inproc-fullstack"): void {
    this.liveDevGuard.transition({ type: "ENTER_SANDBOX", rpcBackend });
    this.show();
  }

  reconnectLiveDev(): boolean {
    if (this.lifecycle.kind === "faulted") {
      return false;
    }
    this.resolveSeekDeferred();
    // What was on its way somewhere stays where it is; from there it goes to the end below.
    this.transition({ type: "SLICE_DONE", step: this.timeline.step });
    const hadEdits = this.timeline.clearEditsForLiveReconnect();
    if (hadEdits) {
      this.edits.clearActiveEdits();
    }
    if (hadEdits || this.timeline.step < this.timeline.end) {
      let seekFault: StepFault | null = null;
      this.app.withExecutionPhase("scrub_resim", () => {
        seekFault = this.timeline.seek(this.timeline.end);
      });
      if (seekFault !== null) {
        this.enterFaulted(seekFault);
        return false;
      }
      this.transition({ type: "SLICE_DONE", step: this.timeline.step });
    }
    if (this.lifecycle.kind !== "running") {
      this.app.setExecutionPhase("paused_idle");
    }
    this.liveDevGuard.transition({ type: "RECONNECT_LIVE" });
    this.host.onReconnectLive?.();
    this.show();
    return true;
  }

  restartLiveDev(): void {
    this.liveDevGuard.transition({ type: "RESTART_LIVE" });
    this.host.onRestartLive?.();
    this.show();
  }

  async replayNetworkCall(record: NetworkCallRecord): Promise<void> {
    if (this.host.onReplayNetworkCall) {
      await this.host.onReplayNetworkCall(record);
    }
  }

  getNetworkRules(): readonly NetworkEndpointRule[] {
    return this.networkRules;
  }

  upsertNetworkRule(rule: NetworkEndpointRule): void {
    const idx = this.networkRules.findIndex((r) => r.tag === rule.tag);
    this.networkRules =
      idx >= 0
        ? this.networkRules.map((r, i) => (i === idx ? rule : r))
        : [...this.networkRules, rule];
    this.bumpRevision();
  }

  removeNetworkRule(tag: string): void {
    this.networkRules = this.networkRules.filter((r) => r.tag !== tag);
    this.bumpRevision();
  }

  getVirtualRpcOverrides() {
    return buildVirtualRpcOverrides(this.networkRules);
  }

  async captureDbCheckpoint(): Promise<void> {
    if (!this.dbBridge) return;
    await this.dbBridge.captureStep(this.timeline.step, this.app.timelineEpoch);
    await this.dbBridge.inspectStep(this.timeline.step);
    this.bumpRevision();
  }

  async refreshDbInspect(): Promise<void> {
    if (!this.dbBridge) return;
    await this.dbBridge.inspectStep(this.timeline.step);
    this.bumpRevision();
  }

  getServicePresets(): Readonly<Partial<Record<PlatformContractId, ServiceOutcomePreset>>> {
    return this.servicePresets;
  }

  applyServicePreset(contractId: PlatformContractId, preset: ServiceOutcomePreset): void {
    const controller = this.fakeServices;
    if (!controller) return;
    this.serviceDefaults ??= snapshotOutcomeDefaults(controller);
    applyContractOutcomePreset(controller, this.serviceDefaults, contractId, preset);
    this.servicePresets = { ...this.servicePresets, [contractId]: preset };
    this.bumpRevision();
  }

  bumpRevision(): void {
    this.state.set({ revision: this.state.state.revision + 1 });
  }

  clearStorageFaultsAndReset(): void {
    this.sandboxStorage.clearFaults();
    this.sandboxStorage.reset();
    this.seek(this.timeline.first);
    this.bumpRevision();
  }

  pause(): void {
    if (this.lifecycle.kind === "paused" || this.lifecycle.kind === "faulted") return;
    if (this.sandbox.kind !== "following") this.resolveSeekDeferred();
    this.stepAuditionUntil = 0;
    const debug = this.app.tryGet(Debug);
    if (debug) debug.timings.recording = false;
    this.app.setExecutionPhase("paused_idle");
    this.transition({ type: "PAUSE" });
    this.timeline.pause();
    if (this.remoteRoomObserver) {
      this.remoteRoomObserver.pauseAndScrub(this.remoteRoomObserver.state.remoteStep);
    }
    this.show();
  }

  resume(): void {
    this.finishPendingSeek();
    this.stepsOwed = 0;
    if (this.lifecycle.kind === "faulted") return;
    if (this.remoteRoomObserver?.state.kind === "local-readonly-replay") {
      this.catchUpRemoteRoom();
      return;
    }
    // Who waits for the sandbox of the service goes on waiting while it still follows the last jump.
    if (this.sandbox.kind !== "following") this.resolveSeekDeferred();
    this.stepAuditionUntil = 0;
    this.frameErrors.clear();
    const from = this.timeline.step;
    this.timeline.resume();
    // From a frame that replaying could not reproduce the game goes on at its last frame: the sandbox of the service
    // has to be there too.
    // The same after it failed to follow: to resume is to ask it again.
    if (this.timeline.step !== from || this.sandbox.kind === "failed") {
      this.scheduleSeekHooks(this.timeline.step, true);
    }
    const debug = this.app.tryGet(Debug);
    if (debug) debug.timings.recording = true;
    this.last = nowMs();
    this.app.setExecutionPhase("playing");
    this.transition({ type: "RESUME" });
    this.show();
  }

  stepOnce(): StepFault | null {
    if (this.isRemoteReadOnly()) {
      return null;
    }
    this.finishPendingSeek();
    if (this.lifecycle.kind === "running") {
      this.pause();
    }
    // Like a run that goes on: not before the sandbox of the service is where the game is.
    if (this.sandbox.kind !== "ready") {
      this.stepsOwed++;
      // What failed is tried again: a step that is asked for is the wish to go on.
      if (this.sandbox.kind === "failed") this.scheduleSeekHooks(this.timeline.step, true);
      return null;
    }
    this.resolveSeekDeferred();
    const debug = this.app.tryGet(Debug);
    if (debug) debug.timings.recording = false;

    const fault = this.app.withExecutionPhase("stepping_once", () => this.timeline.next());
    if (fault) {
      this.enterFaulted(fault);
      return fault;
    }

    if (this.lifecycle.kind === "faulted") {
      this.transition({ type: "PARAMETER_EDITED" });
    }
    this.transition({ type: "SLICE_DONE", step: this.timeline.step });
    this.stepAuditionUntil = nowMs() + STEP_AUDITION_MS;
    this.app.setExecutionPhase("stepping_once");
    this.show();
    return null;
  }

  seek(step: number): StepFault | null {
    this.stepsOwed = 0;
    if (this.remoteRoomObserver) {
      this.resolveSeekDeferred();
      this.stepAuditionUntil = 0;
      const debug = this.app.tryGet(Debug);
      if (debug) debug.timings.recording = false;
      this.remoteRoomObserver.pauseAndScrub(step);
      if (this.lifecycle.kind === "running" || this.lifecycle.kind === "scrub-slice") {
        this.transition({ type: "PAUSE" });
      }
      this.scheduleSeekHooks(this.remoteRoomObserver.state.localStep, true);
      this.show();
      return null;
    }
    const rounded = Math.round(step);
    const clamped = Math.max(this.timeline.first, Math.min(this.timeline.end, rounded));
    if (this.lifecycle.kind === "faulted") {
      if (rounded >= this.lifecycle.fault.step || clamped >= this.lifecycle.fault.step) {
        return this.lifecycle.fault;
      }
    }
    this.stepAuditionUntil = 0;
    if (this.lifecycle.kind === "running") {
      this.pause();
    }
    if (this.lifecycle.kind === "faulted") {
      this.transition({ type: "SCRUB_BEFORE_FAULT", step: clamped });
    }
    if (this.liveDevGuard.getState().mode === "live-dev" && clamped < this.timeline.end) {
      this.liveDevGuard.transition({ type: "DIVERGE_AT_STEP", step: clamped });
    }

    let fault: StepFault | null = null;
    this.app.withExecutionPhase("scrub_resim", () => {
      fault = this.timeline.seek(clamped);
    });

    if (fault) {
      this.enterFaulted(fault);
      return fault;
    }

    this.transition({ type: "SLICE_DONE", step: this.timeline.step });
    this.settle();
    return null;
  }

  async seekAsync(step: number): Promise<StepFault | null> {
    const fault = this.seek(step);
    if (!fault) {
      await this.whenSeekReady();
    }
    return fault;
  }

  /** The pointer took the scrubber: the game is paused and follows `requestSeek` until `endScrub`. */
  beginScrub(): void {
    this.stepsOwed = 0;
    if (this.remoteRoomObserver) return;
    if (this.lifecycle.kind === "running") this.pause();
    this.transition({ type: "BEGIN_SCRUB", step: this.timeline.step });
    this.publishTransport();
  }

  /** The pointer let go. What is still on its way arrives as after any other jump. */
  endScrub(): void {
    if (this.lifecycle.kind === "faulted") this.transition({ type: "END_SCRUB" });
    if (this.lifecycle.kind !== "scrubbing") return;
    const arrived = this.lifecycle.current === this.lifecycle.target;
    this.transition({ type: "END_SCRUB" });
    if (arrived && this.shownStep !== this.timeline.step) this.settle();
    else this.publishTransport();
  }

  requestSeek(step: number): void {
    this.stepsOwed = 0;
    if (this.remoteRoomObserver) {
      this.seek(step);
      return;
    }
    const rounded = Math.round(step);
    const clamped = Math.max(this.timeline.first, Math.min(this.timeline.end, rounded));
    this.stepAuditionUntil = 0;
    if (this.lifecycle.kind === "running") {
      this.pause();
    }
    const wasFaulted = this.lifecycle.kind === "faulted";
    if (this.lifecycle.kind === "faulted") {
      if (rounded >= this.lifecycle.fault.step || clamped >= this.lifecycle.fault.step) return;
      this.transition({ type: "SCRUB_BEFORE_FAULT", step: clamped });
    }
    if (this.pendingSeekTarget === clamped) return;
    if (!wasFaulted && this.pendingSeekTarget === null && clamped === this.timeline.step) return;
    if (this.liveDevGuard.getState().mode === "live-dev" && clamped < this.timeline.end) {
      this.liveDevGuard.transition({ type: "DIVERGE_AT_STEP", step: clamped });
    }
    this.replaceSeekDeferred();
    this.requestedAt = nowMs();
    this.transition({
      type: "START_SCRUB_SLICE",
      target: clamped,
      current: this.timeline.step,
    });
    // The pointer moves more often than frames are drawn: only what the scrubber shows is told at once.
    this.publishTransport();
  }

  stepFrame(dtSeconds?: number): void {
    if (this.disposed) return;
    const now = nowMs();

    if (this.pendingSeekTarget !== null) {
      const target = this.pendingSeekTarget;
      let slice!: ReturnType<Timeline["seekSlice"]>;
      this.app.withExecutionPhase("scrub_resim", () => {
        slice = this.timeline.seekSlice(target, SCRUB_SLICE_BUDGET_MS);
      });
      if (slice.fault) {
        this.enterFaulted(slice.fault);
      } else if (!slice.done) {
        this.transition({ type: "SLICE_PROGRESS", current: slice.current });
        this.publishTransport();
      } else {
        this.transition({ type: "SLICE_DONE", step: slice.current });
        if (this.lifecycle.kind === "scrubbing") this.publishTransport();
        else this.settle();
      }
    }
    // While the pointer moves the scrubber only the game follows. Panels do once it rests, or lets go.
    if (
      this.lifecycle.kind === "scrubbing" &&
      this.pendingSeekTarget === null &&
      this.shownStep !== this.timeline.step &&
      now - this.requestedAt >= SHOW_EVERY
    ) {
      this.settle();
    }

    if (this.stepsOwed > 0 && this.sandbox.kind === "ready") {
      const owed = this.stepsOwed;
      this.stepsOwed = 0;
      for (let i = 0; i < owed && this.stepOnce() === null; i++);
    }
    // After a jump the game does not go on before the sandbox of the service is where the game is: a step could
    // ask it for something, and would be answered from the time before the jump.
    const isRunning = this.lifecycle.kind === "running" && this.sandbox.kind === "ready";
    if (isRunning) {
      this.app.setExecutionPhase("playing");
    } else if (this.app.executionPhase === "stepping_once" && now >= this.stepAuditionUntil) {
      this.app.setExecutionPhase("paused_idle");
    } else if (this.app.executionPhase === "playing") {
      this.app.setExecutionPhase("paused_idle");
    }

    try {
      if (!isRunning) {
        this.host.onDrawPaused?.();
      }
      const realDt = dtSeconds ?? Math.min(0.25, Math.max(0, (now - this.last) / 1000));
      this.app.frame(isRunning ? realDt : 0);
    } catch (error) {
      if (isRunning) {
        const fault = this.timeline.recoverFromUncaughtStep(error);
        this.enterFaulted(fault);
        try {
          this.host.onDrawPaused?.();
          this.app.frame(0);
        } catch (presentationError) {
          this.reportFrameError(presentationError);
        }
      } else {
        // No step ran: the game could not draw the frame it was sent to. That is not a fault of a step, and the
        // scrubber has to stay free to leave the frame.
        this.reportFrameError(error);
      }
    }

    this.last = now;
    if (isRunning && now - this.shownAt >= SHOW_EVERY) {
      this.show();
    }
  }

  live(): ResolvedDocument {
    const before = this.host.sceneAtStart(this.host.currentSceneFile());
    return liveDocument(this.app, this.host.registry, sceneNames(this.app.world), before);
  }

  dispose(): void {
    this.disposed = true;
    // What the sandbox of the service is still asked for is of no use to anyone any more.
    if (this.sandbox.kind === "following") this.sandbox.abort.abort();
    this.stepsOwed = 0;
    this.resolveSeekDeferred();
    this.liveDevGuard.setExternalWriteBlocker?.(null);
    this.timeline.clearGhostTrajectory();
    this.host.closeScope(this.scope);
  }

  /** Once for each kind of failure until the game goes on: the same frame is drawn again and again. */
  private reportFrameError(error: unknown): void {
    const kind = (error instanceof Error ? error.message : String(error)).replace(/\d+/g, "#");
    if (this.frameErrors.has(kind)) return;
    this.frameErrors.add(kind);
    this.host.onReportError(error);
  }

  /** A jump that was asked for arrives before anything else is done with the game. */
  private finishPendingSeek(): void {
    if (this.pendingSeekTarget !== null) this.seek(this.pendingSeekTarget);
  }

  /** The game arrived where it was sent: panels and the sandbox of the service follow. */
  private settle(): void {
    this.app.setExecutionPhase("paused_idle");
    this.scheduleSeekHooks(this.timeline.step, true);
    this.show();
  }

  private transition(event: PlayLifecycleEvent): void {
    this.lifecycle = transitionPlayLifecycle(this.lifecycle, event);
  }

  private enterFaulted(fault: StepFault): void {
    this.stepsOwed = 0;
    this.resolveSeekDeferred();
    this.stepAuditionUntil = 0;
    const debug = this.app.tryGet(Debug);
    if (debug) debug.timings.recording = false;
    this.app.setExecutionPhase("paused_idle");
    this.transition({ type: "STEP_FAULT", fault });
    this.host.onReportError(fault.error);
    this.show();
  }

  private replaceSeekDeferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
    this.resolveSeekDeferred();
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    const deferred = { promise, resolve };
    this.seekDeferred = deferred;
    this.seekReadyPromise = promise;
    return deferred;
  }

  private resolveSeekDeferred(): void {
    const active = this.seekDeferred;
    if (active) {
      this.seekDeferred = null;
      active.resolve();
    }
    this.seekReadyPromise = Promise.resolve();
  }

  private scheduleSeekHooks(targetStep: number, checkpointReady: boolean): void {
    // The game did not jump since they ran: the sandbox of the service is there already, and takes no jump twice.
    const epoch = this.app.timelineEpoch;
    const before = this.sandbox;
    if (before.kind === "ready" && before.epoch === epoch) {
      this.resolveSeekDeferred();
      return;
    }
    // Nor while they still run for this jump: whoever asks again waits for those.
    if (before.kind === "following" && before.epoch === epoch) {
      this.seekReadyPromise = (this.seekDeferred ?? this.replaceSeekDeferred()).promise;
      return;
    }
    // What still runs for an earlier jump is for a place the game is not at any more.
    if (before.kind === "following") before.abort.abort();
    if (this.seekHooks.size === 0) {
      this.sandbox = { kind: "ready", epoch };
      this.resolveSeekDeferred();
      return;
    }
    const run: SandboxSync & { kind: "following" } = {
      kind: "following",
      epoch,
      abort: new AbortController(),
    };
    this.sandbox = run;
    const deferred = this.seekDeferred ?? this.replaceSeekDeferred();
    const context: SeekPreparationContext = {
      targetStep,
      timelineEpoch: epoch,
      checkpointReady,
      signal: run.abort.signal,
    };
    this.seekReadyPromise = deferred.promise;
    const isCurrent = () => !this.disposed && this.sandbox === run;
    void (async () => {
      let after: SandboxSync = { kind: "ready", epoch };
      try {
        for (const hook of this.seekHooks) {
          if (!isCurrent()) return;
          await this.withinSeekTimeout(hook(context), targetStep);
        }
      } catch (error) {
        // Of a jump that was given up nobody needs to hear, least of all that its request was called off.
        if (!isCurrent() && !run.abort.signal.aborted) this.host.onReportError(error);
        after = { kind: "failed", epoch, error };
      } finally {
        const wasCurrent = this.sandbox === run;
        if (wasCurrent && !this.disposed) this.sandbox = after;
        if (wasCurrent || this.disposed) {
          deferred.resolve();
          // Also who asked while they ran.
          if (this.seekDeferred) this.resolveSeekDeferred();
        }
        // A run that was closed hears nothing of it: there is nobody to tell, and nothing to rest.
        if (wasCurrent && after.kind === "failed" && !this.disposed) {
          run.abort.abort();
          this.sandboxFailed(after.error);
        }
      }
    })();
  }

  /**
   * The run must not go on against a sandbox that is somewhere else, whether it refused or did not answer, and must
   * not wait for it for ever while it says that it runs: it rests, and says why. No step of the game failed, so
   * nothing of the timeline is closed; the next jump, step or resume asks the sandbox again.
   */
  private sandboxFailed(error: unknown): void {
    this.stepsOwed = 0;
    this.stepAuditionUntil = 0;
    if (this.lifecycle.kind === "running") {
      const debug = this.app.tryGet(Debug);
      if (debug) debug.timings.recording = false;
      this.app.setExecutionPhase("paused_idle");
      this.transition({ type: "PAUSE" });
      this.timeline.pause();
    }
    this.host.onReportError(error);
    this.show();
  }

  private async withinSeekTimeout(hooked: Promise<void> | void, targetStep: number): Promise<void> {
    const ms = this.host.seekHookTimeoutMs ?? SEEK_HOOK_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SeekHookTimeout(targetStep, ms)), ms);
    });
    try {
      await Promise.race([hooked, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** What the transport controls show. Cheap enough for every pointer move and every frame. */
  private publishTransport(): void {
    const remoteState = this.remoteRoomObserver?.state ?? null;
    const step = remoteState ? remoteState.localStep : this.timeline.step;
    const divergence = this.timeline.divergence;
    this.state.set({
      mode: this.lifecycle.kind === "running" ? "running" : "paused",
      lifecycle: this.lifecycle,
      fault: this.lifecycle.kind === "faulted" ? this.lifecycle.fault : this.timeline.fault,
      divergedAt: divergence && divergence.step < step ? divergence.step : null,
      sandboxError: this.sandbox.kind === "failed" ? this.sandbox.error : null,
      step,
      first: remoteState ? 0 : this.timeline.first,
      end: remoteState ? remoteState.remoteStep : this.timeline.end,
      activeScene: this.host.currentSceneFile(),
    });
  }

  /** Everything that is shown of the game, with the entities and values of the step it is at. */
  private show(): void {
    this.shownAt = nowMs();
    this.shownStep = this.timeline.step;
    if (this.host.watchedEntities) {
      this.timeline.setGhostWatchedEntities(this.host.watchedEntities());
    }
    const remoteState = this.remoteRoomObserver?.state ?? null;
    const overlapCount = this.lifecycle.kind === "running" ? 0 : this.pausedOverlaps().items.length;
    this.publishTransport();
    this.state.set({
      runEnv: this.liveDevGuard.getState(),
      remoteRoom: remoteState,
      twoPlayer: this.twoPlayerSandbox?.snapshot() ?? null,
      scope: this.edits.scope,
      overrideSteps: this.timeline.overrideSteps(),
      overlapCount,
      revision: this.state.state.revision + 1,
    });
    const { world } = this.app;
    const resolved = this.live();
    const spawned = [...resolved.entities.keys()].filter(isSpawned);
    const entities = new Map<string, EntityId>([
      ...[...sceneNames(world)].map(([entity, id]) => [id, entity] as const),
      ...spawned.flatMap((id) => {
        const entity = spawnedEntity(world, id);
        return entity === undefined ? [] : [[id, entity] as const];
      }),
    ]);
    const before = this.host.sceneAtStart(resolved.file);
    this.host.onLiveUpdated(resolved, before, this.edits, entities);
  }
}
