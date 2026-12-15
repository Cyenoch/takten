import { defineComponent, f32, type EntityId } from "@takten/ecs";
import { Assets } from "@takten/assets";
import type { App, Plugin } from "@takten/core";
import { AmbientLight2D, LightOccluder2D, PointLight2D } from "@takten/light2d";
import { ParticleEmitter, Particles, defineEffect } from "@takten/particles";
import { Bloom, ColorAdjust, Render, Vignette } from "@takten/render";
import { sceneEntity } from "@takten/scene/runtime";
import { Sprite } from "@takten/sprite";
import { setText, Text2D } from "@takten/text";
import { addTransform, Transform2D } from "@takten/transform";

import { Display } from "./display";
import { spread, type Result } from "./results";

const Drift = defineComponent("Drift", { vx: f32(0), vy: f32(0) });

const HALF_WIDTH = 600;
const HALF_HEIGHT = 340;

/** Moves the sprites and draws those further down in front, as in a game seen from above. */
export const driftPlugin: Plugin = {
  name: "check.drift",
  build(b) {
    b.component(Drift);
    b.system("update", "check.drift", ({ world }) => {
      const moving = world.query(Drift, Transform2D, Sprite);
      return (_world, dt) => {
        moving.each((_entity, drift, at, sprite) => {
          at.x += drift.vx * dt;
          at.y += drift.vy * dt;
          if (Math.abs(at.x) > HALF_WIDTH) drift.vx = -Math.sign(at.x) * Math.abs(drift.vx);
          if (Math.abs(at.y) > HALF_HEIGHT) drift.vy = -Math.sign(at.y) * Math.abs(drift.vy);
          sprite.zIndex = Math.round(at.y);
        });
      };
    });
  },
};

type Spawn = (x: number, y: number) => EntityId;

function addSprites(app: App, spawn: Spawn, count: number) {
  const { world } = app;
  const texture = app.get(Assets).texture("dot.png");
  for (let i = 0; i < count; i++) {
    const sprite = spawn(
      world.rng.nextRange(-HALF_WIDTH, HALF_WIDTH),
      world.rng.nextRange(-HALF_HEIGHT, HALF_HEIGHT),
    );
    world.add(sprite, Sprite, { texture, tint: world.rng.nextInt(0x404040, 0xffffff) });
    world.add(sprite, Drift, {
      vx: world.rng.nextRange(-120, 120),
      vy: world.rng.nextRange(-120, 120),
    });
  }
}

const FIRE = defineEffect({
  max: 64,
  lifetime: [0.5, 1],
  rate: 60,
  spread: 0.6,
  speed: [60, 160],
  gravity: [0, -120],
  color: [
    { t: 0, color: "#ffd080" },
    { t: 1, color: "#ff300000" },
  ],
  textures: ["dot.png"],
  blend: "add",
});

/** What a fight of a game has at once. */
function addFight(app: App, spawn: Spawn, camera: EntityId): void {
  const { world } = app;
  addSprites(app, spawn, 600);
  world.add(spawn(0, 0), AmbientLight2D, { color: 0x405080 });
  for (let i = 0; i < 8; i++) {
    const x = (i - 3.5) * 150;
    const y = i % 2 === 0 ? -160 : 160;
    world.add(spawn(x, y), PointLight2D, { color: 0xffc080, range: 260, castShadows: true });
    const points = [-14, -14, 14, -14, 14, 14, -14, 14];
    world.add(spawn(x + 60, y), LightOccluder2D, { pointCount: 4, points });
    world.add(spawn(x, y), ParticleEmitter, { effect: app.get(Particles).effects.inline(FIRE) });
  }
  for (let i = 0; i < 40; i++) {
    const label = spawn(((i % 8) - 3.5) * 150, (Math.floor(i / 8) - 2) * 130);
    world.add(label, Text2D, { size: 20 });
    setText(world, label, `Label ${i}`);
  }
  world.add(camera, Bloom, { intensity: 0.4 });
  world.add(camera, ColorAdjust, { contrast: 1.05 });
  world.add(camera, Vignette, { strength: 0.2 });
}

/** Seconds that are not measured: images, programs and characters arrive on the GPU. */
const WARM_UP = 1;
const MEASURED = 5;

/** Frame times without a load, with many sprites, and with everything at once. */
export async function measureLoads(app: App): Promise<Result[]> {
  const { world } = app;
  const render = app.get(Render);
  const display = app.get(Display);
  const camera = sceneEntity(world, "camera");
  if (camera === undefined) throw new Error("the scene has no camera");
  const loads: [string, (spawn: Spawn) => void][] = [
    ["empty", () => {}],
    ["2000 sprites", (spawn) => addSprites(app, spawn, 2000)],
    ["fight", (spawn) => addFight(app, spawn, camera)],
  ];
  const results: Result[] = [];
  const stopCounting = render.collectStats();
  for (const [name, fill] of loads) {
    const own: EntityId[] = [];
    fill((x, y) => {
      const entity = world.spawn();
      addTransform(world, entity, { x, y });
      own.push(entity);
      return entity;
    });
    await display.record(WARM_UP);
    const { between, game } = await display.record(MEASURED);
    const { draws, passes, textureBytes, targetBytes } = render.stats;
    const megabytes = ((textureBytes + targetBytes) / 1e6).toFixed(1);
    results.push({
      state: "INFO",
      name: `frames, ${name}`,
      text: `between ${spread(between)} ms, game ${spread(game)} ms, ${draws} draws, ${passes} passes, ${megabytes} MB`,
    });
    for (const entity of own) world.destroyImmediate(entity);
    for (const effect of [Bloom, ColorAdjust, Vignette]) {
      if (world.has(camera, effect)) world.remove(camera, effect);
    }
  }
  stopCounting();
  return results;
}
