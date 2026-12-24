import { expect, spyOn, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { AudioMixer, audioPlugin, PlaySound } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { spatialAudio3D } from "@takten/audio/spatial3d";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createTestGame } from "@takten/build/testing";
import { CharacterMotor3D, Collider3D, Physics3D, RigidBody3D } from "@takten/physics3d";
import { Tables } from "@takten/tables";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { mix } from "../mix";
import { rescue } from "./match";
import { AcousticFloor, relayEntity, Round, Soldier } from "../state";
import { acousticPath, floorAt, roomMix, soundBank } from "./soundscape";

const origin = { x: 0, y: 1, z: 17 };

function setup(live = true, maxVoices = 24, ids: readonly string[] = []) {
  const backend = silentAudio({ unsupported: live ? [] : ["pan", "lowpass", "reverb"] });
  const app = buildTestApp(
    createApp({ rollback: true, maxEntities: 32 })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(
        audioPlugin({
          ...soundBank(ids),
          maxVoices,
          backend,
          buses: mix,
          spatial3D: spatialAudio3D,
        }),
      ),
  );
  return { app, backend, mixer: app.get(AudioMixer) };
}

test("every gun rotates its three reports in a reproducible order", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { audio, weapons } = await import("@project/tables");
    const tables = game.app.get(Tables);
    function burst() {
      const { app, backend, mixer } = setup(true, 24, audio.ids);
      const heard: string[] = [];
      for (const gun of tables.all(weapons)) {
        const files = tables.get(audio, gun.shotCue).files;
        const sound = app.get(Assets).byPath("sound", files[0]!);
        backend.clear();
        for (let i = 0; i < 24; i++) {
          mixer.playAt3D(sound, origin, { bus: mix.weapons });
          app.frame(gun.interval / 60);
        }
        const clips = backend.played();
        expect(clips).toHaveLength(24);
        expect(new Set(clips)).toEqual(new Set(files));
        expect(clips.every((clip, i) => clip !== clips[i - 1])).toBe(true);
        heard.push(...clips);
      }
      return heard;
    }
    expect(burst()).toEqual(burst());
  } finally {
    await game.close();
  }
});

test("one shotgun blast survives correction once and reloads follow magazine state", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  const { app, platform } = game;
  const { world } = app;
  const assets = app.get(Assets);
  const calls = spyOn(app.get(AudioMixer), "playAt3D");
  try {
    const player = relayEntity(world, "player");
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(3);
    world.set(player, Soldier, { weapon: "scatter", scatter: 3 });
    const before = world.snapshot();
    platform.input.emit({ type: "keydown", code: "Space" });
    game.frame();
    expect(world.getField(player, Soldier, "scatter")).toBe(2);
    const reports = () =>
      calls.mock.calls.filter(([sound]) => assets.nameOf(sound) === "breacher-shot-a.wav");
    expect(reports()).toHaveLength(1);
    world.restore(before);
    game.frame();
    expect(world.getField(player, Soldier, "scatter")).toBe(2);
    expect(reports()).toHaveLength(1);
    const reloads: string[] = [];
    app.onStepEvent(PlaySound, (e) => {
      const file = assets.nameOf(e.sound);
      if (file.includes("-reload-")) reloads.push(file);
    });
    platform.input.emit({ type: "keyup", code: "Space" });
    platform.input.emit({ type: "keydown", code: "KeyR" });
    game.frame();
    world.set(player, Soldier, { busy: 0, scatter: 0 });
    game.frame();
    expect(reloads).toEqual(["breacher-reload-a.wav", "breacher-reload-b.wav"]);
  } finally {
    calls.mockRestore();
    await game.close();
  }
});

