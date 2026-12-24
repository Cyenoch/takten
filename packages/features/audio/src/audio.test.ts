import { describe, expect, test } from "bun:test";
import { defineBinaryResource, u32, type EntityId, type World } from "@takten/ecs";
import { Assets, assetsPlugin, createAssets } from "@takten/assets";
import { silentAudio, type SilentAudioCall, type SilentAudioOptions } from "@takten/audio-silent";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { ChildOf, Transform2D, addTransform, transformPlugin } from "@takten/transform";
import { Effect, Scope } from "effect";

import {
  AudioListener2D,
  AudioMixer,
  AudioSource2D,
  audioPlugin,
  defineBuses,
  emitSound,
  type AudioBackend,
  type AudioPluginOptions,
  type Music,
} from "./index";

// Handles are hashes of the path, so every App gives the same ones.
const ids = Effect.runSync(Scope.provide(Scope.makeUnsafe())(createAssets));
const hit = ids.asset("sound", "sfx/hit.mp3");
const shot = ids.asset("sound", "sfx/shot.mp3");
const wind = ids.asset("sound", "sfx/wind.mp3");
const calm = "bgm/calm.mp3";
const boss = "bgm/boss.mp3";
const soundFiles: Plugin = {
  name: "sound-files",
  requires: ["assets"],
  build: (b) =>
    b.startup((app) => {
      for (const id of [hit, shot, wind]) app.get(Assets).asset("sound", ids.nameOf(id));
    }),
};
const DT = 1 / 60;

type Script = (world: World, step: number) => void;

function setup(
  script: Script = () => {},
  options: Partial<AudioPluginOptions<never, Assets>> & SilentAudioOptions = {},
  wrap = (backend: AudioBackend<never, Assets>) => backend,
  appOptions: AppOptions = {},
) {
  const device = silentAudio(options);
  const game: Plugin = {
    name: "game",
    build: (b) =>
      b.system("update", "game.script", (app) => (world) => script(world, app.stepIndex)),
  };
  const app = buildTestApp(
    createApp({ stepRate: 60, rollback: true, ...appOptions })
      .use(assetsPlugin)
      .use(soundFiles)
      .use(transformPlugin)
      .use(audioPlugin({ ...options, backend: wrap(device) }))
      .use(game),
  );
  // What the buses start with.
  device.clear();
  return { app, device, mixer: app.get(AudioMixer), world: app.world };
}

/** For tests that start many equal sounds for another reason. */
const UNLIMITED = { "sfx/hit.mp3": { limit: false }, "sfx/shot.mp3": { limit: false } } as const;

const starts = (calls: readonly SilentAudioCall[]) => calls.filter((c) => c.type === "start");

function spawnAt(world: World, x: number, y: number): EntityId {
  const e = world.spawn();
  addTransform(world, e, { x, y });
  return e;
}

