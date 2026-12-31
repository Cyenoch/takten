import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import { FRAME_ORDER } from "@takten/core";
import { Model3D, Surface3D, VisibilityRange3D } from "@takten/graphics3d";
import { Render, RenderTarget2D, targetTexture, type RenderFrameDiagnostic } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { summarizeWindow } from "../../../features/debug/src/benchmark";
import { gpuIdle } from "./gpuWork";
import { check } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";

declare const TEST_FRAME_HOST: { revision: string; os: string; cpu: string; lockfileHash: string };
const frames = 600,
  rounds = 5,
  cycles = 50;
const next = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
const residency = {
  maxLoads: 1,
  maxSourceBytes: 65536,
  maxDeviceBytes: 65536,
  maxStagingBytes: 65536,
  uploadBytesPerFrame: 4096,
  idleFrames: 0,
  maxDormantActors: 0,
};
const progress = (body: string) => fetch("/running", { method: "POST", body });

function draw(s: Scene) {
  const sample = s.render.requestFrameDiagnostic();
  s.frame();
  const report = sample.consume();
  if (!report?.spatial?.modelResidency) throw new Error("Missing spatial residency report");
  if (report.backend !== BACKEND || report.tier !== "low")
    throw new Error("Unexpected device profile " + report.backend + "/" + report.tier);
  const storage = report.spatial.modelResidency;
  if (
    storage.maxLoads !== residency.maxLoads ||
    storage.source.limit !== residency.maxSourceBytes ||
    storage.estimatedDevice.limit !== residency.maxDeviceBytes ||
    storage.staging.limit !== residency.maxStagingBytes ||
    storage.upload.limit !== residency.uploadBytesPerFrame
  )
    throw new Error("Incorrect profile " + JSON.stringify(storage));
  for (const domain of [storage.source, storage.estimatedDevice, storage.staging, storage.upload]) {
    if (domain.peak > domain.limit)
      throw new Error("Model budget exceeded " + JSON.stringify(storage));
  }
  if (
    storage.peakLoads > storage.maxLoads ||
    storage.refusals ||
    storage.failedLoads ||
    storage.upload.refused
  )
    throw new Error("Unexpected load failure " + JSON.stringify(storage));
  return report;
}

async function open(s: Scene) {
  const { assets, app } = s;
  const w = app.presentation;
  const base = assets.asset("model3d", "grove.lod");
  const exact = assets.declare("model3d", "grove.glb");
  const owners = [];
  for (let i = 0; i < 8; i++) {
    const id = w.spawn();
    owners.push(id);
    addTransform3D(w, id, { x: (i % 4) * 4 - 7.5, y: Math.floor(i / 4) * 4 - 3.5 });
    w.add(id, Model3D, { source: exact, scene: "Bank" });
    w.add(id, Surface3D, {
      slot: "material_4",
      kind: "basic",
      color: 0x6fd291,
      side: "double",
      alphaMode: "mask",
    });
    w.add(id, VisibilityRange3D, { base, deviation: 0.01, tolerance: 1, hysteresis: 0.1 });
  }
  const camera = (height: number) => {
    const id = w.spawn();
    owners.push(id);
    addTransform3D(w, id, { z: 4 });
    w.add(id, Camera3D, { projection: "orthographic", height });
    return id;
  };
  const eye = camera(12);
  const reverse = camera(8);
  w.set(reverse, Transform3D, { z: -4, qy: 1, qw: 0 });
  w.add(reverse, RenderTarget2D, {
    texture: targetTexture(assets, "reverse"),
    width: 640,
    height: 360,
    everyFrames: 1,
  });
  const held = camera(12);
  w.add(held, RenderTarget2D, {
    texture: targetTexture(assets, "overview"),
    width: 320,
    height: 180,
    everyFrames: 0,
  });
  w.flush();
  await Effect.runPromise(assets.whenLoaded([base]));
  return { eye, reverse, held, base, exact, owners };
}

