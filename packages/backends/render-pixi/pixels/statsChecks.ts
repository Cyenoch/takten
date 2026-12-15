import { Camera2D } from "@takten/camera";
import { AmbientLight2D, LightOccluder2D, PointLight2D } from "@takten/light2d";
import { defineEffect, ParticleEmitter, Particles, particlesPlugin } from "@takten/particles";
import { Bloom, RenderTarget2D, targetTexture } from "@takten/render";
import { addTransform, Transform2D } from "@takten/transform";
import { Effect } from "effect";
import { Container, Graphics, Sprite as PixiSprite, Texture } from "pixi.js";

import { pixiParticles, type PixiRender } from "../src/index";
import { createOracle } from "./gpuOracle";
import { check } from "./report";
import { BACKEND, makeApp, type Scene, type SceneOptions } from "./scene";

/** Plays a scene for some frames and compares `stats` of each with the calls of that frame. */
async function compare(
  name: string,
  options: SceneOptions,
  setup: (s: Scene) => void | ((frame: number) => void),
) {
  const oracle = createOracle();
  const s = await makeApp(400, 300, options);
  const [watched, method] =
    BACKEND === "webgpu"
      ? [s.devices.at(-1) as GPUDevice, "createBuffer"]
      : [s.canvas.getContext("webgl2") as WebGL2RenderingContext, "drawElements"];
  const calls = () => (watched as unknown as Record<string, unknown>)[method];
  const before = calls();
  const stop = s.render.collectStats();
  const move = setup(s);
  await Effect.runPromise(s.assets.whenLoaded());
  const wrong: object[] = [];
  let last = {};
  for (let i = 0; i < 6; i++) {
    move?.(i);
    s.app.stepN(1);
    oracle.restart();
    s.app.frame(0);
    const expected = oracle.expected();
    const { drawn: _drawn, culled: _culled, ...got } = s.render.stats;
    last = got;
    if (JSON.stringify(got) !== JSON.stringify({ ...got, ...expected })) {
      wrong.push({ frame: i, got, expected });
    }
  }
  check(`stats are the calls of the GPU's API: ${name}`, wrong.length === 0, wrong[0] ?? last);
  stop();
  s.app.frame(0);
  check(
    `stats cost nothing after the last collector: ${name}`,
    calls() === before && Object.values(s.render.stats).every((v) => v === 0),
    s.render.stats,
  );
  s.dispose();
  oracle.stop();
}

const movingSpritesAndMask = () =>
  compare("300 moving sprites and a mask", {}, (s) => {
    const sprites = Array.from({ length: 300 }, (_, i) =>
      s.sprite(i % 3 ? "white" : "quad", (i * 37) % 400, (i * 53) % 300, 16, 16),
    );
    (s.render as PixiRender).addSync(({ layers }) => {
      const masked = new Container();
      const mask = new Graphics().circle(0, 0, 40).fill(0xffffff);
      masked.addChild(new PixiSprite(Texture.WHITE), mask);
      masked.mask = mask;
      layers[1]?.addChild(masked);
      return { update() {}, dispose() {} };
    });
    return (frame) =>
      sprites.forEach((e, i) => s.world.setField(e, Transform2D, "x", (i * 37 + frame * 5) % 400));
  });

const particles = () =>
  compare("particles", { plugins: [particlesPlugin(), pixiParticles()] }, (s) => {
    s.sprite("quad", 200, 150, 64, 64);
    const effect = defineEffect({
      max: 200,
      lifetime: 2,
      loop: true,
      rate: 400,
      spread: Math.PI,
      speed: [20, 80],
    });
    const e = s.world.spawn();
    addTransform(s.world, e, { x: 200, y: 150 });
    s.world.add(e, ParticleEmitter, {
      effect: s.app.get(Particles).effects.inline(effect),
      layer: 1,
    });
  });

const lightsAndTargets = () =>
  compare("shadow lights, bloom and a render target, with MSAA", { antialias: true }, (s) => {
    s.render.setQuality("high");
    s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
    s.sprite("target:small", 350, 50, 64, 64, 1);
    const cam = s.world.spawn();
    addTransform(s.world, cam, { x: 200, y: 150 });
    s.world.add(cam, Camera2D, { order: -5 });
    const texture = targetTexture(s.assets, "small");
    s.world.add(cam, RenderTarget2D, { texture, width: 64, height: 64 });
    s.world.add(s.camera, Bloom);
    s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x202020 });
    const lamp = s.world.spawn();
    addTransform(s.world, lamp, { x: 100, y: 150 });
    s.world.add(lamp, PointLight2D, { range: 180, castShadows: true });
    const wall = s.world.spawn();
    addTransform(s.world, wall, { x: 260, y: 150 });
    s.world.add(wall, LightOccluder2D, {
      pointCount: 4,
      points: [-10, -30, 10, -30, 10, 30, -10, 30],
    });
    return (frame) => s.world.setField(lamp, Transform2D, "x", 100 + frame * 10);
  });

export const STATS_SUITES: Record<string, () => Promise<unknown>> = {
  "stats-sprites": movingSpritesAndMask,
  "stats-particles": particles,
  "stats-lights": lightsAndTargets,
};
