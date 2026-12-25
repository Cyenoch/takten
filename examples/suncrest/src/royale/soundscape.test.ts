import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { AudioMixer, audioPlugin, type AudioFeature } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { spatialAudio3D } from "@takten/audio/spatial3d";
import { createTestGame } from "@takten/build/testing";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import {
  CharacterController3D,
  Collider3D,
  Physics3D,
  physics3dPlugin,
  RigidBody3D,
} from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { Tables, type TablesApi } from "@takten/tables";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { mix } from "../mix";
import { Footstep, Touchdown } from "./contact";
import { Action, Aim, Motion, surfaceIds } from "./control";
import { Damage, Detonation, Outcome } from "./events";
import { Inventory, Weapon } from "./items";
import { Match, Member, rescue, Ring, Squad } from "./match";
import {
  acousticPath,
  attachAcousticPortal,
  createRoyaleSoundscape,
  floorAt,
  listenerBasisFromYawPitch,
  materialTagForSurface,
  MIX_HIERARCHY,
  relationOf,
  roomMix,
  soundBank,
  spawnStationAcousticZone,
  surfaceAt,
  surfaceFromMaterialTag,
  type AcousticSurface,
} from "./soundscape";

const origin = { x: 0, y: 1, z: 17 };
const platform = headlessPlatform({ readFile: (path) => Bun.file(path).bytes() });

let sharedGame: Awaited<ReturnType<typeof createTestGame>>;
let sharedTables: TablesApi;
let audioIds: readonly string[];

beforeAll(async () => {
  sharedGame = await createTestGame(import.meta.dir, {
    seed: 42,
    record: false,
  });
  sharedTables = sharedGame.app.get(Tables);
  const tablesModule = await import("@project/tables");
  audioIds = tablesModule.audio.ids;
}, 30000);

afterAll(async () => {
  await sharedGame?.close();
});

