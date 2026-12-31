import { describe, expect, spyOn, test } from "bun:test";
import { Assets, assetsPlugin, createAssets } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { AudioMixer, AudioSource2D, audioPlugin } from "@takten/audio";
import { addTransform, transformPlugin } from "@takten/transform";
import type { BusId, SoundLevels, VoiceId, VoiceStart } from "@takten/audio";
import { downloadError } from "@takten/platform";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";

import {
  Effects,
  OfflineAudio,
  OfflineMix,
  webAudio,
  type EffectsContext,
  type LoadBytes,
} from "./index";
import { FakeContext, fakeNode } from "./testing";

const BUS_PARENTS = [0, 0, 0] as BusId[];

const setup = (
  hidden = false,
  levels: SoundLevels = {},
  loadBytes: LoadBytes = () => Effect.succeed(new Uint8Array(0)),
) =>
  Effect.gen(function* () {
    const ctx = new FakeContext();
    const gestures = new EventTarget();
    const page = Object.assign(new EventTarget(), { hidden });
    const ended: VoiceId[] = [];
    const app = yield* buildApp(createApp().use(assetsPlugin));
    const assets = app.get(Assets);
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
    const device = yield* webAudio({
      createContext: () => ctx as unknown as AudioContext,
      loadBytes,
      gestures,
      page,
    })
      .create({ busParents: BUS_PARENTS, levels, voiceEnded: (v) => ended.push(v) })
      .pipe(Effect.provideService(Assets, assets), Scope.provide(scope));
    const setHidden = (next: boolean) => {
      page.hidden = next;
      page.dispatchEvent(new Event("visibilitychange"));
    };
    const tap = () => gestures.dispatchEvent(new Event("pointerdown"));
    const start = (loop: boolean): VoiceStart => ({
      sound: assets.asset("sound", "hit.mp3"),
      path: "hit.mp3",
      bus: 2 as BusId,
      loop,
      from: 0,
      duration: undefined,
      volume: 1,
      pitch: 1,
      pan: 0,
    });
    const dispose = () => Scope.close(scope, Exit.void);
    return { assets, start, ctx, device, dispose, ended, setHidden, tap };
  });

const voice = (n: number) => n as VoiceId;

describe("offline mix", () => {
  const setupMix = Effect.fnUntraced(function* (delays: number[] = [50]) {
    const ctx = new FakeContext();
    ctx.state = "running";
    class TestMix extends OfflineMix {
      override open() {
        return ctx as unknown as EffectsContext;
      }
    }
    const mix = new TestMix(60, 6400);
    const backend = webAudio({ loadBytes: () => Effect.succeed(new Uint8Array(0)) });
    const builder = createApp()
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(
        audioPlugin({
          backend,
          maxVoices: delays.length,
          sounds: {
            "hit.wav": { layers: delays.map((delayMs) => ({ path: "hit.wav", delayMs })) },
          },
        }),
      );
    const app = yield* buildApp(builder).pipe(Effect.provideService(OfflineAudio, mix));
    const assets = app.get(Assets);
    const hit = assets.asset("sound", "hit.wav");
    const other = assets.asset("sound", "other.wav");
    yield* assets.whenLoaded();
    return { app, ctx, mix, mixer: app.get(AudioMixer), hit, other };
  });

  test("a stop or steal cancels a pending voice but preserves a voice that started", () =>
    runTest(
      Effect.gen(function* () {
        const { ctx, mix, mixer, hit, other } = yield* setupMix();
        const stopped = mixer.play(hit);
        ctx.currentTime = 1 / 60;
        mixer.stop(stopped, 0.2);
        mixer.play(hit);
        const replacement = mixer.play(other, { priority: 10 });
        ctx.currentTime = 2 / 60;
        mixer.stop(replacement);
        expect(mix.onsets).toMatchObject([{ kind: "sound", voice: replacement, sample: 800 }]);
      }),
    ));

  test("only layers with a playable sample in the movie have an onset", () =>
    runTest(
      Effect.gen(function* () {
        const { mix, mixer, hit, other } = yield* setupMix([
          0,
          6399 / 48,
          6399.25 / 48,
          6400 / 48,
          150,
        ]);
        mixer.play(other, { duration: 0 });
        mixer.play(other, { from: 1 });
        mixer.play(other, { from: 1 - 0.25 / 48000 });
        mixer.play(hit);
        expect(mix.onsets.map((onset) => onset.sample)).toEqual([0, 6399]);
      }),
    ));

  const changeOnBeat = Effect.gen(function* () {
    const setup = yield* setupMix();
    const { app, mixer, mix } = setup;
    const score = {
      bpm: 600,
      sections: { intro: { files: "intro.wav" }, main: { files: { a: "a.wav", b: "b.wav" } } },
    };
    yield* Effect.promise(() => mixer.playMusic(score, { crossfade: 0 }));
    const changed = mixer.setMusicSection("main", { at: "beat" });
    yield* Effect.promise(() => mix.settle());
    app.frame(0);
    yield* Effect.promise(() => changed);
    return setup;
  });

  test.each([
    { fade: 0, samples: [0] },
    { fade: 0.1, samples: [0] },
    { fade: 0.2, samples: [0, 4800] },
  ])("the scheduled music stop includes a $fade second fade", ({ fade, samples }) =>
    runTest(
      Effect.gen(function* () {
        const { mix, mixer } = yield* changeOnBeat;
        mixer.stopMusic(fade);
        expect(mix.onsets.map((onset) => onset.sample)).toEqual([...samples]);
      }),
    ),
  );

  test("pausing before the beat reports the layers once at their resumed start", () =>
    runTest(
      Effect.gen(function* () {
        const { app, ctx, mix } = yield* changeOnBeat;
        ctx.currentTime = 1 / 60;
        app.setExecutionPhase("paused_idle");
        ctx.currentTime = 3 / 60;
        app.setExecutionPhase("playing");
        app.frame(0);
        expect(mix.onsets).toMatchObject([
          { kind: "music", paths: ["intro.wav"], sample: 0 },
          { kind: "music", paths: ["a.wav", "b.wav"], sample: 2400 },
        ]);
      }),
    ));
});

