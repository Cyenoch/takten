import { VisualEffects } from "@takten/animation/vfx";
import { Assets, type AssetRegistry } from "@takten/assets";
import {
  createGameApp,
  withAssetPaths,
  type GameAppOptions,
  type PublishedAssets,
} from "@takten/build/runtime";
import type { App } from "@takten/core";
import { particleBindings3D } from "@takten/graphics3d";
import { Platform } from "@takten/platform";
import { headlessPlatform, Headless } from "@takten/platform/headless";
import { webPlatform } from "@takten/platform/web";
import { Render, type QualityTier } from "@takten/render";
import { Effect } from "effect";
import { game, layers, rules } from "fixture:encounter";
import type { PixiRender } from "../src/index";
import { gpuIdle, GpuTimer, GpuWorkCounter } from "./gpuWork";
import { check, shots } from "./report";
import { BACKEND, deviceChecks, trackDevices } from "./scene";

const { Defeated, duel, Guardian, Impact } = rules;
const { names } = layers;
const width = 1280;
const height = 720;
const seed = 42;
const warmup = 120;
const frames = 600;

// One fixed step per display callback keeps both plays on the same command and camera samples.
const keys: Record<number, string> = {
  3: "Space",
  5: "KeyV",
  8: "KeyB",
  10: "KeyF",
  12: "KeyW",
  20: "Space",
  30: "Space",
  40: "Space",
  50: "Space",
  60: "Space",
  105: "KeyR",
  120: "Space",
  133: "KeyD",
  147: "Space",
  158: "BracketRight",
  180: "KeyV",
  202: "ShiftLeft",
  238: "KeyB",
  274: "KeyF",
  315: "KeyP",
  356: "KeyW",
  394: "Space",
  426: "KeyA",
  456: "KeyB",
  486: "Space",
  532: "Space",
  560: "Space",
  665: "KeyR",
  680: "Space",
  707: "Space",
};

function key(code: string) {
  for (const type of ["keydown", "keyup"]) window.dispatchEvent(new KeyboardEvent(type, { code }));
}

function summary(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]!;
  return {
    samples: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: sorted.at(-1),
  };
}

const setups: Record<number, string> = {
  0: "Digit1",
  6: "Space",
  36: "Digit2",
  42: "Space",
  102: "Digit3",
  108: "Space",
  138: "Digit4",
  144: "Space",
  174: "Digit5",
  180: "Space",
  240: "Digit6",
  246: "Space",
  275: "KeyR",
};

function replay(app: App, send: (code: string) => void, steps = warmup + frames, omit?: number) {
  const events: ({ step: number; impact: object } | { step: number; defeat: number })[] = [];
  app.onceEvent(
    Impact,
    (e) => e.owner,
    (e, step) => events.push({ step, impact: { ...e } }),
  );
  app.onceEvent(
    Defeated,
    (e) => e.owner,
    (e, step) => events.push({ step, defeat: e.owner }),
  );
  const hashes: number[] = [];
  for (let frame = 0; frame < steps; frame++) {
    const code = keys[frame];
    if (code && frame !== omit) send(code);
    app.frame(app.stepDt);
    hashes.push(app.world.stateHash());
  }
  const encounter = { events: events.slice(), step: app.stepIndex, hash: hashes.at(-1)!, hashes };
  const setupHashes: number[] = [];
  if (steps === warmup + frames) {
    for (let frame = 0; frame < 280; frame++) {
      const code = setups[frame];
      if (code) send(code);
      app.frame(app.stepDt);
      setupHashes.push(app.world.stateHash());
    }
  }
  return { ...encounter, setupHashes, setupEvents: events.slice(encounter.events.length) };
}

const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

async function idleCadence() {
  const host: number[] = [];
  let previous = await nextFrame();
  for (let frame = 0; frame < warmup + frames; frame++) {
    const timestamp = await nextFrame();
    if (frame >= warmup) host.push(timestamp - previous);
    previous = timestamp;
  }
  return { frameMs: summary(host), host };
}

async function cadence(app: App) {
  const host: number[] = [],
    cpu: number[] = [];
  let timestamp = await nextFrame();
  for (let frame = 0; frame < warmup + frames; frame++) {
    const start = performance.now();
    const code = keys[frame];
    if (code) key(code);
    app.frame(app.stepDt);
    const submitted = performance.now();
    const next = await nextFrame();
    if (frame >= warmup) {
      host.push(next - timestamp);
      cpu.push(submitted - start);
    }
    timestamp = next;
  }
  const frameMs = summary(host);
  const outliers = host.flatMap((ms, i) =>
    ms > (1000 / 60) * 1.5 ? [{ frame: i + warmup, ms, cpuMs: cpu[i] }] : [],
  );
  return {
    finalHash: app.world.stateHash(),
    frameMs,
    cpuSubmissionMs: summary(cpu),
    outliers,
    targetMet: Math.round(frameMs.p95 * 10) <= 167,
    host,
    cpu,
  };
}