describe("sound events", () => {
  test("every step of a frame is heard once, in order", () => {
    const { app, device } = setup((world, step) => {
      if (step === 0) emitSound(world, shot);
      if (step === 1) emitSound(world, hit);
    });
    app.stepN(2);
    expect(device.played()).toEqual([]);
    app.frame(0);
    app.frame(0);
    expect(device.played()).toEqual(["sfx/shot.mp3", "sfx/hit.mp3"]);
  });

  test("a rollback does not repeat sounds, and new steps are still heard", () => {
    const { app, device } = setup(
      (world, step) => {
        emitSound(world, step % 2 === 0 ? shot : hit);
        emitSound(world, hit);
      },
      { sounds: UNLIMITED },
    );
    app.step();
    const past = app.world.snapshot();
    app.stepN(4);
    app.frame(0);
    expect(device.played()).toHaveLength(10);
    const hash = app.world.stateHash();

    app.world.restore(past);
    app.stepN(4);
    app.frame(0);
    expect(app.world.stateHash()).toBe(hash);
    expect(device.played()).toHaveLength(10);

    app.step();
    app.frame(0);
    expect(device.played()).toHaveLength(12);
  });

  test("a sound that only exists after the correction is heard; the ones around it are not repeated", () => {
    let remoteShot = false;
    const { app, device } = setup((world, step) => {
      if (step !== 2) return;
      if (remoteShot) emitSound(world, shot);
      emitSound(world, hit);
    });
    app.step();
    const past = app.world.snapshot();
    app.stepN(3);
    app.frame(0);
    expect(device.played()).toEqual(["sfx/hit.mp3"]);

    remoteShot = true;
    app.world.restore(past);
    app.stepN(3);
    app.frame(0);
    expect(device.played()).toEqual(["sfx/hit.mp3", "sfx/shot.mp3"]);
  });

  test("a rollback repeats a piece of a file only if it is another piece", () => {
    let piece = { from: 1, duration: 0.5 };
    let x = 0;
    const { app, device } = setup((world, step) => {
      if (step === 1) emitSound(world, hit, { ...piece, at: { x, y: 0 } });
    });
    app.world.add(spawnAt(app.world, 0, 0), AudioListener2D);
    app.step();
    const past = app.world.snapshot();
    const replay = () => {
      app.world.restore(past);
      app.step();
      app.frame(0);
    };
    app.step();
    app.frame(0);
    x = 300;
    replay();
    piece = { from: 2, duration: 0.5 };
    replay();
    piece = { from: 2, duration: 0.25 };
    replay();
    expect(starts(device.calls)).toMatchObject([
      { from: 1, duration: 0.5 },
      { from: 2, duration: 0.5 },
      { from: 2, duration: 0.25 },
    ]);
  });

  test("a rollback before the frame callback ran plays only the corrected timeline", () => {
    let mispredicted = true;
    const { app, device } = setup((world, step) => {
      if (step === 1) emitSound(world, mispredicted ? shot : hit);
    });
    app.step();
    const past = app.world.snapshot();
    app.step();
    app.world.restore(past);
    mispredicted = false;
    app.step();
    app.frame(0);
    expect(device.played()).toEqual(["sfx/hit.mp3"]);
  });

  /** From `born` to `dead` there is an entity with a sound of its own. Drawn after every step. */
  function living() {
    const life = { born: 3, dead: 12 };
    let owner: EntityId | undefined;
    const { app, device } = setup(
      (world, step) => {
        if (step === life.born) {
          const entity = (owner = world.spawn());
          emitSound(world, hit, { until: () => !world.isAlive(entity) });
        }
        if (step === life.dead && owner !== undefined && world.isAlive(owner))
          world.destroyImmediate(owner);
      },
      {},
      lasting,
    );
    const drawUntil = (step: number) => {
      while (app.stepIndex < step) {
        app.step();
        app.frame(0);
      }
    };
    const heard = () => device.calls.map((c) => c.type);
    return { app, life, drawUntil, heard };
  }

  test("a sound ends with what it belongs to, and a correction that is drawn halfway does not cut it off", () => {
    const { app, drawUntil, heard } = living();
    drawUntil(1);
    const past = app.world.snapshot();
    drawUntil(10);
    app.world.restore(past);
    drawUntil(12);
    expect(heard()).toEqual(["start"]);
    drawUntil(13);
    expect(heard()).toEqual(["start", "stop"]);
  });

  test("a sound ends if a correction takes away what it belongs to", () => {
    const { app, life, drawUntil, heard } = living();
    drawUntil(1);
    const past = app.world.snapshot();
    drawUntil(10);
    life.born = Infinity;
    app.world.restore(past);
    drawUntil(10);
    expect(heard()).toEqual(["start", "stop"]);
  });

  test("a sound that is over before the frame does not start", () => {
    const { app, heard } = living();
    app.stepN(13);
    app.frame(0);
    expect(heard()).toEqual([]);
  });

  test("seeking far back plays the timeline again", () => {
    const { app, device } = setup((world, step) => {
      if (step === 1) emitSound(world, hit);
    });
    app.step();
    const past = app.world.snapshot();
    for (let i = 0; i < 60; i++) app.frame(DT * 1.001);
    app.world.restore(past);
    app.step();
    app.frame(0);
    expect(device.played()).toEqual(["sfx/hit.mp3", "sfx/hit.mp3"]);
  });

  test("editor previews keep startup music and section changes silent alongside Play", async () => {
    const device = silentAudio();
    const score = { bpm: 120, sections: { calm: { files: calm }, boss: { files: boss } } };
    const game = () =>
      createApp()
        .use(assetsPlugin)
        .use(transformPlugin)
        .use(audioPlugin({ backend: device }))
        .startup((app) => {
          void app.get(AudioMixer).playMusic(score, { section: "calm" });
        });
    const preview = buildTestApp(game().includePresentationComponentsInPreview());
    const mixer = preview.get(AudioMixer);
    preview.frame(0);
    await mixer.setMusicSection("boss", { at: "now" });
    expect(mixer.musicSection).toBe("boss");
    expect(device.calls.filter((call) => call.type === "musicStart")).toHaveLength(0);

    const play = buildTestApp(game());
    await play.get(AudioMixer).playMusic(score);
    expect(device.calls.filter((call) => call.type === "musicStart")).toHaveLength(1);
    play.setExecutionPhase("paused_idle");
    play.frame(0);
    expect(device.calls.some((call) => call.type === "musicPause")).toBe(true);
  });

  test("resuming respects a music stop but rewinding before it restores the score", async () => {
    const { app, mixer, device, world } = setup();
    await mixer.playMusic(calm);
    app.stepN(3);
    const beforeStop = world.snapshot();
    app.stepN(3);
    mixer.stopMusic(0);
    device.clear();
    app.setExecutionPhase("paused_idle");
    app.setExecutionPhase("playing");
    app.frame(0);
    expect(mixer.currentMusic).toBeUndefined();
    expect(device.calls.some((call) => call.type === "musicStart")).toBe(false);
    app.setExecutionPhase("paused_idle");
    world.restore(beforeStop);
    app.notifyTimelineSeek(-3);
    app.setExecutionPhase("playing");
    app.frame(0);
    await mixer.playMusic(calm);
    expect(device.calls).toContainEqual({ type: "musicSeek", paths: [calm], seconds: 3 * DT });
  });

  test("replacing stopped music while paused opens only the final track on resume", async () => {
    const { app, mixer, device } = setup();
    app.setExecutionPhase("paused_idle");
    await mixer.playMusic(calm);
    mixer.stopMusic(0);
    await mixer.playMusic(boss);
    expect(device.calls.some((call) => call.type === "musicStart")).toBe(false);
    app.setExecutionPhase("playing");
    app.frame(0);
    await mixer.playMusic(boss);
    expect(
      device.calls.filter((call) => call.type === "musicStart").map((call) => call.paths),
    ).toEqual([[boss]]);
  });

  test("pausing and resuming before the startup track loads leaves it audible at the resumed step", async () => {
    const { app, mixer, device } = setup();
    const pending = mixer.playMusic(calm);
    app.stepN(6);
    app.setExecutionPhase("paused_idle");
    app.setExecutionPhase("playing");
    app.frame(0);
    await pending;
    expect(device.calls).toContainEqual({ type: "musicSeek", paths: [calm], seconds: 6 * DT });
    expect(device.calls.at(-1)?.type).not.toBe("musicPause");
  });

  test("R-9: tri-state timeline audio suspends & fades in paused_idle, auditions 1 step + 100ms source window in stepping_once, and resyncs music ledger silently after scrub_resim", async () => {
    const { app, device, mixer, world } = setup((w, step) => {
      if (step % 5 === 0) emitSound(w, hit);
    });

    const torch = spawnAt(world, 0, 0);
    world.add(torch, AudioSource2D, { sound: wind, loop: true, playing: true, volume: 0.8 });
    const baseSnap = world.snapshot();

    const score: Music = {
      bpm: 120,
      sections: {
        calm: { files: calm, loop: true, loopStart: 0, loopEnd: 4 },
        boss: { files: boss, loop: true, loopStart: 0, loopEnd: 4 },
      },
    };

    // Step 10: start calm music; Step 40: switch to boss music; run to Step 70.
    app.stepN(10);
    app.frame(0);
    await mixer.playMusic(score, { section: "calm", crossfade: 0 });
    app.stepN(30);
    app.frame(0);
    await mixer.setMusicSection("boss", { at: "now", fade: 0 });
    app.stepN(30);
    app.frame(0);
    expect(app.stepIndex).toBe(70);
    expect(mixer.musicSection).toBe("boss");

    // 1. Enter paused_idle: PlaySound queue silent, AudioSource2D fades out over 15ms, context suspends, music pauses.
    device.clear();
    app.setExecutionPhase("paused_idle");
    app.frame(DT);
    expect(device.played()).toEqual([]);
    expect(device.calls).toContainEqual(expect.objectContaining({ type: "stop", fade: 0.015 }));
    expect(device.calls).toContainEqual(expect.objectContaining({ type: "musicPause" }));
    expect(device.calls).toContainEqual(
      expect.objectContaining({ type: "suspend", suspended: true }),
    );

    // 2. Single-step F10 (stepping_once): wakes context, plays step 70's hit sound, and mutes AudioSource2D after 100ms envelope window.
    device.clear();
    app.setExecutionPhase("stepping_once");
    app.step(); // step 70 % 5 === 0 -> emits hit
    app.notifyTimelineSeek(1);
    app.frame(DT);
    expect(device.played()).toContain("sfx/hit.mp3");
    expect(device.calls).toContainEqual(
      expect.objectContaining({ type: "suspend", suspended: false }),
    );

    // Pump 8 display frames in stepping_once without stepping further -> 100ms source audition window closes and stops wind loop.
    device.clear();
    for (let i = 0; i < 8; i++) app.frame(DT);
    expect(device.calls).toContainEqual(expect.objectContaining({ type: "stop", fade: 0.015 }));

    // 3. Scrub back to step 25 (between step 10 calm and step 40 boss): 0 sounds during scrub, then resuming play seeks calm music to exact (25 - 10) * DT phase!
    device.clear();
    const prevStep = app.stepIndex;
    app.withExecutionPhase("scrub_resim", () => {
      world.restore(baseSnap);
      app.stepN(25);
    });
    app.notifyTimelineSeek(25 - prevStep);
    app.frame(DT);
    expect(device.played()).toEqual([]);

    device.clear();
    app.setExecutionPhase("playing");
    app.frame(0);
    await Bun.sleep(0);
    expect(mixer.musicSection).toBe("calm");
    expect(device.calls).toContainEqual(
      expect.objectContaining({
        type: "musicSeek",
        seconds: expect.closeTo((25 - 10) * DT, 5),
      }),
    );
  });

  test("stale async openMusic from resyncAndResume never unpauses in paused_idle, seeks a preempting track, or commits across timelineEpoch", async () => {
    const pendingByPath = new Map<string, (() => void)[]>();
    let gateCalm = false;
    const controlled = (backend: AudioBackend<never, Assets>): AudioBackend<never, Assets> => ({
      ...backend,
      create: (host) =>
        backend.create(host).pipe(
          Effect.map((dev) => ({
            ...dev,
            openMusic: async (paths) => {
              if (gateCalm && paths.includes(calm)) {
                await new Promise<void>((resolve) => {
                  const list = pendingByPath.get(calm) ?? [];
                  list.push(resolve);
                  pendingByPath.set(calm, list);
                });
              }
              return dev.openMusic(paths);
            },
          })),
        ),
    });

    const { app, device, mixer, world } = setup(undefined, {}, controlled);
    const baseSnap = world.snapshot();
    const score: Music = {
      bpm: 120,
      sections: {
        calm: { files: calm, loop: true, loopStart: 0, loopEnd: 4 },
        boss: { files: boss, loop: true, loopStart: 0, loopEnd: 4 },
      },
    };

    app.stepN(10);
    app.frame(0);
    await mixer.playMusic(score, { section: "calm", crossfade: 0 });
    app.stepN(30);
    app.frame(0);
    await mixer.setMusicSection("boss", { at: "now", fade: 0 });
    app.stepN(30);
    app.frame(0);

    // Case A: Scrub back to step 25 and resume playing (starts slow openMusic for calm), then pause BEFORE openMusic settles!
    gateCalm = true;
    app.withExecutionPhase("scrub_resim", () => {
      world.restore(baseSnap);
      app.stepN(25);
    });
    app.notifyTimelineSeek(-45);
    app.setExecutionPhase("paused_idle");
    app.frame(DT);

    app.setExecutionPhase("playing");
    app.frame(0); // Triggers resyncAndResume -> gated openMusic(["bgm/calm.mp3"])
    expect(pendingByPath.get(calm)?.length).toBe(1);

    // User immediately pauses again while calm is still decoding!
    app.setExecutionPhase("paused_idle");
    app.frame(DT);
    device.clear();

    // Release slow openMusic while in paused_idle: MUST NOT resume or leave music playing unpaused!
    pendingByPath.get(calm)!.shift()!();
    await Bun.sleep(0);
    const resumeWhilePaused = device.calls.filter((c) => c.type === "musicResume");
    expect(resumeWhilePaused).toEqual([]);
    const startedCalm = device.calls.some((c) => c.type === "musicStart" && c.paths.includes(calm));
    if (startedCalm) {
      expect(device.calls).toContainEqual({ type: "musicPause", paths: [calm] });
    }

    // Case B: Scrub to step 60 (boss), then scrub back to step 25 and resume (gated calm openMusic),
    // and immediately preempt with a brand-new track "bgm/victory.mp3" BEFORE gated calm settles!
    gateCalm = false;
    app.withExecutionPhase("scrub_resim", () => {
      world.restore(baseSnap);
      app.stepN(60);
    });
    app.notifyTimelineSeek(35);
    app.setExecutionPhase("playing");
    app.frame(0);
    await Bun.sleep(0);

    gateCalm = true;
    app.withExecutionPhase("scrub_resim", () => {
      world.restore(baseSnap);
      app.stepN(25);
    });
    app.notifyTimelineSeek(-35);
    app.setExecutionPhase("paused_idle");
    app.frame(DT);
    app.setExecutionPhase("playing");
    app.frame(0); // Starts gated openMusic(["bgm/calm.mp3"])
    expect(pendingByPath.get(calm)?.length).toBe(1);

    await mixer.playMusic("bgm/victory.mp3", { crossfade: 0 });
    device.clear();

    // Release stale calm openMusic: stale calm must stop and MUST NOT seek "bgm/victory.mp3"!
    pendingByPath.get(calm)!.shift()!();
    await Bun.sleep(0);
    expect(device.calls.filter((c) => c.type === "musicSeek")).toEqual([]);
    expect(device.calls).toContainEqual({
      type: "musicStop",
      paths: [calm],
      fade: 0,
      delay: 0,
    });

    // Case C: Stale openMusic resolving after timelineEpoch advances is stopped without starting or seeking.
    gateCalm = false;
    app.stepN(5);
    await mixer.playMusic(score, { section: "calm", crossfade: 0 });
    app.stepN(20);
    await mixer.setMusicSection("boss", { at: "now", fade: 0 });

    gateCalm = true;
    app.withExecutionPhase("scrub_resim", () => {
      world.restore(baseSnap);
      app.stepN(32);
    });
    app.notifyTimelineSeek(-18);
    app.setExecutionPhase("paused_idle");
    app.frame(DT);
    app.setExecutionPhase("playing");
    app.frame(0); // Starts gated openMusic(["bgm/calm.mp3"]) in current timelineEpoch
    expect(pendingByPath.get(calm)?.length).toBe(1);

    app.advanceTimelineEpoch();
    device.clear();
    pendingByPath.get(calm)!.shift()!();
    await Bun.sleep(0);
    expect(device.calls.filter((c) => c.type === "musicStart")).toEqual([]);
    expect(device.calls.filter((c) => c.type === "musicSeek")).toEqual([]);
    expect(device.calls).toContainEqual({
      type: "musicStop",
      paths: [calm],
      fade: 0,
      delay: 0,
    });
  });

  test("playing sounds leaves the simulation state unchanged", () => {
    const Counter = defineBinaryResource("TestCounter", { n: u32(0) });
    const run = (withSound: boolean) => {
      const app = buildTestApp(
        createApp()
          .use(assetsPlugin)
          .use(soundFiles)
          .use(transformPlugin)
          .use(audioPlugin({ backend: silentAudio() }))
          .use({
            name: "game",
            build: (b) =>
              b.resource(Counter).system("update", "count", () => (world) => {
                world.resource(Counter).n++;
                if (withSound) emitSound(world, hit, { at: { x: 5, y: 5 } });
              }),
          }),
      );
      for (let i = 0; i < 10; i++) app.frame(DT * 1.001);
      return app.world.stateHash();
    };
    expect(run(true)).toBe(run(false));
  });
});