test("before the first gesture one-shots are dropped and loops wait; a gesture unlocks", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, ended, tap } = yield* setup();
      expect(device.outputReady).toBeFalse();
      assets.asset("sound", "hit.mp3");
      yield* assets.whenLoaded();
      device.startVoice(voice(1), start(false));
      device.startVoice(voice(2), start(true));
      expect(ended).toEqual([voice(1)]);
      expect(ctx.sources).toHaveLength(1);

      tap();
      expect(device.outputReady).toBeTrue();
      expect(ctx.state).toBe("running");
      device.startVoice(voice(3), start(false));
      expect(ctx.sources).toHaveLength(2);
      ctx.sources[1]?.onended?.();
      expect(ended).toEqual([voice(1), voice(3)]);
    }),
  );
});

function queuedContext(ctx: FakeContext) {
  // Browser control messages run in order. The public state changes on completion.
  let pending = Promise.resolve(undefined);
  const change = (state: string) => {
    pending = pending.then(() => {
      ctx.state = state;
      return undefined;
    });
    return pending;
  };
  const resume = spyOn(ctx, "resume").mockImplementation(() => change("running"));
  spyOn(ctx, "suspend").mockImplementation(() => change("suspended"));
  return { resume, settle: async () => await pending };
}

async function pausedSource() {
  const ctx = new FakeContext();
  const gestures = new EventTarget();
  const { resume, settle } = queuedContext(ctx);
  const backend = webAudio({
    createContext: () => ctx as unknown as AudioContext,
    loadBytes: () => Effect.succeed(new Uint8Array(0)),
    gestures,
    page: Object.assign(new EventTarget(), { hidden: false }),
  });
  const app = buildTestApp(
    createApp().use(assetsPlugin).use(transformPlugin).use(audioPlugin({ backend })),
  );
  const assets = app.get(Assets);
  const sound = assets.asset("sound", "hit.mp3");
  const entity = app.world.spawn();
  addTransform(app.world, entity);
  app.world.add(entity, AudioSource2D, { sound, loop: false });
  await Effect.runPromise(assets.whenLoaded());
  app.setExecutionPhase("paused_idle");
  app.frame(0);
  gestures.dispatchEvent(new Event("pointerdown"));
  await settle();
  const mixer = app.get(AudioMixer);
  return {
    app,
    ctx,
    resume,
    mixer,
    sound,
    audition: (ended: () => void) => mixer.audition(entity, "2d", "game", ended),
    settle,
    dispose: () => Effect.runPromise(Scope.close(app.scope!, Exit.void)),
  };
}

test("successive paused one-shots wait for Web Audio, while locked gameplay cues are dropped", async () => {
  const { ctx, mixer, sound, audition, settle, dispose } = await pausedSource();
  try {
    let ended = 0;
    for (let count = 1; count <= 2; count++) {
      const stop = audition(() => ended++);
      expect(stop).toBeFunction();
      expect(ctx.sources).toHaveLength(count - 1);
      if (count === 1) expect(mixer.isPlaying(mixer.play(sound))).toBe(false);
      await settle();
      expect(ctx.state).toBe("running");
      expect(ctx.sources).toHaveLength(count);
      ctx.sources.at(-1)!.onended!();
      expect(ended).toBe(count);
    }
    await settle();
    expect(ctx.state).toBe("suspended");
  } finally {
    await dispose();
  }
});

test("only the current paused audition can start after an async resume", async () => {
  const { app, ctx, audition, settle, dispose } = await pausedSource();
  const ended: string[] = [];
  const begin = (name: string) => audition(() => ended.push(name))!;
  try {
    begin("stop")();
    const replaced = begin("selection");
    begin("current");
    replaced();
    await settle();
    expect(ctx.sources).toHaveLength(1);
    expect(ended).toEqual(["stop", "selection"]);
    ctx.sources[0]!.onended!();

    begin("seek");
    app.notifyTimelineSeek(0);
    app.frame(0);
    begin("play");
    app.setExecutionPhase("playing");
    await settle();
    expect(ctx.sources).toHaveLength(1);
    expect(ended).toEqual(["stop", "selection", "current", "seek", "play"]);

    app.setExecutionPhase("paused_idle");
    app.frame(0);
    begin("dispose");
  } finally {
    await dispose();
  }
  await settle();
  expect(ended.at(-1)).toBe("dispose");
  expect(ctx.sources).toHaveLength(1);
});

test("a failed resume ends the pending audition and allows another attempt", async () => {
  const { ctx, resume, audition, settle, dispose } = await pausedSource();
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    resume.mockRejectedValueOnce(new Error("output unavailable"));
    const ended = Promise.withResolvers<void>();
    const stop = audition(ended.resolve);
    expect(stop).toBeFunction();
    await ended.promise;
    expect(log.mock.calls[0]?.[0]).toMatch(/AudioContext could not change state/);
    expect(ctx.sources).toHaveLength(0);
    const next = audition(() => {});
    stop!();
    await settle();
    expect(ctx.sources).toHaveLength(1);
    next!();
    await settle();
    expect(ctx.state).toBe("suspended");
  } finally {
    log.mockRestore();
    await dispose();
  }
});

