// NODE_ENV=production bun packages/features/debug/bench/spatial.bench.ts
import { Assets, assetsPlugin } from "@takten/assets";
import { AudioMixer, audioPlugin } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { buildApp, createApp } from "@takten/core";
import {
  defineComponent,
  defineEvent,
  f32,
  inspectSnapshot,
  SnapshotBuffer,
  SnapshotRing,
  xxHash32Words,
} from "@takten/ecs";
import { blockInput, Net, netPlugin, onFinalEvent } from "@takten/net";
import { Render, targetTexture } from "@takten/render";
import { Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Timeline } from "../../../net/src/timeline";
import { createMockDiagnosticWebGPU } from "../../../backends/render-pixi/src/diagnosticHarness";
import {
  makePixiRenderPlugin,
  withHeadlessDomAdapter,
} from "../../../backends/render-pixi/src/renderTestHarness";
import { loadWebGPU } from "../../../backends/render-pixi/src/programs";
import { SPATIAL_RECIPE as recipe } from "../src/benchmark";

import {
  compareBenchmarkReports,
  createBenchmarkReport,
  Debug,
  debugPlugin,
  summarizeWindow,
  type BenchmarkRun,
  type CorrectionTraceMeasurement,
} from "../src/index";

const {
  rounds: ROUNDS,
  steps: STEPS_PER_ROUND,
  headlessFrames: PRESENTATION_FRAMES,
  checkpoints: CHECKPOINT_CYCLES,
  units: UNITS,
  seed: SEED,
} = recipe;
const viewport = { width: 1280, height: 720 };
const steerAt = (step: number) => ((step * 2654435761) >>> 0) & 7;
const input = blockInput({
  name: "bench",
  seats: 1,
  byteLength: 1,
  sample: (_app, step, out) => {
    out[0] = steerAt(step);
  },
});
const hex = (n: number) => n.toString(16).padStart(8, "0");

const Unit = defineComponent("SpatialBenchUnit", {
  vx: f32(1),
  vy: f32(0.5),
});

const WallBounce = defineEvent("SpatialBenchWallBounce", () => ({ entity: 0, axis: 0 }));

const buildBenchApp = Effect.fnUntraced(function* (withDebug: boolean, network?: typeof input) {
  const host = createMockDiagnosticWebGPU({ viewport });
  const platform = host.basePlatform;
  const eventWords: number[] = [];
  const actionWords = new Uint32Array(STEPS_PER_ROUND);
  let collisions = 0;
  const builder = createApp({
    seed: SEED,
    maxEntities: 256,
    rollback: true,
    deterministic: true,
    stepRate: 60,
  })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(
      makePixiRenderPlugin({
        platform: host.platform,
        withFrame: true,
        open: async () => host.opened,
      }),
    )
    .component(Unit)
    .event(WallBounce)
    .system("update", "bench.step", (app) => {
      const q = app.world.query(Unit);
      return (world, dt) => {
        const step = app.stepIndex;
        const steer = network ? input.read(app, 0)[0]! : steerAt(step);
        if (step < actionWords.length) actionWords[step] = steer;
        for (let i = 0, n = q.count(); i < n; i++) {
          const e = q.seek(i);
          let vx = world.getField(e, Unit, "vx");
          let vy = world.getField(e, Unit, "vy");
          if (i === steer) vx += 0.01;
          let x = world.getField(e, Transform2D, "x") + vx * dt;
          let y = world.getField(e, Transform2D, "y") + vy * dt;
          if (x > 20 || x < -20) {
            vx = -vx;
            x = x > 20 ? 20 : -20;
            collisions++;
            world.events.emit(WallBounce, (ev) => {
              ev.entity = e;
              ev.axis = 0;
            });
          }
          if (y > 20 || y < -20) {
            vy = -vy;
            y = y > 20 ? 20 : -20;
            collisions++;
            world.events.emit(WallBounce, (ev) => {
              ev.entity = e;
              ev.axis = 1;
            });
          }
          world.setField(e, Unit, "vx", vx);
          world.setField(e, Unit, "vy", vy);
          world.setField(e, Transform2D, "x", x);
          world.setField(e, Transform2D, "y", y);
        }
        world.events.peek(WallBounce, (ev) => {
          eventWords.push(step, ev.entity, ev.axis);
        });
      };
    });
  if (withDebug) builder.use(debugPlugin({ platform }));
  const audio = silentAudio();
  if (network)
    builder.use(audioPlugin({ backend: audio, sounds: { "bounce.mp3": { limit: false } } })).use(
      netPlugin({
        mode: "rollback",
        version: recipe.name,
        seats: 1,
        input: network,
        maxPrediction: 10,
        checkpointEvery: 60,
      }),
    );
  const app = yield* buildApp(builder);
  let delivered = 0;
  app.onceEvent(
    WallBounce,
    (ev) => ev.entity * 2 + ev.axis,
    () => delivered++,
  );
  const assets = app.get(Assets);
  const texture = targetTexture(assets, "bench-quad");
  yield* assets.whenLoaded([texture]);
  for (let i = 0; i < UNITS; i++) {
    const e = app.world.spawn();
    const x = (i - UNITS / 2) * 0.5;
    const y = ((i % 8) - 4) * 0.5;
    addTransform(app.world, e, { x, y });
    app.world.add(e, Sprite, { texture });
    app.world.add(e, Unit, { vx: 3 + (i % 5), vy: 2 + (i % 3) });
  }
  app.world.flush();
  return {
    app,
    platform,
    host,
    audio,
    actionWords,
    eventWords,
    delivered: () => delivered,
    collisions: () => collisions,
  };
});