function setup(
  live = true,
  maxVoices = 32,
  ids: readonly string[] = [],
  unsupported?: readonly AudioFeature[],
) {
  const backend = silentAudio({
    unsupported:
      unsupported ?? (live ? [] : ["pan", "lowpass", "reverb", "voiceFilter", "voiceSend"]),
  });
  const app = buildTestApp(
    createApp({ rollback: true, maxEntities: 64, presentationEntities: 64 })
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

function setupRoyaleAcoustics(
  options: {
    live?: boolean;
    maxVoices?: number;
    unsupported?: readonly AudioFeature[];
  } = {},
) {
  return Effect.gen(function* () {
    const backend = silentAudio({
      unsupported:
        options.unsupported ??
        (options.live === false ? ["pan", "lowpass", "reverb", "voiceFilter", "voiceSend"] : []),
    });
    const app = yield* buildApp(
      createApp({ rollback: true, maxEntities: 96, presentationEntities: 64 })
        .use(assetsPlugin)
        .use(transformPlugin)
        .use(physics3dPlugin({ backend: rapierPhysics3d() }))
        .use(
          audioPlugin({
            ...soundBank(audioIds),
            ...(options.maxVoices !== undefined ? { maxVoices: options.maxVoices } : {}),
            backend,
            buses: mix,
            spatial3D: spatialAudio3D,
            obstruction: { spatial: Physics3D },
          }),
        )
        .component(Squad, Member, Motion, Inventory, Weapon, Ring)
        .event(Damage, Outcome, Detonation, Touchdown, Footstep),
    );
    const mixer = app.get(AudioMixer);
    const assets = app.get(Assets);
    const starts = () => backend.calls.filter((call) => call.type === "start");
    return { app, world: app.world, backend, mixer, assets, tables: sharedTables, starts };
  });
}

test("every gun rotates its three reports in a reproducible order and triggers multi-layer cues", async () => {
  const { audio, weapons } = await import("@project/tables");
  function burst() {
    const { app, backend, mixer } = setup(true, 32, audio.ids);
    const heard: string[] = [];
    for (const gun of sharedTables.all(weapons)) {
      const files = sharedTables.get(audio, gun.shotCue).files;
      const sound = app.get(Assets).byPath("sound", files[0]!);
      backend.clear();
      for (let i = 0; i < 24; i++) {
        mixer.playAt3D(sound, origin, { bus: mix.weapons });
        app.frame(gun.interval / 60);
      }
      const played = backend.played();
      const reports = played.filter((clip) => files.some((file) => file === clip));
      expect(reports).toHaveLength(24);
      expect(new Set(reports)).toEqual(new Set(files));
      expect(reports.every((clip, i) => clip !== reports[i - 1])).toBe(true);
      const expectedMechanical =
        gun.id === "breacher" ? "pump.wav" : gun.id === "summit-bolt" ? "bolt.wav" : "dry-fire.wav";
      expect(played.some((clip) => clip === expectedMechanical)).toBe(true);
      heard.push(...reports);
    }
    return heard;
  }
  expect(burst()).toEqual(burst());
});

test("combat feedback composite cues layer punch and tail cleanly on dry feedback bus", async () => {
  const { audio } = await import("@project/tables");
  const { app, backend, mixer } = setup(true, 32, audio.ids);
  const assets = app.get(Assets);
  backend.clear();
  mixer.play(assets.asset("sound", "headshot.wav"), { bus: mix.feedback, priority: 7 });
  app.frame(0.02);
  mixer.play(assets.asset("sound", "shield-break.wav"), { bus: mix.feedback, priority: 7 });
  app.frame(0.03);
  const starts = backend.calls.filter((call) => call.type === "start");
  expect(starts.map((s) => s.path)).toEqual([
    "headshot.wav",
    "hit.wav",
    "shield-break.wav",
    "shield-crack.wav",
  ]);
  expect(starts.every((s) => s.bus === mix.feedback)).toBe(true);
});

test("one shotgun blast survives correction once and reloads follow magazine state", async () => {
  const game = await createTestGame(import.meta.dir, {
    seed: 42,
    record: false,
  });
  const { app, platform } = game;
  const { world } = app;
  const assets = app.get(Assets);
  const calls = spyOn(app.get(AudioMixer), "playAt3D");
  try {
    const player = world.get(world.query(Match).first(), Match).roster[0]!;
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(2);
    game.step(200);
    platform.input.emit({ type: "keydown", code: "Space" });
    platform.input.emit({ type: "keydown", code: "KeyX" });
    game.step(600);
    game.frame();
    const gun = world.spawn();
    world.add(gun, Weapon, { gun: "breacher", loaded: 3 });
    world.set(player, Inventory, {
      guns: [gun],
      active: "primary",
      items: ["shells"],
      quantities: [12],
    });
    game.hold("aim.up");
    const fire = (down: boolean) =>
      platform.input.emit({
        type: down ? "pointerdown" : "pointerup",
        pointerType: "mouse",
        id: 1,
        x: 360,
        y: 230,
        buttons: down ? 1 : 0,
      });
    fire(true);
    const before = world.snapshot();
    game.frame();
    expect(world.getField(gun, Weapon, "loaded")).toBe(2);
    const reports = () =>
      calls.mock.calls.filter(
        ([sound, , config]) =>
          assets.nameOf(sound) === "breacher-shot-a.wav" && config?.obstruction?.body === player,
      );
    expect(reports()).toHaveLength(1);
    world.restore(before);
    game.frame();
    expect(world.getField(gun, Weapon, "loaded")).toBe(2);
    expect(reports()).toHaveLength(1);
    fire(false);
    const reloads = spyOn(app.get(AudioMixer), "play");
    try {
      game.hold("reload");
      game.frame();
      world.setField(player, Action, "kind", "idle");
      world.setField(gun, Weapon, "loaded", 0);
      game.frame();
      expect(
        reloads.mock.calls
          .map(([sound]) => assets.nameOf(sound))
          .filter((path) => path.includes("breacher-reload")),
      ).toEqual(["breacher-reload-a.wav", "breacher-reload-b.wav"]);
    } finally {
      reloads.mockRestore();
    }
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
  const game = await createTestGame(import.meta.dir, {
    seed: 42,
    record: false,
  });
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

test("numeric u16 surface tags map all 5 materials cleanly and use untagged earth by default", () =>
  runTest(
    Effect.gen(function* () {
      const { world } = yield* setupRoyaleAcoustics();
      const materials: readonly AcousticSurface[] = ["earth", "water", "wood", "metal", "stone"];
      const seen = new Set<number>();
      for (const surface of materials) {
        const dryTag = materialTagForSurface(surface, false);
        const indoorTag = materialTagForSurface(surface, true);
        expect(dryTag).toBeGreaterThan(0);
        expect(indoorTag).toBeGreaterThan(dryTag);
        expect(seen.has(dryTag)).toBe(false);
        seen.add(dryTag);
        expect(surfaceFromMaterialTag(dryTag)).toEqual({
          material: surface,
          indoor: false,
          tagged: true,
        });
        expect(surfaceFromMaterialTag(indoorTag)).toEqual({
          material: surface,
          indoor: true,
          tagged: true,
        });
      }
      expect(surfaceFromMaterialTag(0)).toEqual({
        material: "earth",
        indoor: false,
        tagged: false,
      });

      const floor = world.spawn();
      addTransform3D(world, floor);
      world.add(floor, RigidBody3D, { type: "fixed" });
      world.add(floor, Collider3D, { surface: materialTagForSurface("stone", true) });

      const actor = world.spawn();
      addTransform3D(world, actor, { y: 1 });
      world.add(actor, CharacterController3D, {
        groundSurface: materialTagForSurface("water", false),
      });

      // Actor groundSurface takes precedence over Collider3D.surface.
      const waterResolved = surfaceAt(world, floor, actor);
      expect(waterResolved.material).toBe("water");
      expect(waterResolved.surface).toBe("water");
      expect(waterResolved.step).toBe("step-snow");
      expect(waterResolved.pitch).toBeGreaterThan(1.1);

      // Clearing groundSurface falls back to Collider3D.surface (stone, indoor).
      world.setField(actor, CharacterController3D, "groundSurface", 0);
      const stoneResolved = surfaceAt(world, floor, actor);
      expect(stoneResolved.material).toBe("stone");
      expect(stoneResolved.indoor).toBe(true);
      expect(stoneResolved.surface).toBe("hard");
      expect(stoneResolved.pitch).toBeLessThan(0.9);

      world.setField(floor, Collider3D, "surface", 0);
      expect(floorAt(world, floor)).toEqual({ indoor: false, step: "step-snow", surface: "earth" });
    }),
    platform,
  ));

test("orthonormal listener basis follows canonical Motion.yaw and separates upstairs vs downstairs cues", () =>
  runTest(
    Effect.gen(function* () {
      const { app, world, backend, mixer, assets, tables, starts } = yield* setupRoyaleAcoustics();
      // Canonical Motion.yaw: 0 = -Z, +PI/2 = -X (forward = (-sin, 0, -cos), right = (cos, 0, -sin)).
      const north = listenerBasisFromYawPitch({ x: 0, y: 1.5, z: 0 }, 0, 0);
      expect(north.forward.x).toBeCloseTo(0, 6);
      expect(north.forward.y).toBeCloseTo(0, 6);
      expect(north.forward.z).toBeCloseTo(-1, 6);
      expect(north.right.x).toBeCloseTo(1, 6);
      expect(north.right.y).toBeCloseTo(0, 6);
      expect(north.right.z).toBeCloseTo(0, 6);
      expect(north.up.y).toBeCloseTo(1, 6);

      const west = listenerBasisFromYawPitch({ x: 0, y: 1.5, z: 0 }, Math.PI / 2, 0);
      expect(west.forward.x).toBeCloseTo(-1, 6);
      expect(west.forward.z).toBeCloseTo(0, 6);
      expect(west.right.x).toBeCloseTo(0, 6);
      expect(west.right.z).toBeCloseTo(-1, 6);

      const pitched = listenerBasisFromYawPitch({ x: 0, y: 1.5, z: 0 }, 0.4, 0.87);
      expect(() => mixer.setListenerPoses3D([pitched], "nearest")).not.toThrow();

      const player = world.spawn();
      addTransform3D(world, player, { x: 0, y: 0, z: 0 });
      const enemy = world.spawn();
      addTransform3D(world, enemy, { x: 3, y: 0, z: 0 });

      const floor = world.spawn();
      addTransform3D(world, floor);
      world.add(floor, RigidBody3D, { type: "fixed" });
      world.add(floor, Collider3D, { surface: materialTagForSurface("metal", true) });

      const royale = createRoyaleSoundscape(app, undefined, { assets, tables, listener: player });
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });

      // Same floor (dy = 0), upstairs (+3.2 m storey), downstairs (-3.2 m storey).
      backend.clear();
      royale.playFootstep({ actor: enemy, support: floor, at: { x: 3, y: 1.5, z: 0 } });
      const levelStep = starts().at(-1)!;

      royale.playFootstep({ actor: enemy, support: floor, at: { x: 3, y: 4.7, z: 0 } });
      const aboveStep = starts().at(-1)!;

      royale.playFootstep({ actor: enemy, support: floor, at: { x: 3, y: -1.7, z: 0 } });
      const belowStep = starts().at(-1)!;

      // Upstairs is darker and lower pitched; downstairs is high-passed and brighter/higher pitched.
      expect(aboveStep.lowpassHz).toBeDefined();
      expect(aboveStep.lowpassHz!).toBeLessThanOrEqual(2400);
      expect(aboveStep.highpassHz).toBeUndefined();
      expect(belowStep.highpassHz).toBe(420);
      expect(aboveStep.pitch).toBeLessThan(levelStep.pitch);
      expect(belowStep.pitch).toBeGreaterThan(levelStep.pitch);
      // HRTF listener-space relative vector is populated on all 3D cues.
      expect(levelStep.relative).toBeDefined();
      expect(levelStep.relative!.x).toBeCloseTo(3, 3);
      expect(aboveStep.relative!.y).toBeCloseTo(3.2, 3);
      expect(belowStep.relative!.y).toBeCloseTo(-3.2, 3);

      // Reloads also separate upstairs vs downstairs cleanly.
      backend.clear();
      royale.playReload({ weapon: "carbine", actor: enemy, at: { x: 2, y: 4.7, z: 0 } });
      const aboveReload = starts().at(-1)!;
      royale.playReload({ weapon: "carbine", actor: enemy, at: { x: 2, y: -1.7, z: 0 } });
      const belowReload = starts().at(-1)!;
      expect(aboveReload.lowpassHz!).toBeLessThanOrEqual(3200);
      expect(belowReload.highpassHz).toBe(340);
      expect(aboveReload.pitch).toBeLessThan(belowReload.pitch);

      royale.dispose();
    }),
    platform,
  ));

test("per-voice obstruction, AudioPortal3D transmission, AudioZone3D reverbSend without bus stacking, and baked fallback work end to end", () =>
  runTest(
    Effect.gen(function* () {
      // 1. Live WebAudio-capable host: AudioZone3D drives per-voice wet reverbSend; mix.room stays dry
      //    (zero double reverb stacking), and flushing delayed layers emits zero baked indoor-tail.wav.
      const live = yield* setupRoyaleAcoustics({ live: true });
      {
        const { app, world, backend, assets, tables, starts } = live;
        const player = world.spawn();
        addTransform3D(world, player, { x: 0, y: 0, z: 0 });
        const enemy = world.spawn();
        addTransform3D(world, enemy, { x: 0, y: 1.5, z: -12 });

        const wall = world.spawn();
        addTransform3D(world, wall, { x: 0, y: 1.5, z: -6 });
        world.add(wall, RigidBody3D, { type: "fixed" });
        world.add(wall, Collider3D, { hx: 2, hy: 2, hz: 0.25 });

        const zone = spawnStationAcousticZone(
          world,
          { x: 0, y: 1.5, z: 0 },
          {
            radius: 16,
            blend: 2,
            reverbSend: 0.38,
            lowpassHz: 14000,
          },
        );

        const royale = createRoyaleSoundscape(app, undefined, {
          assets,
          tables,
          listener: player,
          indoorCheck: () => true,
        });
        app.step();
        app.frame(1 / 60);
        royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });

        // AudioZone3D + voiceSend drives room acoustics: bus-level mix.room reverb stays dry (wet: 0).
        expect(royale.room.mode).toBe("dry");
        const roomChanges = backend.calls
          .filter((c) => c.type === "effects")
          .filter((c) => c.bus === mix.room);
        expect(
          roomChanges.every((c) => (c.effects.find((fx) => fx.type === "reverb")?.wet ?? 0) === 0),
        ).toBe(true);

        // Solid wall obstruction: lowpassHz drops to 1450 Hz, reverbSend = 0.38, and flushing 50 ms
        // emits ZERO baked indoor-tail.wav on a live host.
        backend.clear();
        royale.playShot({ weapon: "sentry", shooter: enemy, at: { x: 0, y: 1.5, z: -12 } });
        app.frame(0.05);
        const solidStart = starts()[0]!;
        expect(solidStart.lowpassHz).toBeCloseTo(1450, 0);
        expect(solidStart.reverbSend).toBeCloseTo(0.38, 2);
        expect(backend.played()).not.toContain("indoor-tail.wav");

        // Attach AudioPortal3D (doorway with 0.55 transmission): obstruction loosens significantly.
        attachAcousticPortal(world, wall, 0.55);
        royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
        backend.clear();
        royale.playShot({ weapon: "sentry", shooter: enemy, at: { x: 0, y: 1.5, z: -12 } });
        app.frame(0.05);
        const portalStart = starts()[0]!;
        expect(portalStart.volume).toBeGreaterThan(solidStart.volume);
        expect(portalStart.lowpassHz!).toBeGreaterThan(solidStart.lowpassHz!);
        expect(portalStart.lowpassHz!).toBeLessThan(14000);
        expect(backend.played()).not.toContain("indoor-tail.wav");

        // Remove zone (outdoor occluded shot + frag blast): still ZERO indoor-tail.wav!
        world.destroyImmediate(zone);
        app.frame(1 / 60);
        royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
        backend.clear();
        royale.playShot({ weapon: "sentry", shooter: enemy, at: { x: 0, y: 1.5, z: -12 } });
        const blast = world.events.alloc(Detonation);
        blast.match = 1;
        blast.actor = 2;
        blast.sequence = 1;
        blast.item = "frag";
        blast.x = 0;
        blast.y = 1.5;
        blast.z = -12;
        app.step();
        app.frame(1 / 60);
        royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
        app.frame(0.05);
        expect(backend.played()).not.toContain("indoor-tail.wav");

        royale.dispose();
      }

      // 2. Reduced host (!voiceFilter, !reverb):
      //    - Shooter's own Rapier capsule does NOT self-occlude mechanical layers in clear LOS.
      //    - Indoor clear shot triggers baked indoor-tail.wav on mix.room.
      //    - Wall obstruction drops mechanical layer and muffles shots, reloads, and ordnance blasts.
      const reduced = yield* setupRoyaleAcoustics({ live: false });
      {
        const { app, world, backend, assets, tables, starts } = reduced;
        const player = world.spawn();
        addTransform3D(world, player, { x: 0, y: 0, z: 0 });
        world.add(player, RigidBody3D, { type: "kinematic" });
        world.add(player, Collider3D, { shape: "capsule", radius: 0.44, halfHeight: 0.38 });

        const enemy = world.spawn();
        addTransform3D(world, enemy, { x: 0, y: 1.5, z: -6 });
        world.add(enemy, RigidBody3D, { type: "kinematic" });
        world.add(enemy, Collider3D, { shape: "capsule", radius: 0.44, halfHeight: 0.38 });

        const royale = createRoyaleSoundscape(app, undefined, {
          assets,
          tables,
          listener: player,
          indoorCheck: () => true,
        });
        app.step();
        app.frame(1 / 60);
        royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
        expect(royale.room.mode).toBe("baked");

        // Clear LOS with Rapier capsule on shooter: pump.wav plays AND indoor-tail.wav reflects on mix.room!
        backend.clear();
        royale.playShot({ weapon: "breacher", shooter: enemy, at: { x: 0, y: 1.5, z: -6 } });
        app.frame(0.15);
        expect(backend.played()).toContain("pump.wav");
        const tail = starts().find((s) => s.path === "indoor-tail.wav");
        expect(tail).toBeDefined();
        expect(tail!.bus).toBe(mix.room);

        // Place solid cover wall between listener and enemy:
        // shot drops pump.wav and routes to mix.muffledWeapons; reload & frag blast also muffle!
        const wall = world.spawn();
        addTransform3D(world, wall, { x: 0, y: 1.5, z: -3 });
        world.add(wall, RigidBody3D, { type: "fixed" });
        world.add(wall, Collider3D, { hx: 2, hy: 2, hz: 0.25 });
        app.step();
        app.frame(1 / 60);
        royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });

        backend.clear();
        royale.playShot({ weapon: "breacher", shooter: enemy, at: { x: 0, y: 1.5, z: -6 } });
        app.frame(0.15);
        expect(starts()[0]!.bus).toBe(mix.muffledWeapons);
        expect(backend.played()).not.toContain("pump.wav");

        royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
        backend.clear();
        royale.playReload({ weapon: "carbine", actor: enemy, at: { x: 0, y: 1.5, z: -6 } });
        expect(starts()[0]!.bus).toBe(mix.muffledWeapons);
        expect(starts()[0]!.volume).toBeLessThan(MIX_HIERARCHY.reload.enemy.volume * 0.5);

        backend.clear();
        const blast = world.events.alloc(Detonation);
        blast.match = 1;
        blast.actor = 2;
        blast.sequence = 2;
        blast.item = "frag";
        blast.x = 0;
        blast.y = 1.5;
        blast.z = -6;
        app.step();
        app.frame(1 / 60);
        royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
        expect(starts()[0]!.path).toBe("frag-blast.wav");
        expect(starts()[0]!.bus).toBe(mix.muffledWeapons);
        expect(starts()[0]!.volume).toBeLessThan(0.68 * 0.5);

        royale.dispose();
      }

      // 3. Dropped voice at maxVoices cap never leaks baked room.reflect().
      const capped = yield* setupRoyaleAcoustics({ live: false, maxVoices: 1 });
      {
        const { app, world, backend, mixer, assets, tables } = capped;
        const player = world.spawn();
        addTransform3D(world, player, { x: 0, y: 0, z: 0 });
        const enemy = world.spawn();
        addTransform3D(world, enemy, { x: 0, y: 1.5, z: -5 });

        const royale = createRoyaleSoundscape(app, undefined, {
          assets,
          tables,
          listener: player,
          indoorCheck: () => true,
        });
        app.step();
        app.frame(1 / 60);
        royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });

        // Hold the sole voice with a higher-priority alert loop.
        const alert = mixer.play(assets.asset("sound", "recovery-charge.wav"), {
          loop: true,
          priority: 6,
        });
        backend.clear();
        royale.playShot({ weapon: "carbine", shooter: enemy, at: { x: 0, y: 1.5, z: -5 } });
        app.frame(0.05);
        expect(backend.played()).toEqual([]);
        mixer.stop(alert);
        royale.dispose();
      }
    }),
    platform,
  ));