test("a trimmed sound plays just its piece of the file", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, tap } = yield* setup();
      assets.asset("sound", "hit.mp3");
      yield* assets.whenLoaded();
      tap();
      device.startVoice(voice(1), { ...start(false), from: 0.5, duration: 0.2 });
      expect(ctx.sources[0]?.played).toEqual({ from: 0.5, duration: 0.2 });
      // Shorter than the fade at its end, on a context that has only just started.
      device.startVoice(voice(2), { ...start(false), duration: 0.004 });
      expect(ctx.sources[1]?.played).toEqual({ from: 0, duration: 0.004 });
    }),
  );
});

test("slowing a trimmed voice moves its end fade without replacing its volume fade", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, tap } = yield* setup();
      assets.asset("sound", "hit.mp3");
      yield* assets.whenLoaded();
      tap();
      const firstGain = ctx.gains.length;
      device.startVoice(voice(1), { ...start(false), duration: 0.75 });
      const voiceGain = ctx.gains[firstGain]!.gain;
      const cancelVolume = spyOn(voiceGain, "cancelScheduledValues");
      device.setVoice(voice(1), { volume: 0.2, pitch: 1, pan: 0 }, 1);
      expect(cancelVolume).toHaveBeenCalledTimes(1);
      const ramps = ctx.gains
        .slice(firstGain)
        .map((node) => spyOn(node.gain, "linearRampToValueAtTime"));
      ctx.currentTime = 0.25;
      device.setVoice(voice(1), { volume: 0.2, pitch: 0.5, pan: 0 }, 0.2);
      expect(cancelVolume).toHaveBeenCalledTimes(1);
      // 0.25 seconds played at 1x, 0.15 during the glide, then 0.35 at 0.5x.
      expect(ramps.flatMap((ramp) => ramp.mock.calls)).toContainEqual([
        0,
        expect.closeTo(1.15, 10),
      ]);
    }),
  );
});

test("silence that the encoder added is cut off, if the host kept it", async () => {
  await runTest(
    Effect.gen(function* () {
      const level = { gain: 1, duration: 8, delay: 0.025 };
      const { assets, start, ctx, device, tap } = yield* setup(false, {
        "hit.mp3": level,
        "calm.mp3": level,
      });
      const loop = { volumes: [1], fadeIn: 0, loop: true, loopStart: 4, delay: 0, onEnded() {} };
      const ranges = () => ctx.sources.map((s) => [s.played?.from, s.loopStart, s.loopEnd]);
      assets.asset("sound", "hit.mp3");
      ctx.duration = 8.05;
      yield* assets.whenLoaded();
      tap();
      device.startVoice(voice(1), start(true));
      device.startVoice(voice(2), { ...start(false), from: 1, duration: 0.2 });
      const calm = yield* Effect.promise(() => device.openMusic(["calm.mp3"]));
      calm.start({ ...loop, loopEnd: undefined });
      expect(calm.duration).toBe(8);
      expect(ctx.sources[1]?.played).toEqual({ from: 1.025, duration: 0.2 });
      device.startVoice(voice(3), { ...start(false), from: 1 });
      const win = yield* Effect.promise(() => device.openMusic(["calm.mp3"]));
      win.start({ ...loop, loop: false, loopEnd: undefined });
      expect(ctx.sources.slice(3).map((s) => s.played)).toEqual([
        { from: 1.025, duration: 7 },
        { from: 0.025, duration: 8 },
      ]);
      expect([ranges()[0], ranges()[2]]).toEqual([
        [0.025, 0.025, 8.025],
        [0.025, 4.025, 8.025],
      ]);

      ctx.duration = 8;
      (yield* Effect.promise(() => device.openMusic(["calm.mp3"]))).start({
        ...loop,
        loopEnd: undefined,
      });
      expect(ranges()[5]).toEqual([0, 4, 8]);
    }),
  );
});

test("show and a gesture share a pending resume until the next suspend", async () => {
  await runTest(
    Effect.gen(function* () {
      const { ctx, tap, setHidden } = yield* setup();
      const { resume, settle } = queuedContext(ctx);
      tap();
      yield* Effect.promise(settle);
      setHidden(true);
      yield* Effect.promise(settle);
      setHidden(false);
      tap();
      expect(resume).toHaveBeenCalledTimes(2);
      setHidden(true);
      setHidden(false);
      tap();
      yield* Effect.promise(settle);
      expect(resume).toHaveBeenCalledTimes(3);
      expect(ctx.state).toBe("running");
    }),
  );
});

test("hiding the page suspends; showing it resumes only what a gesture had unlocked", async () => {
  await runTest(
    Effect.gen(function* () {
      const { ctx, setHidden, tap } = yield* setup();
      const resume = spyOn(ctx, "resume");
      setHidden(true);
      setHidden(false);
      expect(ctx.state).toBe("suspended");
      expect(resume).toHaveBeenCalledTimes(0);
      tap();
      expect(resume).toHaveBeenCalledTimes(1);
      setHidden(true);
      expect(ctx.state).toBe("suspended");
      setHidden(false);
      tap();
      expect(resume).toHaveBeenCalledTimes(2);
      expect(ctx.state).toBe("running");
    }),
  );
});

