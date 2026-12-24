import type { AnyComponentDef, EntityId, ScalarLogicalValue } from "@takten/ecs";
import type { App, SandboxSnapshot } from "@takten/core";
import { Scope } from "effect";

import { closeEditorScopeSync, runEditorSync } from "../runtime";

import {
  hostGame,
  joinGame,
  MemoryNetwork,
  Net,
  NetSeats,
  type BlockInput,
  type ClientSession,
  type HostSession,
  writeSeats,
} from "./netSandboxDeps";
import type { PlayEditScope } from "./timeline";

type AnyComponent = AnyComponentDef;

export interface NetworkSliderConditions {
  readonly rttMs: number;
  readonly jitterMs: number;
  readonly packetLoss: number;
  readonly seed?: number;
}

export interface TwoPlayerSandboxOptions {
  readonly p1App: App;
  readonly p2App: App;
  readonly input: BlockInput;
  readonly network?: Partial<NetworkSliderConditions>;
  readonly inputDelay?: number;
}

export interface TwoPlayerParameterWrite {
  readonly scope: PlayEditScope;
  readonly component: AnyComponent;
  readonly field: string;
  readonly value: ScalarLogicalValue;
  readonly selectEntities: (app: App) => readonly EntityId[];
}

export interface TwoPlayerSandboxSnapshot {
  readonly paused: boolean;
  readonly conditions: {
    readonly rttMs: number;
    readonly jitterMs: number;
    readonly packetLoss: number;
  };
  readonly p1Step: number;
  readonly p2Step: number;
  readonly masterEnd: number;
  readonly confirmedStep: number;
  readonly rollbacks: number;
  readonly resimulated: number;
  readonly p1ConfirmedHash: number;
  readonly p2ConfirmedHash: number;
}

interface DualSeatStepRecord {
  readonly step: number;
  readonly seat0: Uint8Array;
  readonly seat1: Uint8Array;
  readonly seatsNow: number;
  readonly seatsPrev: number;
}

interface DualParameterPatch {
  readonly scope: PlayEditScope;
  readonly component: AnyComponent;
  readonly field: string;
  readonly value: ScalarLogicalValue;
  readonly selectEntities: (app: App) => readonly EntityId[];
}

const STEP_MS = 1000 / 60;
const MAX_REMOTE_SNAPSHOT_HISTORY = 3600;
const MAX_TWO_PLAYER_HASH_HISTORY = 7200;