test("listener-local self / ally / enemy hierarchy prioritizes enemy threats, coalesces multi-pellet shotgun headshots and protects alerts", () =>
  runTest(
    Effect.gen(function* () {
      const { app, world, backend, assets, tables, starts } = yield* setupRoyaleAcoustics();
      const squadA = world.spawn();
      world.add(squadA, Squad, { id: 1 });
      const squadB = world.spawn();
      world.add(squadB, Squad, { id: 2 });

      const player = world.spawn();
      addTransform3D(world, player, { x: 0, y: 0, z: 0 });
      world.add(player, Member, { actor: 1, slot: 0, squad: squadA });

      const ally = world.spawn();
      addTransform3D(world, ally, { x: 4, y: 0, z: 0 });
      world.add(ally, Member, { actor: 2, slot: 1, squad: squadA });

      const enemy = world.spawn();
      addTransform3D(world, enemy, { x: -4, y: 0, z: 0 });
      world.add(enemy, Member, { actor: 3, slot: 2, squad: squadB });

      expect(relationOf(world, player, player)).toBe("self");
      expect(relationOf(world, player, ally)).toBe("ally");
      expect(relationOf(world, player, enemy)).toBe("enemy");

      const floor = world.spawn();
      addTransform3D(world, floor);
      world.add(floor, RigidBody3D, { type: "fixed" });
      world.add(floor, Collider3D, { surface: materialTagForSurface("wood", false) });

      const royale = createRoyaleSoundscape(app, undefined, { assets, tables, listener: player });
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });

      backend.clear();
      royale.playFootstep({ actor: player, support: floor, at: { x: 0, y: 0, z: 0 } });
      const selfStep = starts().at(-1)!;
      royale.playFootstep({ actor: ally, support: floor, at: { x: 4, y: 1.5, z: 0 } });
      const allyStep = starts().at(-1)!;
      royale.playFootstep({ actor: enemy, support: floor, at: { x: -4, y: 1.5, z: 0 } });
      const enemyStep = starts().at(-1)!;

      // At equal 4 m distance, enemy footsteps are louder and brighter/clearer than ally footsteps; self stays balanced.
      expect(enemyStep.volume).toBeGreaterThan(allyStep.volume);
      expect(enemyStep.volume).toBeGreaterThan(selfStep.volume);
      expect(allyStep.lowpassHz!).toBeLessThan(enemyStep.lowpassHz!);
      expect(MIX_HIERARCHY.step.enemy.priority).toBeGreaterThan(MIX_HIERARCHY.step.ally.priority);
      expect(MIX_HIERARCHY.alerts.headshot.priority).toBeGreaterThan(
        MIX_HIERARCHY.shot.enemy.priority,
      );
      expect(MIX_HIERARCHY.alerts.stormHum.priority).toBeGreaterThan(
        MIX_HIERARCHY.shot.enemy.priority,
      );

      // Damage alerts are listener-local: enemy-on-enemy hits never trigger local headshot/shield-break dings.
      backend.clear();
      const concealed = world.events.alloc(Damage);
      concealed.match = 1;
      concealed.actor = 3;
      concealed.victim = 2;
      concealed.victimLife = 1;
      concealed.zone = "head";
      concealed.health = 40;
      concealed.shieldBroken = true;
      app.step();
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      expect(backend.played()).toEqual([]);

      // Multi-pellet shotgun headshot (torso pellets BEFORE head pellet, plus shield crack + break):
      // coalesces to ONE headshot.wav (+ its single 12 ms layered hit.wav), ONE shield-break.wav
      // (+ its single 24 ms layered shield-crack.wav), ONE evo-up.wav, and survives rollback once!
      const snapshot = world.snapshot();
      const emitShotgunVolley = () => {
        for (let pellet = 0; pellet < 6; pellet++) {
          const hit = world.events.alloc(Damage);
          hit.match = 1;
          hit.actor = 1;
          hit.life = 1;
          hit.generation = 1;
          hit.sequence = 7;
          hit.victim = 3;
          hit.victimLife = 1;
          hit.pellet = pellet;
          hit.cause = "breacher";
          hit.zone = pellet >= 4 ? "head" : "torso";
          hit.health = pellet >= 3 ? 11 : 0;
          hit.shield = pellet < 3 ? 11 : 0;
          hit.shieldBroken = pellet === 2;
          hit.levels = pellet === 5 ? ["evo-2"] : [];
        }
      };
      emitShotgunVolley();
      app.step();
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      app.frame(0.03);
      const firstPlayed = [...backend.played()];
      expect(firstPlayed.filter((p) => p === "headshot.wav")).toHaveLength(1);
      expect(firstPlayed.filter((p) => p === "hit.wav")).toHaveLength(1);
      expect(firstPlayed.filter((p) => p === "shield-break.wav")).toHaveLength(1);
      expect(firstPlayed.filter((p) => p === "shield-crack.wav")).toHaveLength(1);
      expect(firstPlayed.filter((p) => p === "evo-up.wav")).toHaveLength(1);

      // Rollback & replay the identical tick: zero duplicate cues or layers!
      world.restore(snapshot);
      emitShotgunVolley();
      app.step();
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      app.frame(0.03);
      expect(backend.played()).toEqual(firstPlayed);

      // Footsteps use default 3-tick tolerance so normal sprint stride cadence (~16 ticks) is never suppressed.
      backend.clear();
      const emitStep = () => {
        const s = world.events.alloc(Footstep);
        s.actor = enemy;
        s.support = floor;
        s.x = -4;
        s.y = 1.5;
        s.z = 0;
        s.weight = 1;
      };
      emitStep();
      app.step();
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      for (let i = 0; i < 6; i++) app.step();
      emitStep();
      app.step();
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      expect(backend.played()).toHaveLength(2);

      const active = royale.playShot({
        weapon: "breacher",
        shooter: player,
        at: { x: 0, y: 1, z: 0 },
      })!;
      expect(app.get(AudioMixer).isPlaying(active)).toBe(true);
      royale.dispose();
      expect(app.get(AudioMixer).isPlaying(active)).toBe(false);
      backend.clear();
      expect(royale.playAlert("headshot")).toBeUndefined();
      expect(backend.played()).toEqual([]);
    }),
    platform,
  ));