describe("spatial sound", () => {
  test("positioned presentation playback is centered when there is no listener", () => {
    const { mixer, device } = setup();
    const voice = mixer.playAt(hit, { x: 3000, y: 0 }, { volume: 0.6 });
    expect(voice).toBeDefined();
    expect(starts(device.calls)).toMatchObject([{ voice, pan: 0, volume: 0.6 }]);
  });

  test("positioned presentation sounds use viewport panning and skip distant voices", () => {
    const { app, device, mixer, world } = setup(undefined, { sounds: UNLIMITED }, undefined, {
      presentationEntities: 4,
    });
    world.add(spawnAt(world, 2300, 0), AudioListener2D);
    const visuals = app.presentation;
    const left = spawnAt(visuals, 0, 0);
    const right = spawnAt(visuals, 2000, 0);
    for (const ear of [left, right]) visuals.add(ear, AudioListener2D, { panDistance: 600 });
    app.frame(0);
    mixer.listenToMany(
      [
        { entity: left, viewportCenterX: 0.25 },
        { entity: right, viewportCenterX: 0.75 },
      ],
      "viewport-pan",
      "presentation",
    );
    const hash = world.stateHash();
    expect(
      mixer.playAt(hit, { x: 2300, y: 0 }, { volume: 0.8, minDistance: 100, maxDistance: 500 }),
    ).toBeDefined();
    expect(mixer.playAt(hit, { x: 6000, y: 0 })).toBeUndefined();
    expect(starts(device.calls)).toMatchObject([{ pan: 0.5, volume: 0.4 }]);
    expect(world.stateHash()).toBe(hash);
  });

  test("events left, right and far of the listener get the matching pan and volume", () => {
    const at = [
      { x: 1000 - 300, y: 0 },
      { x: 1000 + 300, y: 0 },
      { x: 1000, y: 50 },
      { x: 1000 + 600, y: 0 },
      { x: 1000 + 5000, y: 0 },
    ];
    const { app, device, world } = setup((w) => {
      for (const p of at)
        emitSound(w, hit, { at: p, volume: 0.5, minDistance: 100, maxDistance: 900 });
    });
    // The listener is a child, so only its global transform is at x = 1000.
    const parent = spawnAt(world, 900, 0);
    const ears = spawnAt(world, 100, 0);
    world.relate(ears, ChildOf, parent);
    world.add(ears, AudioListener2D, { panDistance: 600 });
    app.step();
    app.frame(0);
    // The last one is out of earshot and takes no voice.
    expect(starts(device.calls).map(({ pan, volume }) => ({ pan, volume }))).toEqual([
      { pan: -0.5, volume: 0.375 },
      { pan: 0.5, volume: 0.375 },
      { pan: 0, volume: 0.5 },
      { pan: 1, volume: 0.1875 },
    ]);
  });

  test("a listener that is a visual hears the game from where it is, and the game's own listener again once it is gone", () => {
    const { app, device, world } = setup(
      (w, step) => {
        if (step === 0 || step === 1) emitSound(w, hit, { at: { x: 1300, y: 0 } });
      },
      {},
      undefined,
      { presentationEntities: 4 },
    );
    world.add(spawnAt(world, 1300, 0), AudioListener2D, { panDistance: 600 });
    const ears = spawnAt(app.presentation, 1000, 0);
    app.presentation.add(ears, AudioListener2D, { panDistance: 600 });
    app.step();
    app.frame(0);
    app.presentation.destroyImmediate(ears);
    app.step();
    app.frame(0);
    expect(starts(device.calls).map(({ pan }) => pan)).toEqual([0.5, 0]);
  });

  test("of several listeners that are visuals the one that was chosen is heard, as for players at one screen", () => {
    const { app, device, mixer } = setup(
      (w, step) => {
        if (step < 2) emitSound(w, hit, { at: { x: 1300, y: 0 } });
      },
      { sounds: UNLIMITED },
      undefined,
      { presentationEntities: 4 },
    );
    const visuals = app.presentation;
    // A choice among the listeners of the game, made before any visual listens: it is not looked up among them.
    const ofGame = spawnAt(app.world, 5000, 0);
    app.world.add(ofGame, AudioListener2D);
    mixer.listenTo(ofGame);
    const left = spawnAt(visuals, 1000, 0);
    const right = spawnAt(visuals, 1600, 0);
    expect(left).toBe(ofGame);
    for (const e of [left, right]) visuals.add(e, AudioListener2D, { panDistance: 600 });
    mixer.listenTo(right, "presentation");
    app.step();
    app.frame(0);
    mixer.listenTo(left, "presentation");
    app.step();
    app.frame(0);
    expect(starts(device.calls).map(({ pan }) => pan)).toEqual([-0.5, 0.5]);
  });

  test("a looping source follows its entity and only holds a voice while in earshot", () => {
    const { app, device, world } = setup();
    world.add(spawnAt(world, 0, 0), AudioListener2D, { panDistance: 400 });
    const torch = spawnAt(world, 200, 0);
    world.add(torch, AudioSource2D, { sound: wind, minDistance: 0, maxDistance: 400 });
    const moveTo = (x: number) => {
      device.clear();
      world.setField(torch, Transform2D, "x", x);
      app.step();
      app.frame(0);
      return device.calls;
    };

    expect(moveTo(200)).toMatchObject([{ type: "start", loop: true, volume: 0.5, pan: 0.5 }]);
    expect(moveTo(200)).toEqual([]);
    expect(moveTo(-100)).toMatchObject([{ type: "set", volume: 0.75, pan: -0.25 }]);
    expect(moveTo(900)).toMatchObject([{ type: "stop" }]);
    expect(moveTo(200)).toMatchObject([{ type: "start" }]);

    device.clear();
    world.destroyImmediate(torch);
    app.frame(0);
    expect(device.calls).toMatchObject([{ type: "stop" }]);
  });

  test("a one-shot source plays once each time `playing` turns on", () => {
    const { app, device, world } = setup();
    const bell = spawnAt(world, 0, 0);
    world.add(bell, AudioSource2D, { sound: hit, loop: false });
    app.frame(0);
    app.frame(0);
    expect(device.played()).toHaveLength(1);
    world.setField(bell, AudioSource2D, "playing", false);
    app.frame(0);
    world.setField(bell, AudioSource2D, "playing", true);
    app.frame(0);
    expect(device.played()).toHaveLength(2);
  });

  test("with several listeners the nearest is heard by default, and listenTo locks one even after it dies", () => {
    const { app, device, world, mixer } = setup((w) => emitSound(w, hit, { at: { x: 600, y: 0 } }));
    const near = spawnAt(world, 600, 0);
    const far = spawnAt(world, 9000, 0);
    for (const e of [near, far]) world.add(e, AudioListener2D);
    app.step();
    app.frame(0);
    expect(starts(device.calls).map((c) => c.volume)).toEqual([1]);

    mixer.listenTo(near);
    app.step();
    app.frame(0);
    world.destroyImmediate(near);
    app.step();
    app.frame(0);
    expect(starts(device.calls).map((c) => c.volume)).toEqual([1, 1, 1]);
  });

  test("multi-listener aggregation picks max gain without double-volume summation across 2-4 listeners", () => {
    const { app, device, world, mixer } = setup(
      (w, step) => {
        if (step === 0)
          emitSound(w, hit, { at: { x: 50, y: 0 }, minDistance: 100, maxDistance: 1000 });
        if (step === 1)
          emitSound(w, hit, { at: { x: 2300, y: 0 }, minDistance: 100, maxDistance: 1000 });
        if (step === 2)
          emitSound(w, hit, { at: { x: 9000, y: 0 }, minDistance: 100, maxDistance: 1000 });
      },
      { sounds: UNLIMITED },
    );
    const p1 = spawnAt(world, 0, 0);
    const p2 = spawnAt(world, 80, 0);
    const p3 = spawnAt(world, 2000, 0);
    const p4 = spawnAt(world, 4000, 0);
    for (const e of [p1, p2, p3, p4]) world.add(e, AudioListener2D, { panDistance: 600 });

    mixer.listenToMany([p1, p2, p3, p4], "nearest");
    app.stepN(3);
    app.frame(0);

    // Step 0: both p1 (d=50) and p2 (d=30) give gain=1 -> max gain is 1 (never 2), tie broken to closer p2 (dx=-30).
    // Step 1: p3 (d=300) dominates -> gain=(1000-300)/900, pan=300/600=0.5.
    // Step 2: out of earshot for all 4 listeners -> skipped.
    const calls = starts(device.calls);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.volume).toBeCloseTo(1, 9);
    expect(calls[0]!.pan).toBeCloseTo(-30 / 600, 9);
    expect(calls[1]!.volume).toBeCloseTo(700 / 900, 9);
    expect(calls[1]!.pan).toBeCloseTo(0.5, 9);
  });

  test("viewport-pan blends local pan with dominant listener viewportCenterX across split viewports", () => {
    const { app, device, world, mixer } = setup(
      (w, step) => {
        if (step === 0)
          emitSound(w, hit, { at: { x: 0, y: 0 }, minDistance: 100, maxDistance: 1000 });
        if (step === 1)
          emitSound(w, hit, { at: { x: 2000, y: 0 }, minDistance: 100, maxDistance: 1000 });
        if (step === 2)
          emitSound(w, hit, { at: { x: 2600, y: 0 }, minDistance: 100, maxDistance: 1000 });
      },
      { sounds: UNLIMITED },
    );
    const left = spawnAt(world, 0, 0);
    const right = spawnAt(world, 2000, 0);
    world.add(left, AudioListener2D, { panDistance: 600, viewportCenterX: 0.25 });
    world.add(right, AudioListener2D, { panDistance: 600, viewportCenterX: 0.75 });

    mixer.listenToMany([left, right], "viewport-pan");
    app.stepN(3);
    app.frame(0);

    const calls = starts(device.calls);
    expect(calls).toHaveLength(3);
    // Step 0: centered on left listener (localPan=0, viewportCenterX=0.25) -> 0.45 * -0.5 = -0.225
    expect(calls[0]!.pan).toBeCloseTo(-0.225, 9);
    expect(calls[0]!.volume).toBeCloseTo(1, 9);
    // Step 1: centered on right listener (localPan=0, viewportCenterX=0.75) -> 0.45 * 0.5 = 0.225
    expect(calls[1]!.pan).toBeCloseTo(0.225, 9);
    expect(calls[1]!.volume).toBeCloseTo(1, 9);
    // Step 2: 600px right of right listener (localPan=1, viewportCenterX=0.75) -> 0.55 * 1 + 0.45 * 0.5 = 0.775
    expect(calls[2]!.pan).toBeCloseTo(0.775, 9);
    expect(calls[2]!.volume).toBeCloseTo(400 / 900, 9);
  });

  test("listenToMany allows presentation viewportCenterX override without mutating simulation components", () => {
    const { app, device, world, mixer } = setup();
    const p1 = spawnAt(world, 0, 0);
    const p2 = spawnAt(world, 2000, 0);
    world.add(p1, AudioListener2D, { panDistance: 600 });
    world.add(p2, AudioListener2D, { panDistance: 600 });

    const torch = spawnAt(world, 2000, 0);
    world.add(torch, AudioSource2D, { sound: wind, minDistance: 100, maxDistance: 1000 });

    const target = { entity: p2, viewportCenterX: 0.75 };
    const hashBefore = world.stateHash();
    mixer.listenToMany([{ entity: p1, viewportCenterX: 0.25 }, target], "viewport-pan");
    // Mutating the passed object after registration must not bypass validation or alter panning.
    target.viewportCenterX = 99;
    app.frame(0);
    expect(world.stateHash()).toBe(hashBefore);
    expect(world.getField(p2, AudioListener2D, "viewportCenterX")).toBe(0.5);
    expect(starts(device.calls)).toMatchObject([{ type: "start", volume: 1, pan: 0.225 }]);

    expect(() => mixer.listenToMany([])).toThrow(/needs at least one listener/);
    expect(() =>
      mixer.listenToMany([{ entity: p1, viewportCenterX: 1.5 }], "viewport-pan"),
    ).toThrow(/viewportCenterX/);
    expect(() => mixer.listenToMany([p1], "invalid" as "nearest")).toThrow(/mode/);
  });

  test("NaN viewportCenterX on AudioListener2D falls back safely without producing NaN pan", () => {
    const { app, device, world, mixer } = setup((w) => emitSound(w, hit, { at: { x: 300, y: 0 } }));
    const ears = spawnAt(world, 0, 0);
    world.add(ears, AudioListener2D, { panDistance: 600, viewportCenterX: Number.NaN });
    mixer.listenToMany([ears], "viewport-pan");
    app.step();
    app.frame(0);
    const call = starts(device.calls)[0]!;
    expect(Number.isFinite(call.pan)).toBe(true);
    expect(call.pan).toBeCloseTo(0.55 * 0.5, 9);
  });

  test("0 listeners plays centered and 1 listener preserves standard pan", () => {
    const zero = setup((w) => emitSound(w, hit, { at: { x: 500, y: 0 } }));
    zero.app.step();
    zero.app.frame(0);
    expect(starts(zero.device.calls)).toMatchObject([{ volume: 1, pan: 0 }]);

    const one = setup((w) => emitSound(w, hit, { at: { x: 300, y: 0 } }));
    one.world.add(spawnAt(one.world, 0, 0), AudioListener2D, { panDistance: 600 });
    one.app.step();
    one.app.frame(0);
    expect(starts(one.device.calls)[0]!.pan).toBeCloseTo(0.5, 9);
  });
});

