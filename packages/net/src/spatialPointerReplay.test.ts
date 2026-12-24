import { expect, test } from "bun:test";
import { Camera3D, camera3D, cameraPlugin, CameraShake, LocalCamera } from "@takten/camera";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineComponent, f64, i32 } from "@takten/ecs";
import {
  button,
  defineActions,
  inputPlugin,
  inputResource,
  LiveInput,
  playerInput,
  readInput,
} from "@takten/input";
import { detCos, detSin } from "@takten/math";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render, RenderTarget2D, type View } from "@takten/render";
import {
  createRecorder,
  recordingFromBytes,
  recordingToBytes,
  ReplayError,
  ReplayPlayer,
  replayPlugin,
} from "@takten/replay";
import { addTransform3D, Transform3D, transform3D, transformPlugin } from "@takten/transform";

import { actionsInput, hostGame, joinGame, MemoryNetwork, Net, netPlugin } from "./index";
import { runScopedSync } from "./testing";

const SeatAim = defineComponent("SeatAim", {
  seat: i32(0),
  kind: i32(0), // 0=absent, 1=noView, 2=outside, 3=miss, 4=point
  x: f64(0),
  y: f64(0),
  z: f64(0),
  hits: i32(0),
  misses: i32(0),
});

const splitActions = defineActions(
  {
    fire: button({ keys: ["Space"] }),
  },
  {
    players: 2,
    worldPointer3D: {
      mode: "plane",
      plane: { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
    },
  },
);

const rayActions = defineActions(
  {
    fire: button({ keys: ["Space"] }),
  },
  {
    players: 2,
    worldPointer3D: true,
  },
);

const tiltedPlaneActions = defineActions(
  {
    fire: button({ keys: ["Space"] }),
  },
  {
    players: 2,
    worldPointer3D: {
      mode: "plane",
      plane: { point: { x: 0, y: 2, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
    },
  },
);

const planarV4Actions = defineActions(
  {
    fire: button({ keys: ["Space"] }),
  },
  {
    players: 2,
    worldPointer: true,
  },
);

const KIND_CODE = {
  absent: 0,
  noView: 1,
  outside: 2,
  miss: 3,
  ray: 4,
  point: 4,
} as const;

type TestActions =
  typeof splitActions | typeof rayActions | typeof tiltedPlaneActions | typeof planarV4Actions;

function simPlugin(actions: TestActions) {
  return {
    name: "spatial-split-sim",
    build(b: ReturnType<typeof createApp>) {
      b.component(SeatAim);
      b.system("update", "spatial.record", (app: App) => {
        const inputs = Array.from({ length: actions.players }, (_, seat) =>
          readInput(app, actions, seat),
        );
        const seats = app.world.query(SeatAim);
        const pt = { x: 0, y: 0, z: 0 };
        return () => {
          seats.each((_, aim) => {
            const reader = inputs[aim.seat]!;
            if (actions.layout.worldPointer3D < 0) return;
            const sample = reader.pointer.worldPointer3D();
            aim.kind = KIND_CODE[sample.kind];
            if (reader.pointer.point3D(pt)) {
              aim.x = pt.x;
              aim.y = pt.y;
              aim.z = pt.z;
              if (reader.pressed("fire")) aim.hits++;
            } else if (sample.kind === "miss") {
              aim.misses++;
            }
          });
        };
      });
    },
  };
}

function spawnSeats(app: App) {
  for (let seat = 0; seat < 2; seat++) {
    const id = app.world.spawn();
    app.world.add(id, SeatAim, { seat });
  }
}

function buildHeadlessSimApp(actions: TestActions, seed = 42) {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true, seed, maxEntities: 64 })
      .use(replayPlugin)
      .use(inputPlugin(actions, platform.input))
      .use(simPlugin(actions)),
  );
  spawnSeats(app);
  return { app, platform };
}