test("climb grab, scramble, and mantle transitions trigger spatialized climb audio cues", () =>
  runTest(
    Effect.gen(function* () {
      const { app, world, backend, assets, tables, starts } = yield* setupRoyaleAcoustics();
      const player = world.spawn();
      addTransform3D(world, player, { x: 0, y: 0, z: 0 });
      world.add(player, Motion, { phase: "walking" });

      const enemy = world.spawn();
      addTransform3D(world, enemy, { x: 5, y: 1, z: 0 });
      world.add(enemy, Motion, { phase: "walking" });

      const royale = createRoyaleSoundscape(app, undefined, { assets, tables, listener: player });
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });

      // Transition player into climbing -> grab cue (climb-grab.wav + equip.wav)
      backend.clear();
      world.set(player, Motion, { phase: "climbing", climbTicks: 0 });
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      expect(backend.played()).toEqual(["climb-grab.wav", "equip.wav"]);

      // Advance climbTicks past scramble threshold (14 ticks) -> scramble step cue
      backend.clear();
      world.set(player, Motion, { phase: "climbing", climbTicks: 15 });
      app.frame(0.15);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      expect(backend.played().some((p) => p.startsWith("step-"))).toBe(true);

      // Transition enemy into vaulting (mantle) -> spatialized 3D mantle cue
      backend.clear();
      world.set(enemy, Motion, { phase: "vaulting" });
      app.frame(0.15);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      const mantleStarts = starts();
      expect(mantleStarts.map((s) => s.path)).toEqual(["climb-mantle.wav", "touchdown.wav"]);
      expect(mantleStarts[0]!.relative!.x).toBeCloseTo(5, 3);

      royale.dispose();
    }),
    platform,
  ));

