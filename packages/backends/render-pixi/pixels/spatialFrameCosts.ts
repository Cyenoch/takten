import { Camera2D, Camera3D } from "@takten/camera";
import { xxHash32Words } from "@takten/ecs";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { FrameSubmissions } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import {
  SPATIAL_RECIPE as recipe,
  createBenchmarkReport,
  compareBenchmarkReports,
  summarizeWindow,
  type BenchmarkRun,
  type MobileRepetition,
  compareMobileRepetitions,
} from "../../../features/debug/src/benchmark";
import { measuredFrame } from "./gpuWork";
import { check } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";

declare const TEST_FRAME_HOST: {
  revision: string;
  os: string;
  arch: string;
  cpu: string;
  lockfileHash: string;
};
const next = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

function setupUnits(s: Scene) {
  const { world } = s;
  world.remove(s.camera, Camera2D);
  const camera = world.spawn();
  addTransform3D(world, camera, { z: 10 });
  world.add(camera, Camera3D, { projection: "orthographic", height: 6 });
  const units = Array.from({ length: recipe.units }, (_, i) => {
    const id = world.spawn();
    addTransform3D(world, id, { x: ((i % 8) - 3.5) * 1.25, y: (Math.floor(i / 8) - 1.5) * 1.25 });
    world.add(id, Primitive3D, { kind: "box" });
    world.add(id, Surface3D, { kind: "basic", color: 0x438fd4 });
    return id;
  });
  world.flush();
  return units;
}

async function measure(dpr: number) {
  const s = await makeApp(1280, 720, { graphics3D: true, seed: recipe.seed, dpr });
  const { world, render, app } = s;
  try {
    const units = setupUnits(s);
    const coldStart = performance.now();
    await Effect.runPromise(render.prepare());
    app.frame(0);
    const coldMs = performance.now() - coldStart;
    const actions = Uint32Array.from({ length: recipe.steps }, (_, i) => (i * 2654435761) >>> 0);
    const actionDigest = xxHash32Words(actions, recipe.seed).toString(16);
    const baseline: BenchmarkRun[] = [];
    const counters: BenchmarkRun[] = [];
    const samples = [];
    const { width, height, pixelRatio } = render.size;
    const environment = {
      host: "web-" + BACKEND,
      runtime: navigator.userAgent,
      build: "production",
      device: TEST_FRAME_HOST.cpu,
      ...TEST_FRAME_HOST,
      dpr: pixelRatio,
      canvasWidth: s.canvas.width,
      canvasHeight: s.canvas.height,
      viewWidth: width,
      viewHeight: height,
    };
    for (let round = 1; round <= recipe.rounds; round++) {
      for (const enabled of round % 2 ? [false, true] : [true, false]) {
        await fetch("/running", {
          method: "POST",
          body: "spatial frames " + dpr + "x round " + round + " counters " + enabled,
        });
        const stop = enabled ? render.collectStats() : undefined;
        const frames: number[] = [],
          intervals: number[] = [],
          steps: number[] = [];
        for (const id of units) world.setField(id, Transform3D, "z", 0);
        for (let i = 0; i < 30; i++) {
          await next();
          app.frame(0);
        }
        let previous = await next();
        let step = 0;
        try {
          for (let frame = 0; frame < recipe.displayedFrames; frame++) {
            const now = await next();
            intervals.push(now - previous);
            previous = now;
            while (step < Math.floor(((frame + 1) * recipe.steps) / recipe.displayedFrames)) {
              const action = actions[step++]!;
              const start = performance.now();
              world.setField(
                units[action % units.length]!,
                Transform3D,
                "z",
                (action >>> 24) / 512,
              );
              app.step();
              steps.push(performance.now() - start);
            }
            const start = performance.now();
            app.frame(0);
            frames.push(performance.now() - start);
          }
        } finally {
          stop?.();
        }
        const submissions = new FrameSubmissions(world);
        const handle = render.requestFrameDiagnostic(submissions);
        app.frame(0);
        const result = await measuredFrame(render, handle);
        const visibleCount = units.filter((id) => submissions.entities.has(id)).length;
        const pixels = await s.pixels();
        const digest = xxHash32Words(new Uint32Array(pixels.all().buffer), recipe.seed).toString(
          16,
        );
        samples.push({
          round,
          enabled,
          digest,
          gpuMs: result.gpuMs,
          reason: result.gpuUnavailable,
          stages: result.passes.map((p) => p.gpuTimings).filter(Boolean),
          draws: result.spatial?.views[0]?.draws,
          peakSamplers: result.spatial?.views[0]?.peakSamplers,
          caps: result.spatial?.caps,
        });
        const positions = Float32Array.from(units, (id) => world.getField(id, Transform3D, "z"));
        const stateHash = xxHash32Words(new Uint32Array(positions.buffer), recipe.seed).toString(
          16,
        );
        (enabled ? counters : baseline).push({
          round,
          coldSamples: 0,
          warmedSamples: steps.length,
          frame: summarizeWindow(frames),
          step: summarizeWindow(steps),
          interval: summarizeWindow(intervals),
          missedPeriodsShare: intervals.filter((ms) => ms > 2 * 16.67).length / intervals.length,
          workload: {
            scene: "orthographic-boxes",
            seed: recipe.seed,
            units: units.length,
            steps: step,
            quality: render.quality,
            actionDigest,
            layoutHash: app.layoutHash,
            stateHash,
            eventCount: 0,
            collisionCount: 0,
            visibleCount,
            resolution: { width, height, dpr: pixelRatio },
          },
          unavailable: ["thermalRange", "GPU timings sampled outside CPU window"],
        });
      }
    }
    const report = (warmedRuns: BenchmarkRun[]) =>
      createBenchmarkReport({
        environment,
        recipe: recipe.name,
        coldRuns: [],
        warmedRuns,
      });
    const off = report(baseline),
      on = report(counters);
    const comparison = compareBenchmarkReports(off, on, { maxAddedMedianFrameMs: 0.1 });
    check(
      BACKEND + " " + dpr + "x equivalent visible workload",
      comparison.comparable && new Set(samples.map((sample) => sample.digest)).size === 1,
      { comparison, samples },
    );
    check(BACKEND + " " + dpr + "x median counter overhead", comparison.passed, comparison);
    return { environment, coldMs, samples, off, on, comparison };
  } finally {
    s.dispose();
  }
}

