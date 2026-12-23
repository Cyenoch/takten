import { Effect, Exit, Scope } from "effect";
import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { silentAudio } from "@takten/audio-silent";
import { cameraPlugin, camera3D, Camera3D } from "@takten/camera";
import { createApp, FRAME_ORDER } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineEvent, type World } from "@takten/ecs";
import { Collider2D, Physics2D, physics2dPlugin } from "@takten/physics2d";
import { builtinPhysics2d } from "@takten/physics2d-builtin";
import { headlessRender, RenderTarget2D } from "@takten/render";
import {
  addTransform,
  addTransform3D,
  Transform2D,
  Transform3D,
  transform3D,
  transformPlugin,
} from "@takten/transform";
import {
  audioPlugin,
  AudioMixer,
  AudioListener2D,
  AudioSource2D,
  DEFAULT_BUSES,
  emitSound,
  type AudioPluginOptions,
} from "./index";
import { AudioSource3D, AudioListener3D, emitSound3D, spatialAudio3D } from "./spatial3d";

function setup(
  options: Partial<AudioPluginOptions> = {},
  script?: (world: World, sound: number) => void,
  trace = silentAudio(),
) {
  const builder = createApp({ rollback: true, maxEntities: 64, presentationEntities: 64 })
    .use(assetsPlugin)
    .use(transformPlugin)
    .use(cameraPlugin)
    .use(transform3D())
    .use(camera3D())
    .use(headlessRender({ size: { width: 640, height: 360, pixelRatio: 1 } }));
  if (options.obstruction) builder.use(physics2dPlugin({ backend: builtinPhysics2d() }));
  const app = buildTestApp(
    builder
      .use(
        audioPlugin({
          spatial3D: spatialAudio3D,
          sounds: { "hit.wav": { limit: false } },
          ...options,
          backend: trace,
        }),
      )
      .system("update", "cue", (app) => {
        const sound = app.get(Assets).asset("sound", "hit.wav");
        return (world) => script?.(world, sound);
      }),
  );
  const sound = app.get(Assets).asset("sound", "hit.wav");
  trace.clear();
  return {
    app,
    world: app.world,
    mixer: app.get(AudioMixer),
    sound,
    trace,
    starts: () => trace.calls.filter((c) => c.type === "start"),
  };
}
const position = { x: 4, y: 0, z: 0 };
const right = { x: 1, y: 0, z: 0 };
const range = { minDistance: 2, maxDistance: 6 };
function planar(world: World, x = 0, y = 0) {
  const entity = world.spawn();
  addTransform(world, entity, { x, y });
  return entity;
}
function actor(world: World, x = 0) {
  const entity = world.spawn();
  addTransform3D(world, entity, { x });
  return entity;
}

test("3D distance, overhead, rigid orientation and coincidence are independent of planar ears", () => {
  const { app, world, mixer, sound, starts } = setup();
  world.add(planar(world, 800), AudioListener2D);
  mixer.playAt3D(sound, position, range);
  const ear = actor(world);
  world.add(ear, AudioListener3D);
  app.frame(0);
  mixer.playAt3D(sound, position, range);
  mixer.playAt3D(sound, { x: 0, y: 4, z: 0 }, range);
  mixer.playAt3D(sound, { x: 0, y: 0, z: 0 }, range);
  expect(mixer.playAt3D(sound, { x: 0, y: 6, z: 0 }, range)).toBeUndefined();
  world.set(ear, Transform3D, { qy: 1, qw: 0 });
  app.frame(0);
  mixer.playAt3D(sound, position, range);
  expect(starts()).toMatchObject([
    { volume: 1, pan: 0 },
    { volume: 0.5, pan: 1 },
    { volume: 0.5, pan: 0 },
    { volume: 1, pan: 0 },
    { volume: 0.5, pan: -1 },
  ]);
  for (const minDistance of [NaN, -1, 6, Infinity]) {
    expect(() => mixer.playAt3D(sound, position, { minDistance, maxDistance: 6 })).toThrow(
      /minDistance/,
    );
    expect(() => emitSound3D(world, sound, { at: position, minDistance, maxDistance: 6 })).toThrow(
      /minDistance/,
    );
  }
  expect(() => mixer.playAt(sound, position, { maxDistance: Infinity })).toThrow(/maxDistance/);
  expect(() =>
    mixer.setListenerPoses3D([{ seat: 1, ...position, right: { x: 2, y: 0, z: 0 } }]),
  ).toThrow(/unit/);
  world.set(ear, Transform3D, { scaleX: 2 });
  app.frame(0);
  expect(() => mixer.playAt3D(sound, position)).toThrow(/rigid/);
});