export const runRound = Effect.fnUntraced(function* (
  round: number,
  withDebug: boolean,
  isCold: boolean,
): Effect.fn.Return<BenchmarkRun, unknown, import("effect").Scope.Scope> {
  const { app, actionWords, eventWords, collisions } = yield* buildBenchApp(withDebug);
  const playback = yield* buildBenchApp(withDebug);
  const render = playback.app.get(Render);
  const stepSamples: number[] = [];
  const frameSamples: number[] = [];
  const checkpointSamples: number[] = [];
  const ring = new SnapshotRing(app.world, 60, { storage: "pages", maxBytes: 48 * 1024 ** 2 });
  let frameBoundaryHash = 0;
  for (let step = 1; step <= STEPS_PER_ROUND; step++) {
    const start = performance.now();
    app.step();
    stepSamples.push(performance.now() - start);
    ring.capture(app.world);
    if (step === PRESENTATION_FRAMES) frameBoundaryHash = app.world.stateHash();
  }

  // Replay the same prefix in a fresh App. Each displayed quad submits six indices to the headless batch adaptor.
  let visibleCount = Infinity;
  for (let frame = 1; frame <= PRESENTATION_FRAMES; frame++) {
    playback.platform.clock.advance(1000 / 60);
    const before = playback.host.submittedIndices;
    const start = performance.now();
    const info = playback.app.frame(playback.app.stepDt, {
      owner: "bench.loop",
      timestampMs: playback.platform.clock.now(),
      cycleId: frame,
    });
    frameSamples.push(performance.now() - start);
    if (info.steps !== 1) throw new Error("Expected one step in frame " + frame);
    visibleCount = Math.min(visibleCount, (playback.host.submittedIndices - before) / 6);
  }
  if (frameBoundaryHash !== playback.app.world.stateHash())
    throw new Error("Frame replay diverged from the fixed-step run");

  // Timed checkpoint comparison: 1,000 snapshot/restore cycles per round.
  const full = new SnapshotBuffer();
  const capture: number[] = [];
  const hash: number[] = [];
  const restore: number[] = [];
  const expected = app.world.stateHash();
  const snapReport = withDebug ? app.get(Debug).snapshotCost() : inspectSnapshot(app.world);
  for (let c = 0; c < CHECKPOINT_CYCLES; c++) {
    const t0 = performance.now();
    full.capture(app.world);
    const t1 = performance.now();
    const value = app.world.stateHash();
    const t2 = performance.now();
    ring.restoreLatest(app.world);
    const t3 = performance.now();
    if (value !== expected) throw new Error("Checkpoint cycle diverged");
    capture.push(t1 - t0);
    hash.push(t2 - t1);
    restore.push(t3 - t2);
    checkpointSamples.push(t3 - t0);
  }

  const actionDigest = hex(xxHash32Words(actionWords, SEED));
  const { size } = render;
  return {
    round,
    coldSamples: isCold ? STEPS_PER_ROUND : 0,
    warmedSamples: isCold ? 0 : STEPS_PER_ROUND,
    step: summarizeWindow(stepSamples),
    frame: summarizeWindow(frameSamples),
    checkpoint: summarizeWindow(checkpointSamples),
    history: ring.stats(),
    capture: summarizeWindow(capture),
    hash: summarizeWindow(hash),
    restore: summarizeWindow(restore),
    gpuUnavailable: "headless",
    workload: {
      scene: "spatial-32-units",
      seed: SEED,
      units: UNITS,
      steps: app.stepIndex,
      quality: render.quality,
      actionDigest,
      layoutHash: app.layoutHash,
      stateHash: app.world.stateHash().toString(16).padStart(8, "0"),
      eventCount: eventWords.length / 3,
      eventDigest: hex(xxHash32Words(Uint32Array.from(eventWords), SEED)),
      collisionCount: collisions(),
      visibleCount,
      resolution: { width: size.width, height: size.height, dpr: size.pixelRatio },
    },
    memory: {
      arenaBytes: snapReport.totalBytes,
      unavailable: ["gpuStorage:headless", "wasmBytes:unused"],
    },
    unavailable: [
      "gpuMs:headless",
      "pixels:headless-batch-submissions-only",
      "web-webgl2:not-run-in-headless-cli",
      "web-webgpu:not-run-in-headless-cli",
      "wechat-webgl2:not-run-in-headless-cli",
      "douyin-webgl2:not-run-in-headless-cli",
    ],
  };
});