test("indoor reflections ramp on the shared room bus and leave feedback dry", () => {
  const { app, backend, mixer } = setup();
  const room = roomMix(mixer, app.get(Assets).asset("sound", "indoor-tail.wav"));
  backend.clear();
  room.enter(false);
  room.enter(true);
  room.enter(true);
  room.reflect(origin, 0.5, 25);
  room.enter(false);
  expect(backend.played()).toEqual([]);
  const changes = backend.calls.filter((call) => call.type === "effects");
  expect(changes.map((call) => call.bus)).toEqual([mix.room, mix.room, mix.room]);
  expect(changes.map((call) => call.effects.find((fx) => fx.type === "reverb")?.wet)).toEqual([
    0, 0.24, 0,
  ]);
  expect(changes.every((call) => call.seconds > 0)).toBe(true);
});

test("gain-only reflections coalesce, yield to alerts at the cap and stop on exit", () => {
  const { app, backend, mixer } = setup(false, 1);
  const assets = app.get(Assets);
  const room = roomMix(mixer, assets.asset("sound", "indoor-tail.wav"));
  const reflect = () => room.reflect(origin, 0.32, 25);
  room.enter(true);
  for (let n = 0; n < 32; n++) reflect();
  expect(backend.played()).toEqual(["indoor-tail.wav"]);
  app.frame(0.14);
  const alert = mixer.play(assets.asset("sound", "recovery-charge.wav"), {
    loop: true,
    priority: 5,
  });
  reflect();
  expect(mixer.isPlaying(alert)).toBe(true);
  mixer.stop(alert);
  room.enter(false);
  reflect();
  expect(backend.played()).toEqual(["indoor-tail.wav", "recovery-charge.wav"]);
});

test("committed walls and upper floors muffle only obstructed paths", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { world } = game.app;
    const physics = game.app.get(Physics3D);
    for (const [y, z] of [
      [1, 19],
      [3, 17],
    ] as const) {
      const wall = world.spawn();
      addTransform3D(world, wall, { x: 0, y, z });
      world.add(wall, RigidBody3D, { type: "fixed" });
      world.add(wall, Collider3D, { hx: 1, hy: 0.25, hz: 0.25 });
    }
    game.step(2);
    const blocked = acousticPath(physics, origin, { ...origin, z: 21 }, false);
    expect(blocked.bus).toBe(mix.muffledWeapons);
    expect(blocked.gain).toBeLessThan(0.5);
    expect(acousticPath(physics, origin, { ...origin, y: 5 }, true)).toEqual({
      bus: mix.muffledSteps,
      gain: 0.48,
    });
    expect(acousticPath(physics, origin, { ...origin, x: 1 }, false)).toEqual({
      bus: mix.weapons,
      gain: 1,
    });
  } finally {
    await game.close();
  }
});

test("a live slide follows the supporting floor and the storm resumes with one source", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app, platform } = game;
    const { world } = app;
    const player = relayEntity(world, "player");
    const support = relayEntity(world, "snow");
    const mixer = app.get(AudioMixer);
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(16);
    world.set(world.query(Round).first(), Round, {
      ring: "final",
      centerX: 0,
      centerZ: 0,
      radius: 18,
    });
    platform.input.emit({ type: "keydown", code: "ShiftLeft" });
    game.frame(6);
    expect(world.getField(player, CharacterMotor3D, "support")).toBe(support);
    const playing = () => mixer.inspectSources().filter((s) => s.disposition === "playing");
    expect(playing()).toHaveLength(2);
    const slide = () => playing().find((s) => s.location.distance === 0)!.gain;
    const snow = slide();
    expect(floorAt(world, support).step).toBe("step-snow");
    world.add(support, AcousticFloor, { material: "metal" });
    game.frame();
    expect(floorAt(world, support).step).toBe("step-metal");
    expect(slide()).toBeGreaterThan(snow);
    world.set(support, AcousticFloor, { material: "wood", indoor: true });
    expect(floorAt(world, support)).toEqual({ indoor: true, step: "step-wood", surface: "hard" });
    world.set(support, AcousticFloor, { material: "ice", indoor: false });
    game.frame();
    expect(slide()).toBeLessThan(snow);
    game.frame(12);
    expect(playing()).toHaveLength(1);
    app.notifyTimelineSeek(0);
    app.frame(0);
    app.frame(0);
    expect(playing()).toHaveLength(1);
    world.setField(world.query(Round).first(), Round, "radius", 105);
    game.frame(2);
    expect(playing()).toHaveLength(0);
  } finally {
    await game.close();
  }
});