test("handheld weapon draw, holster, and grenade pin transitions trigger crisp equip cues", () =>
  runTest(
    Effect.gen(function* () {
      const backend = silentAudio();
      const app = yield* buildApp(
        createApp({ rollback: true, maxEntities: 64, presentationEntities: 64 })
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d() }))
          .use(
            audioPlugin({
              ...soundBank(audioIds),
              backend,
              buses: mix,
              spatial3D: spatialAudio3D,
              obstruction: { spatial: Physics3D },
            }),
          )
          .component(Squad, Member, Motion, Inventory, Action, Aim, Weapon, Ring)
          .event(Damage, Outcome, Detonation, Touchdown, Footstep),
      );
      const { world } = app;
      const player = world.spawn();
      addTransform3D(world, player, { x: 0, y: 0, z: 0 });
      world.add(player, Inventory, { active: "holstered" });
      world.add(player, Action, { kind: "idle" });
      world.add(player, Aim, { ads: false });

      const royale = createRoyaleSoundscape(app, undefined, {
        assets: app.get(Assets),
        tables: sharedTables,
        listener: player,
      });
      app.frame(1 / 60);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });

      backend.clear();
      world.setField(player, Inventory, "active", "primary");
      app.frame(0.15);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      expect(backend.played()).toEqual(["swap.wav"]);

      backend.clear();
      world.setField(player, Inventory, "active", "holstered");
      app.frame(0.15);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      expect(backend.played()).toEqual(["equip.wav"]);

      backend.clear();
      world.setField(player, Inventory, "lastThrow", "cryo-arc");
      world.setField(player, Action, "kind", "throwing");
      app.frame(0.15);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      expect(backend.played()).toEqual(["cryo-pin.wav"]);

      backend.clear();
      world.setField(player, Aim, "ads", true);
      app.frame(0.15);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      expect(backend.played()).toEqual(["ui-lock.wav"]);

      backend.clear();
      world.setField(player, Aim, "ads", false);
      app.frame(0.15);
      royale.update({ dt: 1 / 60, realDt: 1 / 60, alpha: 1, steps: 1 });
      expect(backend.played()).toEqual(["ui-lock.wav"]);

      royale.dispose();
    }),
    platform,
  ));