for (const count of [2, 4])
  test(`${count} seats share a single winning viewport for events, immediate and following sources`, () => {
    const { app, world, mixer, sound, starts } = setup({}, (w, id) =>
      emitSound3D(w, id, { at: position, ...range }),
    );
    const ears = Array.from({ length: count }, (_, i) => {
      const entity = actor(world, i === 0 ? 0 : i === 1 ? 8 : 100 * i);
      world.add(entity, AudioListener3D, { viewportCenterX: i === 0 ? 0.25 : 0.75 });
      return entity;
    });
    mixer.listenTo3D(ears.reverse(), "viewport-pan");
    world.add(actor(world, 4), AudioSource3D, { sound, ...range });
    app.frame(1 / 60);
    mixer.playAt3D(sound, position, range);
    expect(starts()).toHaveLength(3);
    for (const call of starts()) {
      expect(call.pan).toBeCloseTo(0.325);
      expect(call.volume).toBe(0.5);
    }
    expect(mixer.inspectSources()).toMatchObject([
      { disposition: "playing", location: { listener: { entity: ears.at(-1) } } },
    ]);
  });

test("a selected displayed camera and held texture use full world identity and release a lost lock", () => {
  const { app, world, mixer, sound, starts } = setup();
  const camera = actor(world);
  const other = actor(app.presentation, 8);
  expect(camera).toBe(other);
  world.add(camera, Camera3D);
  app.presentation.add(other, Camera3D);
  app.presentation.add(other, RenderTarget2D, { texture: 4, everyFrames: 0 });
  mixer.listenToViews([{ world: "game", camera }]);
  app.frame(0);
  mixer.playAt3D(sound, position);
  mixer.listenToViews([{ world: "presentation", camera, destination: 4 }]);
  mixer.playAt3D(sound, position);
  app.presentation.set(other, Transform3D, { x: 0 });
  app.frame(0);
  mixer.playAt3D(sound, position);
  app.presentation.set(other, RenderTarget2D, { everyFrames: 1 });
  app.frame(0);
  mixer.playAt3D(sound, position);
  expect(starts().map((c) => c.pan)).toEqual([1, -1, -1, 1]);
  app.presentation.destroyImmediate(other);
  app.frame(0);
  expect(mixer.playAt3D(sound, position)).toBeUndefined();
  mixer.listenToViews(null);
  const listener = actor(world, 8);
  world.add(listener, AudioListener3D);
  const shown = actor(app.presentation);
  app.presentation.add(shown, AudioListener3D);
  app.frame(0);
  mixer.playAt3D(sound, position);
  mixer.listenTo3D([shown], "nearest", "presentation");
  app.presentation.destroyImmediate(shown);
  const replacement = actor(app.presentation, 2);
  app.presentation.add(replacement, AudioListener3D);
  app.frame(0);
  expect(mixer.playAt3D(sound, position)).toBeUndefined();
  mixer.listenTo3D(null, "nearest", "presentation");
  app.presentation.destroyImmediate(replacement);
  app.frame(0);
  mixer.playAt3D(sound, position);
  expect(
    starts()
      .slice(-2)
      .map((c) => c.pan),
  ).toEqual([1, -1]);
});

test("submitted seats replace cached ears immediately, copy values and expire on frame and restore", () => {
  const { app, world, mixer, sound, starts } = setup();
  const left = planar(world, -50),
    other = planar(world, 50);
  for (const entity of [left, other]) world.add(entity, AudioListener2D, { panDistance: 50 });
  mixer.listenToMany([other, left]);
  const at = { x: 0, y: 0 };
  mixer.playAt(sound, at);
  const pose = { x: -25, y: 0, seat: 0, panDistance: 50 };
  mixer.setListenerPoses([pose]);
  pose.x = 50;
  mixer.playAt(sound, at);
  mixer.setListenerPoses([pose]);
  mixer.playAt(sound, at);
  mixer.setListenerPoses3D([{ ...position, x: 6, seat: 0, right }]);
  mixer.playAt3D(sound, position);
  mixer.setListenerPoses3D([{ ...position, x: 0, seat: 0, right }]);
  mixer.playAt3D(sound, position);
  app.frame(0);
  mixer.playAt(sound, at);
  mixer.setListenerPoses([{ ...pose, x: -50 }]);
  world.restore(world.snapshot());
  mixer.playAt(sound, at);
  expect(starts().map((c) => c.pan)).toEqual([-1, 0.5, -1, -1, 1, -1, -1]);
});