test("a hidden page freezes a following loop even when the app still receives frames", async () => {
  const ctx = new FakeContext();
  ctx.state = "running";
  const page = Object.assign(new EventTarget(), { hidden: false });
  const backend = webAudio({
    createContext: () => ctx as unknown as AudioContext,
    loadBytes: () => Effect.succeed(new Uint8Array(0)),
    gestures: new EventTarget(),
    page,
  });
  const app = buildTestApp(
    createApp().use(assetsPlugin).use(transformPlugin).use(audioPlugin({ backend })),
  );
  try {
    const mixer = app.get(AudioMixer);
    const sound = app.get(Assets).asset("sound", "wind.mp3");
    const motor = app.world.spawn();
    addTransform(app.world, motor);
    app.world.add(motor, AudioSource2D, { sound });
    app.frame(0);
    app.frame(0.25);
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    app.frame(1);
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    await Effect.runPromise(app.get(Assets).whenLoaded());
    expect(ctx.sources.map((source) => source.played?.from)).toEqual([0.25]);
    app.frame(0.25);
    expect(mixer.inspectSources()[0]?.offset).toBe(0.5);
  } finally {
    await Effect.runPromise(Scope.close(app.scope!, Exit.void));
  }
});

test("without a network a loop and music wait for their files, and a one-shot is dropped", async () => {
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runTest(
      Effect.gen(function* () {
        let online = false;
        const { assets, start, ctx, device, ended, tap } = yield* setup(false, {}, () =>
          online
            ? Effect.succeed(new Uint8Array(0))
            : Effect.fail(downloadError("network", "no answer")),
        );
        const flush = Effect.forEach(Array.from({ length: 10 }), () => Effect.yieldNow, {
          discard: true,
        });
        tap();
        assets.asset("sound", "hit.mp3");
        device.startVoice(voice(1), start(true));
        device.startVoice(voice(2), start(false));
        const music = device.openMusic(["calm.mp3"]);
        yield* flush;
        expect([ended, ctx.sources.length]).toEqual([[voice(2)], 0]);
        online = true;
        yield* TestClock.adjust("1 second");
        yield* flush;
        expect([ended, ctx.sources.length]).toEqual([[voice(2)], 1]);
        yield* Effect.promise(() => music);
      }),
    );
  } finally {
    log.mockRestore();
  }
});

test("a loop waits for its file; one stopped meanwhile never starts", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, tap } = yield* setup();
      tap();
      device.startVoice(voice(1), start(true));
      device.startVoice(voice(2), start(true));
      device.stopVoice(voice(1), 0);
      expect(ctx.sources).toHaveLength(0);
      yield* assets.whenLoaded();
      expect(ctx.sources).toHaveLength(1);
    }),
  );
});

test("a page that opens hidden stays silent until it is shown", async () => {
  await runTest(
    Effect.gen(function* () {
      const { ctx, setHidden, tap } = yield* setup(true);
      tap();
      expect(ctx.state).toBe("suspended");
      setHidden(false);
      expect(ctx.state).toBe("running");
    }),
  );
});

test("after dispose a gesture does not wake the closed context", async () => {
  await runTest(
    Effect.gen(function* () {
      const { ctx, dispose, tap } = yield* setup();
      yield* dispose();
      tap();
      expect(ctx.state).toBe("closed");
    }),
  );
});

test("layers start together, and the next section starts on the beat with the old one silent by then", async () => {
  await runTest(
    Effect.gen(function* () {
      const { ctx, device, tap } = yield* setup();
      tap();
      ctx.duration = 8;
      const music = {
        volumes: [1, 1],
        fadeIn: 0,
        loop: true,
        loopStart: 4,
        loopEnd: 8,
        onEnded() {},
      };
      const calm = yield* Effect.promise(() => device.openMusic(["pads.mp3", "drums.mp3"]));
      ctx.currentTime = 1;
      calm.start({ ...music, delay: 0 });
      expect(ctx.sources.map((s) => s.startAt)).toEqual([1, 1]);
      ctx.currentTime = 10.9; // 9.9 seconds in, of which the loop took back 4
      expect(calm.position).toBeCloseTo(5.9);

      const fight = yield* Effect.promise(() => device.openMusic(["fight.mp3"]));
      calm.stop(0, 0.1);
      fight.start({ ...music, delay: 0.1 });
      expect(ctx.sources[2]?.startAt).toBeCloseTo(11);
      for (const layer of ctx.sources.slice(0, 2)) expect(layer.stopAt).toBeCloseTo(11);
      expect(fight.position).toBe(0);
    }),
  );
});