test("all catalog takes are trimmed mono PCM with headroom, zero DC and clean loop boundaries", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { audio, weapons } = await import("@project/tables");
    const tables = game.app.get(Tables);
    const bank = soundBank(audio.ids);
    const directory = import.meta.dir + "/../../assets/";
    const files = new Set<string>();
    let bytes = 0;
    for (const cue of tables.all(audio)) {
      expect(cue.files.length).toBe(cue.takes);
      if (cue.takes === 3) expect(bank.sounds[cue.files[0]!]!.others).toEqual(cue.files.slice(1));
      const variants: Int16Array[] = [];
      for (const path of cue.files) {
        expect(files.has(path)).toBe(false);
        files.add(path);
        const buffer = await Bun.file(directory + path).arrayBuffer();
        bytes += buffer.byteLength;
        const header = new DataView(buffer);
        expect(header.getUint32(0)).toBe(0x52494646);
        expect(header.getUint32(8)).toBe(0x57415645);
        expect(header.getUint16(20, true)).toBe(1);
        expect(header.getUint16(22, true)).toBe(1);
        expect(header.getUint32(24, true)).toBe(24000);
        expect(header.getUint16(34, true)).toBe(16);
        expect(header.getUint32(36)).toBe(0x64617461);
        expect(header.getUint32(40, true)).toBe(buffer.byteLength - 44);
        const samples = new Int16Array(buffer, 44);
        let peak = 0,
          energy = 0,
          sum = 0;
        for (const value of samples) {
          sum += value;
          peak = Math.max(peak, Math.abs(value));
          energy += value * value;
        }
        expect(sum).toBe(0);
        expect(peak / 32768).toBeLessThanOrEqual(10 ** (-0.5 / 20));
        expect(Math.sqrt(energy / samples.length) / 32768).toBeGreaterThan(0.01);
        expect(samples[0]).toBe(0);
        expect(samples.at(-1)).toBe(0);
        expect(samples.subarray(0, 240).some((v) => Math.abs(v) > peak * 0.01)).toBe(true);
        expect(samples.subarray(-960).some((v) => Math.abs(v) > peak * 0.01)).toBe(true);
        if (cue.id === "recovery-charge")
          expect(samples.length * 4).toBe((rescue.recover / 60) * 24000);
        if (cue.loop) {
          expect(Math.abs(samples[1]!)).toBeLessThan(1024);
          expect(Math.abs(samples.at(-2)!)).toBeLessThan(1024);
        }
        for (const other of variants) {
          let product = 0,
            left = 0,
            right = 0;
          for (let i = 0; i < Math.min(samples.length, other.length); i++) {
            product += samples[i]! * other[i]!;
            left += samples[i]! ** 2;
            right += other[i]! ** 2;
          }
          expect(Math.abs(product) / Math.sqrt(left * right)).toBeLessThan(0.9);
        }
        variants.push(samples);
      }
    }
    for (const gun of tables.all(weapons)) {
      const [tactical, empty] = tables.get(audio, gun.reloadCue).files;
      const short = Bun.file(directory + tactical).size;
      const long = Bun.file(directory + empty).size;
      expect(long).toBeGreaterThan(short);
      expect(long - 44).toBeLessThanOrEqual((gun.reload / 60) * 48000);
    }
    expect(files).toEqual(new Set(new Bun.Glob("*.wav").scanSync(directory)));
    expect(bytes).toBeLessThan(3 * 1024 * 1024);
  } finally {
    await game.close();
  }
});