test("virtual loops retain variant and rate through a pause and a stolen slot", () => {
  const level = { duration: 4, delay: 0.1, gain: 1 };
  const { app, world, mixer, sound, starts } = setup({
    maxVoices: 1,
    sounds: { "hit.wav": { others: ["alt.wav"], maxConcurrent: 1 } },
    levels: { "hit.wav": level, "alt.wav": level },
  });
  app.get(Assets).asset("sound", "alt.wav");
  world.add(planar(world), AudioListener2D);
  const source = planar(world);
  world.add(source, AudioSource2D, { sound, minDistance: 0, maxDistance: 10 });
  app.frame(0);
  world.set(source, Transform2D, { x: 20 });
  app.frame(1);
  expect(mixer.inspectSources()[0]?.disposition).toBe("virtual");
  mixer.setPlaybackRate(DEFAULT_BUSES.sfx, 2);
  app.frame(1);
  app.setExecutionPhase("paused_idle");
  app.frame(1);
  app.setExecutionPhase("playing");
  world.set(source, Transform2D, { x: 0 });
  app.step();
  app.frame(0);
  expect(starts()[1]).toMatchObject({ path: starts()[0]!.path, from: 3, pitch: 2 });
  const stolen = mixer.play(app.get(Assets).asset("sound", "ui.wav"), { loop: true, priority: 2 });
  app.frame(0.25);
  expect(mixer.inspectSources()[0]?.disposition).toBe("virtual");
  mixer.stop(stolen);
  app.frame(0.5);
  expect(starts().at(-1)).toMatchObject({ path: starts()[0]!.path, from: 0.5 });
  expect(mixer.isPlaying(mixer.play(sound, { loop: true, priority: 3 }))).toBe(false);
});

test("planar solids exclude sensors, endpoints and other layers and glide only the blocked voice", () => {
  const { app, world, sound, mixer, trace } = setup({ obstruction: { planar: Physics2D } });
  const listener = planar(world);
  world.add(listener, AudioListener2D);
  world.add(listener, Collider2D);
  world.add(planar(world, 20), Collider2D, { isSensor: true });
  world.add(planar(world, 40), Collider2D, { layer: 2 });
  const wall = planar(world, 60);
  world.add(wall, Collider2D);
  for (const x of [100, -100, 0]) {
    const entity = planar(world, x);
    if (x) world.add(entity, Collider2D);
    world.add(entity, AudioSource2D, { sound, occludedGain: 0.25, layers: 1 });
  }
  app.frame(0);
  expect(mixer.inspectSources().map((s) => s.obstruction.status)).toEqual([
    "uncommitted",
    "uncommitted",
    "disabled",
  ]);
  app.step();
  app.frame(0);
  expect(mixer.inspectSources().map((s) => s.obstruction)).toMatchObject([
    { status: "blocked", obstacle: wall, gain: 0.25 },
    { status: "clear" },
    { status: "disabled" },
  ]);
  world.set(wall, Transform2D, { y: 100 });
  app.step();
  app.frame(0);
  expect(trace.calls.filter((c) => c.type === "set")).toMatchObject([
    { volume: 0.25, seconds: 0.05 },
    { volume: 1, seconds: 0.05 },
  ]);
});

