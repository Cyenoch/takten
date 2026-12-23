import { VisualEffects, visualEffectsPlugin, type VfxDoc } from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D, CameraRig3D } from "@takten/camera";
import { Particles, particlesPlugin } from "@takten/particles";
import type { RenderFrameDiagnostic } from "@takten/render";
import { addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { pixiParticles } from "../src/index";
import { gpuIdle } from "./gpuWork";
import { check } from "./report";
import { BACKEND, LAYERS, makeApp, type Scene } from "./scene";

// The named-recipe fixture from animation/src/vfx/player.test.ts.
const puff = { max: 1, lifetime: 1, loop: false, bursts: [{ at: 0, count: 1 }], speed: 0 } as const;
const effects = { "landing-dust": puff, "landing-shards": { ...puff, max: 12, speed: 30 } };
const landing: VfxDoc = {
  formatVersion: 2,
  space: "planar",
  layers: [
    {
      id: "dust",
      source: { recipe: "landing-dust" },
      start: 0,
      duration: 0.75,
      placement: {
        kind: "ring",
        count: 12,
        radii: [130, 75],
        phase: 0.15,
        jitter: 0.15,
        radial: true,
      },
    },
    {
      id: "shards",
      source: { recipe: "landing-shards" },
      start: 0,
      duration: 0.95,
      countScale: 12,
    },
  ],
};
const width = 1280;
const height = 720;
const seed = 51;
const frames = 60;
const cycles = 10;

function changedPixels(before: Uint8ClampedArray, after: Uint8ClampedArray) {
  let changed = 0;
  for (let i = 0; i < before.length; i += 4) {
    if (before[i] !== after[i] || before[i + 1] !== after[i + 1] || before[i + 2] !== after[i + 2])
      changed++;
  }
  return changed;
}

async function timings(s: Scene, play: () => void) {
  const samples: number[] = [];
  let cpu = 0;
  let update = 0;
  const callbacks = s.app.frames.filter(
    (f) => f.name === "particles" || f.name === "visualEffects",
  );
  if (callbacks.length !== 2) throw new Error("Expected visualEffects and particles callbacks");
  s.app.setProfiler(() => performance.now());
  try {
    for (let cycle = -2; cycle < cycles; cycle++) {
      for (let tick = 0; tick < frames; tick++) {
        const start = performance.now();
        if (tick === 0) play();
        s.app.frame(1 / frames);
        const submitted = performance.now();
        await gpuIdle(s);
        if (cycle < 0) continue;
        samples.push(performance.now() - start);
        cpu += submitted - start;
        for (const callback of callbacks) update += callback.lastMs;
      }
    }
  } finally {
    s.app.setProfiler(undefined);
  }
  samples.sort((a, b) => a - b);
  const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1];
  return {
    frameMs: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) },
    cpuMs: cpu / samples.length,
    updateMs: update / samples.length,
    over60Hz: samples.filter((ms) => ms > 1000 / 60).length,
  };
}

function residency(s: Scene, diagnostic: RenderFrameDiagnostic | undefined) {
  if (!diagnostic?.spatial) throw new Error("Missing spatial diagnostic");
  const { stats, spatial } = diagnostic;
  return {
    assets: s.assets.retainedBytes(),
    textures: stats.textureBytes,
    targets: stats.targetBytes,
    geometry3d: spatial.geometryBytes,
    textures3d: spatial.textureBytes,
    targets3d: spatial.targetBytes,
  };
}

// Run the same cycle separately so diagnostic captures and pixel reads stay outside timings.
async function profile(s: Scene, play: () => void, baseline: Uint8ClampedArray) {
  const { app, render } = s;
  const particles = app.get(Particles);
  const particleCount = () => particles.views.reduce((n, v) => n + v.count, 0);
  let draws = 0,
    triangles = 0,
    liveParticles = 0,
    liveSpatial = 0;
  let coveragePixels = 0;
  let residualPixels = 0;
  const peakBytes: Record<string, number> = {};
  let cleanup;
  play();
  for (let tick = 0; tick < frames; tick++) {
    render.requestFrameDiagnostic();
    app.frame(1 / frames);
    const diagnostic = render.consumeFrameDiagnostic();
    cleanup = residency(s, diagnostic);
    for (const [key, bytes] of Object.entries(cleanup)) {
      peakBytes[key] = Math.max(peakBytes[key] ?? 0, bytes);
    }
    const { stats } = diagnostic!;
    draws = Math.max(draws, stats.draws);
    triangles = Math.max(triangles, stats.vertices / 3);
    liveParticles = Math.max(liveParticles, particleCount());
    liveSpatial = Math.max(liveSpatial, app.presentation.aliveCount);
    residualPixels = changedPixels(baseline, (await s.pixels()).all());
    coveragePixels = Math.max(coveragePixels, residualPixels);
  }
  return {
    draws,
    triangles,
    liveParticles,
    liveSpatial,
    coveragePixels,
    peakBytes,
    cleanup,
    remaining: app.presentation.aliveCount + particleCount(),
    residualPixels,
  };
}

