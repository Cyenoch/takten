import { Camera2D } from "@takten/camera";
import type { PublishedAssets } from "@takten/build/runtime";
import {
  ParticleEmitter,
  Particles,
  particleMaterial,
  particlesPlugin,
  type ParticleEffectDef,
} from "@takten/particles";
import { AmbientLight2D } from "@takten/light2d";
import {
  Material,
  RenderTarget2D,
  setUniforms,
  targetTexture,
  type ShaderDef,
} from "@takten/render";
import { addTransform, Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { pixiParticles } from "../src/index";
import { check, close, median, shots } from "./report";
import { makeApp, type Scene } from "./scene";

const PLUGINS = { plugins: [particlesPlugin(), pixiParticles()] };

declare const TEST_SHARED_PLANAR: ShaderDef<{
  intensity: "float";
  progress: "float";
  flow: "float";
}>;

function emitter(s: Scene, def: ParticleEffectDef, x: number, y: number, more: object = {}) {
  const e = s.world.spawn();
  addTransform(s.world, e, { x, y });
  const effect = s.app.get(Particles).effects.inline(def);
  s.world.add(e, ParticleEmitter, { effect, layer: 1, ...more });
  return e;
}

/** Many emitters with one image: how many draw calls, and how long drawing takes. */
async function manyEmitters() {
  const s = await makeApp(800, 600, PLUGINS);
  s.render.setQuality("high");
  const cloud: ParticleEffectDef = {
    max: 100,
    lifetime: 1e6,
    loop: false,
    bursts: [{ at: 0, count: 100 }],
    spread: Math.PI,
    speed: [5, 20],
    scale: 3,
  };
  for (let i = 0; i < 20; i++) emitter(s, cloud, 80 + (i % 5) * 160, 75 + Math.floor(i / 5) * 150);
  await Effect.runPromise(s.assets.whenLoaded());
  s.app.setProfiler(() => performance.now());
  const stop = s.render.collectStats();
  const draw = s.app.frames.find((f) => f.name === "render.draw");
  if (!draw) throw new Error("[pixels] no render.draw frame callback");
  const draws: number[] = [];
  const ms: number[] = [];
  const views = s.app.get(Particles).views;
  let minParticles = Infinity;
  let maxParticles = 0;
  for (let i = 0; i < 600; i++) {
    s.frame();
    // Until the browser has compiled the code.
    if (i < 300) continue;
    draws.push(s.render.stats.draws);
    ms.push(draw.lastMs);
    const alive = views.reduce((n, view) => n + view.count, 0);
    minParticles = Math.min(minParticles, alive);
    maxParticles = Math.max(maxParticles, alive);
  }
  stop();
  const result = {
    draws: median(draws),
    // Timers in browsers are coarse: the mean of many frames.
    drawMs: +(ms.reduce((sum, v) => sum + v, 0) / ms.length).toFixed(3),
    minParticles,
    maxParticles,
  };
  check(
    `20 same-image emitters (min live ${minParticles}, max live ${maxParticles}, median draws ${result.draws})`,
    minParticles === 2000 && maxParticles === 2000 && result.draws <= 2,
    result,
  );
  s.dispose();
}

/** Two copies share a batch with an ordinary burst. Only the controlled pixels follow the playhead. */
async function controlledCopies() {
  const s = await makeApp(200, 100, PLUGINS);
  const particles = s.app.get(Particles);
  const effect = particles.effects.inline({
    max: 1,
    lifetime: 1,
    loop: false,
    bursts: [{ at: 0, count: 1 }],
    speed: 40,
    scale: 16,
  });
  const group = particles.control(effect, [
    { x: 40, y: 50, tint: 0xff0000 },
    { x: 160, y: 50, rotation: Math.PI, tint: 0x0000ff },
  ]);
  particles.burst(effect, { x: 100, y: 50, tint: 0x00ff00 });
  const read = async () => {
    s.frame();
    const { at } = await s.pixels();
    return [40, 60, 100, 140, 160].map((x) => at(x, 50));
  };
  const black = [0, 0, 0];
  const red = [255, 0, 0];
  const green = [0, 255, 0];
  const blue = [0, 0, 255];
  const alone = [black, black, green, black, black];
  group.sample(0.5);
  const advanced = await read();
  group.sample(0.5, false);
  const hidden = await read();
  group.sample(0);
  const rewound = await read();
  group.cancel();
  const cancelled = await read();
  check(
    "controlled copies seek, hide and cancel independently of their batch neighbor",
    close(advanced, [black, red, green, blue, black]) &&
      close(hidden, alone) &&
      close(rewound, [red, black, green, black, blue]) &&
      close(cancelled, alone),
    { advanced, hidden, rewound, cancelled },
  );
  s.dispose();
}

async function particleViews() {
  const s = await makeApp(240, 120, PLUGINS);
  const { world, render } = s;
  const particles = s.app.get(Particles);
  const inset = world.spawn();
  addTransform(world, inset, { x: 40, y: 60 });
  world.add(inset, Camera2D, { order: 1, viewportX: 0.5, viewportWidth: 0.5 });
  const square = {
    max: 1,
    lifetime: 2,
    loop: false,
    bursts: [{ at: 0, count: 1 }],
    scale: 16,
  };
  const effect = particles.effects.inline(square);
  const group = particles.control(effect, [
    { x: 40, y: 30, tint: 0xff0000 },
    { x: 160, y: 30, tint: 0x0000ff },
  ]);
  group.sample(0);
  particles.burst(effect, { x: 46, y: 30, tint: 0x00ff00, zIndex: 1 });
  particles.burst(effect, { x: 2000, y: 30, zIndex: 3 });
  const tail = particles.control(
    particles.effects.inline({
      ...square,
      lifetime: 0.6,
      speed: 120,
      blend: "screen",
      trail: { seconds: 1, width: 12 },
    }),
    [{ x: 20, y: 80, zIndex: 2 }],
  );
  const capture = () => {
    render.requestFrameDiagnostic();
    s.frame();
    const diagnostic = render.consumeFrameDiagnostic();
    if (!diagnostic?.planar) throw new Error("[pixels] missing planar diagnostic");
    return { planar: diagnostic.planar, stats: diagnostic.stats };
  };
  const read = async () => {
    const diagnostic = capture();
    const { at } = await s.pixels();
    return {
      ...diagnostic,
      order: [at(35, 30), at(43, 30), at(175, 30), at(183, 30)],
      trail: [at(60, 80), at(200, 80)],
    };
  };
  try {
    tail.sample(0.75); // Only the ribbon is still alive.
    const before = await read();
    tail.cancel();
    const after = await read();
    const expected = [
      [255, 0, 0],
      [0, 255, 0],
      [255, 0, 0],
      [0, 255, 0],
    ];
    check(
      "two cameras share live particles and preserve order when the inset clips one quad",
      [before, after].every(({ planar, stats, order }) => {
        const [main, detail] = planar.views;
        return (
          planar.particles === 4 &&
          planar.culledParticles === 1 &&
          stats.culled === 1 &&
          planar.views.length === 2 &&
          main?.camera === s.camera &&
          main.particlesInView === 3 &&
          (main.estimatedParticleCoveragePx ?? 0) > 0 &&
          main.particlesOutsideView === 0 &&
          detail?.camera === inset &&
          detail.particlesInView === 2 &&
          (detail.estimatedParticleCoveragePx ?? 0) > 0 &&
          detail.particlesOutsideView === 1 &&
          // The inset background is a separate full-frame submission.
          stats.draws === main.draws + detail.draws + 1 &&
          stats.vertices === main.vertices + detail.vertices + 6 &&
          close(order, expected)
        );
      }),
      { before, after },
    );
    check(
      "cancelling a ribbon leaves one shared batch of three quads per camera",
      before.planar.materialSwitches === 2 &&
        after.planar.materialSwitches === 0 &&
        before.planar.views.every(
          (v) => v.draws === 2 && v.materialSwitches === 1 && v.vertices > 18,
        ) &&
        after.planar.views.every(
          (v) => v.draws === 1 && v.materialSwitches === 0 && v.vertices === 18,
        ) &&
        before.trail.every((rgb) => rgb[0]! > 30) &&
        close(after.trail, [
          [0, 0, 0],
          [0, 0, 0],
        ]),
      { before, after },
    );
    const texture = targetTexture(s.assets, "particle-inset");
    world.set(s.camera, Camera2D, { layerMask: 1 });
    world.set(inset, Camera2D, { layerMask: 2 });
    world.add(inset, RenderTarget2D, {
      texture,
      width: 120,
      height: 120,
      clearAlpha: 0,
      everyFrames: 3,
    });
    await Effect.runPromise(s.assets.whenLoaded());
    const glow = particles.effects.inline({ ...square, blend: "add" });
    particles.burst(glow, { x: 40, y: 30, layer: 1 });
    particles.burst(effect, { x: 46, y: 30, layer: 1, zIndex: 1 });
    const updated = capture().planar.views;
    const held = capture().planar.views;
    const target = updated.find((v) => v.target === texture);
    const cached = held.find((v) => v.target === texture);
    check(
      "transparent target splits additive then normal, held target submits nothing",
      target?.camera === inset &&
        target.refreshed &&
        target.particlesInView === 2 &&
        target.draws === 2 &&
        target.vertices === 12 &&
        target.materialSwitches === 1 &&
        cached?.refreshed === false &&
        cached.draws === 0 &&
        cached.vertices === 0 &&
        cached.materialSwitches === 0 &&
        cached.particlesInView === 0 &&
        [updated, held].every((views) =>
          views.some(
            (v) =>
              v.camera === s.camera &&
              v.draws === 1 &&
              v.vertices === 18 &&
              v.particlesInView === 3,
          ),
        ),
      { updated, held },
    );
  } finally {
    s.dispose();
  }
}

/** A sprite between two emitters stays between them, also when the particles share one batch. */
async function spriteBetweenEmitters() {
  const s = await makeApp(200, 100, PLUGINS);
  const square = (tint: number): ParticleEffectDef => ({
    max: 1,
    lifetime: 1e6,
    loop: false,
    bursts: [{ at: 0, count: 1 }],
    scale: 40,
    color: [{ t: 0, color: `#${tint.toString(16).padStart(6, "0")}` }],
  });
  emitter(s, square(0xff0000), 60, 50, { zIndex: 0 });
  s.sprite("white", 80, 50, 40, 40, 1, { tint: 0x00ff00, zIndex: 1 });
  emitter(s, square(0x0000ff), 100, 50, { zIndex: 2 });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const { at, png } = await s.pixels();
  shots["particles-order"] = png;
  const seen = [at(50, 50), at(70, 50), at(90, 50), at(110, 50)];
  const expected = [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [0, 0, 255],
  ];
  const counts = s.app.get(Particles).views.map((v) => [v.count, v.visible, v.layer]);
  check("a sprite between two emitters is drawn between them", close(seen, expected), {
    seen,
    counts,
  });
  s.dispose();
}

/** Glowing particles add their own colour, as much of it as their alpha and the picture's say. */
async function additive(ownLight: boolean) {
  const s = await makeApp(200, 100, PLUGINS);
  if (ownLight) {
    const ambient = (layerMask: number) =>
      s.world.add(s.world.spawn(), AmbientLight2D, { layerMask, energy: 1 });
    ambient(1);
    ambient(2);
  }
  s.sprite("white", 100, 50, 200, 100, 0, { tint: 0x202020, zIndex: -1 });
  const glow = (texture: string): ParticleEffectDef => ({
    max: 1,
    lifetime: 1e6,
    loop: false,
    bursts: [{ at: 0, count: 1 }],
    color: [{ t: 0, color: "#804020" }],
    alpha: 0.5,
    textures: [texture],
    blend: "add",
  });
  emitter(s, glow("white"), 60, 50);
  emitter(s, glow("ball"), 140, 50);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const { at, png } = await s.pixels();
  const name = ownLight ? "on a layer with its own light" : "over an opaque picture";
  shots[`particles-additive-${ownLight}`] = png;
  const seen = [at(60, 50), at(140, 50), at(100, 50)];
  const expected = [
    [32 + 64, 32 + 32, 32 + 16],
    [32 + (64 * 220) / 255, 32 + (32 * 40) / 255, 32 + (16 * 30) / 255],
    [32, 32, 32],
  ];
  check(`additive particles ${name} add their colour times their alpha`, close(seen, expected), {
    seen,
  });
  s.dispose();
}

async function particleMaterials() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const s = await makeApp(320, 160, { ...PLUGINS, published });
  const { app, assets, render, world } = s;
  try {
    render.setQuality("high");
    const particles = app.get(Particles);
    const halves = assets.texture("halves.png");
    const white = assets.texture("white.png");
    const binding = (map: number, intensity: number, progress: number | "progress") =>
      particleMaterial(assets, TEST_SHARED_PLANAR, {
        map,
        uniforms: { intensity, progress, flow: 0 },
      });
    const bright = binding(halves, 1, "progress");
    const dim = binding(halves, 0.5, "progress");
    const other = binding(white, 1, 0);
    const square = {
      max: 1,
      lifetime: 1,
      loop: false,
      bursts: [{ at: 0, count: 1 }],
      speed: 0,
      scale: 32,
    };
    const effect = particles.effects.inline(square);
    const left = particles.control(effect, [
      { x: 36, y: 40, material: bright },
      { x: 86, y: 40, material: dim },
    ]);
    const middle = particles.control(effect, [{ x: 132, y: 40, material: other, tint: 0x0000ff }]);
    const right = particles.control(effect, [{ x: 150, y: 40, material: bright }]);
    left.sample(0.5);
    middle.sample(0);
    right.sample(0);
    await Effect.runPromise(assets.whenLoaded());
    const inspect = () => {
      render.requestFrameDiagnostic();
      s.frame();
      return render.consumeFrameDiagnostic()!.planar!.views[0]!;
    };
    const first = inspect();
    const image = await s.pixels();
    const colors = [28, 44, 78, 94, 125, 142, 158].map((x) => image.at(x, 40));
    check(
      "adjacent instances share one draw and split at each atlas map change",
      first.draws === 3 &&
        first.particlesInView === 4 &&
        close(colors, [
          [128, 0, 0],
          [0, 128, 0],
          [64, 0, 0],
          [0, 64, 0],
          [0, 0, 255],
          [255, 0, 0],
          [0, 255, 0],
        ]),
      { first, colors },
    );
    middle.sample(0, false);
    const joined = inspect();
    middle.sample(0);
    const split = inspect();
    check(
      "restoring the middle sampler retains this frame's overlap order",
      joined.draws === 1 &&
        split.draws === 3 &&
        close([(await s.pixels()).at(142, 40)], [[255, 0, 0]]),
      { joined, split },
    );
    const sprite = s.sprite("white.png", 200, 40, 32, 32, 0, { zIndex: 1 });
    world.add(sprite, Material, { shader: bright.shader, map: halves });
    setUniforms(world, sprite, Material, TEST_SHARED_PLANAR, {
      intensity: 1,
      progress: 0,
      flow: 0,
    });
    const source = emitter(s, square, 272, 40);
    world.add(source, Material, { shader: bright.shader, map: halves });
    setUniforms(world, source, Material, TEST_SHARED_PLANAR, {
      intensity: 0.75,
      progress: 0,
      flow: 0,
    });
    const behind = particles.control(effect, [{ x: 182, y: 40, zIndex: 0, material: other }]);
    const above = particles.control(effect, [
      { x: 218, y: 40, zIndex: 2, material: other, tint: 0x0000ff },
    ]);
    const tail = particles.control(
      particles.effects.inline({
        ...square,
        lifetime: 0.6,
        speed: 120,
        scale: 6,
        trail: { seconds: 1, width: 16 },
      }),
      [{ x: 20, y: 110, trailMaterial: binding(halves, 1, 0) }],
    );
    behind.sample(0);
    above.sample(0);
    tail.sample(0.75);
    await Effect.runPromise(assets.whenLoaded());
    inspect();
    const picture = await s.pixels();
    shots["particles-material"] = picture.png;
    const emitted = [264, 280].map((x) => picture.at(x, 40));
    check(
      "an entity emitter uses its Material and independent uniforms",
      close(emitted, [
        [191, 0, 0],
        [0, 191, 0],
      ]),
      emitted,
    );
    const overlap = [175, 191, 208].map((x) => picture.at(x, 40));
    const strip = [48, 56, 64, 72].map((x) => picture.at(x, 110));
    check(
      "one material drives a sprite, particle quads and a detached distance-mapped ribbon",
      close(overlap, [
        [255, 255, 255],
        [255, 0, 0],
        [0, 0, 255],
      ]) &&
        strip.every(([r, g]) => Math.max(r!, g!) > 15) &&
        strip.some(([r, g]) => r! > g!) &&
        strip.some(([r, g]) => g! > r!),
      { overlap, strip },
    );
    for (const play of [left, middle, right, behind, above, tail]) play.cancel();
    world.destroyImmediate(sprite);
    particles.clear(source);
    world.destroyImmediate(source);
    const clock = particleMaterial(
      assets,
      {
        name: "playback-clock",
        uniforms: {},
        fragment: "vec4 effect(vec2 uv) { return vec4(uTime, 0.0, 0.0, 1.0); }",
        wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(uTime, 0.0, 0.0, 1.0); }",
      },
      { uniforms: {} },
    );
    const early = particles.control(effect, [{ x: 40, y: 40, material: clock }]);
    const late = particles.control(effect, [{ x: 80, y: 40, material: clock }]);
    early.sample(0.25);
    late.sample(0.75);
    await Effect.runPromise(assets.whenLoaded());
    const together = inspect();
    const times = async () => {
      const { at } = await s.pixels();
      return [at(40, 40), at(80, 40)];
    };
    const advanced = await times();
    late.sample(0.5);
    inspect();
    const rewound = await times();
    check(
      "held and rewound material clocks share a single draw",
      together.draws === 1 &&
        close(advanced, [
          [64, 0, 0],
          [191, 0, 0],
        ]) &&
        close(rewound, [
          [64, 0, 0],
          [128, 0, 0],
        ]),
      { together, advanced, rewound },
    );
    early.cancel();
    late.cancel();
    const scene = targetTexture(assets, "earlier-particle-layer");
    const camera = world.spawn();
    addTransform(world, camera, { x: 300, y: 300 });
    world.add(camera, Camera2D, { order: -1, layerMask: 1 << 2, clearColor: 0x0080ff });
    world.add(camera, RenderTarget2D, { texture: scene, width: 32, height: 32 });
    const layered = particles.control(effect, [
      { x: 80, y: 80, tint: 0x00ff00 },
      { x: 96, y: 80, material: binding(scene, 1, 0) },
      { x: 112, y: 80, tint: 0xff0000 },
    ]);
    layered.sample(0);
    await Effect.runPromise(assets.whenLoaded());
    inspect();
    const mixed = await s.pixels();
    const sampled = [72, 88, 104, 120].map((x) => mixed.at(x, 80));
    check(
      "a completed scene sampler separates two plain runs at their authored positions",
      close(sampled, [
        [0, 255, 0],
        [0, 128, 255],
        [255, 0, 0],
        [255, 0, 0],
      ]),
      sampled,
    );
    world.set(camera, Camera2D, { layerMask: 1, clearColor: 0xff00ff });
    render.requestFrameDiagnostic();
    s.frame();
    const outside = render.consumeFrameDiagnostic()!.planar!.views.find((v) => v.target === scene);
    const refreshed = (await s.pixels("display")).at(88, 80);
    check(
      "a particle outside the target camera samples its refreshed color on screen",
      outside?.camera === camera &&
        outside.refreshed &&
        outside.particlesInView === 0 &&
        close([refreshed], [[255, 0, 255]]),
      { outside, refreshed },
    );
    world.set(camera, Transform2D, { x: 96, y: 80 });
    app.step(); // The next frame interpolates from this pose.
    let feedback = "";
    try {
      s.frame();
    } catch (error) {
      feedback = String(error);
    }
    check(
      "a planar material cannot read the target being drawn",
      feedback ===
        `Error: [render-pixi] target cycle: 2d camera ${camera} (target ${scene}) via energy (planar material, map) -> itself`,
      feedback,
    );
    layered.cancel();
    world.destroyImmediate(camera);
    const cloud = particles.effects.inline({
      ...square,
      scale: 3,
      max: 100,
      bursts: [{ at: 0, count: 100 }],
    });
    for (let i = 0; i < 20; i++) {
      particles.burst(cloud, { x: 15 + i * 15, y: 80, material: i % 2 ? bright : dim });
    }
    const many = inspect();
    check(
      "2,000 compatible shaded particles submit one instanced draw on high",
      many.particlesInView === 2000 && many.draws === 1 && many.vertices === 4 * 2000,
      many,
    );
  } finally {
    s.dispose();
  }
}

export const PARTICLE_SUITES: Record<string, () => Promise<unknown>> = {
  "particles-material": particleMaterials,
  "particles-batch": manyEmitters,
  "particles-controlled": controlledCopies,
  "particles-views": particleViews,
  "particles-order": spriteBetweenEmitters,
  "particles-additive": async () => {
    await additive(false);
    await additive(true);
  },
};