test("one ray rotates across three loops under event bursts, invalidating hits on replacement and restore", () => {
  const obstruction = { occludedGain: 0.25 };
  const { world, app, mixer, sound } = setup(
    { obstruction: { planar: Physics2D, budget: 1, maxAge: 1 } },
    (w, id) => {
      for (let i = 0; i < 10; i++) emitSound(w, id, { at: { x: 100, y: 0 }, obstruction });
    },
  );
  world.add(planar(world), AudioListener2D);
  world.add(planar(world, 50), Collider2D);
  const sources = [80, 90, 100].map((x) => {
    const entity = planar(world, x);
    world.add(entity, AudioSource2D, { sound, ...obstruction });
    return entity;
  });
  const serviced = [];
  for (let i = 0; i < 3; i++) {
    app.frame(1 / 60);
    serviced.push(
      ...mixer
        .inspectSources()
        .filter((s) => s.obstruction.age === 0)
        .map((s) => s.entity),
    );
    expect(mixer.lastObstruction?.status).toBe("deferred");
  }
  expect(serviced).toEqual(sources);
  expect(mixer.inspectSources()[0]?.obstruction).toMatchObject({
    status: "deferred",
    age: 2,
    gain: 1,
  });
  world.restore(world.snapshot());
  app.frame(0);
  expect(mixer.inspectSources().filter((s) => s.obstruction.obstacle)).toHaveLength(1);
  const ear = planar(world, 125);
  world.add(ear, AudioListener2D);
  mixer.listenTo(ear);
  world.remove(sources[0]!, AudioSource2D);
  world.add(sources[0]!, AudioSource2D, { sound, ...obstruction });
  app.frame(0);
  expect(mixer.inspectSources().every((s) => s.obstruction.gain === 1)).toBe(true);
});

test("changing ears discards a wall hit without taking another loop's turn", () => {
  const { app, world, mixer, sound } = setup({ obstruction: { planar: Physics2D, budget: 1 } });
  for (const x of [-100, 100]) world.add(planar(world, x), AudioListener2D);
  world.add(planar(world, -50), Collider2D);
  const loops = [-5, -5, 75].map((x) => {
    const entity = planar(world, x);
    world.add(entity, AudioSource2D, { sound, occludedGain: 0.25 });
    return entity;
  });
  const turns = [];
  for (let frame = 0; frame < 14; frame++) {
    for (const entity of loops.slice(0, 2))
      world.set(entity, Transform2D, { x: frame % 2 ? 5 : -5 });
    app.step();
    app.frame(0);
    const sources = mixer.inspectSources();
    const measured = sources.filter((s) => s.obstruction.age === 0);
    expect(measured).toHaveLength(1);
    turns.push(measured[0]!.entity);
    if (frame % 2) expect(sources.every((s) => s.obstruction.gain === 1)).toBe(true);
  }
  expect(turns).toEqual(Array.from({ length: 14 }, (_, i) => loops[i % 3]!));
});

test.each(["onceEvent", "before views"])(
  "a fade started in %s gets its full duration after a long frame",
  (when) => {
    const trace = silentAudio();
    const Fade = defineEvent("Fade", () => ({}));
    const app = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(transformPlugin)
        .use(audioPlugin({ backend: trace }))
        .event(Fade)
        .system("update", "fade", (app) => (world) => {
          if (app.stepIndex === 0 && when === "onceEvent") world.events.emit(Fade, () => {});
        })
        .presentationFrame(
          "director",
          (app) =>
            ({ steps }) => {
              if (when === "before views" && steps && app.stepIndex === steps) startFade();
            },
          FRAME_ORDER.views - 10,
        ),
    );
    const mixer = app.get(AudioMixer);
    const startFade = () => mixer.enter({ sfx: { volume: 0 } }, 0.06);
    app.onceEvent(Fade, () => 0, startFade);
    const sound = app.get(Assets).asset("sound", "hit.wav");
    app.world.add(planar(app.world), AudioSource2D, { sound });
    app.frame(0);
    trace.clear();
    app.frame(0.08);
    expect(trace.calls).toContainEqual({
      type: "bus",
      bus: DEFAULT_BUSES.sfx,
      gain: 0,
      seconds: 0.06,
    });
    expect(trace.calls.some((c) => c.type === "stop")).toBe(false);
    expect(mixer.inspectSources()[0]).toMatchObject({ disposition: "playing", gain: 1 });
    app.frame(0.03);
    expect(mixer.inspectSources()[0]?.gain).toBeCloseTo(0.5);
    app.frame(0.03);
    expect(mixer.inspectSources()[0]?.disposition).toBe("virtual");
    expect(trace.calls.filter((c) => c.type === "stop")).toHaveLength(1);
  },
);

