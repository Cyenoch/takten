import { defineComponent, defineTag, With, f32, type EntityId } from "@takten/ecs";
import { defineRecordedCommand } from "@takten/replay";
import { AudioMixer } from "@takten/audio";
import type { PlatformApi } from "@takten/platform";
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

const RoomActor = defineTag("RoomActor");
export const roomInput = defineRecordedCommand("check.room");
export const ROOM = { empty: 1, sprites: 2, battle: 3 } as const;

const HALF_WIDTH = 600;
const HALF_HEIGHT = 340;

/** Moves the sprites and draws those further down in front, as in a game seen from above. */
export const driftPlugin: Plugin = {
  name: "check.drift",
  build(b) {
    b.component(Drift, RoomActor);
    b.use(roomInput.plugin);
    b.system("input", "check.room", (app) => {
      const { world } = app;
      const actors = world.query(With(RoomActor));
      return () => {
        const room = roomInput.read(world);
        if (!room) return;
        const camera = sceneEntity(world, "camera");
        if (camera === undefined) throw Error("the scene has no camera");
        actors.each((entity) => world.destroyImmediate(entity));
        for (const effect of [Bloom, ColorAdjust, Vignette])
          if (world.has(camera, effect)) world.remove(camera, effect);
        const spawn: Spawn = (x, y) => {
          const entity = world.spawn();
          world.addTag(entity, RoomActor);
          addTransform(world, entity, { x, y });
          return entity;
        };
        if (room === ROOM.sprites) addSprites(app, spawn, 2000);
        if (room === ROOM.battle) addFight(app, spawn, camera);
      };
    });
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

async function enterRoom(app: App, room: keyof typeof ROOM) {
  const display = app.get(Display);
  const step = app.stepIndex;
  roomInput.send(app.world, ROOM[room]);
  while (app.stepIndex === step) await display.drawn();
}

async function inRoom<T>(app: App, room: keyof typeof ROOM, run: () => Promise<T>) {
  try {
    await enterRoom(app, room);
    return await run();
  } finally {
    await enterRoom(app, "empty");
  }
}

/** Host observations are counted independently. A present or ready output cannot prove a human heard a sound. */
export async function measureRounds(
  app: App,
  platform: PlatformApi,
  progress: (text: string) => void,
): Promise<Result[]> {
  const display = app.get(Display);
  const assets = app.get(Assets);
  const render = app.get(Render);
  const mixer = app.get(AudioMixer);
  const sound = assets.asset("sound", "hit.wav");
  await display.run(assets.whenLoaded([sound]));
  const initial = app.world.stats().aliveCount;
  const off = render.collectStats();
  const started = platform.clock.now();
  const results: Result[] = [];
  let hidden = 0,
    returned = 0,
    taps = 0,
    recovered = 0;
  const stops = [
    off,
    platform.lifecycle.onHide(() => hidden++),
    platform.lifecycle.onShow(() => returned++),
    platform.input.onEvent((event) => {
      if (event.type === "pointerdown") taps++;
    }),
    platform.onOnline(() => recovered++),
  ];
  let offline = false;
  try {
    for (let i = 1; i <= 20; i++) {
      const start = platform.clock.now();
      const baseline = { hidden, returned, taps, recovered };
      progress("Room " + i + " / 20 · Tap once after returning");
      const entry = await inRoom(app, "battle", async () => {
        const first = platform.clock.now() - start;
        const upload = render.stats.uploadBytes;
        while (platform.clock.now() - start < 30_000) {
          if (!platform.online.value) offline = true;
          await display.drawn();
        }
        return { first, upload };
      });
      const voice = mixer.play(sound);
      await display.drawn();
      const playing = mixer.isPlaying(voice);
      mixer.stop(voice);
      await display.drawn();
      const alive = app.world.stats().aliveCount;
      const observations = {
        ...entry,
        step: app.stepIndex,
        hash: app.world.stateHash(),
        alive,
        initial,
        assets: assets.retainedBytes(),
        textures: render.stats.textureBytes,
        targets: render.stats.targetBytes,
        hidden: hidden - baseline.hidden,
        returned: returned - baseline.returned,
        taps: taps - baseline.taps,
        recovered: recovered - baseline.recovered,
        playing,
        released: !mixer.isPlaying(voice),
      };
      results.push({
        state: alive !== initial || !observations.released ? "FAIL" : "INFO",
        name: "room " + i,
        text: JSON.stringify(observations),
      });
    }
    results.push({
      state: offline && recovered > 0 && hidden > 0 && returned === hidden ? "INFO" : "SKIP",
      name: "host recovery",
      text: JSON.stringify({
        elapsedMs: platform.clock.now() - started,
        offline,
        recovered,
        hidden,
        returned,
        taps,
      }),
    });
    return results;
  } finally {
    for (const stop of stops) stop();
  }
}

/** Frame times without a load, with many sprites, and with everything at once. */
export async function measureLoads(app: App): Promise<Result[]> {
  const render = app.get(Render);
  const display = app.get(Display);
  const loads = [
    ["empty", "empty"],
    ["2000 sprites", "sprites"],
    ["fight", "battle"],
  ] as const;
  const results: Result[] = [];
  const stopCounting = render.collectStats();
  try {
    for (const [name, room] of loads) {
      await inRoom(app, room, async () => {
        const cold = {
          uploadBytes: render.stats.uploadBytes,
          programs: render.stats.programsCompiled,
        };
        await display.record(WARM_UP);
        const { between, game } = await display.record(MEASURED);
        const { draws, passes, textureBytes, targetBytes } = render.stats;
        results.push({
          state: "INFO",
          name: "frames, " + name,
          text: `cold ${JSON.stringify(cold)}, warm between ${spread(between)} ms, game ${spread(game)} ms, ${draws} draws, ${passes} passes, ${((textureBytes + targetBytes) / 1e6).toFixed(1)} MB`,
        });
      });
    }
  } finally {
    stopCounting();
  }
  return results;
}