/** Unlike on the silent device, one-shots keep playing. */
function lasting(device: AudioBackend<never, Assets>): AudioBackend<never, Assets> {
  return {
    ...device,
    create: (host) => device.create({ ...host, voiceEnded() {} }),
  };
}

describe("voice limit", () => {
  function limited(maxVoices: number) {
    const { app, device, mixer, world } = setup(
      undefined,
      { maxVoices, sounds: UNLIMITED },
      lasting,
    );
    return { app, device, mixer, world };
  }

  test("a new sound takes the least important voice: lower priority, then one-shots, then the oldest", () => {
    const { mixer } = limited(4);
    const loop = mixer.play(wind, { loop: true });
    const first = mixer.play(hit);
    const second = mixer.play(hit);
    const footstep = mixer.play(shot, { priority: -1 });
    const all = [loop, first, second, footstep];
    const playing = () => all.map((v) => mixer.isPlaying(v));
    mixer.play(hit, { priority: 5 });
    expect(playing()).toEqual([true, true, true, false]);
    mixer.play(hit, { priority: 5 });
    expect(playing()).toEqual([true, false, true, false]);
    mixer.play(hit, { priority: 5 });
    expect(playing()).toEqual([true, false, false, false]);
    mixer.play(hit, { priority: 5 });
    expect(playing()).toEqual([false, false, false, false]);
  });

  test("a sound less important than everything playing is not played", () => {
    const { mixer, device } = limited(1);
    const warning = mixer.play(wind, { priority: 1 });
    const step = mixer.play(hit);
    expect(mixer.isPlaying(step)).toBe(false);
    expect(mixer.isPlaying(warning)).toBe(true);
    expect(device.played()).toEqual(["sfx/wind.mp3"]);
  });

  test("looping sources beyond the limit wait, and one that lost its voice returns when there is room", () => {
    const { app, mixer, device, world } = limited(2);
    for (let i = 0; i < 3; i++) {
      const torch = world.spawn();
      addTransform(world, torch, {});
      world.add(torch, AudioSource2D, { sound: wind });
    }
    app.frame(0);
    app.frame(0);
    expect(device.calls.map((c) => c.type)).toEqual(["start", "start"]);

    const alarm = mixer.play(hit, { priority: 1 });
    app.frame(0);
    expect(device.calls.map((c) => c.type)).toEqual(["start", "start", "stop", "start"]);
    device.clear();
    mixer.stop(alarm);
    app.frame(0);
    expect(device.played()).toEqual(["sfx/wind.mp3"]);
  });
});