test("a snapshot keeps following voices until their bus reaches silence", () => {
  const { app, world, mixer, sound, trace, starts } = setup();
  world.add(planar(world), AudioSource2D, { sound });
  world.add(actor(world), AudioSource3D, { sound });
  app.frame(0);
  const fade = mixer.enter({ sfx: { volume: 0 } }, 1);
  app.frame(0.5);
  expect(mixer.inspectSources()).toMatchObject([
    { disposition: "playing", gain: 0.5 },
    { disposition: "playing", gain: 0.5 },
  ]);
  expect(trace.calls.some((c) => c.type === "stop")).toBe(false);
  fade.leave(1);
  app.frame(0.5);
  expect(mixer.inspectSources()[0]?.gain).toBe(0.75);
  const master = mixer.enter({ master: { volume: 0 } }, 1);
  app.frame(0.5);
  expect(mixer.inspectSources()[0]?.gain).toBe(0.5);
  app.frame(0.5);
  expect(mixer.inspectSources().map((s) => s.disposition)).toEqual(["virtual", "virtual"]);
  master.leave(0);
  app.frame(0);
  expect(starts().map((s) => s.from)).toEqual([0, 0, 2, 2]);
});

test("a user mute cuts a pending fade only on the affected bus", () => {
  const { app, world, mixer, sound } = setup();
  world.add(planar(world), AudioSource2D, { sound });
  app.frame(0);
  mixer.enter({ sfx: { volume: 0 } }, 1);
  app.frame(0.25);
  mixer.setMuted(DEFAULT_BUSES.music, true);
  expect(mixer.inspectSources()[0]?.gain).toBe(0.75);
  mixer.setMuted(DEFAULT_BUSES.sfx, true);
  app.frame(0);
  expect(mixer.inspectSources()[0]).toMatchObject({ disposition: "virtual", gain: 0 });
});

test("a continuous view hears this draw, including a camera that moves across the sound", () => {
  const { app, world, mixer, sound, starts, trace } = setup();
  const camera = actor(world);
  world.add(camera, Camera3D);
  mixer.listenToViews([{ world: "game", camera }]);
  world.add(actor(world, 4), AudioSource3D, { sound });
  app.frame(0);
  expect(starts()).toMatchObject([{ pan: 1 }]);
  world.set(camera, Transform3D, { x: 8 });
  app.frame(0);
  expect(mixer.inspectSources()[0]?.location.pan).toBe(-1);
  expect(trace.calls.at(-1)).toMatchObject({ type: "set", pan: -1 });
});

test("mixed bursts share UI and source slots, cue and group windows, while music continues", async () => {
  const { app, world, mixer, sound, trace } = setup({
    maxVoices: 2,
    sounds: {
      "hit.wav": { group: "impacts", cooldown: 0.1 },
      "stone.wav": { group: "impacts" },
      "lift.wav": { maxConcurrent: 1 },
    },
    groups: { impacts: { count: 2, seconds: 0.05 } },
  });
  const assets = app.get(Assets);
  const stone = assets.asset("sound", "stone.wav");
  const lift = assets.asset("sound", "lift.wav");
  const ui = assets.asset("sound", "ui.wav");
  await mixer.playMusic("harbor.wav");
  world.add(actor(world), AudioSource3D, { sound: lift });
  app.frame(0);
  expect(mixer.isPlaying(mixer.playAt(lift, position, { loop: true })!)).toBe(false);
  mixer.playAt3D(sound, position);
  mixer.playAt(sound, position);
  for (let n = 0; n < 12; n++) mixer.playAt(stone, position);
  expect(trace.played()).toEqual(["lift.wav", "hit.wav", "stone.wav"]);
  const menu = mixer.play(ui, { loop: true, priority: 2 });
  const alarm = mixer.playAt3D(ui, position, { loop: true, priority: 3 })!;
  app.frame(0.06);
  expect(mixer.inspectSources()[0]?.disposition).toBe("virtual");
  mixer.stop(alarm);
  app.frame(0);
  expect(mixer.inspectSources()[0]?.disposition).toBe("playing");
  expect(mixer.isPlaying(menu)).toBe(true);
  expect(mixer.currentMusic).toBe("harbor.wav");
  expect(trace.calls.filter((c) => c.type === "musicStart")).toHaveLength(1);
  expect(trace.calls.some((c) => c.type === "musicStop")).toBe(false);
});