test("DecodedMusic repeated seek() reuses GainNodes without leaking, and pause()/resume() silences BGM while SFX plays", async () => {
  await runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, tap } = yield* setup();
      assets.asset("sound", "hit.mp3");
      yield* assets.whenLoaded();
      tap();
      ctx.duration = 16;

      const calm = yield* Effect.promise(() => device.openMusic(["pads.mp3", "drums.mp3"]));
      calm.start({
        volumes: [0.8, 0.6],
        fadeIn: 0,
        loop: true,
        loopStart: 2,
        loopEnd: 16,
        delay: 0,
        onEnded() {},
      });

      const gainsAfterStart = ctx.gains.length;
      const baseSources = ctx.sources.slice();
      expect(baseSources).toHaveLength(2);

      // 1. 15 consecutive seeks MUST NOT allocate new GainNodes and MUST disconnect superseded sources.
      for (let i = 1; i <= 15; i++) {
        ctx.currentTime = i * 0.5;
        calm.seek?.(1 + i * 0.25);
      }
      expect(ctx.gains.length).toBe(gainsAfterStart);
      expect(baseSources.every((s) => s.stopAt !== undefined && !s.connected)).toBe(true);
      expect(calm.position).toBeCloseTo(1 + 15 * 0.25, 5);

      // 2. Simulate stepping_once (F10): pause() silences BGM while AudioContext stays running for one-shot SFX!
      ctx.currentTime = 10;
      const posAtPause = calm.position;
      expect(calm.pause).toBeDefined();
      calm.pause?.();
      device.setTimelineSuspended?.(false);

      const sourcesBeforeSfx = ctx.sources.length;
      device.startVoice(voice(1), start(false));
      expect(ctx.state).toBe("running");
      expect(ctx.sources.length).toBe(sourcesBeforeSfx + 1);
      // All looping music sources are stopped while paused, and position stays frozen at posAtPause!
      expect(ctx.sources.filter((s) => s.loop === true && s.stopAt === undefined)).toHaveLength(0);
      ctx.currentTime = 12.5;
      expect(calm.position).toBeCloseTo(posAtPause, 5);

      // 3. resume() restarts music from exact paused position without allocating new GainNodes!
      const gainsBeforeResume = ctx.gains.length;
      calm.resume?.();
      expect(ctx.sources.filter((s) => s.loop === true && s.stopAt === undefined)).toHaveLength(2);
      expect(calm.position).toBeCloseTo(posAtPause, 5);
      ctx.currentTime = 13.5;
      expect(calm.position).toBeCloseTo(posAtPause + 1, 5);
      calm.seek?.(6.5);
      expect(ctx.gains.length).toBe(gainsBeforeResume);
    }),
  );
});