const measureCorrections = Effect.fnUntraced(function* (withDebug: boolean, depth: 0 | 1 | 10) {
  // In the ten-step correction the last input is still missing during replay.
  // Predict that one from its predecessor so the last tick must be recaptured.
  // The preceding input at a 12-step boundary ends in 1 or 5, never 0 or 4.
  const forecast =
    depth !== 1
      ? {
          ...input,
          predict(before: Uint8Array, out: Uint8Array) {
            if (depth === 0 || (before[0]! & 3) === 1) out[0] = (before[0]! + 1) & 7;
          },
        }
      : input;
  const predicted = yield* buildBenchApp(withDebug, forecast);
  const reference = yield* buildBenchApp(false, input);
  const config = predicted.app.get(Net);
  const timeline = new Timeline(predicted.app, config);
  config.finalEvents.begin(() => timeline.settled);
  const mixer = predicted.app.get(AudioMixer);
  const bounce = predicted.app.get(Assets).asset("sound", "bounce.mp3");
  const confirmed: number[] = [];
  onFinalEvent(predicted.app, WallBounce, (ev, step) => {
    confirmed.push(step, ev.entity, ev.axis);
    mixer.play(bounce);
  });
  const final = new Timeline(reference.app, reference.app.get(Net));
  const stream = timeline.streams[0]!;
  const samples: number[] = [];
  const networkFrames: number[] = [];
  let corrected = 0;
  predicted.app.setStepper(() => {
    const start = performance.now();
    corrected = timeline.reconcile();
    samples.push(performance.now() - start);
    return { steps: 0, alpha: 0 };
  });
  const entry = (step: number) => Uint8Array.of(1, steerAt(step));
  for (let round = 0; round < 40; round++) {
    // End one step before each 12-step boundary to keep periodic checkpoint hashes outside the timer.
    const end = (round + 1) * 12 - 1;
    const from = end - Math.max(1, depth);
    while (timeline.step < from) {
      stream.push(entry(timeline.step));
      timeline.advance();
    }
    while (final.step < end) {
      final.streams[0]!.push(entry(final.step));
      final.advance();
    }
    const committedWords = predicted.eventWords.length;
    while (timeline.step < end) timeline.advance();
    if (depth > 0) predicted.eventWords.length = committedWords;
    const supplied = depth === 10 ? end - 1 : end;
    for (let step = from; step < supplied; step++) stream.push(entry(step));
    const start = performance.now();
    predicted.app.frame(0);
    networkFrames.push(performance.now() - start);
    if (supplied < end) {
      stream.push(entry(supplied));
      if (timeline.reconcile() !== 0 || timeline.history.count < 2)
        throw new Error("Missing replay capture or incorrect final prediction");
    }
    if (
      corrected !== depth ||
      predicted.app.world.stateHash() !== reference.app.world.stateHash() ||
      predicted.eventWords.length !== reference.eventWords.length ||
      predicted.eventWords.some((word, i) => word !== reference.eventWords[i])
    ) {
      throw new Error("Correction diverged at depth " + depth + " step " + end);
    }
  }
  config.finalEvents.deliver();
  const sounds = predicted.audio.played();
  if (
    confirmed.length !== reference.eventWords.length ||
    confirmed.some((word, i) => word !== reference.eventWords[i]) ||
    sounds.length !== confirmed.length / 3 ||
    sounds.some((sound) => sound !== "bounce.mp3")
  )
    throw new Error("Confirmed bounce sounds diverged at depth " + depth);
  timeline.saveCheckpoint();
  const checkpoint = timeline.finalCheckpoint(timeline.step)!;
  const spectator = yield* buildBenchApp(false, input);
  new Timeline(spectator.app, spectator.app.get(Net)).load(checkpoint.step, checkpoint.bytes);
  if (
    spectator.app.world.stateHash() !== reference.app.world.stateHash() ||
    predicted.delivered() !== reference.eventWords.length / 3
  )
    throw new Error("Spectator or one-shot event delivery diverged at depth " + depth);
  return {
    correctionSteps: depth,
    wholeNetworkFrame: summarizeWindow(networkFrames),
    window: summarizeWindow(samples),
    stateHash: hex(predicted.app.world.stateHash()),
    eventCount: predicted.eventWords.length / 3,
    confirmedSounds: sounds.length,
    eventDigest: hex(xxHash32Words(Uint32Array.from(predicted.eventWords), SEED)),
  } satisfies CorrectionTraceMeasurement;
});