test("a refused or inaudible one-shot is consumed until the next activation, including across pause and restore", () => {
  const { app, world, mixer, sound, starts } = setup({ maxVoices: 1 });
  world.add(actor(world), AudioListener3D);
  const emitter = actor(world, 20);
  world.add(emitter, AudioSource3D, { sound, loop: false });
  app.frame(0);
  world.set(emitter, Transform3D, { x: 1 });
  app.frame(0);
  expect(starts()).toHaveLength(0);
  const blocker = mixer.play(sound, { loop: true, priority: 2 });
  const restart = () => {
    world.set(emitter, AudioSource3D, { playing: false });
    app.frame(0);
    world.set(emitter, AudioSource3D, { playing: true });
    app.frame(0);
  };
  restart();
  mixer.stop(blocker);
  app.frame(0);
  expect(starts()).toHaveLength(1);
  restart();
  const snapshot = world.snapshot();
  world.restore(snapshot);
  app.frame(0);
  app.setExecutionPhase("paused_idle");
  app.frame(0);
  app.setExecutionPhase("playing");
  app.frame(0);
  expect(starts()).toHaveLength(2);
  world.remove(emitter, AudioSource3D);
  world.add(emitter, AudioSource3D, { sound, loop: false });
  app.frame(0);
  expect(starts()).toHaveLength(3);
});

test("restoring an unpresented destruction keeps the same loop phase and consumed one-shot", () => {
  const { app, world, mixer, sound, starts } = setup();
  const motor = planar(world);
  const beacon = actor(world);
  world.add(motor, AudioSource2D, { sound });
  world.add(beacon, AudioSource3D, { sound, loop: false });
  app.frame(0);
  app.frame(0.5);
  const saved = world.snapshot();
  app.step();
  world.destroyImmediate(motor);
  world.destroyImmediate(beacon);
  world.restore(saved);
  app.frame(0);
  expect(mixer.inspectSources().find((s) => s.dimension === "2d")?.offset).toBe(0.5);
  expect(starts()).toHaveLength(2);
});

test("corrections isolate starts by entity, dimension and activation tick", () => {
  const { app, world, mixer, sound, starts } = setup();
  const silent = planar(world);
  const motor = planar(world);
  const beacon = actor(world);
  const saved = world.snapshot();
  const attach = () => {
    world.add(motor, AudioSource2D, { sound });
    world.add(beacon, AudioSource3D, { sound, loop: false });
  };
  world.add(silent, AudioSource2D, { sound, playing: false });
  world.add(beacon, AudioSource2D, { sound, playing: false });
  attach();
  app.frame(0);
  app.frame(0.5);
  const end = world.tick;

  world.restore(saved);
  attach();
  app.stepN(end);
  app.frame(0);
  expect(starts()).toHaveLength(2);
  expect(mixer.inspectSources().find((s) => s.entity === motor)?.offset).toBe(0.5);

  world.restore(saved);
  app.step();
  attach();
  app.stepN(end - 1);
  app.frame(0);
  expect(starts()).toHaveLength(4);
  expect(mixer.inspectSources().find((s) => s.entity === motor)?.offset).toBe(0);
});

test("a full stopped step reactivates both sources between presentation frames", () => {
  const { app, world, mixer, sound, starts } = setup();
  const motor = planar(world);
  const beacon = actor(world);
  world.add(motor, AudioSource2D, { sound });
  world.add(beacon, AudioSource3D, { sound, loop: false });
  app.frame(0);
  app.frame(0.5);
  for (const playing of [false, true]) {
    world.set(motor, AudioSource2D, { playing });
    world.set(beacon, AudioSource3D, { playing });
    app.step();
  }
  app.frame(0);
  expect(starts()).toHaveLength(4);
  expect(mixer.inspectSources().find((s) => s.dimension === "2d")?.offset).toBe(0);
});

test("a corrected restart depends on the enabled tick, even when heard before that tick runs", () => {
  const { app, world, sound, starts } = setup();
  const beacon = actor(world);
  world.add(beacon, AudioSource3D, { sound, loop: false, playing: false });
  const saved = world.snapshot();
  app.stepN(2);
  world.set(beacon, AudioSource3D, { playing: true });
  app.frame(0);
  app.stepN(2);
  app.frame(0);
  expect(starts()).toHaveLength(1);
  for (const tick of [2, 3]) {
    world.restore(saved);
    app.stepN(tick);
    world.set(beacon, AudioSource3D, { playing: true });
    app.stepN(4 - tick);
    app.frame(0);
    expect(starts()).toHaveLength(tick === 2 ? 1 : 2);
  }
});