describe("Effects", () => {
  const setupEffects = (maxDecodedBytes?: number) =>
    Effect.gen(function* () {
      const ctx = new FakeContext();
      ctx.state = "running";
      ctx.frames = 100; // 400 bytes
      const assets = yield* createAssets;
      const ended: VoiceId[] = [];
      const loaded: string[] = [];
      const effects = yield* Effects.make({
        name: "test",
        context: ctx as unknown as AudioContext,
        host: { busParents: BUS_PARENTS, levels: {}, voiceEnded: (v) => ended.push(v) },
        assets,
        loadBytes: (path) =>
          Effect.sync(() => {
            loaded.push(path);
            return new Uint8Array(0);
          }),
        now: () => 0,
        ...(maxDecodedBytes !== undefined && { maxDecodedBytes }),
      });
      for (const path of ["a", "b", "c"]) {
        assets.asset("sound", path);
        yield* assets.whenLoaded();
      }
      const start = (n: number, path: string, loop = false) =>
        effects.startVoice(voice(n), {
          sound: assets.asset("sound", path),
          path,
          bus: 2 as BusId,
          loop,
          from: 0,
          duration: undefined,
          volume: 1,
          pitch: 1,
          pan: 0,
        });
      loaded.length = 0;
      return { ctx, assets, effects, ended, loaded, start };
    });

  const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve)));

  test("a queued voice that cannot start leaves its siblings and sound preparation independent", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, effects, ctx, start, ended } = yield* setupEffects(400);
        const errors = spyOn(console, "error").mockImplementation(() => {});
        yield* Effect.addFinalizer(() => Effect.sync(() => errors.mockRestore()));
        const rejected = ctx.createBufferSource();
        rejected.start = () => {
          throw new Error("host rejected playback");
        };
        spyOn(ctx, "createBufferSource")
          .mockReturnValueOnce(rejected)
          .mockImplementationOnce(() => {
            throw new Error("host refused a source");
          });
        const handle = assets.asset("sound", "shared");
        start(1, "shared", true);
        start(2, "shared", true);
        start(3, "shared");
        effects.stopVoice(voice(3), 0);
        start(4, "shared");

        const scope = yield* Scope.fork(yield* Effect.scope);
        const lease = yield* effects
          .prepareSounds([handle], "web", () => true)
          .pipe(Scope.provide(scope));
        expect(lease.inspect().kind).toBe("ready");
        expect(errors.mock.calls[0]?.[0]).toContain("shared");
        expect(ended).toEqual([voice(1), voice(2)]);
        expect(rejected.connected).toBe(false);
        expect(ctx.sources).toHaveLength(2);
        expect(ctx.sources[1]?.startAt).toBe(0);
        ctx.sources[1]?.onended?.();
        expect(ended).toEqual([voice(1), voice(2), voice(4)]);
        yield* Scope.close(scope, Exit.void);
        const next = yield* effects.prepareSounds(
          [assets.asset("sound", "other")],
          "web",
          () => true,
        );
        expect(next.inspect().kind).toBe("ready");
      }),
    ));

  test("prepared buffers survive pressure and a context replacement revokes both leases", () =>
    runTest(
      Effect.gen(function* () {
        const { assets, effects, ctx, start, loaded } = yield* setupEffects(800);
        const handles = ["a", "b"].map((path) => assets.asset("sound", path));
        const prime = () => effects.prepareSounds(handles, "web", () => true);
        const first = yield* prime();
        const second = yield* prime();
        const decodes = ctx.decodes;
        start(1, "a");
        start(2, "b");
        expect(ctx.decodes).toBe(decodes);
        const miss = yield* Effect.flip(
          effects.prepareSounds([assets.asset("sound", "c")], "web", () => true),
        );
        expect(miss).toMatchObject({ reason: "capacity" });
        expect(second.inspect().kind).toBe("ready");
        const next = new FakeContext();
        next.state = "running";
        loaded.length = 0;
        effects.replaceContext(next as unknown as AudioContext);
        expect(first.inspect().kind).toBe("invalidated");
        expect(second.inspect().kind).toBe("invalidated");
        const restored = yield* prime();
        expect(restored.inspect()).toMatchObject({
          kind: "ready",
          evidence: [{ outputGeneration: 2 }, { outputGeneration: 2 }],
        });
        expect(next.sources).toHaveLength(0);
        expect(loaded.filter((path) => path === "a")).toHaveLength(1);
        expect(loaded.filter((path) => path === "b")).toHaveLength(1);
        const beforeUse = next.decodes;
        start(3, "a");
        start(4, "b");
        expect(next.sources).toHaveLength(2);
        expect(next.decodes).toBe(beforeUse);
      }),
    ));

  test("over the memory limit the sound unused for longest is decoded again when played", async () => {
    await runTest(
      Effect.gen(function* () {
        const { ctx, loaded, start } = yield* setupEffects(800);
        start(1, "b");
        start(2, "c");
        expect(ctx.sources).toHaveLength(2);
        start(3, "a");
        expect(ctx.sources).toHaveLength(2);
        yield* settle;
        expect(ctx.sources).toHaveLength(3);
        expect(loaded).toEqual(["a"]);

        // All three play, so nothing could be dropped until one of them ended.
        ctx.sources[0]?.onended?.();
        start(4, "c");
        start(5, "a");
        yield* settle;
        expect(loaded).toEqual(["a"]);
        start(6, "b");
        yield* settle;
        expect(loaded).toEqual(["a", "b"]);
      }),
    );
  });

  test("a sound larger than the whole limit plays but is not kept", async () => {
    await runTest(
      Effect.gen(function* () {
        const { ctx, loaded, start } = yield* setupEffects(300);
        start(1, "a");
        yield* settle;
        expect(ctx.sources).toHaveLength(1);
        start(2, "a");
        expect(loaded).toEqual(["a"]);
        for (const source of ctx.sources) source.onended?.();
        start(3, "a");
        yield* settle;
        expect(loaded).toEqual(["a", "a"]);
      }),
    );
  });

  test("a new graph preloads cached sounds without starting voices ahead of the mixer", async () => {
    await runTest(
      Effect.gen(function* () {
        const { effects, start } = yield* setupEffects();
        start(1, "a", true);
        start(2, "b");
        const next = new FakeContext();
        next.state = "running";
        effects.replaceContext(next as unknown as AudioContext);
        yield* settle;
        expect(next.decodes).toBe(3);
        expect(next.sources).toHaveLength(0);
        start(3, "c");
        expect(next.sources).toHaveLength(1);
      }),
    );
  });

  test("a late loop and a replacement decode seek inside the playable span and ignore stale ends", async () => {
    await runTest(
      Effect.gen(function* () {
        const assets = yield* createAssets;
        const first = new FakeContext();
        first.duration = 4.5;
        const ended: VoiceId[] = [];
        let position = 0;
        const effects = yield* Effects.make({
          name: "test",
          context: first as unknown as AudioContext,
          assets,
          host: {
            busParents: BUS_PARENTS,
            levels: { motor: { gain: 1, duration: 4, delay: 0.25 } },
            voiceEnded: (id) => ended.push(id),
            loopPosition: (_, duration) => position % duration,
          },
          loadBytes: () => Effect.succeed(new Uint8Array(0)),
          now: () => 0,
        });
        const sound = assets.asset("sound", "motor");
        const start = () =>
          effects.startVoice(voice(1), {
            sound,
            path: "motor",
            bus: 2 as BusId,
            loop: true,
            from: 0,
            duration: undefined,
            volume: 1,
            pitch: 1,
            pan: 1,
          });
        start();
        position = 3;
        yield* assets.whenLoaded();
        expect(first.sources[0]).toMatchObject({
          loopStart: 0.25,
          loopEnd: 4.25,
          played: { from: 3.25 },
        });
        const next = new FakeContext();
        next.duration = 4.5;
        effects.replaceContext(next as unknown as AudioContext);
        start();
        position = 5;
        yield* settle;
        first.sources[0]?.onended?.();
        expect(ended).toEqual([]);
        expect(next.sources[0]).toMatchObject({
          loopStart: 0.25,
          loopEnd: 4.25,
          played: { from: 1.25 },
        });
        effects.stopVoice(voice(1), 0);
        expect(next.sources[0]?.stopAt).toBeDefined();
      }),
    );
  });

  test("a file that was decoding when the context was replaced still loads", async () => {
    await runTest(
      Effect.gen(function* () {
        const { assets, effects } = yield* setupEffects();
        const next = new FakeContext();
        const handle = assets.asset("sound", "late");
        effects.replaceContext(next as unknown as AudioContext);
        yield* assets.whenLoaded();
        expect(assets.status(handle).state).toBe("loaded");
      }),
    );
  });

  test("replacing a hung context with maxConcurrentDecodes 1 interrupts the stuck decode and finishes on the new context", async () => {
    await runTest(
      Effect.gen(function* () {
        const stuck = new FakeContext();
        stuck.state = "running";
        const decodeStarted = yield* Deferred.make<void>();
        let queuedCalls = 0;
        let oldInterrupted = false;
        (stuck as { decodeAudioData: () => Promise<unknown> }).decodeAudioData = () => {
          Deferred.doneUnsafe(decodeStarted, Effect.void);
          return new Promise(() => {});
        };
        const assets = yield* createAssets;
        const ended: VoiceId[] = [];
        const effects = yield* Effects.make({
          name: "test",
          context: stuck as unknown as AudioContext,
          host: { busParents: BUS_PARENTS, levels: {}, voiceEnded: (v) => ended.push(v) },
          assets,
          loadBytes: (path) =>
            path === "queued.mp3" && ++queuedCalls === 1
              ? Effect.never.pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      oldInterrupted = true;
                    }),
                  ),
                )
              : Effect.succeed(new Uint8Array(0)),
          now: () => 0,
          maxConcurrentDecodes: 1,
        });

        const stuckHandle = assets.asset("sound", "stuck.mp3");
        const queuedHandle = assets.asset("sound", "queued.mp3");
        const start = () =>
          effects.startVoice(voice(1), {
            sound: stuckHandle,
            path: "stuck.mp3",
            bus: 2 as BusId,
            loop: true,
            from: 0,
            duration: undefined,
            volume: 1,
            pitch: 1,
            pan: 0,
          });
        start();
        const waiting = yield* Effect.forkChild(assets.whenLoaded([stuckHandle, queuedHandle]));
        yield* Deferred.await(decodeStarted);
        yield* Effect.yieldNow;

        const next = new FakeContext();
        next.state = "running";
        effects.replaceContext(next as unknown as AudioContext);
        expect(oldInterrupted).toBe(true);
        start();

        yield* Fiber.join(waiting);
        yield* settle;
        expect(next.decodes).toBe(2);
        expect([assets.status(stuckHandle).state, assets.status(queuedHandle).state]).toEqual([
          "loaded",
          "loaded",
        ]);
        expect(next.sources.map((s) => s.loop)).toEqual([true]);
        expect(ended).toEqual([]);
      }),
    );
  });
});

