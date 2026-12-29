import {
  Environment3D,
  Light3D,
  LightProbeVolume3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import { addTransform3D, StaticTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { gpuIdle } from "./gpuWork";
import { distribute, field } from "./lightingClusters";
import { check, summary } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";
import { capture, compareLighting, mountPanel, room } from "./spatialLighting";

const width = 1920;
const height = 1080;

// Take diagnostic samples separately. Timings complete asynchronously on the same report,
// even when the device returns a disjoint interval or has no query support.
async function observe(s: Scene) {
  s.render.requestFrameDiagnostic(undefined, {});
  s.frame();
  const diagnostic = s.render.consumeFrameDiagnostic();
  const view = diagnostic?.spatial?.views[0];
  const cost = diagnostic?.resources?.views[0];
  if (!diagnostic?.spatial || !view?.lighting || !cost) throw new Error("Missing lighting costs");
  if (diagnostic.gpuUnavailable === "pending") {
    await new Promise<void>((resolve) => {
      const stop = s.render.onGpuTiming(() => {
        if (diagnostic.gpuUnavailable === "pending") return;
        stop();
        resolve();
      });
    });
  }
  const { stats, spatial } = diagnostic;
  const { lights, clusters, shadows, probes, mode, directReason } = view.lighting;
  return {
    width: cost.physicalWidth,
    height: cost.physicalHeight,
    samples: cost.samples,
    hdr: cost.hdr,
    mode,
    directReason,
    admitted: lights.filter((l) => l.decision === "admitted").length,
    omitted: view.selection?.omittedLights,
    words: clusters?.words,
    shadows,
    probes,
    lighting: view.lighting.cost,
    draws: view.draws,
    triangles: view.triangles,
    targetBytes: spatial.targetBytes,
    textureBytes: spatial.textureBytes,
    geometryBytes: spatial.geometryBytes,
    frameUploadBytes: stats.uploadBytes,
    programsCompiled: stats.programsCompiled,
    gpuMs: diagnostic.gpuMs,
    gpuUnavailable: diagnostic.gpuUnavailable,
  };
}

interface Workload {
  name: "stationary" | "moving" | "probe" | "dense-256" | "spread-8" | "spread-96" | "spread-256";
  lights: number;
  select(candidate: boolean): void;
  move?(step: number): void;
}

async function measurePair(s: Scene, { name, lights, select, move }: Workload) {
  await fetch("/running", { method: "POST", body: "lighting " + name });
  type Samples = {
    cpu: number[];
    intervals: number[];
    diagnostic: Awaited<ReturnType<typeof observe>>[];
  };
  const baseline: Samples = { cpu: [], intervals: [], diagnostic: [] };
  const candidate: Samples = { cpu: [], intervals: [], diagnostic: [] };
  // ABBA order gives each mode two independent warm sequences of the same poses.
  for (const enabled of [false, true, true, false]) {
    const run = enabled ? candidate : baseline;
    select(enabled);
    let previous = 0;
    for (let i = -6; i < 50; i++) {
      move?.(i);
      s.app.stepN(1);
      const start = performance.now();
      s.app.frame(0);
      const submitted = performance.now();
      if (i >= 0) {
        run.cpu.push(submitted - start);
        run.intervals.push(start - previous);
      }
      previous = start;
      await gpuIdle(s);
    }
    for (let i = 0; i < 50; i++) {
      move?.(i);
      run.diagnostic.push(await observe(s));
    }
  }
  const report = (run: Samples) => {
    const samples = run.diagnostic;
    const gpu = samples.flatMap((sample) => sample.gpuMs ?? []);
    const costs = (field: keyof (typeof samples)[number]["lighting"]) => {
      const values = samples.flatMap((sample) => sample.lighting[field] ?? []);
      return values.length ? summary(values) : null;
    };
    const peak = (metric: "frameUploadBytes" | "targetBytes" | "textureBytes" | "draws") =>
      Math.max(...samples.map((sample) => sample[metric]));
    return {
      cpuSubmissionMs: summary(run.cpu),
      drainedFrameIntervalMs: summary(run.intervals),
      gpuRenderPassMs: gpu.length ? summary(gpu) : null,
      unavailable: [...new Set(samples.flatMap((sample) => sample.gpuUnavailable ?? []))],
      buildCpuMs: costs("buildCpuMs"),
      shadowGpuMs: costs("shadowGpuMs"),
      shadowDraws: costs("shadowDraws"),
      shadowTriangles: costs("shadowTriangles"),
      compositeBytes: costs("compositeBytes"),
      compiled: samples.reduce((n, sample) => n + sample.programsCompiled, 0),
      peak: {
        uploadBytes: peak("frameUploadBytes"),
        targets: peak("targetBytes"),
        textures: peak("textureBytes"),
        draws: peak("draws"),
      },
      last: samples.at(-1)!,
    };
  };
  const a = report(baseline);
  const b = report(candidate);
  const complete = [...baseline.diagnostic, ...candidate.diagnostic].every(
    (sample) =>
      sample.width === width &&
      sample.height === height &&
      sample.hdr === a.last.hdr &&
      sample.samples === a.last.samples &&
      sample.admitted === lights &&
      sample.omitted === 0,
  );
  check(
    name + " measures equal full-resolution work without warm compiles",
    complete && a.compiled === 0 && b.compiled === 0,
    { complete, baselineCompiles: a.compiled, candidateCompiles: b.compiled },
  );
  if (name === "stationary" || name === "moving") {
    const consistent = candidate.diagnostic.every(({ shadows, lighting }, i) => {
      const full = baseline.diagnostic[i]!;
      return (
        shadows.length === 2 &&
        full.shadows.length === 2 &&
        full.shadows.every((row) => row.static === "uncached" && row.dynamic === "uncached") &&
        shadows.every(
          (row) => row.static === "reused" && row.dynamic === (move ? "redrawn" : "reused"),
        ) &&
        lighting.shadowDraws !== undefined &&
        full.lighting.shadowDraws !== undefined &&
        lighting.shadowDraws < full.lighting.shadowDraws &&
        (move
          ? lighting.shadowDraws > 0
          : lighting.shadowDraws === 0 && lighting.compositeBytes === 0)
      );
    });
    check(name + " depth work matches the measured cache state", consistent, {
      baseline: a.last.shadows,
      candidate: b.last.shadows,
    });
    if (BACKEND === "webgpu") {
      const attributed = [...baseline.diagnostic, ...candidate.diagnostic].every(
        ({ gpuMs, lighting: { shadowDraws, shadowGpuMs } }) =>
          gpuMs !== undefined && shadowDraws
            ? shadowGpuMs !== undefined && shadowGpuMs >= 0 && shadowGpuMs <= gpuMs
            : shadowGpuMs === undefined,
      );
      check(name + " timestamps include only submitted shadow passes", attributed, {
        baseline: a.shadowGpuMs,
        candidate: b.shadowGpuMs,
        unavailable: [a.unavailable, b.unavailable],
      });
    }
  } else if (name !== "probe") {
    const reason = name === "dense-256" ? "dense" : lights === 8 ? "few" : undefined;
    const words = reason ? undefined : Math.ceil(lights / 32);
    check(
      name + " reports the traversal actually measured",
      baseline.diagnostic.every(
        (row) => row.mode === "direct" && !row.words && !row.directReason,
      ) &&
        candidate.diagnostic.every(
          (row) => row.mode === "clustered" && row.directReason === reason && row.words === words,
        ),
      { expected: { reason, words }, actual: { reason: b.last.directReason, words: b.last.words } },
    );
  }
  move?.(0);
  select(false);
  const direct = await capture(s, name + "-reference");
  select(true);
  if (name === "moving" || name === "stationary") {
    // Preserve the same shadow history as the timed draw, including the previous pose.
    move?.(-1);
    s.frame();
    move?.(0);
  }
  const active = await capture(s, name);
  if (name === "probe") {
    const i = ((height / 2) * width + width / 2 + 40) * 4;
    check("probe cost includes a visible red bounce", active.rgba[i]! > direct.rgba[i]! + 30, [
      active.rgba[i],
      direct.rgba[i],
    ]);
  } else {
    compareLighting(name + " matches its full-resolution reference", active, direct);
  }
  return { name, baseline: a, candidate: b };
}

export async function measureLighting() {
  const rows = [];
  const s = await makeApp(width, height, { graphics3D: true, presentationEntities: 16 });
  let firstFrame;
  const gl = BACKEND === "webgl2" ? s.canvas.getContext("webgl2") : null;
  const renderer = gl?.getExtension("WEBGL_debug_renderer_info");
  const adapter = s.devices.at(-1)?.adapterInfo;
  const gpu = gl
    ? gl.getParameter(renderer?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)
    : adapter?.description || adapter?.architecture || adapter?.vendor || null;
  try {
    const { eye } = field(s);
    const select = (clustered: boolean) =>
      s.world.set(eye, Environment3D, { localLights: clustered ? "clustered" : "direct" });
    const start = performance.now();
    firstFrame = await observe(s);
    const coldMs = performance.now() - start;
    check(
      "lighting benchmark starts on an empty high-quality view",
      s.render.backend === BACKEND && s.render.quality === "high" && firstFrame.admitted === 0,
      firstFrame,
    );
    for (const [name, lights] of [
      ["spread-8", 8],
      ["spread-96", 96],
      ["spread-256", 256],
      ["dense-256", 256],
    ] as const) {
      const lamps = distribute(s, lights, name === "dense-256");
      await Effect.runPromise(s.render.prepare());
      rows.push(await measurePair(s, { name, lights, select }));
      for (const lamp of lamps) s.world.destroyImmediate(lamp);
    }
    const volume = await mountPanel(s);
    s.app.presentation.set(volume, Transform3D, { scaleX: 8, scaleY: 4 });
    rows.push(
      await measurePair(s, {
        name: "probe",
        lights: 0,
        select: (enabled) => s.app.presentation.set(volume, LightProbeVolume3D, { enabled }),
      }),
    );
    firstFrame = { ...firstFrame, coldDiagnosticWallMs: coldMs };
  } finally {
    s.dispose();
  }

  const indoors = await makeApp(width, height, { graphics3D: true });
  try {
    const { world } = indoors;
    const { eye, swing, actor } = room(indoors);
    // Repeated static mullions remain in the light frustum as the door and actor move.
    for (let i = 0; i < 128; i++) {
      const slat = world.spawn();
      addTransform3D(world, slat, {
        x: ((i % 64) - 31.5) * 0.18,
        y: i < 64 ? -2.7 : 2.7,
        z: 1.2,
        scaleX: 0.08,
        scaleY: 1.5,
        scaleZ: 0.12,
      });
      world.addTag(slat, StaticTransform3D);
      world.add(slat, Primitive3D, { castShadow: true });
      world.add(slat, Surface3D);
    }
    const spot = world.spawn();
    addTransform3D(world, spot, { x: 3, z: 4 });
    world.addTag(spot, StaticTransform3D);
    world.add(spot, Light3D, {
      kind: "spot",
      range: 10,
      angle: 1,
      intensity: 18,
      castShadow: true,
      occlusion: "required",
    });
    const select = (shadowCache: boolean) => world.set(eye, Environment3D, { shadowCache });
    const move = (step: number) => {
      const x = Math.sin(step * 0.15);
      swing(((1 + x) * Math.PI) / 4);
      world.set(actor, Transform3D, { x: -4 + x });
    };
    rows.push(await measurePair(indoors, { name: "stationary", lights: 2, select }));
    rows.push(await measurePair(indoors, { name: "moving", lights: 2, select, move }));
  } finally {
    indoors.dispose();
  }
  return {
    host: navigator.userAgent,
    gpu,
    backend: BACKEND,
    width,
    height,
    dpr: 1,
    quality: "high",
    crossOriginIsolated,
    gpuScope: BACKEND === "webgl2" ? "frame query" : "union of timestamped render passes",
    firstFrame,
    rows,
  };
}
