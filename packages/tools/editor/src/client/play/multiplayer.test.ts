import { defineComponent, f32, i32, Write, type EntityId } from "@takten/ecs";
import { createApp, type App, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Collider2D, physics2dPlugin, RigidBody2D, Velocity2D, BodyType } from "@takten/physics2d";
import {
  createSandboxClipboard,
  createSandboxFileStore,
  createSandboxStorage,
} from "@takten/platform";
import {
  buildScene,
  ComponentRegistry,
  enterScene,
  parseDocument,
  provideScenes,
  resolveDocument,
  scenesPlugin,
} from "@takten/scene";
import { Transform2D, transformPlugin } from "@takten/transform";
import { Effect, Scope } from "effect";
import { describe, expect, test } from "bun:test";

import { backendOf } from "../../../../../backends/physics2d-rapier/src/backend";
import { newInstance } from "../../../../../backends/physics2d-rapier/src/testing/instances";
import { EditorService } from "../editor";
import { Store } from "../store";
import { RunEdits, type PlayEdit } from "./edits";
import { createLiveDevGuard } from "./liveDevGuard";
import {
  RemoteRoomReplayController,
  transitionRemoteRoomReplay,
  TwoPlayerRollbackSandbox,
  type RemoteRoomReplayState,
} from "./multiplayerSandbox";
import { blockInput, netPlugin, readSeats } from "./netSandboxDeps";
import { WriteBack } from "./offer";
import { PlaySession } from "./session";
import { Timeline } from "./timeline";

const Mover = defineComponent("Mover", {
  seat: i32(0),
  x: f32(0),
  speed: f32(2),
});

function create2PApp(seatControls: (step: number) => { readonly dx: number }, speedInit = 2) {
  const input = blockInput({
    name: "p2p",
    seats: 2,
    byteLength: 1,
    sample(_app, step, out) {
      out[0] = seatControls(step).dx + 1;
    },
    predict(prev, out) {
      out.set(prev);
    },
    isValid: ([v = 9]) => v <= 2,
  });

  const gamePlugin: Plugin = {
    name: "two-player-test",
    build(b) {
      b.component(Mover);
      b.system("update", "p2p.move", (app) => {
        const seats = readSeats(app);
        const blocks = [input.read(app, 0), input.read(app, 1)] as const;
        return () => {
          for (let seat = 0; seat < 2; seat++) {
            if (!seats.joined(seat)) continue;
            const eid = app.world.spawn();
            app.world.add(eid, Mover, { seat, x: seat * 100, speed: speedInit });
          }
          app.world.query(Write(Mover)).each((_eid, w) => {
            const dx = (blocks[w.seat]?.[0] ?? 1) - 1;
            w.x += dx * w.speed;
          });
        };
      });
    },
  };

  const app = buildTestApp(
    createApp({ seed: 17, stepRate: 60, deterministic: true, rollback: true })
      .use(netPlugin({ mode: "rollback", seats: 2, input, version: "r16", checkpointEvery: 1 }))
      .use(gamePlugin),
  );
  return { app, input };
}

function createSingleApp() {
  const Counter = defineComponent("Counter", { value: i32(0), stepBonus: i32(1) });
  const registry = new ComponentRegistry().register(Counter);
  const timeline = new Timeline({ inputs: [], contentHash: "rc", codeHash: "rk" });
  const builder = createApp({ seed: 11, stepRate: 60, deterministic: true, rollback: true })
    .component(Counter)
    .beforeStep("input.sample", () => () => {})
    .system("update", "count", ({ world }) => () => {
      world.query(Counter).each((e) => {
        const c = world.get(e, Counter);
        world.setField(e, Counter, "value", c.value + c.stepBonus);
      });
    });
  for (const p of timeline.plugins) builder.use(p);
  const app = buildTestApp(builder);
  const entity = app.world.spawn();
  app.world.add(entity, Counter, { value: 0, stepBonus: 1 });
  timeline.begin(app);
  return { app, entity, Counter, registry, timeline };
}