if (import.meta.main) {
  const revision = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  const env = {
    host: "headless",
    os: process.platform,
    arch: process.arch,
    runtime: `bun-${Bun.version}`,
    build: process.env.NODE_ENV ?? "development",
    revision: revision || "unknown",
    lockfileHash: new Bun.CryptoHasher("sha256")
      .update(await Bun.file(new URL("../../../../bun.lock", import.meta.url)).bytes())
      .digest("hex"),
    canvasWidth: 1280,
    canvasHeight: 720,
    dpr: 1,
    viewWidth: 1280,
    viewHeight: 720,
  };

  await loadWebGPU();
  const run = <A, E>(work: Effect.Effect<A, E, import("effect").Scope.Scope>) =>
    withHeadlessDomAdapter(() => Effect.runPromise(Effect.scoped(work)));
  const coldBaseline = await run(runRound(0, false, true));
  const coldProfiled = await run(runRound(0, true, true));
  const baselineRuns: BenchmarkRun[] = [];
  const profiledRuns: BenchmarkRun[] = [];
  for (let round = 1; round <= ROUNDS; round++) {
    for (const enabled of round % 2 ? [false, true] : [true, false]) {
      const result = await run(runRound(round, enabled, false));
      (enabled ? profiledRuns : baselineRuns).push(result);
    }
  }

  async function report(enabled: boolean, cold: BenchmarkRun, warmedRuns: BenchmarkRun[]) {
    const corrections: CorrectionTraceMeasurement[] = [];
    for (const depth of [0, 1, 10] as const)
      corrections.push(await run(measureCorrections(enabled, depth)));
    return createBenchmarkReport({
      recipe: recipe.name,
      environment: env,
      coldRuns: [cold],
      warmedRuns,
      corrections,
    });
  }
  const baselineReport = await report(false, coldBaseline, baselineRuns);
  const profiledReport = await report(true, coldProfiled, profiledRuns);

  const comparison = compareBenchmarkReports(baselineReport, profiledReport, {
    maxAddedMedianFrameMs: 0.1,
  });

  // Verify 0/1/10-step correction parity between unprofiled and profiled runs.
  for (let i = 0; i < baselineReport.corrections!.length; i++) {
    const b = baselineReport.corrections![i]!;
    const p = profiledReport.corrections![i]!;
    if (
      b.stateHash !== p.stateHash ||
      b.eventCount !== p.eventCount ||
      b.eventDigest !== p.eventDigest
    ) {
      throw new Error(
        `[bench] correction parity mismatch at depth ${b.correctionSteps}: ${b.stateHash} vs ${p.stateHash}`,
      );
    }
  }

  console.log(
    JSON.stringify(
      {
        recipe: baselineReport.recipe,
        environment: env,
        baseline: {
          coldRuns: baselineReport.coldRuns,
          warmedRuns: baselineReport.warmedRuns,
          medianRun: baselineReport.medianRun,
          worstRun: baselineReport.worstRun,
        },
        profiled: {
          coldRuns: profiledReport.coldRuns,
          warmedRuns: profiledReport.warmedRuns,
          medianRun: profiledReport.medianRun,
          worstRun: profiledReport.worstRun,
        },
        comparison,
        corrections: {
          baseline: baselineReport.corrections,
          profiled: profiledReport.corrections,
        },
        unavailable: comparison.unavailable,
      },
      null,
      2,
    ),
  );

  if (!comparison.passed) {
    throw new Error(
      `[bench] overhead/comparability gate failed: addedMedianFrameMs=${comparison.addedMedianFrameMs.toFixed(4)} mismatches=${comparison.mismatches.join("; ")}`,
    );
  }
}