export async function measureEffects() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const s = await makeApp(width, height, {
    graphics3D: true,
    presentationEntities: 128,
    published,
    plugins: [
      particlesPlugin({ effects }),
      pixiParticles(),
      visualEffectsPlugin({
        spatial: spatialEffects,
        platform: {
          fetchText: (path) =>
            Effect.tryPromise(async () => {
              if (path === "landing.vfx.json") return JSON.stringify(landing);
              const response = await fetch(`/files/${published.files[path]}`);
              if (!response.ok) throw new Error(`${path}: ${response.status}`);
              return response.text();
            }),
        },
      }),
    ],
  });
  const { app, world, assets, render } = s;
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const pivot = world.spawn();
    addTransform3D(world, pivot, {});
    const camera = world.spawn();
    addTransform3D(world, camera, {});
    world.add(camera, Camera3D, {
      projection: "orthographic",
      height: 16,
      near: 0.1,
      far: 130,
      clearColor: 0x142743,
    });
    world.add(camera, CameraRig3D, {
      subject: pivot,
      mode: "orbit",
      frame: "world",
      distance: 42,
      pitch: 0.97,
      yaw: 0,
    });
    const fx = app.get(VisualEffects);
    const planar = assets.asset("vfx", "landing.vfx.json");
    const spatial = assets.asset("vfx", "fx/elimination.vfx.json");
    await Effect.runPromise(assets.whenLoaded([planar, spatial]));
    render.requestFrameDiagnostic();
    s.frame();
    const beforeFirstPlay = residency(s, render.consumeFrameDiagnostic());
    check(
      "VFX device and viewport",
      render.backend === BACKEND &&
        render.quality === "high" &&
        s.canvas.width === width &&
        s.canvas.height === height,
      [render.backend, render.quality, s.canvas.width, s.canvas.height],
    );
    const baseline = (await s.pixels()).all();
    // Warm the shared texture and model caches before either disabled control.
    const origin = { seed, layer: LAYERS.index("ui"), x: width / 2, y: height / 2 };
    fx.play(planar, origin);
    fx.play(spatial, { seed, clock: "scaled" });
    for (let i = 0; i < frames; i++) app.frame(1 / frames);
    await gpuIdle(s);
    const rows = [];
    for (const effect of ["landing", "elimination"]) {
      for (const plays of [0, 1, 2]) {
        function play() {
          for (let i = 0; i < plays; i++) {
            if (effect === "landing") fx.play(planar, { ...origin, x: origin.x + i * 48 });
            else fx.play(spatial, { seed, x: i, clock: "scaled" });
          }
        }
        const timing = await timings(s, play);
        const work = await profile(s, play, baseline);
        // Both recipes and all 25 spatial placements have a common live interval.
        const drops =
          plays * (effect === "landing" ? 24 : 25) - work.liveParticles - work.liveSpatial;
        const visible = work.coveragePixels > 0;
        const enabled = plays > 0;
        check(
          `${effect} × ${plays} visible, admitted and retired`,
          visible === enabled && drops === 0 && work.remaining === 0 && work.residualPixels === 0,
          work,
        );
        rows.push({ effect, plays, ...timing, ...work, drops });
      }
    }
    return {
      host: navigator.userAgent,
      crossOriginIsolated,
      backend: render.backend,
      tier: render.quality,
      width,
      height,
      seed,
      frames,
      cycles,
      beforeFirstPlay,
      rows,
    };
  } finally {
    s.dispose();
  }
}