test("a live slide follows the supporting floor and the storm resumes with one source", async () => {
  const game = await createTestGame(import.meta.dir, {
    seed: 42,
    record: false,
  });
  try {
    const { app, platform } = game;
    const { world } = app;
    const match = world.query(Match).first();
    const player = world.get(match, Match).roster[0]!;
    const mixer = app.get(AudioMixer);
    platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(2);
    app.setSystemEnabled("update", "royale.advance", false);
    world.set(player, Motion, { phase: "sliding", surface: surfaceIds[0], tangentSpeed: 12 });
    world.set(match, Ring, { phase: "waiting", centerX: 0, centerZ: 0, radius: 18 });
    const { Transform3D } = await import("@takten/transform");
    world.set(player, Transform3D, { x: 0, y: 1, z: 22 });
    game.frame(3);
    const playing = () => mixer.inspectSources().filter((s) => s.disposition === "playing");
    expect(playing()).toHaveLength(2);
    const slide = () => playing().find((s) => s.location.distance < 1)!.gain;
    const earth = slide();
    world.setField(player, Motion, "surface", "hard");
    game.frame(2);
    expect(slide()).toBeGreaterThan(earth);
    world.setField(player, Motion, "surface", surfaceIds[1]);
    game.frame(2);
    expect(slide()).toBeLessThan(earth);
    world.setField(player, Motion, "phase", "walking");
    game.frame(2);
    expect(playing()).toHaveLength(1);
    app.notifyTimelineSeek(0);
    app.frame(0);
    app.frame(0);
    expect(playing()).toHaveLength(1);
    world.setField(match, Ring, "radius", 105);
    game.frame(2);
    expect(playing()).toHaveLength(0);
  } finally {
    await game.close();
  }
});

test("all catalog takes are trimmed mono PCM with headroom, zero DC and clean loop boundaries", async () => {
  const { audio, weapons } = await import("@project/tables");
  const bank = soundBank(audio.ids);
  const directory = import.meta.dir + "/../../assets/";
  const files = new Set<string>();
  let bytes = 0;
  for (const cue of sharedTables.all(audio)) {
    expect(cue.files.length).toBe(cue.takes);
    if (cue.takes === 3) {
      const entry = bank.sounds[cue.files[0]!]!;
      const variants = entry.layers ? entry.layers[0]!.others : entry.others;
      expect(variants).toEqual(cue.files.slice(1));
    }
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
  for (const gun of sharedTables.all(weapons)) {
    const [tactical, empty] = sharedTables.get(audio, gun.reloadCue).files;
    const short = Bun.file(directory + tactical).size;
    const long = Bun.file(directory + empty).size;
    expect(long).toBeGreaterThan(short);
    expect(long - 44).toBeLessThanOrEqual((gun.reload / 60) * 48000);
  }
  expect(files).toEqual(new Set(new Bun.Glob("*.wav").scanSync(directory)));
  expect(bytes).toBeLessThan(3 * 1024 * 1024);
});
