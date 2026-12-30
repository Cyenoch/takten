import type { EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { Physics2D } from "@takten/physics2d";
import { Debug } from "@takten/debug";
import type { SandboxClipboard, SandboxFileStore, SandboxStorage } from "@takten/platform";
import { reproductionSteps } from "@takten/build/reproduction";
import { reproGaps, type ReplayResult, type ReproGap, type ReproV2 } from "@takten/report";
import type { Recording } from "@takten/replay";
import type { ComponentRegistry, ResolveAsset, ResolvedDocument } from "@takten/scene";
import type { SceneLaunch } from "@takten/scene/runtime";
import type { Scope } from "effect";

import { Store } from "../store";
import { isSpawned } from "../tree";
import { RunEdits, type EditScopeMode, type PlayEdits } from "./edits";
import { playbackActions, type PlaybackActions } from "./playback";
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
import type { InputSpan } from "./inputTrack";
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
  | {
      readonly kind: "following";
      readonly epoch: number;
      readonly targetStep: number;
      readonly abort: AbortController;
    }
  | { readonly kind: "failed"; readonly epoch: number; readonly error: unknown };

/** Async seek readiness context for `/_sandbox/ctl` sync hooks. */
export interface SeekPreparationContext {
  readonly targetStep: number;
  /** Movement since the last committed position, excluding intermediate scrub previews. */
  readonly deltaSteps: number;
  readonly timelineEpoch: number;
  readonly checkpointReady: boolean;
  /** Aborted when the hooks ran out of time, or a later jump made this one pointless. */
  readonly signal: AbortSignal;
}

export type PrepareSeekHook = (context: SeekPreparationContext) => Promise<void> | void;

export interface PlayState {
  readonly playback: PlaybackActions;
  readonly drawError: unknown;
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
  readonly initialScene?: string;
  /** Live read-only view. Follow `end` as well as the array reference while recording. */
  readonly inputSpans?: readonly InputSpan[];
  readonly transitions?: readonly { readonly step: number; readonly file: string }[];
  readonly recordedFault?: Pick<StepFault, "step" | "restoredStep"> | null;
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
  readonly launch?: SceneLaunch;
  readonly revision?: string;
  readonly reproServiceGap?: () => ReproGap | undefined;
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
  readonly onSubscriberError?: (error: unknown) => void;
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
  private shownAt = -Infinity;
  /** When the scrubber was last sent somewhere. */
  private requestedAt = 0;
  private stepAuditionUntil = 0;
  private replaySeconds = 0;

  /** Where the game is on its way to, if it is: said by the lifecycle alone. */
  private get pendingSeekTarget(): number | null {
    const state = this.lifecycle;
    if (state.kind === "scrub-slice") return state.target;
    return state.kind === "scrubbing" && state.current !== state.target ? state.target : null;
  }
  /** Preserved across replaced targets and partial restores until panels and services follow. */
  private seekFrom: number | null = null;
  /** Single steps asked for while the seek hooks run, taken once they have finished. */
  private stepsOwed = 0;
  /**
   * Whether the sandbox of the service is where the game is. It follows every jump through the seek hooks; until it
   * has, no step and no gameplay frame callback runs, because either could ask it for something.
   */
  private sandbox: SandboxSync;
  private seekDeferred: { readonly promise: Promise<void>; readonly resolve: () => void } | null =
    null;
  private lifecycle: PlayRunLifecycle = { kind: "running" };
  private serviceDefaults: OutcomeDefaults | null = null;
  private servicePresets: Readonly<Partial<Record<PlatformContractId, ServiceOutcomePreset>>> = {};
  private networkRules: readonly NetworkEndpointRule[] = [];
  private remoteRoomObserver: RemoteRoomReplayController | null = null;
  private twoPlayerSandbox: TwoPlayerRollbackSandbox | null = null;
  private disposed: { readonly writeRestriction: string | null } | undefined;
  private readonly frameErrors = new Set<string>();
  private gaps: readonly ReproGap[] = [];
  private verification: ReplayResult | null = null;

  get reproResult(): ReplayResult | null {
    return this.verification;
  }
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
    this.sandbox = { kind: "ready", epoch: app.timelineEpoch };
    this.defaultSandboxBackend = host.hasProjectServer ? "inproc-fullstack" : "schema-mock";
    this.liveDevGuard =
      sandbox.liveDevGuard ??
      createLiveDevGuard({
        initialState: host.initialRunEnv ?? defaultRunEnvState(Boolean(host.hasProjectServer)),
        currentStep: () => this.timeline.step,
        currentEpoch: () => this.app.timelineEpoch,
        onRecord: () => this.bumpRevision(),
      });
    this.liveDevGuard.attachSession(this);
    this.serviceDefaults = this.fakeServices ? snapshotOutcomeDefaults(this.fakeServices) : null;
    this.startScene = host.currentSceneFile();
    timeline.begin(app, host);
    app.onDispose(() => this.release());

    this.state = new Store<PlayState>({
      playback: this.playback(),
      drawError: null,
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
      initialScene: this.startScene,
      inputSpans: timeline.inputSpans,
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
      readOnlyReason: () => this.editRestriction(),
      beforeEdit: () => this.beginAttempt(),
    });

    const onEditsRewind = timeline.onRewind;
    timeline.onRewind = (step) => {
      onEditsRewind(step);
      // A takeover discards the abandoned suffix before its first frame is published.
      editsStore.set({ list: editsStore.state.list.filter((edit) => !edit.rewound) });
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
    return this.disposed !== undefined;
  }

  attachRemoteRoomObserver(observer: RemoteRoomReplayController | null): void {
    this.remoteRoomObserver = observer;
    this.show();
  }

  isRemoteReadOnly(): boolean {
    return this.remoteRoomObserver?.readOnlyReason() != null;
  }

  get importedRepro(): TaktenRepro | null {
    return this.timeline.importedRepro;
  }

  /** @internal The guard also consults this after the session has released its timeline. */
  externalWriteRestriction(): string | null {
    if (this.disposed) return this.disposed.writeRestriction;
    if (this.timeline.trial) return "Action trials use isolated services";
    if (this.twoPlayerSandbox) return "Synchronized multiplayer owns the simulation";
    if (this.remoteRoomObserver) return this.remoteRoomObserver.readOnlyReason();
    if (this.sandbox.kind !== "ready") return "Service synchronization pending";
    if (this.timeline.inHistory || this.timeline.inAttempt || this.importedRepro) {
      return "Playback and experiments use isolated services";
    }
    return null;
  }

  writeBackRestriction(): string | null {
    if (this.timeline.trial) return "Action trials use a temporary scene";
    return this.replayRestriction();
  }

  private replayRestriction(): string | null {
    if (this.twoPlayerSandbox) return "Synchronized multiplayer owns the simulation";
    if (this.isRemoteReadOnly()) return this.remoteRoomObserver!.readOnlyReason();
    if (this.importedRepro && this.importedRepro.environment.multiplayerMode !== "solo")
      return "Multiplayer recordings are read-only";
    const service = this.host.reproServiceGap?.();
    const imported = this.importedRepro;
    const gapInRecording = this.gaps.find(
      (gap) =>
        imported?.formatVersion !== 2 ||
        imported.evidence.gaps.includes(gap) ||
        gap.reason !== "missing effective boundary hash" ||
        !this.timeline.hasRecomputedBoundary(gap.step),
    );
    const gap =
      service && (!gapInRecording || service.step < gapInRecording.step) ? service : gapInRecording;
    if (gap && gap.step <= Math.min(this.timeline.step, this.timeline.retainedImportEnd))
      return `Incomplete replay at step ${gap.step}: ${gap.reason}`;
    if (this.pendingSeekTarget !== null || this.sandbox.kind !== "ready") return "Seek pending";
    if (this.timeline.divergence) return "This frame differs from the recording";
    return null;
  }

  private editRestriction(): string | null {
    const restriction = this.writeBackRestriction();
    if (restriction) return restriction;
    if (this.timeline.inHistory && this.lifecycle.kind === "running")
      return "Pause playback to edit";
    return null;
  }

  private playback(restriction = this.writeBackRestriction()): PlaybackActions {
    const { timeline, lifecycle, remoteRoomObserver, twoPlayerSandbox } = this;
    const remote = remoteRoomObserver?.state;
    return playbackActions({
      source: timeline.inAttempt ? "attempt" : "original",
      lifecycle,
      service: this.sandbox.kind,
      authority: remote ? "remote" : twoPlayerSandbox ? "rollback" : "local",
      history: timeline.inHistory || remote?.kind === "local-readonly-replay",
      hasLiveTail: timeline.hasLiveTail,
      restriction,
      diverged: timeline.divergence !== null,
      first: remote ? 0 : timeline.first,
      step: remote?.localStep ?? timeline.step,
      end: remote?.remoteStep ?? timeline.end,
    });
  }

  private beginAttempt(): void {
    if (this.timeline.inAttempt) return;
    this.timeline.beginAttempt();
    this.dbBridge?.beginAttempt();
  }

  takeOver(trialInputs?: Map<number, number>): boolean {
    if (trialInputs && (!this.timeline.trial || this.timeline.inAttempt)) return false;
    const restriction = trialInputs ? this.replayRestriction() : this.writeBackRestriction();
    if (!this.playback(restriction).canTakeOver) return false;
    this.beginAttempt();
    this.timeline.takeOver(trialInputs);
    this.app.notifyTimelineSeek(0);
    this.settle();
    this.resume();
    return true;
  }

  returnToOriginal(): void {
    if (!this.playback().canReturnOriginal) return;
    this.pause();
    this.stepsOwed = 0;
    this.seekFrom = this.timeline.step;
    this.timeline.returnToOriginal();
    this.dbBridge?.returnToOriginal();
    this.edits.reset();
    this.transition({ type: "PARAMETER_EDITED" });
    this.settle();
  }

  returnToLive(): void {
    if (!this.playback().canReturnLive) return;
    this.pause();
    this.seekFrom = this.timeline.step;
    this.timeline.returnToLive();
    this.transition({ type: "PARAMETER_EDITED" });
    this.settle();
    this.resume();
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
    readonly bundle: ReproV2;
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
      ...(this.host.launch && { launch: this.host.launch }),
      ...(this.importedRepro && { imported: this.importedRepro }),
      ...(this.host.revision && { revision: this.host.revision }),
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

  /** Run only on the isolated import candidate. The CLI uses the same verifier. */
  async verifyImport(
    repro: TaktenRepro,
    recording: Recording,
    signal: AbortSignal,
  ): Promise<ReplayResult> {
    signal.throwIfAborted();
    this.pause();
    const { registry, resolveAsset, launch, reproServiceGap } = this.host;
    const { inputs, contentHash, codeHash } = this.timeline.recordingOptions;
    const steps = reproductionSteps(
      this.app,
      { inputs },
      { kind: "repro", bundle: repro, recording },
      { contentHash, codeHash },
      {
        registry,
        resolveAsset,
        storage: this.sandboxStorage,
        ...(launch && { launch }),
        ...(reproServiceGap && { serviceGap: reproServiceGap }),
        continueAfterDivergence: true,
      },
    );
    try {
      for (;;) {
        signal.throwIfAborted();
        const until = nowMs() + 8;
        const result = this.app.withExecutionPhase("scrub_resim", () => {
          let next = steps.next();
          while (!next.done && nowMs() < until) next = steps.next();
          return next;
        });
        if (result.done) {
          const verdict = result.value;
          if (verdict.verdict === "invalid" || verdict.verdict === "incompatible")
            throw new Error(verdict.summary);
          this.verification = verdict;
          return verdict;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    } finally {
      steps.return?.(
        this.verification ?? {
          verdict: "invalid",
          diverged: true,
          checked: null,
          summary: "Import interrupted",
        },
      );
    }
  }

  /** Loads an imported `.takten-repro` recording and seeks paused to the bundle's `currentStep`. */
  async importReproRecording(
    repro: TaktenRepro,
    recording: Recording,
    signal?: AbortSignal,
  ): Promise<StepFault | null> {
    signal?.throwIfAborted();
    this.pause();
    this.edits.reset();

    this.gaps = reproGaps(repro, recording);
    this.timeline.loadReplayRecording(recording, {
      bundle: repro,
      ...(repro.formatVersion === 2 &&
        repro.evidence.transitions && { transitions: repro.evidence.transitions }),
      storage: this.sandboxStorage,
    });
    // The candidate has no frame loop until activated. Drive the normal scrub slices here.
    this.requestSeek(repro.currentStep);
    if (this.pendingSeekTarget === null) this.settle();
    while (this.pendingSeekTarget !== null) {
      signal?.throwIfAborted();
      this.advanceSeek(this.pendingSeekTarget);
      if (this.pendingSeekTarget !== null)
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return this.lifecycle.kind === "faulted" ? this.lifecycle.fault : null;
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
    if (this.editRestriction()) return [];
    this.beginAttempt();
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
    return this.seekDeferred?.promise ?? Promise.resolve();
  }

  setEditScope(mode: EditScopeMode): void {
    this.edits.setScope(mode);
    this.show();
  }

  switchToLiveDev(): void {
    if (this.externalWriteRestriction()) return;
    this.liveDevGuard.transition({ type: "ATTACH_LIVE_DEV" });
    this.show();
  }

  switchToSandbox(rpcBackend: "schema-mock" | "inproc-fullstack"): void {
    if (this.timeline.trial) return;
    this.liveDevGuard.transition({ type: "ENTER_SANDBOX", rpcBackend });
    this.show();
  }

  reconnectLiveDev(): boolean {
    if (
      this.timeline.trial ||
      this.disposed ||
      this.lifecycle.kind === "faulted" ||
      this.importedRepro ||
      this.remoteRoomObserver ||
      this.twoPlayerSandbox
    ) {
      return false;
    }
    const from = this.seekFrom ?? this.timeline.step;
    this.seekFrom = null;
    this.stepsOwed = 0;
    // What was on its way somewhere stays where it is; from there it goes to the end below.
    this.transition({ type: "SLICE_DONE", step: this.timeline.step });
    if (this.timeline.inAttempt) {
      this.timeline.returnToOriginal();
      this.dbBridge?.returnToOriginal();
      this.edits.reset();
    }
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
    if (this.timeline.hasLiveTail) this.timeline.returnToLive();
    if (this.timeline.inHistory) return false;
    this.scheduleSeekHooks(this.timeline.step, true, this.timeline.step - from);
    const epoch = this.app.timelineEpoch;
    const waiting = this.sandbox.kind === "following";
    const attach = () => {
      if (this.disposed || this.app.timelineEpoch !== epoch || this.externalWriteRestriction())
        return;
      if (this.liveDevGuard.getState().mode !== "live-dev") return;
      this.liveDevGuard.transition({ type: "RECONNECT_LIVE" });
      this.host.onReconnectLive?.();
      if (waiting) this.publishTransport();
    };
    if (waiting) void this.whenSeekReady().then(attach);
    else attach();
    this.show();
    return true;
  }

  restartLiveDev(): void {
    if (
      this.disposed ||
      this.timeline.trial ||
      this.importedRepro ||
      this.twoPlayerSandbox ||
      this.remoteRoomObserver
    )
      return;
    this.liveDevGuard.transition({ type: "RESTART_LIVE" });
    this.host.onRestartLive?.();
    this.show();
  }

  async replayNetworkCall(record: NetworkCallRecord): Promise<void> {
    const reason = this.externalWriteRestriction();
    if (reason) throw new Error(reason);
    if (this.host.onReplayNetworkCall) {
      await this.host.onReplayNetworkCall(record);
    }
  }

  getNetworkRules(): readonly NetworkEndpointRule[] {
    return this.networkRules;
  }

  upsertNetworkRule(rule: NetworkEndpointRule): void {
    if (this.disposed) return;
    const idx = this.networkRules.findIndex((r) => r.tag === rule.tag);
    this.networkRules =
      idx >= 0
        ? this.networkRules.map((r, i) => (i === idx ? rule : r))
        : [...this.networkRules, rule];
    this.bumpRevision();
  }

  removeNetworkRule(tag: string): void {
    if (this.disposed) return;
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
    if (this.disposed) return;
    const state = this.state.state;
    this.state.stage({ ...state, revision: state.revision + 1 })?.(this.host.onSubscriberError);
  }

  clearStorageFaultsAndReset(): void {
    this.sandboxStorage.clearFaults();
    this.sandboxStorage.reset();
    this.seek(this.timeline.first);
    this.bumpRevision();
  }

  pause(): void {
    if (this.disposed || this.lifecycle.kind === "paused" || this.lifecycle.kind === "faulted")
      return;
    if (this.lifecycle.kind === "scrubbing" || this.lifecycle.kind === "scrub-slice") {
      this.endScrub();
      this.finishPendingSeek();
      return;
    }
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
    if (this.disposed) return;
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
    this.state.set({ drawError: null });
    this.replaySeconds = 0;
    if (this.timeline.inHistory && this.timeline.step === this.timeline.end) {
      if (this.timeline.first === this.timeline.end || this.seek(this.timeline.first)) return;
    }
    if (this.timeline.divergence) return;
    if (this.sandbox.kind === "failed") {
      this.scheduleSeekHooks(this.timeline.step, true);
      if (this.sandbox.kind === "failed") return;
    }
    const debug = this.app.tryGet(Debug);
    if (debug) debug.timings.recording = !this.timeline.inHistory;
    this.last = nowMs();
    this.app.setExecutionPhase(
      this.timeline.inHistory || this.sandbox.kind !== "ready" ? "paused_idle" : "playing",
    );
    this.transition({ type: "RESUME" });
    this.show();
  }

  stepBy(count: number): StepFault | null {
    if (this.disposed || this.isRemoteReadOnly() || count === 0) return null;
    if (count === 1) return this.stepOnce();
    const pendingFault = this.finishPendingSeek();
    if (pendingFault) return pendingFault;
    const { step, first, end } = this.timeline;
    if (count < 0) return step > first ? this.seek(Math.max(first, step + count)) : null;
    if (this.timeline.divergence) return null;
    if (this.timeline.inHistory) return this.seek(Math.min(end, step + count));
    for (let played = 0; played < count; played++) {
      const fault = this.stepOnce();
      if (fault) return fault;
    }
    return null;
  }

  stepOnce(): StepFault | null {
    if (this.disposed || this.isRemoteReadOnly()) return null;
    const pendingFault = this.finishPendingSeek();
    if (pendingFault) return pendingFault;
    if (this.lifecycle.kind === "running") {
      this.pause();
    }
    if (this.lifecycle.kind === "faulted") return this.lifecycle.fault;
    if (
      this.timeline.divergence ||
      (this.timeline.inHistory && this.timeline.step === this.timeline.end)
    )
      return null;
    // Like a run that goes on: not before the sandbox of the service is where the game is.
    if (this.sandbox.kind !== "ready") {
      this.stepsOwed++;
      // What failed is tried again: a step that is asked for is the wish to go on.
      if (this.sandbox.kind === "failed") {
        this.scheduleSeekHooks(this.timeline.step, true);
        this.publishTransport();
      }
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

    this.transition({ type: "SLICE_DONE", step: this.timeline.step });
    this.stepAuditionUntil = nowMs() + STEP_AUDITION_MS;
    this.app.setExecutionPhase("stepping_once");
    this.show();
    return null;
  }

  seek(step: number): StepFault | null {
    if (this.disposed) return null;
    if (this.remoteRoomObserver) {
      this.stepsOwed = 0;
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
    if (clamped !== this.timeline.step) this.stepsOwed = 0;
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

    this.seekFrom ??= this.timeline.step;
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
    if (arrived && this.seekFrom !== null) this.settle();
    else this.publishTransport();
  }

  requestSeek(step: number): void {
    if (this.disposed) return;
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
    if (!wasFaulted && this.pendingSeekTarget === null && clamped === this.timeline.step) {
      if (this.sandbox.kind === "failed") {
        this.scheduleSeekHooks(clamped, true);
        this.publishTransport();
      }
      return;
    }
    this.stepsOwed = 0;
    this.seekFrom ??= this.timeline.step;
    if (this.sandbox.kind === "following") this.sandbox.abort.abort();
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

  private advanceSeek(target: number): void {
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

  stepFrame(dtSeconds?: number): void {
    if (this.disposed) return;
    const now = nowMs();

    if (this.pendingSeekTarget !== null) this.advanceSeek(this.pendingSeekTarget);
    // While the pointer moves the scrubber only the game follows. Panels do once it rests, or lets go.
    if (
      this.lifecycle.kind === "scrubbing" &&
      this.pendingSeekTarget === null &&
      this.seekFrom !== null &&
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
    const realDt = dtSeconds ?? Math.min(0.25, Math.max(0, (now - this.last) / 1000));
    const advancing = this.lifecycle.kind === "running" && this.sandbox.kind === "ready";
    if (advancing && this.timeline.inHistory) this.playHistory(realDt);
    const isRunning = advancing && !this.timeline.inHistory;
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
      this.app.frame(isRunning ? realDt : 0);
      if (this.state.state.drawError !== null) this.state.set({ drawError: null });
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
    if (advancing && now - this.shownAt >= SHOW_EVERY) {
      this.show();
    }
  }

  private playHistory(seconds: number): void {
    const dt = this.app.stepDt;
    this.replaySeconds += seconds;
    const budget = this.app.options.maxStepsPerFrame ?? 5;
    let steps = 0;
    while (this.replaySeconds >= dt && steps < budget && this.timeline.step < this.timeline.end) {
      const fault = this.app.withExecutionPhase("scrub_resim", () => this.timeline.next());
      if (fault) {
        this.enterFaulted(fault);
        return;
      }
      this.replaySeconds -= dt;
      steps++;
      if (this.timeline.divergence) break;
    }
    if (this.replaySeconds >= dt) this.replaySeconds %= dt;
    if (this.timeline.step === this.timeline.end || this.timeline.divergence) this.pause();
    else if (steps > 0) this.publishTransport();
  }

  live(): ResolvedDocument {
    const before = this.host.sceneAtStart(this.host.currentSceneFile());
    return liveDocument(this.app, this.host.registry, sceneNames(this.app.world), before);
  }

  dispose(): void {
    if (this.disposed) return;
    try {
      this.release();
    } finally {
      this.host.closeScope(this.scope);
    }
  }

  /** @internal Stop the session without recursively closing the owning scope. */
  release(): void {
    if (this.disposed) return;
    // Freeze both playback and Live Dev restrictions before cleanup can change either.
    this.disposed = { writeRestriction: this.liveDevGuard.writeRestriction() };
    this.edits.detach();
    if (this.sandbox.kind === "following") this.sandbox.abort.abort();
    this.stepsOwed = 0;
    this.resolveSeekDeferred();
    this.timeline.dispose();
    this.app.setExecutionPhase("paused_idle");
  }

  /** Once for each kind of failure until the game goes on: the same frame is drawn again and again. */
  private reportFrameError(error: unknown): void {
    const kind = (error instanceof Error ? error.message : String(error)).replace(/\d+/g, "#");
    if (this.frameErrors.has(kind)) return;
    this.frameErrors.add(kind);
    this.state.set({ drawError: error });
    this.host.onReportError(error);
  }

  /** A jump that was asked for arrives before anything else is done with the game. */
  private finishPendingSeek(): StepFault | null {
    if (this.pendingSeekTarget !== null) return this.seek(this.pendingSeekTarget);
    if (this.seekFrom !== null) this.settle();
    return null;
  }

  /** The game arrived where it was sent: panels and the sandbox of the service follow. */
  private settle(): void {
    this.app.setExecutionPhase("paused_idle");
    const target = this.timeline.step;
    const from = this.seekFrom ?? target;
    this.seekFrom = null;
    this.scheduleSeekHooks(target, true, target - from);
    this.show();
  }

  private transition(event: PlayLifecycleEvent): void {
    this.lifecycle = transitionPlayLifecycle(this.lifecycle, event);
  }

  private enterFaulted(fault: StepFault): void {
    const from = this.seekFrom;
    this.seekFrom = null;
    this.stepsOwed = 0;
    this.stepAuditionUntil = 0;
    const debug = this.app.tryGet(Debug);
    if (debug) debug.timings.recording = false;
    this.app.setExecutionPhase("paused_idle");
    this.transition({ type: "STEP_FAULT", fault });
    if (from === null) this.resolveSeekDeferred();
    else this.scheduleSeekHooks(fault.restoredStep, true, fault.restoredStep - from);
    this.host.onReportError(fault.error);
    this.show();
  }

  private replaceSeekDeferred(): void {
    this.resolveSeekDeferred();
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    this.seekDeferred = { promise, resolve };
  }

  private resolveSeekDeferred(): void {
    const active = this.seekDeferred;
    if (active) {
      this.seekDeferred = null;
      active.resolve();
    }
  }

  private scheduleSeekHooks(targetStep: number, checkpointReady: boolean, deltaSteps = 0): void {
    if (this.disposed) return;
    // The game did not jump since they ran: the sandbox of the service is there already, and takes no jump twice.
    const before = this.sandbox;
    if (before.epoch === this.app.timelineEpoch) {
      if (before.kind === "ready") {
        this.resolveSeekDeferred();
        return;
      }
      if (
        before.kind === "following" &&
        before.targetStep === targetStep &&
        !before.abort.signal.aborted
      )
        return;
      // The server may have committed a restore even if its reply never arrived.
      this.app.notifyTimelineSeek(0);
    }
    const epoch = this.app.timelineEpoch;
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
      targetStep,
      abort: new AbortController(),
    };
    this.sandbox = run;
    if (!this.seekDeferred) this.replaceSeekDeferred();
    const context: SeekPreparationContext = {
      targetStep,
      deltaSteps,
      timelineEpoch: epoch,
      checkpointReady,
      signal: run.abort.signal,
    };
    const isCurrent = () =>
      !this.disposed &&
      this.sandbox === run &&
      !context.signal.aborted &&
      this.app.timelineEpoch === epoch;
    const fail = (error: unknown) => {
      if (!isCurrent()) return;
      this.sandbox = { kind: "failed", epoch, error };
      this.resolveSeekDeferred();
      run.abort.abort();
      this.sandboxFailed(error);
    };
    const ms = this.host.seekHookTimeoutMs ?? SEEK_HOOK_TIMEOUT_MS;
    const timer = setTimeout(() => fail(new SeekHookTimeout(targetStep, ms)), ms);
    const clearTimer = () => clearTimeout(timer);
    context.signal.addEventListener("abort", clearTimer, { once: true });
    void (async () => {
      try {
        for (const hook of this.seekHooks) {
          if (!isCurrent()) return;
          await hook(context);
        }
      } catch (error) {
        fail(error);
        return;
      } finally {
        clearTimer();
        context.signal.removeEventListener("abort", clearTimer);
      }
      if (!isCurrent()) return;
      this.sandbox = { kind: "ready", epoch };
      this.resolveSeekDeferred();
      this.publishTransport();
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

  /** What the transport controls show. Cheap enough for every pointer move and every frame. */
  private publishTransport(): void {
    this.state.stage({ ...this.state.state, ...this.transport() })?.(this.host.onSubscriberError);
  }

  private transport(): Partial<PlayState> {
    const remoteState = this.remoteRoomObserver?.state ?? null;
    const step = remoteState ? remoteState.localStep : this.timeline.step;
    return {
      playback: this.playback(),
      runEnv: this.liveDevGuard.getState(),
      mode: this.lifecycle.kind === "running" ? "running" : "paused",
      lifecycle: this.lifecycle,
      fault: this.lifecycle.kind === "faulted" ? this.lifecycle.fault : this.timeline.fault,
      divergedAt: this.timeline.firstDivergence,
      sandboxError: this.sandbox.kind === "failed" ? this.sandbox.error : null,
      step,
      first: remoteState ? 0 : this.timeline.first,
      end: remoteState ? remoteState.remoteStep : this.timeline.end,
      inputSpans: remoteState ? undefined : this.timeline.inputSpans,
      activeScene: this.host.currentSceneFile(),
    };
  }

  /** Everything that is shown of the game, with the entities and values of the step it is at. */
  private show(): void {
    if (this.disposed) return;
    this.shownAt = nowMs();
    if (this.host.watchedEntities) {
      this.timeline.setGhostWatchedEntities(this.host.watchedEntities());
    }
    const remoteState = this.remoteRoomObserver?.state ?? null;
    const overlapCount = this.lifecycle.kind === "running" ? 0 : this.pausedOverlaps().items.length;
    const snapshot = {
      ...this.state.state,
      ...this.transport(),
      remoteRoom: remoteState,
      twoPlayer: this.twoPlayerSandbox?.snapshot() ?? null,
      scope: this.edits.scope,
      overrideSteps: this.timeline.overrideSteps(),
      transitions: this.timeline.transitions(),
      recordedFault:
        this.timeline.recordedFault ??
        (this.timeline.inAttempt ? null : (this.importedRepro?.diagnostics.fault ?? null)),
      overlapCount,
      revision: this.state.state.revision + 1,
    };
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
    const notify = this.state.stage(snapshot);
    try {
      this.host.onLiveUpdated(resolved, before, this.edits, entities);
    } finally {
      if (!this.disposed) notify?.(this.host.onSubscriberError);
    }
  }
}