interface Device {
  app: App;
  render: PixiRender;
  canvas: HTMLCanvasElement;
  devices: GPUDevice[];
}

const lightningFrame = 274;

async function overlap(s: Device, tier: QualityTier, name: string, omit?: number) {
  const { app, render, canvas, devices } = s;
  render.setQuality(tier);
  const { pixels } = deviceChecks(app, () => canvas, devices, width, height);
  replay(app, key, lightningFrame + 1, omit);
  render.requestFrameDiagnostic();
  app.frame(0);
  const layers = render.consumeFrameDiagnostic()?.spatial?.particleOutputs?.layers ?? [];
  if (render.quality !== tier) throw new Error(`Expected ${tier} quality, got ${render.quality}`);
  const image = await pixels();
  shots[tier + "-" + name] = image.png;
  return { tier: render.quality, layers, pixels: image.all() };
}

function inspectOverlap(
  both: Awaited<ReturnType<typeof overlap>>,
  withoutBolt: Awaited<ReturnType<typeof overlap>>,
  withoutFire: Awaited<ReturnType<typeof overlap>>,
) {
  // Compare the same arena pixels, excluding the health and skill HUD.
  let fire = 0,
    left = 0,
    right = 0;
  for (let y = 90; y < 640; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      // Count warm pixels above the floor marker, excluding white highlights.
      const red = both.pixels[i]!;
      if (y < 540 && red - withoutFire.pixels[i]! > 64 && red - both.pixels[i + 2]! > 64) fire++;
      if (both.pixels[i + 2]! - withoutBolt.pixels[i + 2]! > 64) {
        if (x < width / 2) left++;
        else right++;
      }
    }
  }
  const { layers, tier } = both;
  const evidence = {
    frame: lightningFrame,
    tier,
    layers,
    firePixels: fire,
    boltPixels: { left, right },
  };
  check(
    "Both lightning branches and vortex visibly contribute in the same frame on " + tier,
    layers.filter((layer) => layer.kind === "beam" && layer.admitted > 0).length === 2 &&
      layers.some(
        (layer) => layer.emitter === "embers" && layer.kind === "billboard" && layer.admitted > 0,
      ) &&
      fire > 100 &&
      left > 100 &&
      right > 100,
    evidence,
  );
  return evidence;
}

function snapshot({ app, render }: Device) {
  render.requestFrameDiagnostic();
  app.frame(0);
  const diagnostic = render.consumeFrameDiagnostic();
  if (!diagnostic?.spatial) throw new Error("Missing spatial diagnostic");
  const { stats, spatial } = diagnostic;
  const volumes = Array.from(render.fluidVolumes ?? []);
  const compute = Array.from(render.particleCompute?.plays ?? []);
  return {
    owners: {
      entities: app.presentation.aliveCount,
      bindings: Array.from(particleBindings3D(app)).length,
      volumes: volumes.length,
      compute: compute.length,
    },
    bytes: {
      assets: app.get(Assets).retainedBytes(),
      textures: stats.textureBytes,
      targets: stats.targetBytes,
      geometry3d: spatial.geometryBytes,
      textures3d: spatial.textureBytes,
      targets3d: spatial.targetBytes,
      fieldPlan: volumes.reduce((sum, v) => sum + v.plan.residentBytes, 0),
      compute: compute.reduce((sum, play) => sum + play.costs.bytes, 0),
    },
    tier: diagnostic.tier,
    instances: spatial.instances,
    draws: stats.draws,
    indirectDraws: stats.indirectDraws ?? 0,
    estimatedParticleCoveragePx: spatial.views.map(
      (view) => view.estimatedParticleCoveragePx ?? null,
    ),
    particles: spatial.particleOutputs?.particles ?? 0,
    captures: spatial.views.map((view) => view.captures ?? 0),
  };
}