test("Replay a split-screen shot: 900-step 2-seat recording with impulses, missed plane hits, and portrait texture replays identically headlessly and under rollback corrections + pause", async () => {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const recorder = createRecorder({
    inputs: [inputResource(splitActions)],
    contentHash: "c",
    codeHash: "k",
  });
  const liveApp = buildTestApp(
    createApp({
      deterministic: true,
      rollback: true,
      seed: 77,
      maxEntities: 64,
      presentationEntities: 64,
    })
      .use(transformPlugin)
      .use(transform3D({ storage: "presentation" }))
      .use(headlessRender({ platform }))
      .use(cameraPlugin)
      .use(camera3D({ storage: "presentation" }))
      .use(replayPlugin)
      .use(inputPlugin(splitActions, platform.input))
      .use(simPlugin(splitActions))
      .use(recorder.plugin),
  );
  spawnSeats(liveApp);
  liveApp.get(LiveInput).assignDevices(0, ["mouse", "keyboard"]);
  liveApp.get(LiveInput).assignDevices(1, ["touch"]);

  const local = liveApp.get(LocalCamera);
  const shown = liveApp.presentation;
  const cam0 = shown.spawn();
  addTransform3D(shown, cam0, { x: -4, y: 6, z: 10 });
  shown.add(cam0, Camera3D, {
    projection: "perspective",
    fovY: Math.PI / 3,
    near: 0.1,
    far: 100,
    viewportX: 0,
    viewportY: 0,
    viewportWidth: 0.5,
    viewportHeight: 1,
    active: true,
  });
  shown.add(cam0, CameraShake, { maxPitch: 0.08, maxYaw: 0.08, maxDolly: 0.4 });
  local.presentation.visualShake = { offsetDegrees: 0.7, rollDegrees: 0.7 };
  local.presentation.setSeat(cam0, 0);

  const cam1 = shown.spawn();
  addTransform3D(shown, cam1, { x: 4, y: 6, z: 10 });
  shown.add(cam1, Camera3D, {
    projection: "perspective",
    fovY: Math.PI / 3,
    near: 0.1,
    far: 100,
    viewportX: 0.5,
    viewportY: 0,
    viewportWidth: 0.5,
    viewportHeight: 1,
    active: true,
  });
  shown.add(cam1, CameraShake, { maxPitch: 0.08, maxYaw: 0.08, maxDolly: 0.4 });
  local.presentation.setSeat(cam1, 1);

  // Held portrait texture camera on top of seat 0's area (must never steal pointer routing).
  const portrait = shown.spawn();
  addTransform3D(shown, portrait, { x: 0, y: 2, z: 6 });
  shown.add(portrait, Camera3D, {
    projection: "perspective",
    fovY: Math.PI / 4,
    near: 0.1,
    far: 50,
    active: true,
  });
  shown.add(portrait, RenderTarget2D, {
    texture: 99,
    width: 128,
    height: 128,
    everyFrames: 0,
  });

  // Tilt both split cameras downward slightly (-0.35 rad pitch) so bottom hits y=0 and top misses above horizon!
  const tilt = -0.35;
  const qx = detSin(tilt / 2);
  const qw = detCos(tilt / 2);
  shown.setField(cam0, Transform3D, "qx", qx);
  shown.setField(cam0, Transform3D, "qw", qw);
  shown.setField(cam1, Transform3D, "qx", qx);
  shown.setField(cam1, Transform3D, "qw", qw);

  // Prime first presented frame so displayedViews contains both split views.
  liveApp.frame(0);
  expect(liveApp.get(Render).displayedViews).toHaveLength(2);

  const readSeats = (app: App) => {
    const out: {
      seat: number;
      kind: number;
      x: number;
      y: number;
      z: number;
      hits: number;
      misses: number;
    }[] = [];
    app.world.query(SeatAim).each((id) => out.push(app.world.get(id, SeatAim)));
    return out;
  };
  const liveSeats: ReturnType<typeof readSeats>[] = [];
  const STEPS = 900;
  const liveHashes: number[] = [];
  const views: (readonly View[])[] = [];
  const stride = splitActions.layout.stride;
  const seat0Blocks: Uint8Array[] = [];
  const seat1Blocks: Uint8Array[] = [];
  let sawPoint0 = false;
  let sawMiss0 = false;
  let sawPoint1 = false;
  let sawMiss1 = false;

  const reader0 = readInput(liveApp, splitActions, 0);
  const reader1 = readInput(liveApp, splitActions, 1);

  function emitDevices(platform: ReturnType<typeof headlessForTests>, seat: number, step: number) {
    // Alternate between ground hits (lower viewport y=280..360) and horizon misses (upper viewport y=12..25).
    if (seat === 0) {
      const hit0 = step % 30 < 22;
      const x0 = 40 + ((step * 13) % 320);
      const y0 = hit0 ? 270 + ((step * 7) % 90) : 12 + (step % 10);
      platform.input.emit({
        type: "pointermove",
        pointerType: "mouse",
        id: 1,
        x: x0,
        y: y0,
        buttons: step % 5 === 0 ? 1 : 0,
      });
      if (step % 10 === 0) platform.input.emit({ type: "keydown", code: "Space" });
      if (step % 10 === 5) platform.input.emit({ type: "keyup", code: "Space" });
    } else {
      const hit1 = step % 25 < 18;
      const x1 = 440 + ((step * 17) % 320);
      const y1 = hit1 ? 270 + ((step * 11) % 90) : 12 + (step % 10);
      platform.input.emit({
        type: step === 0 ? "pointerdown" : "pointermove",
        pointerType: "touch",
        id: 2,
        x: x1,
        y: y1,
        buttons: 1,
      });
    }
  }
  for (let step = 0; step < STEPS; step++) {
    // Inject periodic 3D camera impulses on both seats.
    if (step % 90 === 10) {
      local.impulse3D({
        target: { world: "presentation", entity: cam0, seat: 0 },
        trauma: 0.45,
        kick: { x: 0.12, y: 0.05, z: 0.15 },
        roll: 0.03,
        clock: "scaled",
      });
    }
    if (step % 120 === 40) {
      local.impulse3D({
        target: { world: "presentation", entity: cam1, seat: 1 },
        trauma: 0.35,
        kick: { x: -0.1, y: 0.04, z: 0.08 },
        roll: -0.02,
        clock: "real",
      });
    }

    views.push(liveApp.get(Render).displayedViews.slice());
    emitDevices(platform, 0, step);
    emitDevices(platform, 1, step);
    liveApp.frame(liveApp.stepDt);
    liveHashes.push(liveApp.world.stateHash());
    liveSeats.push(readSeats(liveApp));

    const k0 = reader0.pointer.worldPointer3D().kind;
    const k1 = reader1.pointer.worldPointer3D().kind;
    if (k0 === "point") sawPoint0 = true;
    if (k0 === "miss") sawMiss0 = true;
    if (k1 === "point") sawPoint1 = true;
    if (k1 === "miss") sawMiss1 = true;

    const raw = liveApp.world.readRawResource(inputResource(splitActions));
    seat0Blocks.push(raw.slice(0, stride));
    seat1Blocks.push(raw.slice(stride, stride * 2));
  }

  expect(sawPoint0).toBe(true);
  expect(sawMiss0).toBe(true);
  expect(sawPoint1).toBe(true);
  expect(sawMiss1).toBe(true);

  const recording = recordingFromBytes(recordingToBytes(recorder.recording()));
  expect(recording.steps).toHaveLength(STEPS);

  // Reassemble extracted per-seat blocks into a fresh recording with zero camera/render plugins!
  const reassembledSteps = recording.steps.map((s, i) => {
    const combined = new Uint8Array(stride * 2);
    combined.set(seat0Blocks[i]!, 0);
    combined.set(seat1Blocks[i]!, stride);
    expect(combined).toEqual(new Uint8Array(s.input));
    return { input: combined, hash: s.hash };
  });

  // 1. Headless replay without camera or device input matches every single step hash!
  const headless = buildHeadlessSimApp(splitActions, 77);
  const replayApp = buildTestApp(
    createApp({
      deterministic: true,
      rollback: true,
      seed: 77,
      maxEntities: 64,
      presentationEntities: 64,
    })
      .use(transformPlugin)
      .use(transform3D({ storage: "presentation" }))
      .use(
        headlessRender({ platform: headlessForTests({ viewport: { width: 800, height: 400 } }) }),
      )
      .use(cameraPlugin)
      .use(camera3D({ storage: "presentation" }))
      .use(replayPlugin)
      .use(inputPlugin(splitActions, headlessForTests().input))
      .use(simPlugin(splitActions)),
  );
  spawnSeats(replayApp);
  const player = new ReplayPlayer(
    replayApp,
    { ...recording, steps: reassembledSteps },
    {
      inputs: [inputResource(splitActions)],
      contentHash: "c",
      codeHash: "k",
    },
  );
  for (let i = 0; i < STEPS; i++) {
    expect(player.step()).toBe(true);
    expect(player.divergence).toBeNull();
    expect(replayApp.world.stateHash()).toBe(liveHashes[i]!);
  }
  player.dispose();

  // Also verify pure headless simulation (no camera, no render at all) produces identical SeatAim state on every step!
  headless.app.setStepHookEnabled("input.sample", false);

  for (let i = 0; i < STEPS; i++) {
    playerInput(headless.app, splitActions, 0).set(seat0Blocks[i]!);
    playerInput(headless.app, splitActions, 1).set(seat1Blocks[i]!);
    headless.app.step();
    expect(readSeats(headless.app)).toEqual(liveSeats[i]!);
  }
  // 2. Rollback netcode replay through pause and 0, 1, and 10-step corrections!
  const testCorrections = (latency: number, pauseAtStep?: number) => {
    const net = new MemoryNetwork({ latency });
    const clock = { now: () => net.now };
    const seatFeed = [seat0Blocks, seat1Blocks] as const;

    function makeMachine(seat: number) {
      const p = headlessForTests({ viewport: { width: 800, height: 400 } });
      // Use a separate display clock so that even catch-up frames present the original
      // view before each device event. The real network sampler always reads local player 0.
      const device = buildTestApp(
        createApp({ maxEntities: 16 })
          .use(headlessRender({ platform: p }))
          .use(inputPlugin(splitActions, p.input)),
      );
      device.get(LiveInput).assignDevices(0, seat === 0 ? ["mouse", "keyboard"] : ["touch"]);
      const input = actionsInput(splitActions);
      const deviceInput = {
        ...input,
        sample(_app: App, step: number, out: Uint8Array) {
          const view = views[step]?.find((v) => v.seat === seat);
          if (view) {
            device.get(Render).setViews([{ ...view, seat: 0 }]);
            device.frame(0);
            emitDevices(p, seat, step);
          }
          input.sample(device, step, out);
          if (step < STEPS) expect(out).toEqual(seatFeed[seat]![step]!);
        },
      };
      const app = buildTestApp(
        createApp({ deterministic: true, rollback: true, seed: 77, maxEntities: 64 })
          .use(replayPlugin)
          .use(inputPlugin(splitActions, p.input))
          .use(simPlugin(splitActions))
          .use(
            netPlugin({
              mode: "rollback",
              seats: 2,
              input: deviceInput,
              version: "1",
            }),
          ),
      );
      spawnSeats(app);
      return app;
    }

    const hostApp = makeMachine(0);
    const clientApp = makeMachine(1);
    const host = runScopedSync(hostGame(hostApp, { transport: net.host(), clock, minPlayers: 2 }));
    const client = runScopedSync(joinGame(clientApp, { transport: net.join(), clock }));

    const hostHashes = new Map<number, number>();
    const clientHashes = new Map<number, number>();
    const confirmedSeats = new Map<number, ReturnType<typeof readSeats>>();
    hostApp.onAfterStep(() => {
      if (hostApp.stepIndex <= STEPS) {
        hostHashes.set(hostApp.stepIndex, hostApp.world.stateHash());
        confirmedSeats.set(hostApp.stepIndex, readSeats(hostApp));
      }
    });
    clientApp.onAfterStep(() => {
      if (clientApp.stepIndex <= STEPS) {
        clientHashes.set(clientApp.stepIndex, clientApp.world.stateHash());
      }
    });

    // Handshake: minPlayers: 2 keeps simulation at step 0 until client joins and enters playing!
    for (let i = 0; i < 120 && client.status !== "playing"; i++) {
      net.advance(1000 / 60);
      hostApp.frame(hostApp.stepDt);
      clientApp.frame(clientApp.stepDt);
    }
    expect(client.status).toBe("playing");

    let paused = false;

    for (let frame = 0; frame < 2000; frame++) {
      if (pauseAtStep !== undefined && hostApp.stepIndex >= pauseAtStep && !paused) {
        paused = true;
        const stopped = hostApp.stepIndex;
        hostApp.setExecutionPhase("paused_idle");
        clientApp.setExecutionPhase("paused_idle");
        for (let p = 0; p < 6; p++) {
          net.advance(1000 / 60);
          hostApp.frame(hostApp.stepDt);
          clientApp.frame(clientApp.stepDt);
          expect(hostApp.stepIndex).toBe(stopped);
        }
        hostApp.setExecutionPhase("playing");
        clientApp.setExecutionPhase("playing");
      }
      net.advance(1000 / 60);
      hostApp.frame(hostApp.stepDt);
      clientApp.frame(clientApp.stepDt);

      const hostConfirmed = hostApp.stepIndex - host.stats.predicted;
      const clientConfirmed = clientApp.stepIndex - client.stats.predicted;
      if (hostConfirmed >= STEPS && clientConfirmed >= STEPS) break;
    }

    expect(paused).toBe(pauseAtStep !== undefined);
    expect(hostApp.stepIndex - host.stats.predicted).toBeGreaterThanOrEqual(STEPS);
    expect(clientApp.stepIndex - client.stats.predicted).toBeGreaterThanOrEqual(STEPS);

    for (let step = 1; step <= STEPS; step++) {
      expect(confirmedSeats.get(step)).toEqual(liveSeats[step - 1]!);
      expect(hostHashes.get(step)).toBe(clientHashes.get(step));
    }
    if (latency >= 16) {
      expect(host.stats.rollbacks + client.stats.rollbacks).toBeGreaterThan(0);
    }
    return hostHashes;
  };

  // 0-step correction (0 ms), 1-step correction (16 ms), 10-step correction (160 ms + pause)
  const zero = testCorrections(0);
  const one = testCorrections(16);
  const ten = testCorrections(160, 120);
  for (let step = 1; step <= STEPS; step++) {
    expect(one.get(step)).toBe(zero.get(step));
    expect(ten.get(step)).toBe(zero.get(step));
  }
}, 30_000);