type Visit = Awaited<ReturnType<typeof open>>;
function move(s: Scene, { eye, reverse }: Visit, frame: number) {
  const t = (frame % 300) / 150;
  const zoom = t <= 1 ? t : 2 - t;
  s.app.presentation.setField(eye, Camera3D, "height", 12 - 8 * zoom);
  s.app.presentation.setField(eye, Transform3D, "x", 2 * zoom);
  s.app.presentation.setField(
    reverse,
    Camera3D,
    "height",
    8 - 5 * Math.max(0, 1 - Math.abs(t - 1.5) * 2),
  );
}

async function trial(s: Scene, visit: Visit, kind: "cold" | "retained") {
  const intervals: number[] = [],
    cpu: number[] = [],
    draws: number[] = [],
    uploads: number[] = [];
  const transitions: {
    state: string;
    requested: string;
    frame: number;
    interval: number;
    cpu: number;
    report: RenderFrameDiagnostic;
  }[] = [];
  let last = "";
  let lastRequest = "";
  let peakBytes = 0;
  let end: RenderFrameDiagnostic | undefined;
  let now = await next();
  for (let i = 0; i < frames; i++) {
    move(s, visit, i);
    const start = performance.now();
    const report = draw(s);
    end = report;
    const elapsed = performance.now() - start;
    cpu.push(elapsed);
    draws.push(report.stats.draws);
    uploads.push(report.stats.uploadBytes);
    peakBytes = Math.max(peakBytes, report.resources!.estimatedPeakBytes ?? 0);
    const views = report.spatial!.views;
    const screen = views.find((view) => view.camera === visit.eye)!;
    const reverse = views.find((view) => view.camera === visit.reverse)!;
    const held = views.find((view) => view.camera === visit.held);
    if (
      !screen.refreshed ||
      !reverse.refreshed ||
      !held ||
      (i === 0 && kind === "cold" ? !held.refreshed || !held.draws : held.refreshed || held.draws)
    )
      throw new Error("Unexpected camera refresh at " + i);
    const levels = [screen.selection!.levels, reverse.selection!.levels];
    if (
      levels.some(
        (rows) =>
          !rows.length ||
          rows.some((row) => row.displayed !== visit.base && row.displayed !== visit.exact),
      )
    )
      throw new Error("Incomplete model coverage at " + i);
    const state = levels
      .map((rows) => (rows.some((row) => row.displayed === visit.exact) ? "exact" : "base"))
      .join("/");
    const requested = levels
      .map((rows) => (rows.some((row) => row.requested === visit.exact) ? "exact" : "base"))
      .join("/");
    const after = await next();
    intervals.push(after - now);
    now = after;
    if (
      state !== last ||
      requested !== lastRequest ||
      report.stats.programsCompiled ||
      report.spatial!.modelResidency!.upload.bytes
    ) {
      transitions.push({
        state,
        requested,
        frame: i,
        interval: intervals[i]!,
        cpu: elapsed,
        report,
      });
      lastRequest = requested;
      last = state;
    }
  }
  await gpuIdle(s);
  const events = transitions.map(({ state, requested, frame, interval, cpu, report }) => ({
    requested,
    state,
    frame,
    interval,
    cpu,
    draws: report.stats.draws,
    uploaded: report.stats.uploadBytes,
    compiled: report.stats.programsCompiled,
    admitted: report.spatial!.modelResidency!.upload.bytes,
    gpu: report.gpuMs ?? report.gpuUnavailable,
  }));
  if (
    !events.some((e) => e.state.startsWith("exact/")) ||
    !events.some((e) => e.state.endsWith("/exact")) ||
    !events.some((e) => e.state === "base/base")
  )
    throw new Error("Both authored levels must be visible " + JSON.stringify(events));
  return {
    kind,
    intervals: summarizeWindow(intervals),
    cpu: summarizeWindow(cpu),
    draws: summarizeWindow(draws),
    submissions: draws.reduce((a, b) => a + b, 0),
    uploads: summarizeWindow(uploads),
    peakBytes,
    events,
    residency: end!.spatial!.modelResidency,
  };
}