describe("limits per sound and group", () => {
  const burst =
    (count: number, sounds = [hit]) =>
    (world: World, step: number) => {
      if (step !== 1) return;
      for (let i = 0; i < count; i++) emitSound(world, sounds[i % sounds.length]!, { volume: 0.5 });
    };

  test("of 60 equal hits in a step a few start, the last one louder, and nothing else loses its voice", () => {
    const { app, device, mixer } = setup(burst(60), { maxVoices: 5 }, lasting);
    const warning = mixer.play(shot);
    app.stepN(2);
    app.frame(0);
    expect(starts(device.calls).map((c) => c.path)).toEqual([
      "sfx/shot.mp3",
      ...Array(4).fill("sfx/hit.mp3"),
    ]);
    expect(mixer.isPlaying(warning)).toBe(true);
    const raised = device.calls.filter((c) => c.type === "set");
    expect(raised).toEqual([expect.objectContaining({ volume: expect.closeTo(0.8) })]);
  });

  test("once the time is over the sound starts again, also while the game stands still", () => {
    const { app, device, mixer } = setup(undefined, {
      sounds: { "sfx/hit.mp3": { limit: { count: 2, seconds: 0.1 } } },
    });
    app.time.hold(0);
    for (let i = 0; i < 5; i++) mixer.play(hit);
    app.frame(0.09);
    mixer.play(hit);
    expect(device.played()).toHaveLength(2);
    app.frame(0.02);
    mixer.play(hit);
    expect(device.played()).toHaveLength(3);
  });

  test("starts close together climb per run up to the top, dropped ones too, and start again after a gap", () => {
    const { app, device, mixer } = setup(undefined, {
      sounds: {
        "sfx/hit.mp3": {
          rise: { within: 0.4, step: 2, steps: 3 },
          limit: { count: 1, seconds: 0.05 },
        },
      },
    });
    const pitches = () => starts(device.calls).map(({ pitch }) => pitch);
    mixer.play(hit, { run: 0 });
    app.frame(0.1);
    mixer.play(hit, { run: 1 });
    mixer.play(hit, { run: 0 }); // dropped by the limit, still a step
    app.frame(0.1);
    mixer.play(hit, { run: 0 });
    app.frame(0.1);
    mixer.play(hit, { run: 0 });
    app.frame(0.1);
    mixer.play(hit, { run: 1 });
    app.frame(0.1);
    mixer.play(hit, { run: 0 }); // at the top it stays there
    app.frame(0.5);
    mixer.play(hit, { run: 0 });
    expect(pitches()).toEqual([1, 1, 4, 8, 2, 8, 1]);
  });

  test("emitSound keeps each run apart", () => {
    const { app, device } = setup(
      (world, step) => {
        if (step !== 1) return;
        for (const run of [0, 1, 0, 1, 0]) emitSound(world, hit, { run });
      },
      { sounds: { "sfx/hit.mp3": { rise: { within: 0.4, step: 2, steps: 3 }, limit: false } } },
    );
    app.stepN(2);
    app.frame(0);
    expect(starts(device.calls).map(({ pitch }) => pitch)).toEqual([1, 1, 2, 2, 4]);
  });

  test("a rollback of a burst adds nothing to it, but another piece of the file is heard", () => {
    let from = 0;
    const { app, device } = setup((world, step) => {
      if (step === 1) for (let i = 0; i < 60; i++) emitSound(world, hit, { from, duration: 0.2 });
    });
    app.step();
    const past = app.world.snapshot();
    app.step();
    app.frame(0);
    app.time.hold(0);
    const replay = () => {
      app.world.restore(past);
      // So that the limit alone would allow more.
      app.frame(0.06);
      app.step();
      app.frame(0);
    };
    for (let i = 0; i < 5; i++) replay();
    expect(starts(device.calls).map((c) => c.from)).toEqual([0, 0, 0, 0]);
    from = 1;
    replay();
    expect(starts(device.calls).map((c) => c.from)).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
  });

  test("a group limits its sounds together, and each keeps its own limit", () => {
    const { app, device } = setup(burst(20, [hit, shot]), {
      sounds: {
        "sfx/hit.mp3": { group: "combat", limit: { count: 1 } },
        "sfx/shot.mp3": { group: "combat", limit: false },
      },
      groups: { combat: { count: 3 } },
    });
    app.stepN(2);
    app.frame(0);
    expect(device.played()).toEqual(["sfx/hit.mp3", "sfx/shot.mp3", "sfx/shot.mp3"]);
    expect(() => setup(undefined, { sounds: { "sfx/hit.mp3": { group: "combt" } } })).toThrow(
      /"sfx\/hit.mp3" is in the group "combt"/,
    );
  });

  test("a near hit merged into a distant one is heard at its own loudness", () => {
    const { app, device, mixer } = setup(
      undefined,
      { sounds: { "sfx/hit.mp3": { limit: { count: 1 } } } },
      lasting,
    );
    mixer.play(hit, { volume: 0.01 });
    mixer.play(hit, { volume: 0.9 });
    app.frame(0);
    expect(device.calls.at(-1)).toMatchObject({ type: "set", volume: expect.closeTo(0.9) });
  });

  test("limits leave the simulation alone", () => {
    const run = (options: Partial<AudioPluginOptions>) => {
      const { app } = setup(burst(60), options);
      app.stepN(3);
      app.frame(0);
      return app.world.stateHash();
    };
    expect(run({})).toBe(run({ sounds: { "sfx/hit.mp3": { limit: false } } }));
  });

  test("cooldown throttles bursts without boosting active voices and respects clock pause and seek reset", () => {
    const { app, device, mixer } = setup(
      undefined,
      { sounds: { "sfx/hit.mp3": { cooldown: 0.1 } } },
      lasting,
    );
    const first = mixer.play(hit, { volume: 0.5 });
    expect(mixer.isPlaying(first)).toBe(true);

    app.frame(0.05);
    const dropped1 = mixer.play(hit, { volume: 0.9 });
    expect(mixer.isPlaying(dropped1)).toBe(false);

    // Clock stays paused in paused_idle, so cooldown does not expire.
    app.setExecutionPhase("paused_idle");
    app.frame(0.2);
    app.setExecutionPhase("playing");
    app.frame(0.03); // total playing time = 0.08 < 0.1
    expect(mixer.isPlaying(mixer.play(hit))).toBe(false);
    expect(device.calls.filter((c) => c.type === "set")).toEqual([]);

    // Once total playing time reaches cooldown, the sound starts again.
    app.frame(0.03); // total playing time = 0.11 >= 0.1
    expect(mixer.isPlaying(mixer.play(hit))).toBe(true);

    // Different trimmed pieces keep independent cooldowns, and loops bypass cooldown.
    expect(mixer.isPlaying(mixer.play(hit, { from: 0.5, duration: 0.2 }))).toBe(true);
    expect(mixer.isPlaying(mixer.play(hit, { loop: true }))).toBe(true);

    // Timeline seek resets cooldown immediately.
    app.notifyTimelineSeek(-1);
    expect(mixer.isPlaying(mixer.play(hit))).toBe(true);
  });

  test("maxConcurrent caps active voices per cue without boosting and frees slots when voices end", () => {
    const { app, device, mixer, world } = setup(
      undefined,
      {
        maxVoices: 8,
        sounds: {
          "sfx/hit.mp3": { maxConcurrent: 2 },
          "sfx/wind.mp3": { maxConcurrent: 1 },
        },
      },
      lasting,
    );
    const bg = mixer.play(shot);
    const h1 = mixer.play(hit);
    const h2 = mixer.play(hit);
    const h3 = mixer.play(hit);
    expect([
      mixer.isPlaying(bg),
      mixer.isPlaying(h1),
      mixer.isPlaying(h2),
      mixer.isPlaying(h3),
    ]).toEqual([true, true, true, false]);
    expect(device.calls.filter((c) => c.type === "set")).toEqual([]);

    mixer.stop(h1);
    const h4 = mixer.play(hit);
    expect(mixer.isPlaying(h4)).toBe(true);

    // Looping AudioSource2D entities wait when maxConcurrent is full and claim the slot once freed.
    const a = spawnAt(world, 0, 0);
    const b = spawnAt(world, 0, 0);
    world.add(a, AudioSource2D, { sound: wind });
    world.add(b, AudioSource2D, { sound: wind });
    device.clear();
    app.frame(0);
    expect(device.played()).toEqual(["sfx/wind.mp3"]);

    world.destroyImmediate(a);
    device.clear();
    app.frame(0);
    expect(device.played()).toEqual(["sfx/wind.mp3"]);
  });

  test("starts dropped by cooldown or maxConcurrent still climb rise steps", () => {
    const { app, device, mixer } = setup(
      undefined,
      {
        sounds: {
          "sfx/hit.mp3": {
            cooldown: 0.1,
            rise: { within: 0.4, step: 2, steps: 3 },
            limit: false,
          },
          "sfx/shot.mp3": {
            maxConcurrent: 1,
            rise: { within: 0.4, step: 2, steps: 3 },
            limit: false,
          },
        },
      },
      lasting,
    );

    mixer.play(hit); // step 0 -> pitch 1
    app.frame(0.05);
    mixer.play(hit); // dropped by cooldown -> step 1
    app.frame(0.06);
    mixer.play(hit); // step 2 -> pitch 4

    const s1 = mixer.play(shot); // step 0 -> pitch 1
    mixer.play(shot); // dropped by maxConcurrent -> step 1
    mixer.stop(s1);
    mixer.play(shot); // step 2 -> pitch 4

    const hitPitches = starts(device.calls)
      .filter((c) => c.path === "sfx/hit.mp3")
      .map((c) => c.pitch);
    const shotPitches = starts(device.calls)
      .filter((c) => c.path === "sfx/shot.mp3")
      .map((c) => c.pitch);
    expect(hitPitches).toEqual([1, 4]);
    expect(shotPitches).toEqual([1, 4]);
  });

  test("invalid cooldown, maxConcurrent, pitch, volume, and weights are rejected", () => {
    expect(() => setup(undefined, { sounds: { "sfx/hit.mp3": { cooldown: -0.1 } } })).toThrow(
      /cooldown/,
    );
    expect(() => setup(undefined, { sounds: { "sfx/hit.mp3": { maxConcurrent: 0 } } })).toThrow(
      /maxConcurrent/,
    );
    expect(() => setup(undefined, { sounds: { "sfx/hit.mp3": { maxConcurrent: 1.5 } } })).toThrow(
      /maxConcurrent/,
    );
    expect(() => setup(undefined, { sounds: { "sfx/hit.mp3": { pitch: [0, 1] } } })).toThrow(
      /pitch/,
    );
    expect(() => setup(undefined, { sounds: { "sfx/hit.mp3": { pitch: [1.2, 0.8] } } })).toThrow(
      /pitch/,
    );
    expect(() => setup(undefined, { sounds: { "sfx/hit.mp3": { volume: [-0.1, 1] } } })).toThrow(
      /volume/,
    );
    expect(() =>
      setup(undefined, {
        sounds: {
          "sfx/hit.mp3": { others: [{ path: "sfx/hit2.mp3", weight: Number.POSITIVE_INFINITY }] },
        },
      }),
    ).toThrow(/weight/);
  });
});