function recordBoundedHash(map: Map<number, number>, step: number, hash: number): void {
  map.set(step, hash);
  while (map.size > MAX_TWO_PLAYER_HASH_HISTORY) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function readSeatMasks(app: App): { readonly now: number; readonly prev: number } {
  const { buffer, byteOffset } = app.world.readRawResource(NetSeats);
  const view = new Uint32Array(buffer, byteOffset, 2);
  return { now: view[0] ?? 0, prev: view[1] ?? 0 };
}

function restoreSeatMasks(app: App, now: number, prev: number): void {
  const { buffer, byteOffset } = app.world.rawResource(NetSeats);
  const view = new Uint32Array(buffer, byteOffset, 2);
  view[0] = prev;
  view[1] = 0;
  writeSeats(app, now);
}

/**
 * Local 2P split-screen rollback sandbox built directly on `@takten/net`'s `InMemoryTransport` + `Timeline`.
 * Controls `RTT / jitter / packetLoss` sliders, records unified dual-seat `masterInputs`, and supports
 * synchronized pause, scrub, and retroactive/step-override parameter edits with strict confirmed-hash parity (`R-16`).
 */
export class TwoPlayerRollbackSandbox {
  private readonly p1App: App;
  private readonly p2App: App;
  private readonly inputDelay: number;
  private readonly p1Start: Uint8Array;
  private readonly p1StartSandbox: SandboxSnapshot;
  private readonly p2Start: Uint8Array;
  private readonly p2StartSandbox: SandboxSnapshot;
  private readonly masterSteps: DualSeatStepRecord[] = [];
  private readonly p1Hashes = new Map<number, number>();
  private readonly p2Hashes = new Map<number, number>();
  private readonly initialPatches: DualParameterPatch[] = [];
  private readonly stepPatches = new Map<number, DualParameterPatch[]>();

  private sessionScope: Scope.Closeable | null = null;
  private network!: MemoryNetwork;
  private hostSession: HostSession | null = null;
  private clientSession: ClientSession | null = null;
  private conditions: { rttMs: number; jitterMs: number; packetLoss: number; seed: number };
  private paused = false;
  private totalRollbacks = 0;
  private totalResimulated = 0;
  private disposed = false;

  constructor(options: TwoPlayerSandboxOptions) {
    this.p1App = options.p1App;
    this.p2App = options.p2App;
    this.inputDelay = options.inputDelay ?? 2;
    this.conditions = {
      rttMs: Math.max(0, options.network?.rttMs ?? 0),
      jitterMs: Math.max(0, options.network?.jitterMs ?? 0),
      packetLoss: Math.min(1, Math.max(0, options.network?.packetLoss ?? 0)),
      seed: options.network?.seed ?? 1,
    };

    this.p1Start = this.p1App.world.snapshot();
    this.p1StartSandbox = this.p1App.sandbox.captureAll();
    this.p2Start = this.p2App.world.snapshot();
    this.p2StartSandbox = this.p2App.sandbox.captureAll();

    this.p1Hashes.set(0, this.p1App.world.stateHash());
    this.p2Hashes.set(0, this.p2App.world.stateHash());

    this.p1App.onAfterStep(() => {
      const completedStep = this.p1App.stepIndex - 1;
      const hash = this.p1App.world.stateHash();
      recordBoundedHash(this.p1Hashes, this.p1App.stepIndex, hash);
      if (this.hostSession !== null && completedStep >= 0) {
        const masks = readSeatMasks(this.p1App);
        const netInput = this.p1App.get(Net).input as BlockInput;
        this.masterSteps[completedStep] = {
          step: completedStep,
          seat0: netInput.read(this.p1App, 0).slice(),
          seat1: netInput.read(this.p1App, 1).slice(),
          seatsNow: masks.now,
          seatsPrev: masks.prev,
        };
      }
    });

    this.p2App.onAfterStep(() => {
      recordBoundedHash(this.p2Hashes, this.p2App.stepIndex, this.p2App.world.stateHash());
    });

    this.openSessions();
  }

  setNetworkConditions(next: Partial<NetworkSliderConditions>): void {
    this.conditions = {
      ...this.conditions,
      ...(next.rttMs !== undefined ? { rttMs: Math.max(0, next.rttMs) } : {}),
      ...(next.jitterMs !== undefined ? { jitterMs: Math.max(0, next.jitterMs) } : {}),
      ...(next.packetLoss !== undefined
        ? { packetLoss: Math.min(1, Math.max(0, next.packetLoss)) }
        : {}),
      ...(next.seed !== undefined ? { seed: next.seed } : {}),
    };
    this.network.conditions = {
      ...this.network.conditions,
      latency: this.conditions.rttMs / 2,
      jitter: this.conditions.jitterMs,
      loss: this.conditions.packetLoss,
    };
  }

  advanceFrames(frameCount: number): void {
    if (this.disposed || this.paused) return;
    if (!this.hostSession || !this.clientSession) {
      this.openSessions();
    }
    const share = STEP_MS / 2;
    for (let i = 0; i < frameCount; i++) {
      this.network.advance(share);
      this.p1App.frame(STEP_MS / 1000);
      this.network.advance(share);
      this.p2App.frame(STEP_MS / 1000);
    }
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.p1App.setExecutionPhase("paused_idle");
    this.p2App.setExecutionPhase("paused_idle");
  }

  seek(targetStep: number): void {
    this.pause();
    this.closeSessions();
    const clamped = Math.max(0, Math.min(this.masterSteps.length, Math.round(targetStep)));
    this.replayBothTo(clamped);
  }

  writeParameter(write: TwoPlayerParameterWrite): void {
    this.pause();
    this.closeSessions();
    const targetStep = this.p1App.stepIndex;
    const patch: DualParameterPatch = {
      scope: write.scope,
      component: write.component,
      field: write.field,
      value: write.value,
      selectEntities: write.selectEntities,
    };
    if (write.scope.kind === "retroactive-initial") {
      this.initialPatches.push(patch);
    } else {
      const list = this.stepPatches.get(write.scope.step) ?? [];
      list.push(patch);
      this.stepPatches.set(write.scope.step, list);
    }
    this.replayBothTo(targetStep);
  }

  resume(): void {
    if (!this.paused) return;
    const at = this.p1App.stepIndex;
    if (at < this.masterSteps.length) {
      this.masterSteps.length = at;
      for (const s of this.stepPatches.keys()) {
        if (s > at) this.stepPatches.delete(s);
      }
      for (const s of this.p1Hashes.keys()) {
        if (s > at) this.p1Hashes.delete(s);
      }
      for (const s of this.p2Hashes.keys()) {
        if (s > at) this.p2Hashes.delete(s);
      }
    }
    this.paused = false;
    this.p1App.setExecutionPhase("playing");
    this.p2App.setExecutionPhase("playing");
    if (!this.hostSession || !this.clientSession) {
      this.openSessions();
    }
  }

  snapshot(): TwoPlayerSandboxSnapshot {
    const confirmedStep =
      this.hostSession && this.clientSession
        ? Math.min(this.hostSession.finalStep, this.clientSession.finalStep)
        : Math.min(this.p1App.stepIndex, this.p2App.stepIndex);
    const liveRollbacks =
      (this.hostSession?.stats.rollbacks ?? 0) + (this.clientSession?.stats.rollbacks ?? 0);
    const liveResim =
      (this.hostSession?.stats.resimulated ?? 0) + (this.clientSession?.stats.resimulated ?? 0);
    return {
      paused: this.paused,
      conditions: {
        rttMs: this.conditions.rttMs,
        jitterMs: this.conditions.jitterMs,
        packetLoss: this.conditions.packetLoss,
      },
      p1Step: this.p1App.stepIndex,
      p2Step: this.p2App.stepIndex,
      masterEnd: this.masterSteps.length,
      confirmedStep,
      rollbacks: this.totalRollbacks + liveRollbacks,
      resimulated: this.totalResimulated + liveResim,
      p1ConfirmedHash: this.p1Hashes.get(confirmedStep) ?? this.p1App.world.stateHash(),
      p2ConfirmedHash: this.p2Hashes.get(confirmedStep) ?? this.p2App.world.stateHash(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closeSessions();
  }

  private openSessions(): void {
    this.closeSessions();
    this.network = new MemoryNetwork({
      latency: this.conditions.rttMs / 2,
      jitter: this.conditions.jitterMs,
      loss: this.conditions.packetLoss,
      seed: this.conditions.seed,
    });
    const scope = runEditorSync(Scope.make());
    this.sessionScope = scope;
    const clock = { now: () => this.network.now };
    this.hostSession = runEditorSync(
      hostGame(this.p1App, {
        transport: this.network.host(),
        clock,
        plays: true,
        minPlayers: 2,
        inputDelay: this.inputDelay,
      }).pipe(Scope.provide(scope)),
    );
    this.clientSession = runEditorSync(
      joinGame(this.p2App, {
        transport: this.network.join(),
        clock,
        inputDelay: this.inputDelay,
      }).pipe(Scope.provide(scope)),
    );
  }

  private closeSessions(): void {
    if (this.hostSession || this.clientSession) {
      this.totalRollbacks +=
        (this.hostSession?.stats.rollbacks ?? 0) + (this.clientSession?.stats.rollbacks ?? 0);
      this.totalResimulated +=
        (this.hostSession?.stats.resimulated ?? 0) + (this.clientSession?.stats.resimulated ?? 0);
    }
    this.hostSession = null;
    this.clientSession = null;
    if (this.sessionScope) {
      closeEditorScopeSync(this.sessionScope);
      this.sessionScope = null;
    }
    this.p1App.get(Net).seatsAlone = undefined;
    this.p2App.get(Net).seatsAlone = undefined;
  }

  private applyPatchesAt(app: App, patches: readonly DualParameterPatch[]): void {
    for (const patch of patches) {
      for (const eid of patch.selectEntities(app)) {
        if (!app.world.isAlive(eid) || !app.world.has(eid, patch.component)) continue;
        app.world.setField(
          eid,
          patch.component as never,
          patch.field as never,
          patch.value as never,
        );
      }
    }
  }

  private replayAppTo(
    app: App,
    start: Uint8Array,
    startSandbox: SandboxSnapshot,
    targetStep: number,
    hashes: Map<number, number>,
  ): void {
    app.withExecutionPhase("scrub_resim", () => {
      app.world.restore(start);
      app.sandbox.restoreAll(startSandbox);
      app.get(Net).seatsAlone = undefined;
      this.applyPatchesAt(app, this.initialPatches);
      hashes.set(0, app.world.stateHash());

      for (let s = 0; s < targetStep; s++) {
        const rec = this.masterSteps[s];
        if (!rec) break;
        const stepPatch = this.stepPatches.get(s);
        if (stepPatch) this.applyPatchesAt(app, stepPatch);
        restoreSeatMasks(app, rec.seatsNow, rec.seatsPrev);
        const netInput = app.get(Net).input;
        netInput.write(app, 0, rec.seat0);
        netInput.write(app, 1, rec.seat1);
        app.step();
      }
      const atStepPatch = this.stepPatches.get(targetStep);
      if (atStepPatch) this.applyPatchesAt(app, atStepPatch);
      hashes.set(app.stepIndex, app.world.stateHash());
    });
  }

  private replayBothTo(targetStep: number): void {
    this.replayAppTo(this.p1App, this.p1Start, this.p1StartSandbox, targetStep, this.p1Hashes);
    this.replayAppTo(this.p2App, this.p2Start, this.p2StartSandbox, targetStep, this.p2Hashes);
  }
}

/**
 * Explicit discriminated union for Remote Authoritative Room local read-only replay (`R-16`).
 * Zero implicit booleans or nullable flag combinations.
 */
export type RemoteRoomReplayState =
  | {
      readonly kind: "live-following";
      readonly roomId: string;
      readonly fenceEpoch: bigint;
      readonly remoteStep: number;
      readonly localStep: number;
    }
  | {
      readonly kind: "local-readonly-replay";
      readonly roomId: string;
      readonly fenceEpoch: bigint;
      readonly remoteStep: number;
      readonly localStep: number;
      readonly behindSteps: number;
      readonly behindSeconds: number;
      readonly pausedAtStep: number;
    };

export type RemoteRoomReplayEvent =
  | {
      readonly type: "PAUSE_OR_SCRUB";
      readonly targetStep: number;
      readonly stepDt: number;
    }
  | {
      readonly type: "REMOTE_FRONTIER_ADVANCED";
      readonly remoteStep: number;
      readonly fenceEpoch?: bigint;
      readonly stepDt: number;
    }
  | {
      readonly type: "CATCH_UP_LIVE";
      readonly remoteStep: number;
      readonly fenceEpoch: bigint;
    };

/** Single pure exhaustive state transition entry point for `RemoteRoomReplayState`. */
export function transitionRemoteRoomReplay(
  state: RemoteRoomReplayState,
  event: RemoteRoomReplayEvent,
): RemoteRoomReplayState {
  switch (event.type) {
    case "PAUSE_OR_SCRUB": {
      const localStep = Math.max(0, Math.min(state.remoteStep, Math.round(event.targetStep)));
      const behindSteps = Math.max(0, state.remoteStep - localStep);
      return {
        kind: "local-readonly-replay",
        roomId: state.roomId,
        fenceEpoch: state.fenceEpoch,
        remoteStep: state.remoteStep,
        localStep,
        behindSteps,
        behindSeconds: behindSteps * event.stepDt,
        pausedAtStep:
          state.kind === "local-readonly-replay" ? state.pausedAtStep : state.remoteStep,
      };
    }
    case "REMOTE_FRONTIER_ADVANCED": {
      const remoteStep = Math.max(state.remoteStep, event.remoteStep);
      const fenceEpoch = event.fenceEpoch ?? state.fenceEpoch;
      if (state.kind === "live-following") {
        return {
          kind: "live-following",
          roomId: state.roomId,
          fenceEpoch,
          remoteStep,
          localStep: remoteStep,
        };
      }
      const behindSteps = Math.max(0, remoteStep - state.localStep);
      return {
        ...state,
        fenceEpoch,
        remoteStep,
        behindSteps,
        behindSeconds: behindSteps * event.stepDt,
      };
    }
    case "CATCH_UP_LIVE":
      return {
        kind: "live-following",
        roomId: state.roomId,
        fenceEpoch: event.fenceEpoch,
        remoteStep: event.remoteStep,
        localStep: event.remoteStep,
      };
  }
}

export interface RemoteFrontierPacket {
  readonly step: number;
  readonly snapshot: Uint8Array;
  readonly fenceEpoch?: bigint;
}

export interface RemoteRoomObserverOptions {
  readonly roomId: string;
  readonly fenceEpoch: bigint;
  readonly localApp: App;
  readonly stepDt?: number;
  readonly maxHistorySnapshots?: number;
  readonly onClearLocalGhosts?: () => void;
}

/**
 * Local observer replay controller for a remote authoritative room (`R-16`).
 * Keeps receiving remote frontier packets while paused/scrubbed, intercepts all client simulation writes
 * in read-only mode, and aligns cleanly on `[Catch up to live]` (`catchUpLive`).
 */
export class RemoteRoomReplayController {
  private _state: RemoteRoomReplayState;
  private readonly localApp: App;
  private readonly stepDt: number;
  private readonly maxHistory: number;
  private readonly onClearLocalGhosts: (() => void) | undefined;
  private readonly history = new Map<number, Uint8Array>();
  private latestRemoteSnapshot: Uint8Array;

  constructor(options: RemoteRoomObserverOptions) {
    this.localApp = options.localApp;
    this.stepDt = options.stepDt ?? options.localApp.stepDt;
    this.maxHistory = Math.max(16, options.maxHistorySnapshots ?? MAX_REMOTE_SNAPSHOT_HISTORY);
    this.onClearLocalGhosts = options.onClearLocalGhosts;
    const step = options.localApp.stepIndex;
    this.latestRemoteSnapshot = options.localApp.world.snapshot();
    this.history.set(step, this.latestRemoteSnapshot);
    this._state = {
      kind: "live-following",
      roomId: options.roomId,
      fenceEpoch: options.fenceEpoch,
      remoteStep: step,
      localStep: step,
    };
  }

  get state(): RemoteRoomReplayState {
    return this._state;
  }

  readOnlyReason(): string | null {
    if (this._state.kind === "local-readonly-replay") {
      return `Remote authoritative room in local read-only replay (${this._state.behindSteps} steps behind); simulation writes are blocked`;
    }
    return null;
  }

  guardWrite(
    targetName: string,
  ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
    const reason = this.readOnlyReason();
    if (reason !== null) {
      return { allowed: false, reason: `${reason} [${targetName}]` };
    }
    return { allowed: true };
  }

  historyBufferCount(): number {
    return this.history.size;
  }

  receiveRemoteFrontier(packet: RemoteFrontierPacket): void {
    const packetEpoch = packet.fenceEpoch ?? this._state.fenceEpoch;
    if (packetEpoch < this._state.fenceEpoch) {
      return;
    }
    if (packetEpoch > this._state.fenceEpoch) {
      this.history.clear();
      const copy = packet.snapshot.slice();
      this.latestRemoteSnapshot = copy;
      if (this._state.kind === "live-following") {
        this._state = {
          kind: "live-following",
          roomId: this._state.roomId,
          fenceEpoch: packetEpoch,
          remoteStep: packet.step,
          localStep: packet.step,
        };
        this.localApp.world.restore(copy);
      } else {
        const behindSteps = Math.max(0, packet.step - this._state.localStep);
        this._state = {
          ...this._state,
          fenceEpoch: packetEpoch,
          remoteStep: packet.step,
          behindSteps,
          behindSeconds: behindSteps * this.stepDt,
        };
      }
      this.storeHistorySnapshot(packet.step, copy);
      return;
    }
    if (packet.step < this._state.remoteStep) {
      return;
    }

    const copy = packet.snapshot.slice();
    this.latestRemoteSnapshot = copy;
    this._state = transitionRemoteRoomReplay(this._state, {
      type: "REMOTE_FRONTIER_ADVANCED",
      remoteStep: packet.step,
      ...(packet.fenceEpoch !== undefined ? { fenceEpoch: packet.fenceEpoch } : {}),
      stepDt: this.stepDt,
    });

    if (this._state.kind === "live-following") {
      this.localApp.world.restore(copy);
    }
    this.storeHistorySnapshot(packet.step, copy);
  }

  pauseAndScrub(targetStep: number): void {
    const clamped = Math.max(0, Math.min(this._state.remoteStep, Math.round(targetStep)));
    const snap = this.findNearestSnapshot(clamped);
    this.localApp.setExecutionPhase("paused_idle");
    if (snap) {
      this.localApp.withExecutionPhase("scrub_resim", () => {
        this.localApp.world.restore(snap);
      });
    }
    this._state = transitionRemoteRoomReplay(this._state, {
      type: "PAUSE_OR_SCRUB",
      targetStep: this.localApp.stepIndex,
      stepDt: this.stepDt,
    });
  }

  catchUpLive(): { readonly alignedStep: number; readonly clearedLocalCopies: number } {
    const clearedLocalCopies = this.history.size;
    this.history.clear();
    this.onClearLocalGhosts?.();
    this.localApp.withExecutionPhase("scrub_resim", () => {
      this.localApp.world.restore(this.latestRemoteSnapshot);
    });
    this.localApp.setExecutionPhase("playing");
    this.localApp.advanceTimelineEpoch();
    const alignedStep = this._state.remoteStep;
    this.history.set(alignedStep, this.latestRemoteSnapshot);
    this._state = transitionRemoteRoomReplay(this._state, {
      type: "CATCH_UP_LIVE",
      remoteStep: alignedStep,
      fenceEpoch: this._state.fenceEpoch,
    });
    return { alignedStep, clearedLocalCopies };
  }

  private storeHistorySnapshot(step: number, snapshot: Uint8Array): void {
    this.history.set(step, snapshot);
    while (this.history.size > this.maxHistory) {
      const oldest = this.history.keys().next().value;
      if (oldest === undefined) break;
      this.history.delete(oldest);
    }
  }

  private findNearestSnapshot(step: number): Uint8Array | undefined {
    const exact = this.history.get(step);
    if (exact) return exact;
    let bestStep = -1;
    let bestSnap: Uint8Array | undefined;
    for (const [s, snap] of this.history) {
      if (s <= step && s > bestStep) {
        bestStep = s;
        bestSnap = snap;
      }
    }
    return bestSnap;
  }
}