test("binaural voices ramp reusable filters and feed a wet-only return on their own bus", () =>
  runTest(
    Effect.gen(function* () {
      const { assets, start, ctx, device, tap, dispose } = yield* setup();
      const filter = () =>
        Object.assign(fakeNode(), {
          type: "",
          frequency: fakeNode().gain,
          Q: fakeNode().gain,
        });
      const filters: ReturnType<typeof filter>[] = [];
      const panner = Object.assign(fakeNode(), {
        panningModel: "",
        rolloffFactor: 1,
        positionX: fakeNode().gain,
        positionY: fakeNode().gain,
        positionZ: fakeNode().gain,
      });
      Object.assign(ctx, {
        sampleRate: 48000,
        createBiquadFilter() {
          const node = filter();
          filters.push(node);
          return node;
        },
        createPanner: () => panner,
        createDelay: () => ({ ...fakeNode(), delayTime: fakeNode().gain }),
      });
      tap();
      const params = {
        ...start(false),
        delay: 0.012,
        lowpassHz: 3200,
        highpassHz: 180,
        reverbSend: 0.45,
        relative: { x: 2, y: 1, z: -3 },
      };
      yield* assets.whenLoaded();
      ctx.currentTime = 2;
      expect(device.supports("hrtf")).toBeTrue();
      expect(device.supports("voiceFilter")).toBeTrue();
      expect(device.supports("voiceSend")).toBeTrue();
      device.startVoice(voice(1), params);
      expect(ctx.sources[0]?.startAt).toBeCloseTo(2.012);
      expect(panner.panningModel).toBe("HRTF");
      expect(panner.rolloffFactor).toBe(0);
      expect(panner.positionZ.value).toBe(-3);
      const low = filters.find((f) => f.frequency.value === 3200)!;
      const high = filters.find((f) => f.frequency.value === 180)!;
      expect(low.type).toBe("lowpass");
      expect(high.type).toBe("highpass");
      expect(panner.targets.has(low)).toBeTrue();
      expect(low.targets.has(high)).toBeTrue();
      const send = ctx.gains.find((node) => node.gain.value === 0.45)!;
      expect(high.targets.has(send)).toBeTrue();
      const bus = ctx.gains[4]!;
      expect(high.targets.has(bus)).toBeTrue();
      const wetInput = ctx.gains.find((node) => send.targets.has(node))!;
      const wetOutput = ctx.gains.find((node) => node !== high && node.targets.has(bus))!;
      expect(wetInput.targets.has(wetOutput)).toBeFalse();
      expect(wetInput.targets.size).toBeGreaterThan(1);
      for (const node of [panner, low, high, send, wetInput, wetOutput])
        expect(node.connected).toBeTrue();
      const count = filters.length;
      ctx.currentTime = 3;
      device.setVoice(
        voice(1),
        {
          ...params,
          lowpassHz: 1600,
          highpassHz: 90,
          reverbSend: 0.7,
          relative: { x: -1, y: 0, z: 2 },
        },
        0.1,
      );
      expect(low.frequency.moves.at(-1)).toEqual({ value: 1600, at: 3.1 });
      expect(high.frequency.moves.at(-1)).toEqual({ value: 90, at: 3.1 });
      expect(send.gain.moves.at(-1)).toEqual({ value: 0.7, at: 3.1 });
      expect(panner.positionX.moves.at(-1)).toEqual({ value: -1, at: 3.1 });
      expect(filters.length).toBe(count);
      ctx.sources[0]!.onended!();
      for (const node of [panner, low, high, send]) expect(node.connected).toBeFalse();
      device.startVoice(voice(2), params);
      expect(filters.length).toBe(count);
      expect(low.frequency.value).toBe(3200);
      device.stopVoice(voice(2), 0.5);
      expect(ctx.sources[1]!.stopAt).toBeLessThan(3.012);
      yield* dispose();
      for (const node of [panner, low, high, send, wetInput, wetOutput])
        expect(node.connected).toBeFalse();
    }),
  ));