async function recovery(s: Device) {
  const { app, render, canvas, devices } = s;
  const { pixels, loseGpu } = deviceChecks(app, () => canvas, devices, width, height);
  const { spatial } = render;
  const view = render.displayedViews[0];
  if (spatial.kind !== "rendered" || view?.kind !== "3d")
    throw new Error("Missing displayed 3D view");
  const before = await pixels();
  const image = before.all();
  shots["shield-before"] = before.png;
  const hash = app.world.stateHash();
  const step = app.stepIndex;
  // Reload the same published bytes to compare pixels across both resource generations.
  const assets = app.get(Assets) as AssetRegistry;
  const shield = "shield.vfx.json";
  const handle = assets.asset("vfx", shield);
  const revision = () => {
    const probe = app.get(VisualEffects).start(handle, { seed });
    const value = probe.sample.revision;
    probe.cancel();
    return value;
  };
  const beforeRevision = revision();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const pending = spatial.pick(view, width / 2, height / 2);
  const lost = loseGpu();
  if (
    !assets.reload("vfx", shield, {
      ready: resolve,
      commit: () => true,
      failed: reject,
      cancelled: () => reject(new Error("Shield reload cancelled")),
    })
  )
    throw new Error("No live shield asset to reload");
  const [pick] = await Promise.all([pending, lost, promise]);
  app.frame(0);
  const after = await pixels();
  shots["shield-restored"] = after.png;
  const restored = after.all();
  const changed = image.reduce((n, x, i) => n + Number(x !== restored[i]), 0);
  const field = Array.from(render.fluidVolumes ?? [])[0]?.recovery;
  const evidence = {
    step,
    hash,
    afterHash: app.world.stateHash(),
    beforeRevision,
    afterRevision: revision(),
    pick: pick.kind,
    changedChannels: changed,
    field,
    backend: render.backend,
  };
  check(
    "Device loss invalidates the pending pick and restores the moving shield at the same step",
    pick.kind === "stale" &&
      render.backend === BACKEND &&
      changed === 0 &&
      evidence.afterRevision > beforeRevision &&
      step === app.stepIndex &&
      hash === evidence.afterHash &&
      (BACKEND === "webgl2" || (field?.reason === "device" && field.action === "reconstruct")),
    evidence,
  );
  return evidence;
}

async function progress(phase: string) {
  await fetch("/running", { method: "POST", body: "encounter " + phase });
}

async function lifetime(s: Device) {
  const { app } = s;
  const guardian = () => app.world.get(app.world.query(Guardian).first(), Guardian);
  // Sweep the same arc as the rotating backdrop to warm both sizes of its instanced batches.
  for (const code of ["KeyD", "KeyA"]) {
    for (let i = 0; i < 23; i++) {
      key(code);
      app.frame(app.stepDt);
    }
  }
  const sustained = [];
  const start = performance.now();
  // Run for 30 seconds of visual time, on the host frame loop.
  key("KeyV");
  let ticks = 0;
  while (ticks < 1800 || performance.now() - start < 30_000) {
    await nextFrame();
    app.frame(app.stepDt);
    if (++ticks % 300 === 0) {
      sustained.push(snapshot(s));
      await progress("sustained vortex tick " + ticks);
    }
  }
  const wallMs = performance.now() - start;
  shots["vortex"] = await Effect.runPromise(s.render.screenshot());
  check(
    "Vortex emits continuously for 30 seconds",
    guardian().vortex >= 1800 &&
      sustained.every((sample) => sample.particles > 0 && sample.captures[0] === 1),
    sustained,
  );
  const resets: ReturnType<typeof snapshot>[] = [];
  for (let i = 0; i < 10; i++) {
    if (i > 0) {
      key("KeyV");
      app.frame(app.stepDt);
    }
    for (const code of ["KeyB", "KeyF", "KeyW", "Space"]) {
      key(code);
      app.frame(app.stepDt);
    }
    key("KeyR");
    for (let j = 0; j < 4; j++) app.frame(app.stepDt);
    if (guardian().hp !== 6 || guardian().vortex !== 0) throw new Error("Reset failed at " + i);
    resets.push(snapshot(s));
  }
  shots["reset"] = await Effect.runPromise(s.render.screenshot());
  const stable = (samples: typeof resets) =>
    samples.every(
      ({ owners, bytes }) =>
        JSON.stringify(owners) === JSON.stringify(samples[0]!.owners) &&
        Object.entries(bytes).every(
          ([name, value]) => value <= samples[0]!.bytes[name as keyof typeof bytes],
        ),
    );
  check(
    "Stable residency and owners after warm-up and ten scene resets",
    stable(sustained) &&
      stable(resets) &&
      resets.every(
        ({ owners, particles }) =>
          !owners.bindings && !owners.compute && !owners.volumes && !particles,
      ),
    { sustained, resets },
  );
  return { ticks, wallMs, sustained, resets };
}