describe("mixer", () => {
  test("active and new voices on a bus follow slow-motion recovery and compose with ancestor rates", () => {
    const buses = defineBuses({ effects: { parent: "sfx" }, ui: {} });
    const { app, mixer, device } = setup(undefined, {
      buses,
      sounds: { "sfx/wind.mp3": { pitch: [1.5, 1.5] } },
    });
    mixer.setPlaybackRate(buses.sfx, 0.5, { followTimeScale: true });
    mixer.setPlaybackRate(buses.effects, 2, { followTimeScale: true });
    const active = mixer.play(wind, { loop: true, bus: buses.effects, pitch: 2 });
    mixer.play(wind, { loop: true, bus: buses.ui });
    expect(starts(device.calls).map(({ pitch }) => pitch)).toEqual([3, 1.5]);

    app.time.slow({ scale: 0.25, seconds: 0, easeOut: 0.25, ease: (t) => t * t });
    mixer.play(wind, { loop: true, bus: buses.effects });
    expect(starts(device.calls).at(-1)?.pitch).toBe(0.375);
    device.clear();
    app.frame(0.125);
    expect(device.calls).toMatchObject([
      { type: "set", voice: active, pitch: expect.closeTo(1.3125, 10) },
      { type: "set", pitch: expect.closeTo(0.65625, 10) },
    ]);
    device.clear();
    app.frame(0.125);
    expect(device.calls).toMatchObject([
      { type: "set", voice: active, pitch: 3 },
      { type: "set", pitch: 1.5 },
    ]);
  });

  test("a backend without pitch support receives ordinary voice playback", () => {
    const { app, mixer, device } = setup(undefined, { unsupported: ["pitch"] });
    const { sfx } = defineBuses();
    mixer.setPlaybackRate(sfx, 0.5, { followTimeScale: true });
    app.time.hold(0);
    const voice = mixer.play(wind, { loop: true, pitch: 1.5 });
    app.frame(DT);
    mixer.fade(voice, 0.5, 1);
    expect(device.calls).toMatchObject([
      { type: "start", pitch: 1 },
      { type: "set", pitch: 1, volume: 0.5 },
    ]);
  });

  test("a held clock slows effects without freezing playback and resetting the bus restores their pitch", () => {
    const { app, mixer, device } = setup();
    const { sfx } = defineBuses();
    const voice = mixer.play(wind, { loop: true });
    expect(() => mixer.setPlaybackRate(sfx, 0)).toThrow(/sfx.*positive/);
    app.time.hold(0);
    mixer.setPlaybackRate(sfx, 1, { followTimeScale: true });
    app.frame(DT);
    mixer.setPlaybackRate(sfx, 1);
    expect(device.calls).toMatchObject([
      { type: "start", voice, pitch: 1 },
      { type: "set", voice, pitch: 0.125 },
      { type: "set", voice, pitch: 1 },
    ]);
  });

  test("the music transport continues while the master bus follows time scale", async () => {
    const { app, mixer, device } = setup();
    mixer.setPlaybackRate(defineBuses().master, 0.5, { followTimeScale: true });
    app.time.hold(0);
    await mixer.playMusic(calm, { crossfade: 0 });
    expect(device.calls).toMatchObject([{ type: "musicStart", paths: [calm], delay: 0 }]);
    device.clear();
    app.frame(DT);
    expect(mixer.currentMusic).toBe(calm);
    expect(device.calls).toEqual([]);
  });

  test("unknown sounds and buses are rejected", () => {
    const { app, mixer } = setup();
    expect(() => mixer.play(99)).toThrow(/unknown handle 99/);
    const image = app.get(Assets).texture("egg.png");
    expect(() => mixer.play(image)).toThrow(/"egg.png" is not a sound/);
    expect(() => mixer.play(hit, { bus: defineBuses({ ui: {} }).ui })).toThrow(/no bus has id 3/);
  });

  test("unmuting a bus brings back the volume set while it was muted", () => {
    const { mixer, device } = setup();
    const { sfx } = defineBuses();
    mixer.setMuted(sfx, true);
    mixer.setVolume(sfx, 0.3);
    mixer.setMuted(sfx, false);
    expect(device.calls).toMatchObject([
      { type: "bus", bus: sfx, gain: 0 },
      { type: "bus", bus: sfx, gain: 0.3 },
    ]);
  });

  test("a voice fades and stops; afterwards its id does nothing", () => {
    const { mixer, device } = setup();
    const voice = mixer.play(wind, { loop: true, pan: 0.25 });
    mixer.fade(voice, 0.2, 2);
    mixer.stop(voice, 0.5);
    mixer.stop(voice);
    mixer.fade(voice, 1, 1);
    expect(mixer.isPlaying(voice)).toBe(false);
    expect(device.calls.slice(1)).toEqual([
      { type: "set", voice, seconds: 2, volume: 0.2, pitch: 1, pan: 0.25 },
      { type: "stop", voice, fade: 0.5 },
    ]);
  });

  test("music crossfades once the new track is ready; asking for the current track does nothing", async () => {
    const { mixer, device } = setup();
    await mixer.playMusic(calm, { crossfade: 0 });
    await mixer.playMusic(calm);
    device.clear();
    const started = mixer.playMusic(boss, { crossfade: 2, loopStart: 4, loopEnd: 36 });
    expect(device.calls).toEqual([]);
    await started;
    expect(device.calls).toMatchObject([
      { type: "musicStop", paths: ["bgm/calm.mp3"], fade: 2 },
      { type: "musicStart", paths: ["bgm/boss.mp3"], fadeIn: 2, loopStart: 4, loopEnd: 36 },
    ]);
  });

  test("a track that was replaced or stopped while loading never starts", async () => {
    const { mixer, device } = setup();
    const musicStarts = () => device.calls.flatMap((c) => (c.type === "musicStart" ? c.paths : []));
    await Promise.all([mixer.playMusic(calm), mixer.playMusic(boss)]);
    expect(musicStarts()).toEqual(["bgm/boss.mp3"]);
    const loading = mixer.playMusic(calm);
    mixer.stopMusic();
    await loading;
    expect(musicStarts()).toEqual(["bgm/boss.mp3"]);
    expect(mixer.currentMusic).toBeUndefined();
  });
});

