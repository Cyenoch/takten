import {
  ParticleEmitter,
  Particles,
  particlesPlugin,
  type ParticleEffectDef,
} from "@takten/particles";
import { AmbientLight2D } from "@takten/light2d";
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
  for (let i = 0; i < 600; i++) {
    s.frame();
    // Until the browser has compiled the code.
    if (i < 300) continue;
    draws.push(s.render.stats.draws);
    ms.push(draw.lastMs);
  }
  stop();
  const views = s.app.get(Particles).views;
  const result = {
    draws: median(draws),
    // Timers in browsers are coarse: the mean of many frames.
    drawMs: +(ms.reduce((sum, v) => sum + v, 0) / ms.length).toFixed(3),
    particles: views.reduce((n, v) => n + v.count, 0),
  };
  check(
    "20 emitters of 100 particles with one image: at most 2 draw calls",
    result.draws <= 2,
    result,
  );
  s.dispose();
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
  "particles-order": spriteBetweenEmitters,
  "particles-additive": async () => {
    await additive(false);
    await additive(true);
  },
};