test("Restore an incompatible input history: ReplayPlayer and hostGame reject v4-vs-v5, mode, and plane mismatches before mutating state", async () => {
  // Record 10 steps with plane-mode v5 actions.
  const recorder = createRecorder({
    inputs: [inputResource(splitActions)],
    contentHash: "c",
    codeHash: "k",
  });
  const srcPlatform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const srcApp = buildTestApp(
    createApp({ deterministic: true, rollback: true, seed: 11, maxEntities: 64 })
      .use(replayPlugin)
      .use(inputPlugin(splitActions, srcPlatform.input))
      .use(simPlugin(splitActions))
      .use(recorder.plugin),
  );
  spawnSeats(srcApp);
  srcApp.stepN(10);
  const recording = recordingFromBytes(recordingToBytes(recorder.recording()));

  // Check ReplayPlayer against: (a) ray mode, (b) different canonical plane, (c) v4 planar-only.
  for (const incompatible of [rayActions, tiltedPlaneActions, planarV4Actions]) {
    const target = buildHeadlessSimApp(incompatible, 11);
    target.app.stepN(3);
    const beforeHash = target.app.world.stateHash();
    const beforeStep = target.app.stepIndex;
    let caught: unknown;
    try {
      new ReplayPlayer(target.app, recording, {
        inputs: [inputResource(incompatible)],
        contentHash: "c",
        codeHash: "k",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReplayError);
    expect((caught as ReplayError).code).toBe("LAYOUT_MISMATCH");
    expect((caught as ReplayError).message).toContain(inputResource(incompatible).name);
    expect((caught as ReplayError).message).toContain(inputResource(splitActions).name);
    expect((caught as ReplayError).message).toMatch(/matching recording/i);
    // Current World state was NOT mutated.
    expect(target.app.world.stateHash()).toBe(beforeHash);
    expect(target.app.stepIndex).toBe(beforeStep);
  }
});

test("bounded layout IDs admit long v4 and v5 action sets and explain mismatches on the wire", () => {
  const defs = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => ["long-action-name-" + i, button({ keys: ["Space"] })]),
  );
  const v4 = defineActions(defs, { players: 2 });
  const v5 = defineActions(defs, { players: 2, worldPointer3D: true });
  for (const [expected, received] of [
    [v4, v4],
    [v5, v5],
    [v4, v5],
    [splitActions, rayActions],
    [splitActions, tiltedPlaneActions],
    [splitActions, planarV4Actions],
  ] as const) {
    const net = new MemoryNetwork({ latency: 0 });
    const clock = { now: () => net.now };
    const machine = (actions: typeof v4 | TestActions) =>
      buildTestApp(
        createApp({ deterministic: true, rollback: true, seed: 11, maxEntities: 64 })
          .use(inputPlugin(actions, headlessForTests().input))
          .use(
            netPlugin({ mode: "rollback", seats: 2, input: actionsInput(actions), version: "1" }),
          ),
      );
    const hostApp = machine(expected);
    const clientApp = machine(received);
    runScopedSync(hostGame(hostApp, { transport: net.host(), clock }));
    const client = runScopedSync(joinGame(clientApp, { transport: net.join(), clock }));
    for (let i = 0; i < 20; i++) {
      net.advance(10);
      hostApp.frame(hostApp.stepDt);
      clientApp.frame(clientApp.stepDt);
    }
    if (expected === received) {
      expect(client.status).toBe("playing");
      expect(hostApp.get(Net).fingerprint.length).toBeLessThanOrEqual(255);
    } else {
      expect(client.status).toBe("lost");
      expect(client.reason).toContain("expected " + hostApp.get(Net).inputLayout);
      expect(client.reason).toContain("received " + clientApp.get(Net).inputLayout);
      expect(client.reason).toContain("matching input layout");
      expect(new TextEncoder().encode(client.reason).length).toBeLessThanOrEqual(120);
    }
  }
});