export async function measureFrames() {
  return [await measure(1), await measure(2)];
}

/** A short host-side control for the mobile evaluator. The driver explicitly suspends once. */
export async function measureRepetitions() {
  const s = await makeApp(1280, 720, { graphics3D: true, seed: recipe.seed });
  const { world, render, app } = s;
  try {
    const units = setupUnits(s);
    const actions = Uint32Array.from({ length: 60 }, (_, i) => (i * 2654435761) >>> 0);
    const actionDigest = xxHash32Words(actions, recipe.seed).toString(16);
    const { width, height, pixelRatio: dpr } = render.size;
    render.setQuality("medium");
    await Effect.runPromise(render.prepare());
    for (let i = 0; i < 30; i++) {
      await next();
      app.frame(0);
    }
    const saved = world.snapshot();
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const repeat = async (interrupted = false): Promise<MobileRepetition> => {
      world.restore(saved);
      const intervals: MobileRepetition["intervals"][number][] = [];
      let previous = await next();
      for (const [index, action] of actions.entries()) {
        if (interrupted && index === 10) await wait(85);
        if (interrupted && index === 30) {
          const pause = performance.now();
          await wait(175);
          const resume = performance.now();
          previous = await next();
          app.frame(0);
          intervals.push({
            reason: "background",
            gapMs: resume - pause,
            reentryMs: performance.now() - resume,
          });
        }
        const now = await next();
        intervals.push(now - previous);
        previous = now;
        world.setField(units[action % units.length]!, Transform3D, "z", (action >>> 24) / 512);
        app.step();
        app.frame(0);
      }
      const submitted = new FrameSubmissions(world);
      const handle = render.requestFrameDiagnostic(submitted);
      app.frame(0);
      await measuredFrame(render, handle);
      const quality = render.quality;
      if (quality === "high") throw new Error("Expected a mobile quality tier");
      return {
        phase: interrupted ? "incomplete" : "complete",
        intervals,
        workload: {
          scene: "orthographic-boxes",
          seed: recipe.seed,
          units: units.length,
          steps: actions.length,
          quality,
          actionDigest,
          layoutHash: app.layoutHash,
          stateHash: world.stateHash().toString(16),
          visibleCount: units.filter((id) => submitted.entities.has(id)).length,
          collisionCount: 0,
          eventCount: 0,
          resolution: { width, height, dpr },
        },
      };
    };
    const early = await repeat();
    const partial = await repeat(true);
    const late = await repeat();
    const repetitions = [early, partial, late];
    const playback = compareMobileRepetitions(repetitions);
    const active = repetitions.flatMap((part) =>
      part.intervals.filter((value) => typeof value === "number"),
    );
    const ordered = active.toSorted((a, b) => a - b);
    const matches = playback.comparison;
    check(
      "foreground intervals include the stall and exclude the explicit driver suspension",
      matches.status === "compared" &&
        matches.first === 1 &&
        matches.last === 3 &&
        matches.temperature === "unavailable" &&
        playback.active.samples === 180 &&
        playback.active.missedPeriodsShare ===
          active.filter((value) => value > 33.34).length / active.length &&
        playback.active.max === ordered.at(-1) &&
        playback.active.max >= 75 &&
        playback.active.p95 === ordered[Math.ceil(0.95 * active.length) - 1] &&
        playback.interruptions.length === 1 &&
        playback.windows.every((window, i) => {
          const values = repetitions[i]!.intervals.filter(
            (value) => typeof value === "number",
          ).sort((a, b) => a - b);
          return (
            window.samples === values.length &&
            window.p95Ms === values[Math.ceil(0.95 * values.length) - 1] &&
            window.missedPeriodsShare === values.filter((v) => v > 33.34).length / values.length
          );
        }),
      playback,
    );
    render.setQuality("low");
    const low = await repeat();
    const changed = compareMobileRepetitions([early, low]).comparison;
    check(
      "a changed tier excludes a sustained comparison",
      changed.status === "inconclusive" &&
        changed.reasons.some((reason) => reason.includes("quality")),
      changed,
    );
    return {
      host: "desktop-" + BACKEND,
      ...TEST_FRAME_HOST,
      playback,
      changed,
    };
  } finally {
    s.dispose();
  }
}