describe("R-16: 2P weak-network rollback sandbox & Remote authoritative room local read-only replay", () => {
  test("2P rollback sandbox: InMemoryTransport + controllable RTT/jitter/loss + dual-seat masterInputs + pause/scrub/retroactive edit keeps confirmed stateHash strictly identical", () => {
    const p1Built = create2PApp((step) => ({ dx: step % 5 === 0 ? 1 : -1 }));
    const p2Built = create2PApp((step) => ({ dx: step % 3 === 0 ? 1 : 0 }));

    const sandbox = new TwoPlayerRollbackSandbox({
      p1App: p1Built.app,
      p2App: p2Built.app,
      input: p1Built.input,
      network: { rttMs: 120, jitterMs: 20, packetLoss: 0.05, seed: 42 },
    });

    try {
      // Run under 120ms RTT + 20ms jitter + 5% packet loss for 120 frames (2s).
      sandbox.advanceFrames(120);
      const initialStats = sandbox.snapshot();
      expect(initialStats.conditions.rttMs).toBe(120);
      expect(initialStats.conditions.packetLoss).toBe(0.05);
      expect(initialStats.rollbacks).toBeGreaterThan(0);
      expect(initialStats.masterEnd).toBeGreaterThan(30);
      expect(initialStats.p1ConfirmedHash).toBe(initialStats.p2ConfirmedHash);

      // Update weak-network sliders dynamically and pause + scrub back into dual-seat masterInputs.
      sandbox.setNetworkConditions({ rttMs: 160, jitterMs: 30, packetLoss: 0.08 });
      expect(sandbox.snapshot().conditions.rttMs).toBe(160);

      sandbox.pause();
      const recordedEnd = sandbox.snapshot().masterEnd;
      const targetScrub = Math.max(10, Math.floor(recordedEnd / 2));
      sandbox.seek(targetScrub);
      expect(sandbox.snapshot().paused).toBe(true);
      expect(sandbox.snapshot().p1Step).toBe(targetScrub);
      expect(sandbox.snapshot().p2Step).toBe(targetScrub);
      expect(sandbox.snapshot().masterEnd).toBe(recordedEnd);

      // Apply retroactive-initial parameter edit (Mover.speed: 2 -> 7) across both seats and replay!
      const findMovers = (app: App): readonly EntityId[] => {
        const out: EntityId[] = [];
        app.world.query(Mover).each((eid) => out.push(eid));
        return out;
      };
      // Mover entities are spawned on step 0 when seats join; patching initial/step-1 Mover.speed replays cleanly.
      sandbox.writeParameter({
        scope: { kind: "step-override", step: targetScrub },
        component: Mover,
        field: "speed",
        value: 7,
        selectEntities: findMovers,
      });

      // Scrub forward along preserved dual-seat masterInputs -> both P1 and P2 match strictly!
      sandbox.seek(recordedEnd);
      const afterScrub = sandbox.snapshot();
      expect(afterScrub.masterEnd).toBe(recordedEnd);
      expect(afterScrub.p1Step).toBe(recordedEnd);
      expect(afterScrub.p2Step).toBe(recordedEnd);
      expect(afterScrub.p1ConfirmedHash).toBe(afterScrub.p2ConfirmedHash);

      // Resume live play under 120ms RTT + 5% loss from targetScrub -> rollbacks continue and confirmed frames agree!
      sandbox.setNetworkConditions({ rttMs: 120, jitterMs: 15, packetLoss: 0.05 });
      sandbox.seek(targetScrub);
      sandbox.resume();
      sandbox.advanceFrames(60);
      const resumedStats = sandbox.snapshot();
      expect(resumedStats.paused).toBe(false);
      expect(resumedStats.confirmedStep).toBeGreaterThan(targetScrub);
      expect(resumedStats.p1ConfirmedHash).toBe(resumedStats.p2ConfirmedHash);
    } finally {
      sandbox.dispose();
    }
  });

  test("Remote authoritative room local read-only replay: explicit discriminated union, remote untouched, writes blocked, and [Catch up to live] aligns cleanly", () => {
    // Pure discriminated-union state machine verification.
    let sm: RemoteRoomReplayState = {
      kind: "live-following",
      roomId: "room-42",
      fenceEpoch: 1n,
      remoteStep: 0,
      localStep: 0,
    };
    sm = transitionRemoteRoomReplay(sm, {
      type: "REMOTE_FRONTIER_ADVANCED",
      remoteStep: 30,
      stepDt: 1 / 60,
    });
    expect(sm).toEqual({
      kind: "live-following",
      roomId: "room-42",
      fenceEpoch: 1n,
      remoteStep: 30,
      localStep: 30,
    });
    sm = transitionRemoteRoomReplay(sm, {
      type: "PAUSE_OR_SCRUB",
      targetStep: 20,
      stepDt: 1 / 60,
    });
    expect(sm.kind).toBe("local-readonly-replay");
    if (sm.kind === "local-readonly-replay") {
      expect(sm.behindSteps).toBe(10);
      expect(sm.localStep).toBe(20);
    }

    // Full remote authoritative room + local observer replay integration.
    const remote = createSingleApp();
    const local = createSingleApp();
    const observer = new RemoteRoomReplayController({
      roomId: "room-42",
      fenceEpoch: 3n,
      localApp: local.app,
      stepDt: 1 / 60,
    });

    // Advance remote room 30 steps and stream frontier snapshots to observer.
    for (let i = 0; i < 30; i++) {
      remote.app.step();
      observer.receiveRemoteFrontier({
        step: remote.app.stepIndex,
        snapshot: remote.app.world.snapshot(),
        fenceEpoch: 3n,
      });
    }
    expect(observer.state.kind).toBe("live-following");
    expect(local.app.world.stateHash()).toBe(remote.app.world.stateHash());

    // Pause and scrub local observer back to step 15.
    observer.pauseAndScrub(15);
    expect(observer.state.kind).toBe("local-readonly-replay");
    expect(local.app.stepIndex).toBe(15);
    expect(remote.app.stepIndex).toBe(30); // Remote room MUST NOT rewind!

    // Advance remote room for 2 simulated seconds (120 steps) while local stays paused!
    for (let i = 0; i < 120; i++) {
      remote.app.step();
      observer.receiveRemoteFrontier({
        step: remote.app.stepIndex,
        snapshot: remote.app.world.snapshot(),
        fenceEpoch: 3n,
      });
    }
    expect(remote.app.stepIndex).toBe(150);
    expect(local.app.stepIndex).toBe(15);
    expect(observer.state.kind).toBe("local-readonly-replay");
    if (observer.state.kind === "local-readonly-replay") {
      expect(observer.state.remoteStep).toBe(150);
      expect(observer.state.behindSteps).toBe(135);
      expect(observer.state.behindSeconds).toBeCloseTo(135 / 60, 4);
    }

    // Client simulation writes MUST be intercepted and rejected in read-only replay!
    const blockedAttempt = observer.guardWrite("Counter.stepBonus");
    expect(blockedAttempt.allowed).toBe(false);

    const edits = new RunEdits({
      world: local.app.world,
      registry: local.registry,
      resolveAsset: () => 0,
      timeline: local.timeline,
      edits: new Store({ list: [] as readonly PlayEdit[] }),
      live: () => {
        throw new Error("live doc not needed when read-only blocks early");
      },
      isPaused: () => true,
      changed: () => {},
      readOnlyReason: () => observer.readOnlyReason(),
    });
    expect(edits.canSet("Counter", "stepBonus")).toBe(false);
    expect(() =>
      edits.set([{ entity: "e", component: "Counter", fields: { stepBonus: 99 } }]),
    ).toThrow(/read-?only/i);
    expect(remote.app.world.get(remote.entity, remote.Counter).stepBonus).toBe(1);
    expect(local.app.world.get(local.entity, local.Counter).stepBonus).toBe(1);

    // Clicking [Catch up to live] immediately aligns local world to remote frontier and clears stale replay buffers!
    const catchUp = observer.catchUpLive();
    expect(catchUp.alignedStep).toBe(150);
    expect(catchUp.clearedLocalCopies).toBeGreaterThan(0);
    expect(observer.state).toEqual({
      kind: "live-following",
      roomId: "room-42",
      fenceEpoch: 3n,
      remoteStep: 150,
      localStep: 150,
    });
    expect(local.app.stepIndex).toBe(150);
    expect(local.app.world.stateHash()).toBe(remote.app.world.stateHash());
    expect(observer.historyBufferCount()).toBe(1);
  });

  test("MF-3 & SF-5: drops stale fenceEpoch and out-of-order step packets, and enforces full-chain PlaySession/RunEdits/liveDevGuard/WriteBack read-only lock", () => {
    // 1. Stale epoch & out-of-order step packet defense in RemoteRoomReplayController.
    const remote = createSingleApp();
    const local = createSingleApp();
    const observer = new RemoteRoomReplayController({
      roomId: "room-race",
      fenceEpoch: 5n,
      localApp: local.app,
      stepDt: 1 / 60,
    });

    const staleSnaps: Uint8Array[] = [];
    for (let i = 0; i < 10; i++) {
      remote.app.step();
      const snap = remote.app.world.snapshot();
      staleSnaps.push(snap);
      observer.receiveRemoteFrontier({
        step: remote.app.stepIndex,
        snapshot: snap,
        fenceEpoch: 5n,
      });
    }
    const frontierHashAt10 = remote.app.world.stateHash();

    // Out-of-order older step in same epoch (step 3 < remoteStep 10) MUST be ignored!
    observer.receiveRemoteFrontier({
      step: 3,
      snapshot: staleSnaps[2]!,
      fenceEpoch: 5n,
    });
    expect(local.app.stepIndex).toBe(10);
    expect(local.app.world.stateHash()).toBe(frontierHashAt10);

    // Stale older fenceEpoch (epoch 4n < 5n) MUST be dropped completely!
    observer.receiveRemoteFrontier({
      step: 99,
      snapshot: staleSnaps[0]!,
      fenceEpoch: 4n,
    });
    expect(observer.state.fenceEpoch).toBe(5n);
    expect(observer.state.remoteStep).toBe(10);
    expect(local.app.stepIndex).toBe(10);
    expect(local.app.world.stateHash()).toBe(frontierHashAt10);

    // Higher fenceEpoch (epoch 6n > 5n) clears old-epoch history and adopts new frontier.
    remote.app.step();
    observer.receiveRemoteFrontier({
      step: remote.app.stepIndex,
      snapshot: remote.app.world.snapshot(),
      fenceEpoch: 6n,
    });
    expect(observer.state.fenceEpoch).toBe(6n);
    expect(observer.state.remoteStep).toBe(11);
    expect(observer.historyBufferCount()).toBe(1);

    // 2. Full-chain PlaySession read-only enforcement (transport/liveDevGuard, stepOnce, requestSeek, pushOutOverlaps, RunEdits undo/redo/drag, WriteBack).
    const sessionRegistry = new ComponentRegistry()
      .register(Transform2D)
      .register(Collider2D)
      .register(RigidBody2D)
      .register(Velocity2D);
    const startJson = JSON.stringify({
      entities: {
        floor: { Transform2D: { x: 0, y: 20 }, Collider2D: { halfWidth: 100, halfHeight: 10 } },
        hero: {
          Transform2D: { x: 0, y: 6 },
          RigidBody2D: { type: BodyType.Dynamic },
          Velocity2D: {},
          Collider2D: { halfWidth: 10, halfHeight: 10 },
        },
      },
    });
    const startDoc = parseDocument(startJson, "scenes/main.scene", sessionRegistry);
    const resolvedStart = resolveDocument(
      new Map([["scenes/main.scene", startDoc]]),
      sessionRegistry,
      "scenes/main.scene",
    );
    const timeline = new Timeline({
      inputs: [],
      contentHash: "c",
      codeHash: "k",
      registry: sessionRegistry,
      resolveAsset: () => 0,
    });
    const builder = createApp({ seed: 1, stepRate: 60, deterministic: true, rollback: true })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: backendOf(newInstance()) }))
      .beforeStep("input.sample", () => () => {});
    for (const p of timeline.plugins) builder.use(p);
    const sessionApp = buildTestApp(builder);
    provideScenes(
      sessionApp,
      [
        buildScene("scenes/main.scene", {
          documents: new Map([["scenes/main.scene", startDoc]]),
          registry: sessionRegistry,
        }),
      ],
      { resolveAsset: () => 0 },
    );
    enterScene(sessionApp.world, "scenes/main.scene");
    sessionApp.world.flush();

    const remoteSessionApp = buildTestApp(
      createApp({ seed: 1, stepRate: 60, deterministic: true, rollback: true })
        .use(scenesPlugin)
        .use(transformPlugin)
        .use(physics2dPlugin({ backend: backendOf(newInstance()) }))
        .beforeStep("input.sample", () => () => {}),
    );
    provideScenes(
      remoteSessionApp,
      [
        buildScene("scenes/main.scene", {
          documents: new Map([["scenes/main.scene", startDoc]]),
          registry: sessionRegistry,
        }),
      ],
      { resolveAsset: () => 0 },
    );
    enterScene(remoteSessionApp.world, "scenes/main.scene");
    remoteSessionApp.world.flush();

    const sessionObserver = new RemoteRoomReplayController({
      roomId: "room-session",
      fenceEpoch: 2n,
      localApp: sessionApp,
      stepDt: 1 / 60,
    });

    const scope = Effect.runSync(Scope.make());
    const editsStore = new Store({ list: [] as readonly PlayEdit[] });
    const reportedErrors: unknown[] = [];
    const session = new PlaySession(
      {
        registry: sessionRegistry,
        resolveAsset: () => 0,
        sceneAtStart: () => resolvedStart,
        currentSceneFile: () => "scenes/main.scene",
        onLiveUpdated: () => {},
        onRewindLog: () => {},
        onReportError: (err) => reportedErrors.push(err),
        watchedEntities: () => ["hero"],
        closeScope: (s) => Effect.runSync(Scope.close(s, Effect.void as never)),
      },
      sessionApp,
      scope,
      timeline,
      editsStore,
      {
        storage: createSandboxStorage(),
        fileStore: createSandboxFileStore(),
        clipboard: createSandboxClipboard(),
        liveDevGuard: createLiveDevGuard({
          initialState: { mode: "sandbox", rpcBackend: "schema-mock" },
          currentStep: () => timeline.step,
          currentEpoch: () => sessionApp.timelineEpoch,
        }),
      },
    );

    try {
      const seat1 = create2PApp(() => ({ dx: 0 }));
      const seat2 = create2PApp(() => ({ dx: 0 }));
      const rollback = new TwoPlayerRollbackSandbox({
        p1App: seat1.app,
        p2App: seat2.app,
        input: seat1.input,
      });
      try {
        session.attachTwoPlayerSandbox(rollback);
        expect(session.state.state.playback.canTakeOver).toBeFalse();
        expect(session.writeBackRestriction()).toContain("multiplayer");
        expect(session.liveDevGuard.isWriteBlocked()).toBeTrue();
        session.switchToLiveDev();
        expect(session.state.state.runEnv.mode).toBe("sandbox");
        expect(() =>
          session.edits.set([{ entity: "hero", component: "Transform2D", fields: { x: 100 } }]),
        ).toThrow(/multiplayer/);
        expect(editsStore.state.list).toHaveLength(0);
      } finally {
        session.attachTwoPlayerSandbox(null);
        rollback.dispose();
      }

      // Perform one valid edit BEFORE attaching/pausing readonly replay so done/undone stacks exist to test undo/redo guards.
      const preDrag = session.edits.drag();
      preDrag.update([{ entity: "hero", component: "Transform2D", fields: { x: 5 } }]);
      preDrag.commit();
      expect(session.edits.canUndo).toBe(true);

      // Keep an active drag open across transition into local-readonly-replay to verify drag.update & drag.bail guards.
      const activeDrag = session.edits.drag();

      // Advance remote 12 steps while local timeline stayed behind -> proves seek clamps to remoteStep (12), NOT timeline.end!
      const localTimelineEnd = timeline.end;
      for (let i = 0; i < 12; i++) {
        remoteSessionApp.step();
        sessionObserver.receiveRemoteFrontier({
          step: remoteSessionApp.stepIndex,
          snapshot: remoteSessionApp.world.snapshot(),
          fenceEpoch: 2n,
        });
      }
      expect(remoteSessionApp.stepIndex).toBe(12);
      expect(sessionObserver.state.remoteStep).toBeGreaterThan(localTimelineEnd);

      session.attachRemoteRoomObserver(sessionObserver);
      session.requestSeek(6); // Must route through remoteRoomObserver.pauseAndScrub cleanly!
      expect(sessionObserver.state.kind).toBe("local-readonly-replay");
      expect(session.state.state.playback.canTakeOver).toBeFalse();
      session.takeOver();
      expect(sessionObserver.state.kind).toBe("local-readonly-replay");
      expect(sessionApp.stepIndex).toBe(6);

      // Seek past localTimelineEnd up to remoteStep (10 <= 12) must reach 10 cleanly.
      session.requestSeek(10);
      expect(sessionApp.stepIndex).toBe(10);

      // stepOnce() and pushOutOverlaps() are safely blocked without modifying world or throwing uncaught errors.
      const stepBeforeBlocked = sessionApp.stepIndex;
      expect(session.stepOnce()).toBeNull();
      expect(sessionApp.stepIndex).toBe(stepBeforeBlocked);
      expect(session.pushOutOverlaps()).toEqual([]);

      // RunEdits undo/redo/drag.update/drag.bail are locked down in local-readonly-replay.
      expect(session.edits.canUndo).toBe(false);
      expect(session.edits.canRedo).toBe(false);
      const xBeforeUndo = sessionApp.world.get(
        sessionApp.world.query(RigidBody2D).first()!,
        Transform2D,
      ).x;
      session.edits.undo();
      expect(
        sessionApp.world.get(sessionApp.world.query(RigidBody2D).first()!, Transform2D).x,
      ).toBe(xBeforeUndo);
      expect(() =>
        activeDrag.update([{ entity: "hero", component: "Transform2D", fields: { x: 99 } }]),
      ).toThrow(/read-?only/i);
      activeDrag.bail();
      expect(
        sessionApp.world.get(sessionApp.world.query(RigidBody2D).first()!, Transform2D).x,
      ).toBe(xBeforeUndo);

      // Transport/RPC outbound writes through liveDevGuard MUST be blocked in local-readonly-replay.
      expect(session.liveDevGuard.isWriteBlocked()).toBe(true);
      expect(
        session.liveDevGuard.guardOutboundPacket({ tag: "RoomInput", payload: { x: 1 } }),
      ).toBe(false);
      const rpcExit = Effect.runSync(
        Effect.exit(session.liveDevGuard.interceptRpcCall({ tag: "SaveProgress", payload: {} })),
      );
      expect(rpcExit._tag).toBe("Failure");

      // WriteBack respects read-only guard.
      let sentCommands = 0;
      const fakeEditor = {
        document: { kind: "ok", file: "scenes/main.scene", resolved: resolvedStart, live: true },
        running: { state: { before: resolvedStart } },
        ui: { state: { selection: ["hero"] } },
        registry: sessionRegistry,
        report: () => {},
        sendAll: async () => {
          sentCommands++;
          return true;
        },
      } as unknown as EditorService;
      const wb = new WriteBack(fakeEditor, editsStore, () => sessionObserver.readOnlyReason());
      wb.offerSelection();
      expect(wb.state.offer).toBeNull();
      expect(sentCommands).toBe(0);

      // Catching up restores live following and lifts the read-only transport lock!
      expect(session.catchUpRemoteRoom()).toBe(true);
      expect(sessionObserver.state.kind).toBe("live-following");
      expect(sessionApp.stepIndex).toBe(12);
      expect(session.liveDevGuard.isWriteBlocked()).toBe(false);
    } finally {
      session.dispose();
    }
  });
});