function checkGl(gl: WebGL2RenderingContext, phase: string) {
  const error = gl.getError();
  check("No WebGL errors " + phase, error === gl.NO_ERROR, error);
}

async function diagnostics(s: Device, visuals: boolean) {
  const { app, devices, canvas } = s;
  const device = devices.at(-1);
  const gl = BACKEND === "webgl2" ? canvas.getContext("webgl2") : null;
  const wait: number[] = [],
    gpu: number[] = [];
  const timer = device?.features.has("timestamp-query") ? new GpuTimer(device) : undefined;
  const elapsed = gl?.getExtension("EXT_disjoint_timer_query_webgl2");
  const renderer = gl?.getExtension("WEBGL_debug_renderer_info");
  const adapter = device?.adapterInfo;
  const queries: WebGLQuery[] = [];
  const glTimes: number[] = [];
  try {
    if (gl && elapsed) gl.getParameter(elapsed.GPU_DISJOINT_EXT);
    for (let i = 0; i < 60; i++) {
      const code = keys[i];
      if (code) key(code);
      if (gl && elapsed) {
        const query = gl.createQuery();
        if (!query) throw new Error("WebGL timer query allocation failed");
        queries.push(query);
        gl.beginQuery(elapsed.TIME_ELAPSED_EXT, query);
      }
      app.frame(app.stepDt);
      if (gl && elapsed) gl.endQuery(elapsed.TIME_ELAPSED_EXT);
      const start = performance.now();
      await gpuIdle(s);
      wait.push(performance.now() - start);
      if (timer) gpu.push(await timer.take());
    }
    if (gl && elapsed) {
      // Query results become available only after returning to the browser.
      const last = queries.at(-1)!;
      while (!gl.getQueryParameter(last, gl.QUERY_RESULT_AVAILABLE)) {
        if (gl.isContextLost()) throw new Error("WebGL context lost during timing");
        await nextFrame();
      }
      if (!gl.getParameter(elapsed.GPU_DISJOINT_EXT)) {
        for (const query of queries)
          glTimes.push(gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
      }
    }
  } finally {
    for (const query of queries) gl?.deleteQuery(query);
    timer?.stop();
  }
  const counter = new GpuWorkCounter();
  let active, work;
  try {
    active = snapshot(s);
    work = counter.take();
  } finally {
    counter.stop();
  }
  if (gl) checkGl(gl, "before loss");
  check("Encounter draw total matches backend submissions", active.draws === work.draws, {
    active,
    work,
  });
  check(
    "Encounter capture and particle activity match the requested profile",
    active.captures[0] === Number(visuals) && active.particles > 0 === visuals,
    active,
  );
  const counters = {
    active,
    work,
    overdraw: "unavailable",
    syncMs: summary(wait),
    sync: gl ? "readPixels(1x1)" : "queue.onSubmittedWorkDone",
    renderer:
      gl && renderer
        ? gl.getParameter(renderer.UNMASKED_RENDERER_WEBGL)
        : adapter &&
          [adapter.vendor, adapter.architecture, adapter.description].filter(Boolean).join(" "),
    gpuFrameMs: glTimes.length ? summary(glTimes) : null,
    gpuRenderPassMs: gpu.length ? summary(gpu) : null,
    gpuQuery: gl
      ? elapsed
        ? "EXT_disjoint_timer_query_webgl2"
        : "unavailable"
      : timer
        ? "timestamp-query"
        : "unavailable",
  };
  if (!visuals) return counters;
  const restored = await recovery(s);
  if (gl) checkGl(gl, "after recovery");
  // Stop the current cast before the independent, sustained emission trace.
  key("KeyR");
  for (let i = 0; i < 4; i++) app.frame(app.stepDt);
  if (gl) checkGl(gl, "on first scene reset after recovery");
  const run = await lifetime(s);
  if (gl) checkGl(gl, "after resets");
  return { ...counters, restored, ...run };
}

export async function measureEncounter() {
  const {
    documents,
    published,
    release,
  }: {
    documents: GameAppOptions["documents"];
    published: PublishedAssets;
    release: unknown;
  } = await (await fetch("/encounter.json")).json();
  const options = { app: { seed }, documents, names, startScene: duel };
  const reference = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const platform = yield* Headless;
        const { app } = yield* createGameApp(game, options).pipe(
          Effect.provideService(Platform, withAssetPaths(platform, published)),
        );
        return replay(app, (code) => {
          platform.input.emit({ type: "keydown", code });
          platform.input.emit({ type: "keyup", code });
        });
      }).pipe(
        Effect.provide(
          headlessPlatform({
            viewport: { width, height },
            readFile: async (path) => (await fetch(path)).bytes(),
            decodeImage: async (bytes) => {
              const source = await createImageBitmap(new Blob([bytes]));
              return { source, width: source.width, height: source.height };
            },
          }),
        ),
      ),
    ),
  );
  check(
    "Encounter trace includes two guardian defeats",
    reference.events.length === 16 &&
      reference.events.filter((e) => "defeat" in e).length === 2 &&
      reference.step === warmup + frames,
    { step: reference.step, events: reference.events },
  );
  const container = document.createElement("div");
  container.style.cssText = "position:fixed;inset:0;width:1280px;height:720px";
  document.body.appendChild(container);
  async function run<T>(visuals: boolean, measure: (s: Device) => Promise<T>) {
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const web = yield* Platform;
          const { gpu, devices } = trackDevices();
          const platform = withAssetPaths(
            {
              ...web,
              webGPU: BACKEND === "webgpu" && web.webGPU ? { ...web.webGPU, gpu } : undefined,
            },
            published,
          );
          const { app } = yield* createGameApp(
            { ...game, configure: (opts, start) => game.configure(opts, start, visuals) },
            options,
          ).pipe(Effect.provideService(Platform, platform));
          const render = app.get(Render) as PixiRender;
          render.setMaxPixelRatio(1);
          const canvas = web.getCanvas();
          if (render.backend !== BACKEND || canvas.width !== width || canvas.height !== height)
            throw new Error(
              [render.backend, render.fallbackReason, canvas.width, canvas.height].join(" "),
            );
          return yield* Effect.promise(() => measure({ app, render, canvas, devices }));
        }).pipe(Effect.provide(webPlatform({ container }))),
      ),
    );
  }
  try {
    await progress("idle frame baseline");
    const idle = await idleCadence();
    const rows = [];
    for (const visuals of [false, true]) {
      const mode = visuals ? "enabled" : "disabled";
      await progress("diagnostics " + mode);
      const diagnostic = await run(visuals, (s) => diagnostics(s, visuals));
      await progress("cadence " + mode);
      const live = await run(visuals, ({ app }) => cadence(app));
      await progress("replay " + mode);
      const gameplay = await run(visuals, async ({ app }) => replay(app, key));
      const mismatch = reference.hashes.findIndex((hash, index) => hash !== gameplay.hashes[index]);
      check(
        "Every gameplay step and event matches headless playback, visuals=" + visuals,
        mismatch === -1 &&
          gameplay.step === reference.step &&
          live.finalHash === reference.hash &&
          JSON.stringify(gameplay.events) === JSON.stringify(reference.events),
        {
          step: gameplay.step,
          firstMismatch: mismatch < 0 ? null : mismatch + 1,
          events: gameplay.events,
          hash: live.finalHash,
        },
      );
      check(
        "Isolated actions and reset match headless playback, visuals=" + visuals,
        gameplay.setupHashes.length === 280 &&
          gameplay.setupHashes.every((hash, index) => hash === reference.setupHashes[index]) &&
          JSON.stringify(gameplay.setupEvents) === JSON.stringify(reference.setupEvents),
        gameplay.setupEvents,
      );
      rows.push({ visuals, ...live, gameplay, diagnostic });
    }
    const repeats = [];
    for (const visuals of [false, true]) {
      await progress("repeated cadence visuals=" + visuals);
      const live = await run(visuals, ({ app }) => cadence(app));
      check(
        "Repeated encounter matches final hash, visuals=" + visuals,
        live.finalHash === reference.hash,
        live.finalHash,
      );
      repeats.push({ visuals, ...live });
    }
    const together = [];
    for (const tier of ["high", "low"] as const) {
      await progress("overlap " + tier);
      together.push(
        inspectOverlap(
          await run(true, (s) => overlap(s, tier, "vortex-chain")),
          await run(true, (s) => overlap(s, tier, "vortex-only", lightningFrame)),
          await run(true, (s) => overlap(s, tier, "chain-only", 180)),
        ),
      );
    }
    return {
      together,
      idle,
      repeats,
      setups,
      host: navigator.userAgent,
      crossOriginIsolated,
      backend: BACKEND,
      width,
      height,
      seed,
      release,
      warmup,
      frames,
      keys,
      reference,
      rows,
    };
  } finally {
    container.remove();
  }
}