test("two preparation scopes pin every alternate without starting a voice", () =>
  runTest(
    Effect.gen(function* () {
      const ctx = new FakeContext();
      const gestures = new EventTarget();
      const page = Object.assign(new EventTarget(), { hidden: false });
      const backend = webAudio({
        createContext: () => ctx as unknown as AudioContext,
        loadBytes: () => Effect.succeed(new Uint8Array()),
        gestures,
        page,
      });
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(
            audioPlugin({
              backend,
              sounds: { "cue.mp3": { others: [{ path: "alternate.mp3", weight: 2 }] } },
            }),
          ),
      );
      const mixer = app.get(AudioMixer);
      const sound = app.get(Assets).asset("sound", "cue.mp3");
      const blocked = yield* Effect.flip(mixer.prepareSounds([sound]));
      expect(blocked).toMatchObject({ reason: "blocked" });
      gestures.dispatchEvent(new Event("pointerdown"));
      const scope = yield* Scope.make();
      const a = yield* mixer.prepareSounds([sound]).pipe(Scope.provide(scope));
      const b = yield* mixer.prepareSounds([sound]);
      expect(a.inspect()).toMatchObject({
        kind: "ready",
        evidence: [{ handle: sound }, { output: "web" }],
      });
      yield* Scope.close(scope, Exit.void);
      expect(a.inspect().kind).toBe("invalidated");
      expect(b.inspect().kind).toBe("ready");
      expect(ctx.sources).toHaveLength(0);
      expect(ctx.decodes).toBe(2);
      mixer.play(sound);
      expect(ctx.decodes).toBe(2);
      page.hidden = true;
      page.dispatchEvent(new Event("visibilitychange"));
      expect(b.inspect().kind).toBe("invalidated");
    }),
  ));

test("preparing a layered cue reads only its physical clips, including shared alternates", () =>
  runTest(
    Effect.gen(function* () {
      const ctx = new FakeContext();
      ctx.state = "running";
      const reads: string[] = [];
      const backend = webAudio({
        createContext: () => ctx as unknown as AudioContext,
        loadBytes: (path) =>
          Effect.sync(() => {
            reads.push(path);
            return new Uint8Array();
          }),
        gestures: new EventTarget(),
        page: Object.assign(new EventTarget(), { hidden: false }),
      });
      const app = yield* buildApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(
            audioPlugin({
              backend,
              sounds: {
                door: {
                  layers: [
                    { path: "oak.mp3", others: ["echo.mp3"] },
                    { path: "iron.mp3", others: ["echo.mp3"] },
                  ],
                },
              },
            }),
          ),
      );
      const mixer = app.get(AudioMixer);
      const cue = app.get(Assets).declare("sound", "door");
      const lease = yield* mixer.prepareSounds([cue]);
      expect(lease.inspect().kind).toBe("ready");
      expect(reads.sort()).toEqual(["echo.mp3", "iron.mp3", "oak.mp3"]);
      expect(ctx.sources).toHaveLength(0);
      expect(ctx.decodes).toBe(3);
      mixer.play(cue);
      expect(ctx.sources).toHaveLength(2);
      expect(ctx.decodes).toBe(3);
    }),
  ));

test("preparation preserves pool variation, cooldown and concurrent voice admission", () =>
  runTest(
    Effect.gen(function* () {
      const play = (warm: boolean) =>
        Effect.scoped(
          Effect.gen(function* () {
            const ctx = new FakeContext();
            ctx.state = "running";
            const backend = webAudio({
              createContext: () => ctx as unknown as AudioContext,
              loadBytes: () => Effect.succeed(new Uint8Array()),
              gestures: new EventTarget(),
              page: Object.assign(new EventTarget(), { hidden: false }),
            });
            const starts: VoiceStart[] = [];
            const app = yield* buildApp(
              createApp()
                .use(assetsPlugin)
                .use(transformPlugin)
                .use(
                  audioPlugin({
                    backend: {
                      ...backend,
                      create: (host) =>
                        backend.create(host).pipe(
                          Effect.tap((device) =>
                            Effect.sync(() => {
                              const start = device.startVoice.bind(device);
                              device.startVoice = (id, options) => {
                                starts.push(options);
                                start(id, options);
                              };
                            }),
                          ),
                        ),
                    },
                    sounds: {
                      "cue.mp3": {
                        others: ["alternate.mp3"],
                        limit: false,
                        pitch: [0.9, 1.1],
                        cooldown: 0.1,
                        maxConcurrent: 2,
                      },
                    },
                  }),
                ),
            );
            const assets = app.get(Assets);
            const mixer = app.get(AudioMixer);
            const cue = assets.asset("sound", "cue.mp3");
            if (warm) yield* mixer.prepareSounds([cue]);
            else yield* assets.whenLoaded();
            expect(starts).toHaveLength(0);
            const attempt = () => mixer.isPlaying(mixer.play(cue));
            expect(attempt()).toBe(true);
            expect(attempt()).toBe(false);
            app.frame(0.2);
            expect(attempt()).toBe(true);
            app.frame(0.2);
            expect(attempt()).toBe(false);
            ctx.sources[0]!.onended!();
            expect(attempt()).toBe(true);
            expect(ctx.decodes).toBe(2);
            expect(starts[0]!.path).not.toBe(starts[1]!.path);
            return starts;
          }),
        );
      expect(yield* play(true)).toEqual(yield* play(false));
    }),
  ));
