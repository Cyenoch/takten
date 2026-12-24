import { expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { Assets, assetsPlugin } from "@takten/assets";
import { silentAudio } from "@takten/audio-silent";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Collider3D, Physics3D, RigidBody3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { AudioMixer, audioPlugin, DEFAULT_BUSES, type SoundConfig } from "./index";
import {
  AudioListener3D,
  AudioPortal3D,
  AudioSource3D,
  emitSound3D,
  spatialAudio3D,
} from "./spatial3d";

const at = { x: 4, y: 3, z: 0 };
const obstruction = { occludedGain: 0.2, occludedLowpassHz: 1000, occlusionSmooth: 0.1 };
const setup = (config: SoundConfig = {}, emit = false) =>
  Effect.gen(function* () {
    const trace = silentAudio();
    const app = yield* buildApp(
      createApp({ maxEntities: 32, rollback: true })
        .use(assetsPlugin)
        .use(transformPlugin)
        .use(physics3dPlugin({ backend: rapierPhysics3d() }))
        .use(
          audioPlugin({
            backend: trace,
            spatial3D: spatialAudio3D,
            obstruction: { spatial: Physics3D },
            sounds: { "a.wav": config },
          }),
        )
        .system("update", "emit", (app) => {
          const sound = app.get(Assets).asset("sound", "a.wav");
          return (world) => {
            if (emit && !app.stepIndex)
              emitSound3D(world, sound, { at, obstruction, minDistance: 6 });
          };
        }),
    );
    const world = app.world;
    const ear = world.spawn();
    addTransform3D(world, ear);
    world.add(ear, AudioListener3D);
    const wall = world.spawn();
    addTransform3D(world, wall, { x: 2, y: 1.5 });
    world.add(wall, RigidBody3D, { type: "fixed" });
    world.add(wall, Collider3D);
    const physics = app.get(Physics3D);
    const mixer = app.get(AudioMixer);
    const sound = app.get(Assets).asset("sound", "a.wav");
    const ray = spyOn(physics, "rayFirst");
    const starts = () => trace.calls.filter((c) => c.type === "start");
    return { app, world, wall, mixer, sound, ray, trace, starts };
  });
const platform = headlessPlatform({ readFile: (path) => Bun.file(path).bytes() });

test("transmission and temporal cutoff follow the committed obstruction without extra casts", () =>
  runTest(
    Effect.gen(function* () {
      const { app, world, wall, sound, trace, mixer, starts, ray } = yield* setup();
      const source = world.spawn();
      addTransform3D(world, source, at);
      world.add(source, AudioSource3D, { sound, minDistance: 6, ...obstruction });
      world.add(wall, AudioPortal3D, { transmission: 0.5 });
      app.frame(1 / 60);
      expect(starts()[0]?.volume).toBeCloseTo(0.6);
      expect(starts()[0]?.lowpassHz).toBeCloseTo(11525);
      world.set(wall, Collider3D, { sensor: true });
      app.frame(0.05);
      const open = mixer.inspectSources()[0]!.obstruction;
      expect(open.status).toBe("clear");
      expect(open.gain).toBeCloseTo(0.7574, 3);
      expect(open.lowpassHz!).toBeGreaterThan(11525);
      expect(open.lowpassHz!).toBeLessThan(22050);
      world.set(wall, Collider3D, { sensor: false });
      world.remove(wall, AudioPortal3D);
      app.frame(0.05);
      const blocked = mixer.inspectSources()[0]!.obstruction;
      expect(blocked.gain).toBeGreaterThan(0.2);
      expect(blocked.gain).toBeLessThan(open.gain);
      expect(trace.calls.filter((c) => c.type === "set")).toHaveLength(2);
      expect(ray).toHaveBeenCalledTimes(3);
    }),
    platform,
  ));

const composite: SoundConfig = {
  limit: false,
  maxConcurrent: 1,
  cooldown: 0.1,
  layers: [
    { path: "a.wav", others: ["alt.wav"], pitch: [0.8, 1.2], volume: [0.6, 0.9] },
    { path: "b.wav", minDistance: 4, maxDistance: 6, bus: DEFAULT_BUSES.master },
    { path: "c.wav", pitch: [0.8, 1.2] },
    { path: "d.wav", elevation: "above", occluded: true, delayMs: 15 },
  ],
};

test("four emitted layers share a single real ray and reproduce clip, jitter and delay", () =>
  runTest(
    Effect.gen(function* () {
      const run = () =>
        Effect.gen(function* () {
          const { app, starts, ray, trace, mixer, sound } = yield* setup(composite, true);
          app.frame(1 / 60);
          expect(ray).toHaveBeenCalledTimes(1);
          expect(starts()).toHaveLength(3);
          expect(starts()[1]).toMatchObject({
            path: "b.wav",
            bus: DEFAULT_BUSES.master,
            volume: 0.2,
          });
          expect(starts()[0]!.pitch).not.toBe(starts()[2]!.pitch);
          expect(starts()[0]!.volume).toBeGreaterThanOrEqual(0.12);
          expect(starts()[0]!.volume).toBeLessThanOrEqual(0.18);
          app.frame(0.01);
          expect(starts()).toHaveLength(3);
          app.frame(0.006);
          expect(starts().at(-1)?.path).toBe("d.wav");
          expect(ray).toHaveBeenCalledTimes(1);
          const first = starts();
          trace.clear();
          mixer.playAt3D(sound, at, { obstruction });
          expect(starts()).toHaveLength(0);
          app.frame(0.12);
          mixer.playAt3D(sound, { x: 1, y: 0, z: 0 }, { obstruction });
          app.frame(0.02);
          expect(starts()).toHaveLength(2);
          return first;
        });
      expect(yield* run()).toEqual(yield* run());
    }),
    platform,
  ));

test("a composite handle owns pending starts through concurrency, stop and seek", () =>
  runTest(
    Effect.gen(function* () {
      const { app, starts, mixer, sound, trace } = yield* setup({ ...composite, cooldown: 0 });
      app.frame(1 / 60);
      const play = () => mixer.playAt3D(sound, at, { obstruction, loop: true })!;
      const group = play();
      expect(mixer.isPlaying(play())).toBeFalse();
      mixer.fade(group, 0.3, 0.01);
      expect(trace.calls.filter((c) => c.type === "set")).toHaveLength(3);
      mixer.stop(group);
      expect(mixer.isPlaying(group)).toBeFalse();
      expect(trace.calls.filter((c) => c.type === "stop")).toHaveLength(3);
      const replacement = play();
      expect(mixer.isPlaying(replacement)).toBeTrue();
      app.notifyTimelineSeek(0);
      app.frame(0.1);
      expect(starts()).toHaveLength(6);
      expect(mixer.isPlaying(replacement)).toBeFalse();
    }),
    platform,
  ));

test("the conditional layer requires both height and a blocker even without gain attenuation", () =>
  runTest(
    Effect.gen(function* () {
      const { app, world, wall, sound, mixer, ray, trace } = yield* setup({
        limit: false,
        layers: [{ path: "a.wav", elevation: "above", occluded: true }],
      });
      app.frame(1 / 60);
      mixer.playAt3D(sound, at);
      world.set(wall, Collider3D, { hy: 2 });
      app.frame(1 / 60);
      mixer.playAt3D(sound, { ...at, y: 0 });
      expect(mixer.lastObstruction?.status).toBe("blocked");
      world.set(wall, Collider3D, { sensor: true });
      app.frame(1 / 60);
      mixer.playAt3D(sound, at);
      expect(trace.played()).toEqual(["a.wav"]);
      expect(ray).toHaveBeenCalledTimes(3);
    }),
    platform,
  ));
