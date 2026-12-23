import { Camera2D } from "@takten/camera";
import {
  ParticleEmitter,
  Particles,
  particlesPlugin,
  type ParticleEffectDef,
} from "@takten/particles";
import { AmbientLight2D } from "@takten/light2d";
import { RenderTarget2D, targetTexture } from "@takten/render";
import { addTransform } from "@takten/transform";
import { Effect } from "effect";

import { pixiParticles } from "../src/index";
import { check, close, median, shots } from "./report";
import { makeApp, type Scene } from "./scene";

const PLUGINS = { plugins: [particlesPlugin(), pixiParticles()] };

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
          main.particlesOutsideView === 0 &&
          detail?.camera === inset &&
          detail.particlesInView === 2 &&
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

export const PARTICLE_SUITES: Record<string, () => Promise<unknown>> = {
  "particles-batch": manyEmitters,
  "particles-controlled": controlledCopies,
  "particles-views": particleViews,
  "particles-order": spriteBetweenEmitters,
  "particles-additive": async () => {
    await additive(false);
    await additive(true);
  },
};