test("paused auditions consume neither a gameplay cooldown nor a variation or pitch step", () => {
  const { app, world, mixer, sound, starts } = setup({
    sounds: {
      "hit.wav": { cooldown: 1, others: ["alt.wav"], rise: { step: 2, within: 1, steps: 3 } },
    },
  });
  app.get(Assets).asset("sound", "alt.wav");
  const source = actor(world);
  world.add(source, AudioSource3D, { sound, loop: false });
  app.setExecutionPhase("paused_idle");
  app.frame(0);
  expect(mixer.audition(source, "3d")).toBeUndefined();
  expect(mixer.audition(source, "3d")).toBeUndefined();
  app.setExecutionPhase("playing");
  app.frame(0);
  mixer.play(sound);
  expect(starts().map((start) => start.pitch)).toEqual([1, 1, 1]);
  expect(starts().map((start) => start.path)).toEqual(Array(3).fill(starts()[0]!.path));
});

test("audition closes on stop, seek or scope release and scrub cannot start another voice", async () => {
  const { app, world, mixer, sound, trace } = setup({}, (w, id) =>
    emitSound3D(w, id, { at: position }),
  );
  const source = actor(world);
  world.add(source, AudioSource3D, { sound });
  app.setExecutionPhase("paused_idle");
  app.frame(0);
  const before = world.snapshot();
  const stop = mixer.audition(source, "3d")!;
  stop();
  stop();
  const replaced = mixer.audition(source, "3d")!;
  app.notifyTimelineSeek(0);
  app.frame(0);
  app.withExecutionPhase("scrub_resim", () => {
    mixer.playAt3D(sound, position);
    mixer.audition(source, "3d");
    app.step();
    app.frame(0);
  });
  world.restore(before);
  app.frame(0);
  mixer.audition(source, "3d");
  replaced();
  expect(trace.played()).toHaveLength(3);
  expect(trace.calls.filter((c) => c.type === "stop")).toHaveLength(2);
  expect(world.snapshot()).toEqual(before);
  await Effect.runPromise(Scope.close(app.scope!, Exit.void));
  const played = trace.calls.flatMap((c) => (c.type === "start" ? [c.voice] : []));
  expect(trace.calls.flatMap((c) => (c.type === "stop" ? [c.voice] : []))).toEqual(played);
});

test("gain-only output preserves planar obstruction and distance while ignoring pitch", () => {
  const { app, world, sound, mixer, starts } = setup(
    { obstruction: { planar: Physics2D } },
    undefined,
    silentAudio({ unsupported: ["pitch", "pan"] }),
  );
  world.add(planar(world), AudioListener2D);
  world.add(planar(world, 50), Collider2D);
  world.add(planar(world, 550), AudioSource2D, { sound, pitch: 2, occludedGain: 0.25 });
  app.step();
  app.frame(0);
  expect(starts()).toMatchObject([{ volume: 0.125, pitch: 1 }]);
  expect(mixer.inspectSources()[0]).toMatchObject({
    gain: 0.125,
    rate: 1,
    output: { pan: "gain-only", rate: false },
    obstruction: { status: "blocked" },
  });
});

test("a pitch glide integrates across a muted interval and consumes no voice until unmuted", () => {
  const { app, world, sound, mixer, starts } = setup();
  world.add(planar(world), AudioSource2D, { sound });
  app.frame(0);
  mixer.setPlaybackRate(DEFAULT_BUSES.sfx, 2);
  app.frame(0.1);
  expect(mixer.inspectSources()[0]?.offset).toBeCloseTo(0.195);
  mixer.setMuted(DEFAULT_BUSES.sfx, true);
  app.frame(0);
  expect(mixer.inspectSources()[0]).toMatchObject({ disposition: "virtual", gain: 0 });
  app.frame(1);
  mixer.setMuted(DEFAULT_BUSES.sfx, false);
  app.frame(0);
  expect(starts().at(-1)?.from).toBeCloseTo(2.195);
});