test("replay validates every seat and both worlds before restoring a rolling recording", () => {
  const options = { inputs: [inputResource(rayActions)], contentHash: "c", codeHash: "k" };
  const recorder = createRecorder({ ...options, keepSteps: 3 });
  const source = buildTestApp(
    createApp({ deterministic: true, rollback: true, seed: 42, maxEntities: 64 })
      .use(replayPlugin)
      .use(inputPlugin(rayActions, headlessForTests().input))
      .use(simPlugin(rayActions))
      .use(recorder.plugin),
  );
  spawnSeats(source);
  source.stepN(9);
  const recording = recordingFromBytes(recordingToBytes(recorder.recording()));
  expect(recording.firstStep).toBe(6);
  const primary = buildHeadlessSimApp(rayActions).app;
  const reference = buildHeadlessSimApp(splitActions).app;
  primary.stepN(3);
  const before = primary.world.stateHash();
  expect(() => new ReplayPlayer(primary, recording, { ...options, reference })).toThrow(/layout/i);
  expect(primary.stepIndex).toBe(3);
  expect(primary.world.stateHash()).toBe(before);
  const bytes = recording.steps.at(-1)!.input.slice();
  const at = rayActions.layout.stride + rayActions.layout.worldPointer3D;
  bytes[at] = 4;
  const view = new DataView(bytes.buffer);
  view.setFloat32(at + 4, NaN, true);
  view.setFloat32(at + 24, -1, true);
  view.setFloat32(at + 32, 100, true);
  const damaged = {
    ...recording,
    steps: [...recording.steps.slice(0, -1), { input: bytes, hash: 0 }],
  };
  expect(() => new ReplayPlayer(primary, damaged, options)).toThrow(/invalid.*input.*step 8/i);
  expect(primary.stepIndex).toBe(3);
  expect(primary.world.stateHash()).toBe(before);
});