async function close(s: Scene, visit: Visit) {
  for (const id of visit.owners) s.app.presentation.destroyImmediate(id);
  s.assets.release([visit.base, visit.exact]);
  s.frame();
  await gpuIdle(s);
  for (let i = 0; i < 62; i++) s.frame();
  const report = draw(s);
  const live = report.resources!;
  const m = report.spatial!.modelResidency!;
  return {
    targets: live.targets.live,
    textures: live.textures.live,
    buffers: live.buffers.live,
    framebuffers: live.framebuffers.live,
    materials: live.materials.live,
    skeletons: live.skeletons.live,
    source: m.source.reserved + m.source.resident + m.source.retiring,
    staging: m.staging.reserved,
    device: m.estimatedDevice.reserved + m.estimatedDevice.resident + m.estimatedDevice.retiring,
  };
}

export async function streamTrials() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const trials = [];
  let recovery;
  for (let round = 1; round <= rounds; round++) {
    await progress("Streaming pair " + round);
    let presented = 0;
    const s = await makeApp(1280, 720, {
      graphics3D: "presentation",
      presentationEntities: 64,
      aa: "off",
      published,
      seed: 42,
      residency,
      plugins: [
        {
          name: "stream-presentations",
          build(builder) {
            builder.presentationFrame(
              "stream-presentations",
              (app) => () => {
                const render = app.get(Render);
                const view = render.views[0];
                if (view) render.onPresented(view, () => presented++);
              },
              FRAME_ORDER.views + 2,
            );
          },
        },
      ],
    });
    const stop = s.render.collectStats();
    try {
      s.world.remove(s.camera, Camera2D);
      s.render.setQuality("low");
      const start = performance.now();
      const visit = await open(s);
      const loaded = performance.now() - start;
      const cold = await trial(s, visit, "cold");
      const coldPresents = presented;
      const release = s.assets.retain([visit.base, visit.exact]);
      try {
        await Effect.runPromise(s.assets.whenLoaded([visit.base, visit.exact]));
        const retained = await trial(s, visit, "retained");
        check(
          "pair " + round + " presents every cold and retained frame",
          coldPresents === frames && presented - coldPresents === frames,
          { coldPresents, presented },
        );
        trials.push({ round, loaded, presented, cold, retained });
      } finally {
        release();
      }
      if (round === rounds) {
        const baseline = await close(s, visit);
        let final = baseline;
        for (let i = 0; i < cycles; i++) {
          if (i % 10 === 0) await progress("streaming scene cycle " + i);
          const nextVisit = await open(s);
          draw(s);
          move(s, nextVisit, 150);
          draw(s);
          await Effect.runPromise(s.assets.whenLoaded([nextVisit.exact]));
          const reopened = draw(s);
          const screen = reopened.spatial!.views.find((view) => view.camera === nextVisit.eye);
          if (!screen?.selection?.levels.some((row) => row.displayed === nextVisit.exact))
            throw new Error("Missing exact model after re-entry at cycle " + i);
          final = await close(s, nextVisit);
          if (JSON.stringify(final) !== JSON.stringify(baseline))
            throw new Error(
              "Live counts changed at cycle " + i + JSON.stringify({ baseline, final }),
            );
        }
        recovery = { cycles, baseline, final };
        check(
          "source and device leases drain after scene exit",
          final.source === 0 && final.device === 0 && final.staging === 0,
          recovery,
        );
      }
    } finally {
      stop();
      s.dispose();
      s.canvas.remove();
    }
  }
  return {
    backend: BACKEND,
    host: navigator.userAgent,
    ...TEST_FRAME_HOST,
    profile: "low",
    viewport: [1280, 720],
    residency,
    trials,
    recovery,
  };
}