describe("buses", () => {
  const buses = defineBuses({ steps: { parent: "sfx" }, speech: {} });
  const gains = (calls: readonly SilentAudioCall[]) =>
    calls.flatMap((c) => (c.type === "bus" ? [[c.bus, c.gain, c.seconds]] : []));

  test("a bus can only feed one that is defined before it", () => {
    expect(() => defineBuses({ a: { parent: "b" }, b: {} })).toThrow(/"a" feeds "b"/);
  });

  test("solo keeps the bus, what feeds it and what it feeds; everything else is silent until it ends", () => {
    const { mixer, device } = setup(undefined, { buses });
    mixer.setSolo(buses.sfx, true);
    expect(gains(device.calls)).toEqual([
      [buses.music, 0, 0],
      [buses.speech, 0, 0],
    ]);
    device.clear();
    mixer.setSolo(buses.sfx, false);
    expect(gains(device.calls)).toEqual([
      [buses.music, 1, 0],
      [buses.speech, 1, 0],
    ]);
  });

  test("music goes down while something plays on the ducking bus and comes back to its volume", () => {
    const { app, mixer, device } = setup(undefined, { buses });
    mixer.setVolume(buses.music, 0.5);
    mixer.setDucking(buses.music, buses.speech, { volume: 0.2, attack: 0.1, release: 1 });
    device.clear();
    mixer.play(wind, { loop: true, bus: buses.steps });
    app.frame(0);
    expect(gains(device.calls)).toEqual([]);
    const line = mixer.play(wind, { loop: true, bus: buses.speech });
    app.frame(0);
    app.frame(0);
    expect(gains(device.calls)).toEqual([[buses.music, 0.1, 0.1]]);
    mixer.stop(line);
    app.frame(0);
    expect(gains(device.calls).at(-1)).toEqual([buses.music, 0.5, 1]);
    expect(() => mixer.setDucking(buses.sfx, buses.steps)).toThrow(/turn down both/);
  });

  test("effects the host cannot play are left out, and bad values are rejected by name", () => {
    const { mixer, device } = setup(undefined, { unsupported: ["reverb"] });
    const { sfx } = defineBuses();
    mixer.setEffects(sfx, [
      { type: "reverb", seconds: 2 },
      { type: "lowpass", frequency: 800 },
    ]);
    expect(device.calls).toMatchObject([
      { type: "effects", effects: [{ type: "lowpass", frequency: 800 }, { type: "lowpass" }] },
    ]);
    expect(mixer.supports("reverb")).toBe(false);
    expect(() => mixer.setEffects(sfx, [{ type: "delay", seconds: 1, feedback: 1.2 }])).toThrow(
      /delay: feedback must be between 0 and 0.95, got 1.2/,
    );
  });
});

describe("snapshots", () => {
  const { music, sfx } = defineBuses();
  const OPEN = 22050;
  const gains = (calls: readonly SilentAudioCall[]) =>
    calls.flatMap((c) => (c.type === "bus" ? [[c.bus, c.gain, c.seconds]] : []));
  const lowpasses = (calls: readonly SilentAudioCall[]) =>
    calls.flatMap((c) =>
      c.type === "effects"
        ? [[c.bus, ...c.effects.flatMap((e) => (e.type === "lowpass" ? [e.frequency] : []))]]
        : [],
    );

  test("two overlap, leaving one keeps the other, and the volume the player chose meanwhile is left", () => {
    const { mixer, device } = setup();
    mixer.setVolume(music, 0.8);
    device.clear();
    const paused = mixer.enter({ music: { volume: 0.5, lowpass: 900 } }, 0.2);
    const hurt = mixer.enter({ music: { volume: 0.25, lowpass: 400 }, sfx: { lowpass: 2000 } }, 1);
    expect(gains(device.calls)).toEqual([
      [music, 0.4, 0.2],
      [music, 0.1, 1],
    ]);
    expect(lowpasses(device.calls)).toEqual([
      [music, 900],
      [music, 400],
      [sfx, 2000],
    ]);
    device.clear();
    mixer.setLevel(music, 0.7);
    hurt.leave(0.3);
    hurt.leave(0.3);
    expect(gains(device.calls).at(-1)).toEqual([music, 0.7 ** 2 * 0.5, 0.3]);
    expect(lowpasses(device.calls)).toEqual([
      [music, 900],
      [sfx, OPEN],
    ]);
    paused.leave();
    expect(gains(device.calls).at(-1)).toEqual([music, 0.7 ** 2, 0.25]);
    expect(lowpasses(device.calls).at(-1)).toEqual([music, OPEN]);
    expect(mixer.getVolume(music)).toBe(0.7 ** 2);
  });

  test("the effects of a bus may change while a snapshot filters it", () => {
    const { mixer, device } = setup();
    const paused = mixer.enter({ sfx: { lowpass: 900 } });
    mixer.setEffects(sfx, [{ type: "reverb", seconds: 1 }]);
    paused.leave();
    expect(device.calls.slice(-2)).toMatchObject([
      { effects: [{ type: "reverb" }, { type: "lowpass", frequency: 900 }] },
      { effects: [{ type: "reverb" }, { type: "lowpass", frequency: OPEN }] },
    ]);
  });

  test("a host without a low-pass only changes the volume", () => {
    const { mixer, device } = setup(undefined, { unsupported: ["lowpass"] });
    mixer.enter({ music: { volume: 0.5, lowpass: 900 } });
    expect(gains(device.calls)).toEqual([[music, 0.5, 0.25]]);
    expect(lowpasses(device.calls)).toEqual([[music]]);
  });

  test("a wrong bus name, frequency or level is rejected and changes nothing", () => {
    const { mixer, device } = setup();
    expect(() => mixer.enter({ musik: { volume: 0 } })).toThrow(/"musik"; there are master, music/);
    expect(() => mixer.enter({ sfx: { volume: 0 }, music: { lowpass: 2 } })).toThrow(/lowpass/);
    expect(() => mixer.setLevel(sfx, 70)).toThrow(/between 0 and 1, got 70/);
    expect(device.calls).toEqual([]);
  });
});

describe("variations", () => {
  const sounds = {
    "sfx/hit.mp3": {
      others: ["sfx/hit2.mp3", "sfx/hit3.mp3"],
      pitch: [0.9, 1.1] as const,
      limit: false as const,
    },
  };

  /** What 40 steps with a hit each sound like. `ui` also plays the hit from game code. */
  function run(ui: boolean) {
    const { app, mixer, device } = setup((world) => emitSound(world, hit, { volume: 0.5 }), {
      sounds,
    });
    for (let i = 0; i < 40; i++) {
      if (ui) mixer.play(hit);
      app.step();
      app.frame(0);
    }
    return starts(device.calls)
      .filter((c) => c.volume === 0.5)
      .map((c) => ({ path: c.path, pitch: c.pitch }));
  }

  test("every file is heard, none twice in a row, within the pitch range", () => {
    const heard = run(false);
    expect(new Set(heard.map((h) => h.path)).size).toBe(3);
    expect(heard.some((h, i) => h.path === heard[i - 1]?.path)).toBe(false);
    expect(heard.every((h) => h.pitch >= 0.9 && h.pitch <= 1.1)).toBe(true);
  });

  test("a replay sounds the same, also with other sounds from the UI", () => {
    expect(run(true)).toEqual(run(false));
  });

  test("a fade keeps the variation of the sound", () => {
    const { mixer, device } = setup(undefined, {
      sounds: { "sfx/wind.mp3": { pitch: [2, 2], volume: [0.5, 0.5] } },
    });
    const voice = mixer.play(wind, { loop: true });
    mixer.fade(voice, 0.4, 1);
    expect(device.calls.at(-1)).toMatchObject({ type: "set", volume: 0.2, pitch: 2 });
  });

  test("two variants strictly alternate even with skewed weights, and duplicate paths fall back safely", () => {
    const { mixer, device } = setup(undefined, {
      sounds: {
        "sfx/hit.mp3": {
          others: [{ path: "sfx/hit2.mp3", weight: 1e9 }],
          limit: false,
        },
        "sfx/shot.mp3": {
          others: ["sfx/shot.mp3"],
          limit: false,
        },
      },
    });
    for (let i = 0; i < 6; i++) mixer.play(hit);
    for (let i = 0; i < 3; i++) mixer.play(shot);
    const hitPlays = starts(device.calls)
      .filter((c) => c.path.startsWith("sfx/hit"))
      .map((c) => c.path);
    const shotPlays = starts(device.calls)
      .filter((c) => c.path === "sfx/shot.mp3")
      .map((c) => c.path);
    expect(hitPlays.every((p, i) => p !== hitPlays[i - 1])).toBe(true);
    expect(new Set(hitPlays).size).toBe(2);
    expect(shotPlays).toEqual(["sfx/shot.mp3", "sfx/shot.mp3", "sfx/shot.mp3"]);
  });

  test("a single-variant sound plays repeatedly within its pitch and volume bounds", () => {
    const { app, device } = setup((world) => emitSound(world, hit), {
      sounds: {
        "sfx/hit.mp3": {
          others: [],
          pitch: [0.92, 1.08],
          volume: [0.75, 0.95],
          limit: false,
        },
      },
    });
    for (let i = 0; i < 20; i++) {
      app.step();
      app.frame(0);
    }
    const played = starts(device.calls);
    expect(played).toHaveLength(20);
    expect(played.every((c) => c.path === "sfx/hit.mp3")).toBe(true);
    expect(played.every((c) => c.pitch >= 0.92 && c.pitch <= 1.08)).toBe(true);
    expect(played.every((c) => c.volume >= 0.75 && c.volume <= 0.95)).toBe(true);
    expect(new Set(played.map((c) => c.pitch)).size).toBeGreaterThan(1);
    expect(new Set(played.map((c) => c.volume)).size).toBeGreaterThan(1);
  });
});

describe("levels", () => {
  const level = (gain: number) => ({ gain, duration: 1, delay: 0 });

  test("the gain of the file that plays is part of every volume", () => {
    const { mixer, device } = setup(undefined, {
      levels: { "sfx/wind.mp3": level(0.1), "sfx/wind2.mp3": level(0.5) },
      sounds: { "sfx/wind.mp3": { others: [{ path: "sfx/wind2.mp3", weight: 1e9 }] } },
    });
    const voice = mixer.play(wind, { loop: true, volume: 0.8 });
    mixer.fade(voice, 0.4, 1);
    expect(device.calls).toMatchObject([
      { type: "start", path: "sfx/wind2.mp3", volume: 0.4 },
      { type: "set", volume: 0.2 },
    ]);
  });

  test("the layers and sections of one music keep their balance", async () => {
    const { mixer, device } = setup(undefined, {
      levels: { "pads.mp3": level(0.5), "drums.mp3": level(2) },
    });
    const files = { pads: "pads.mp3", drums: "drums.mp3" };
    await mixer.playMusic({ bpm: 120, sections: { calm: { files } } }, { volume: 0.8 });
    expect(device.calls).toMatchObject([{ type: "musicStart", volumes: [0.4, 0.4] }]);
    mixer.setMusicLayer("drums", 0.5);
    expect(device.calls.at(-1)).toMatchObject({ path: "drums.mp3", volume: 0.2 });
  });
});

describe("music sections", () => {
  // A bar is 2 seconds.
  const score: Music = {
    bpm: 120,
    sections: {
      calm: { files: { pads: "calm-pads.mp3", drums: "calm-drums.mp3" }, loopEnd: 15 },
      fight: { files: { pads: "fight-pads.mp3", drums: "fight-drums.mp3" } },
      win: { files: "win.mp3", next: "calm" },
    },
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve));

  async function play(options: SilentAudioOptions = {}) {
    const all = setup(undefined, options);
    await all.mixer.playMusic(score, { crossfade: 0, layers: { drums: 0 } });
    const at = (seconds: number) => {
      all.device.musicPosition = seconds;
      all.app.frame(0);
    };
    all.device.clear();
    return { ...all, at };
  }

  test("a section waits for the bar and is handed over ahead of it", async () => {
    const { mixer, device, at } = await play();
    const changed = mixer.setMusicSection("fight");
    await settle();
    at(5);
    at(5.8);
    expect(device.calls).toEqual([]);
    expect(mixer.musicSection).toBe("fight");
    at(5.95);
    await changed;
    expect(device.calls).toMatchObject([
      { type: "musicStop", paths: ["calm-pads.mp3", "calm-drums.mp3"], fade: 0 },
      { type: "musicStart", paths: ["fight-pads.mp3", "fight-drums.mp3"], volumes: [1, 0] },
    ]);
    for (const call of device.calls) expect("delay" in call && call.delay).toBeCloseTo(0.05);
  });

  test("a cut never lies behind the loop end, and a loop that a slow frame jumped over still changes", async () => {
    const { mixer, device, at } = await play();
    void mixer.setMusicSection("fight");
    await settle();
    at(14.5);
    expect(device.calls).toEqual([]);
    at(0.3);
    expect(device.calls).toMatchObject([{ type: "musicStop" }, { type: "musicStart", delay: 0 }]);
  });

  test("going back before the bar leaves the music alone", async () => {
    const { mixer, device, at } = await play();
    const changed = mixer.setMusicSection("fight");
    await settle();
    at(1);
    await mixer.setMusicSection("calm");
    await changed;
    at(1.95);
    expect(device.calls).toMatchObject([
      { type: "musicStop", paths: ["fight-pads.mp3", "fight-drums.mp3"] },
    ]);
  });

  test("a layer fades, and keeps its volume in the next section", async () => {
    const { mixer, device, at } = await play();
    mixer.setMusicLayer("drums", 0.7, 2);
    expect(device.calls).toEqual([
      { type: "musicVolume", path: "calm-drums.mp3", volume: 0.7, seconds: 2 },
    ]);
    const changed = mixer.setMusicSection("fight", { at: "now" });
    await changed;
    at(0);
    expect(device.calls.at(-1)).toMatchObject({ type: "musicStart", volumes: [1, 0.7] });
    expect(() => mixer.setMusicLayer("bass", 1)).toThrow(/no layer "bass"; it has: pads, drums/);
    expect(() => mixer.setMusicSection("boss")).toThrow(/no section "boss"/);
  });

  test("a host that cannot keep layers in step gets the first one", async () => {
    const { mixer, device } = await play({ unsupported: ["musicLayers"] });
    await mixer.setMusicSection("fight", { at: "now" });
    expect(device.calls.at(-1)).toMatchObject({ paths: ["fight-pads.mp3"], volumes: [1] });
  });
});

test("a silent mixer cannot certify audible readiness", async () => {
  const { mixer, app } = setup();
  const handle = app.get(Assets).asset("sound", "sfx/hit.mp3");
  const failure = await Effect.runPromise(
    Effect.scoped(Effect.flip(mixer.prepareSounds([handle]))),
  );
  expect(failure).toMatchObject({ reason: "capability" });
});
