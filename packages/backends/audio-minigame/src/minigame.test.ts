import { describe, expect, spyOn, test } from "bun:test";
import { Assets, assetsPlugin, memoryPlugin } from "@takten/assets";
import {
  AudioMixer,
  AudioListener2D,
  AudioSource2D,
  DEFAULT_BUSES,
  audioPlugin,
  emitSound,
  type Music,
  type MusicOptions,
} from "@takten/audio";
import { FakeContext } from "@takten/audio-webaudio/testing";
import { buildApp, createApp } from "@takten/core";
import { Headless, headlessPlatform, type HeadlessOptions } from "@takten/platform/headless";
import type { AudioStreamEvent, PlatformAudioStream } from "@takten/platform";
import { addTransform, transformPlugin } from "@takten/transform";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { miniGameAudio } from "./index";

/** Does nothing by itself: the test moves `currentTime` and fires the events. */
class FakeStream implements PlatformAudioStream {
  src = "";
  volume = 1;
  loop = false;
  currentTime = 0;
  duration = 0;
  playing = false;
  destroyed = false;
  readonly seeks: number[] = [];
  /** Where it was each time it began to play. */
  readonly playedFrom: number[] = [];
  private listener: ((event: AudioStreamEvent) => void) | undefined;
  play() {
    if (!this.playing) this.playedFrom.push(this.seeks.at(-1) ?? 0);
    this.playing = true;
  }
  pause() {
    this.playing = false;
  }
  stop() {
    this.playing = false;
  }
  seek(seconds: number) {
    this.seeks.push(seconds);
  }
  onEvent(listener: (event: AudioStreamEvent) => void) {
    this.listener = listener;
    return () => {};
  }
  destroy() {
    this.playing = false;
    this.destroyed = true;
  }
  fire(type: "canplay" | "ended") {
    if (type === "ended") this.playing = false;
    this.listener?.({ type });
  }
  fail(message: string) {
    this.listener?.({ type: "error", message });
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

async function setup(
  options: HeadlessOptions = {},
  maxStreams?: number,
  levels: import("@takten/audio").SoundLevels = {},
) {
  const streams: FakeStream[] = [];
  let mostOpen = 0;
  let currentContext = options.audioContext;
  const platformLayer = headlessPlatform({
    readFile: async () => new Uint8Array(0),
    createAudioStream: () => {
      const stream = new FakeStream();
      streams.push(stream);
      mostOpen = Math.max(mostOpen, streams.filter((s) => !s.destroyed).length);
      return stream;
    },
    ...options,
  });
  const scope = Scope.makeUnsafe();
  const ctx = await Effect.runPromise(Layer.buildWithScope(platformLayer, scope));
  const headless = Layer.merge(Layer.succeedContext(ctx), Layer.empty);
  const host = Context.get(ctx, Headless);
  const mutablePlatform = Object.assign(Object.create(host) as Headless["Service"], {
    getAudioContext: () => currentContext,
    setAudioContext(next: AudioContext | null) {
      currentContext = next ?? undefined;
    },
  });
  const app = await Effect.runPromise(
    buildApp(
      createApp()
        .use(assetsPlugin)
        .use(memoryPlugin(mutablePlatform.lifecycle))
        .use(transformPlugin)
        .use(
          audioPlugin({
            levels,
            backend: miniGameAudio({
              platform: mutablePlatform,
              ...(maxStreams !== undefined && { maxStreams }),
            }),
          }),
        ),
    ).pipe(Effect.provide(headless), Scope.provide(scope)),
  );
  const mixer = app.get(AudioMixer);
  const hit = app.get(Assets).asset("sound", "hit.mp3");
  await Effect.runPromise(app.get(Assets).whenLoaded());
  /** Requests a track and lets the host report that it can play. */
  const playMusic = async (path: string, music: MusicOptions = {}) => {
    const started = mixer.playMusic(path, music);
    await settle();
    const stream = streams.at(-1) as FakeStream;
    stream.fire("canplay");
    await started;
    return stream;
  };
  const live = () => streams.filter((s) => !s.destroyed);
  const startMotor = () => {
    const motor = app.world.spawn();
    addTransform(app.world, motor);
    app.world.add(motor, AudioSource2D, { sound: hit });
    app.frame(0);
    return motor;
  };
  const dispose = () => Effect.runPromise(Scope.close(scope, Exit.void));
  return {
    app,
    dispose,
    platform: mutablePlatform,
    mixer,
    hit,
    streams,
    live,
    playMusic,
    startMotor,
    mostOpen: () => mostOpen,
  };
}

describe("music", () => {
  test("the old track plays on until the host can play the new one, then they crossfade", async () => {
    const { mixer, platform, streams, playMusic } = await setup();
    const calm = await playMusic("calm.mp3", { crossfade: 0, volume: 0.8 });
    expect(calm).toMatchObject({ src: "calm.mp3", loop: true, playing: true, volume: 0.8 });

    const started = mixer.playMusic("boss.mp3", { crossfade: 2 });
    const boss = streams[1] as FakeStream;
    platform.clock.advance(500);
    expect(calm.volume).toBe(0.8);
    expect(boss.playing).toBe(false);

    boss.fire("canplay");
    await started;
    platform.clock.advance(1000);
    expect(calm.volume).toBeCloseTo(0.4);
    expect(boss.volume).toBeCloseTo(0.5);
    platform.clock.advance(1000);
    expect(calm.destroyed).toBe(true);
    expect(boss.volume).toBe(1);
  });

  test("tracks requested in quick succession leave only the last one open", async () => {
    const { mixer, streams, live } = await setup();
    const requests = ["a.mp3", "b.mp3", "c.mp3"].map((path) => mixer.playMusic(path));
    expect(live().map((s) => s.src)).toEqual(["c.mp3"]);
    streams[2]?.fire("canplay");
    await Promise.all(requests);
    expect(live().map((s) => [s.src, s.playing])).toEqual([["c.mp3", true]]);
  });

  test("changing between tracks that are ready never holds more than three streams", async () => {
    const { mixer, live, streams, playMusic } = await setup();
    for (const path of ["a.mp3", "b.mp3", "c.mp3", "d.mp3"]) {
      await playMusic(path, { crossfade: 5 });
      expect(live().length).toBeLessThanOrEqual(2);
    }
    const last = mixer.playMusic("e.mp3");
    expect(live().map((s) => s.src)).toEqual(["c.mp3", "d.mp3", "e.mp3"]);
    // Dropping a track that never started leaves the fade of the old one alone.
    mixer.stopMusic(5);
    streams.at(-1)?.fire("canplay");
    await last;
    expect(live().map((s) => s.src)).toEqual(["d.mp3"]);
  });

  test("disposing while a track loads closes it, and the request settles", async () => {
    const { dispose, mixer, live } = await setup();
    const started = mixer.playMusic("calm.mp3");
    await settle();
    await dispose();
    await started;
    expect(live()).toEqual([]);
  });

  test("a track that cannot load rejects with its path and the old one plays on", async () => {
    const { mixer, streams, playMusic } = await setup();
    const calm = await playMusic("calm.mp3");
    const started = mixer.playMusic("none.mp3");
    streams[1]?.fail("no such file");
    await expect(started).rejects.toThrow(/"none\.mp3".*no such file/);
    expect(calm.playing).toBe(true);
    expect(streams[1]?.destroyed).toBe(true);
  });

  test("a track that breaks while it plays can be requested again", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const { mixer, streams, playMusic } = await setup();
    await playMusic("calm.mp3");
    streams[0]?.fail("decoder died");
    expect(log.mock.calls[0]?.[0]).toMatch(/calm\.mp3 stopped: decoder died/);
    log.mockRestore();
    expect(mixer.currentMusic).toBeUndefined();
    expect((await playMusic("calm.mp3")).playing).toBe(true);
  });

  test("a loop end jumps back once per pass, though the host reports the new position late", async () => {
    const { platform, playMusic } = await setup();
    const track = await playMusic("boss.mp3", { crossfade: 0, loopStart: 4, loopEnd: 36 });
    expect(track.loop).toBe(false);
    for (const at of [35.9, 36.02, 36.04, 4.01, 36.01]) {
      track.currentTime = at;
      platform.clock.advance(16);
    }
    expect(track.seeks).toEqual([4, 4]);
  });

  test("an intro loops from its loop start when the file ends", async () => {
    const { playMusic } = await setup();
    const track = await playMusic("boss.mp3", { crossfade: 0, loopStart: 4 });
    track.fire("ended");
    expect(track.seeks).toEqual([4]);
    expect(track.playing).toBe(true);
  });

  test("music follows the volumes of its bus and of the master bus", async () => {
    const { mixer, playMusic } = await setup();
    const track = await playMusic("calm.mp3", { crossfade: 0, volume: 0.5 });
    mixer.setVolume(DEFAULT_BUSES.music, 0.5);
    mixer.setVolume(DEFAULT_BUSES.sfx, 0.1);
    expect(track.volume).toBe(0.25);
    mixer.setMuted(DEFAULT_BUSES.master, true);
    expect(track.volume).toBe(0);
  });
});

describe("music sections", () => {
  const score: Music = {
    bpm: 120,
    sections: {
      calm: { files: { pads: "calm-pads.mp3", drums: "calm-drums.mp3" } },
      win: { files: "win.mp3", next: "calm" },
    },
  };

  test("the first layer plays, and the next section starts on the frame that reaches the bar", async () => {
    const { app, mixer, streams, live } = await setup();
    const started = mixer.playMusic(score, { crossfade: 0 });
    streams.at(-1)?.fire("canplay");
    await started;
    expect(live().map((s) => s.src)).toEqual(["calm-pads.mp3"]);
    expect([mixer.supports("musicLayers"), mixer.supports("musicEffects")]).toEqual([false, false]);

    const changed = mixer.setMusicSection("win");
    const [calm, win] = live() as [FakeStream, FakeStream];
    win.fire("canplay");
    await settle();
    calm.currentTime = 1.9;
    app.frame(0);
    expect([calm.playing, win.playing]).toEqual([true, false]);
    calm.currentTime = 1.96;
    app.frame(0);
    await changed;
    expect([calm.destroyed, win.playing]).toEqual([true, true]);

    // `next` follows when the file ends, also if the host never told its length.
    const next = streams.at(-1) as FakeStream;
    next.fire("canplay");
    await settle();
    expect(next.playing).toBe(false);
    win.fire("ended");
    expect([next.src, next.playing, next.loop]).toEqual(["calm-pads.mp3", true, true]);
    expect(mixer.musicSection).toBe("calm");
  });

  test("music glides down while a sound plays on the ducking bus", async () => {
    const { app, platform, mixer, hit, playMusic } = await setup();
    const track = await playMusic("calm.mp3", { crossfade: 0 });
    const { music, sfx } = DEFAULT_BUSES;
    mixer.setDucking(music, sfx, { volume: 0.5, attack: 0.1 });
    mixer.play(hit, { loop: true });
    app.frame(0);
    platform.clock.advance(50);
    expect(track.volume).toBeCloseTo(0.75);
    platform.clock.advance(50);
    expect(track.volume).toBeCloseTo(0.5);
  });
});

describe("pausing", () => {
  const asContext = (ctx: FakeContext) => ctx as unknown as AudioContext;

  async function pausedOneShot() {
    const ctx = new FakeContext();
    const { app, mixer, hit, dispose, platform } = await setup({ audioContext: asContext(ctx) });
    const entity = app.world.spawn();
    addTransform(app.world, entity);
    app.world.add(entity, AudioSource2D, { sound: hit, loop: false });
    app.setExecutionPhase("paused_idle");
    app.frame(0);
    const resume = Promise.withResolvers<void>();
    spyOn(ctx, "resume").mockImplementationOnce(async () => {
      await resume.promise;
      ctx.state = "running";
    });
    let ended = 0;
    const audition = () => mixer.audition(entity, "2d", "game", () => ended++);
    return { ctx, resume, audition, ended: () => ended, dispose, platform };
  }

  test("a paused one-shot starts once the mini-game context resumes", async () => {
    const { ctx, resume, audition, ended, dispose } = await pausedOneShot();
    try {
      audition();
      expect(ctx.sources).toHaveLength(0);
      resume.resolve();
      await settle();
      expect(ctx.sources).toHaveLength(1);
      expect(ctx.sources[0]?.played).toBeDefined();
      expect(ended()).toBe(0);
      ctx.sources[0]!.onended!();
      expect(ended()).toBe(1);
      expect(ctx.state).toBe("suspended");
    } finally {
      await dispose();
    }
  });

  test("a paused one-shot ends on resume failure and can be auditioned again", async () => {
    const { ctx, resume, audition, ended, dispose } = await pausedOneShot();
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(audition()).toBeFunction();
      resume.reject(new Error("output unavailable"));
      await settle();
      expect(log.mock.calls[0]?.[0]).toMatch(/audio context could not change state/);
      expect(ended()).toBe(1);
      expect(ctx.sources).toHaveLength(0);
      const stop = audition();
      await settle();
      expect(ctx.sources).toHaveLength(1);
      stop!();
      expect(ended()).toBe(2);
    } finally {
      log.mockRestore();
      await dispose();
    }
  });

  for (const action of ["cancelled", "interrupted"]) {
    test(`a paused one-shot ${action} during resume never starts`, async () => {
      const { ctx, resume, audition, ended, platform, dispose } = await pausedOneShot();
      try {
        const stop = audition();
        expect(stop).toBeFunction();
        if (action === "cancelled") {
          stop!();
          expect(ended()).toBe(1);
        } else platform.audioInterruption.begin();
        resume.resolve();
        await settle();
        expect(ctx.sources).toHaveLength(0);
        expect(ended()).toBe(1);
        expect(ctx.state).toBe("suspended");
      } finally {
        await dispose();
      }
    });
  }

  test("a paused one-shot cannot transfer a pending resume to a replacement context", async () => {
    const { ctx, resume, audition, ended, platform, dispose } = await pausedOneShot();
    try {
      audition();
      platform.hide();
      const next = new FakeContext();
      platform.setAudioContext(asContext(next));
      platform.show();
      resume.resolve();
      await settle();
      expect(ctx.sources).toHaveLength(0);
      expect(next.sources).toHaveLength(0);
      expect(ended()).toBe(1);
      expect(next.state).toBe("suspended");
    } finally {
      await dispose();
    }
  });

  test("foreground interruptions freeze immediate and following loops across hide and show", async () => {
    const { app, hit, platform, mixer, startMotor, dispose } = await setup();
    try {
      startMotor();
      mixer.play(hit, { loop: true, from: 0.25 });
      app.frame(0.5);
      platform.audioInterruption.begin();
      app.frame(1);
      platform.hide();
      const next = new FakeContext();
      next.duration = 8;
      platform.setAudioContext(asContext(next));
      platform.show();
      app.frame(1);
      expect(mixer.inspectSources()[0]?.offset).toBe(0.5);
      platform.audioInterruption.end();
      await Effect.runPromise(app.get(Assets).whenLoaded());
      expect(next.sources.map((s) => s.played?.from)).toEqual([0.5, 0.75]);
      app.frame(0.25);
      expect(mixer.inspectSources()[0]?.offset).toBe(0.75);
    } finally {
      await dispose();
    }
  });

  test("pausing retires fading streams before an audition or gameplay resume", async () => {
    const { app, mixer, startMotor, live, playMusic, dispose } = await setup();
    try {
      const old = await playMusic("old.mp3", { crossfade: 0 });
      const music = await playMusic("current.mp3", { crossfade: 1 });
      const motor = startMotor();
      const loop = live().at(-1)!;
      loop.fire("canplay");
      await Promise.resolve();
      expect(loop.playing).toBe(true);
      app.setExecutionPhase("paused_idle");
      app.frame(0);
      const stop = mixer.audition(motor, "2d")!;
      expect([old.destroyed, loop.destroyed, music.playing]).toEqual([true, true, false]);
      expect(live().map((stream) => stream.src)).toEqual(["current.mp3", "hit.mp3"]);
      stop();
      app.setExecutionPhase("playing");
      app.frame(0);
      expect(live().map((stream) => stream.src)).toEqual(["current.mp3", "hit.mp3"]);
      expect(music.playing).toBe(true);
      expect([old.playedFrom, loop.playedFrom]).toEqual([[0], [0]]);
    } finally {
      await dispose();
    }
  });

  test("a bus fade resumes from the frozen stream gain on a replacement graph", async () => {
    const { app, startMotor, platform, mixer, live, dispose } = await setup();
    try {
      startMotor();
      const stream = live()[0]!;
      stream.fire("canplay");
      await Promise.resolve();
      mixer.enter({ sfx: { volume: 0 } }, 1);
      platform.clock.advance(250);
      app.frame(0.25);
      expect(stream.volume).toBeCloseTo(0.75);
      expect(mixer.inspectSources()[0]?.disposition).toBe("playing");
      platform.audioInterruption.begin();
      platform.clock.advance(2000);
      app.frame(2);
      expect(mixer.inspectSources()[0]?.gain).toBeCloseTo(0.75);
      const next = new FakeContext();
      const ramps: number[][] = [];
      const create = next.createGain;
      spyOn(next, "createGain").mockImplementation(() => {
        const node = create();
        node.gain.linearRampToValueAtTime = (target, at) => {
          ramps.push([node.gain.value, target, at]);
        };
        return node;
      });
      platform.setAudioContext(asContext(next));
      platform.audioInterruption.end();
      await Effect.runPromise(app.get(Assets).whenLoaded());
      expect(ramps).toContainEqual([0.75, 0, 0.75]);
      expect(next.sources).toHaveLength(1);
      platform.clock.advance(750);
      app.frame(0.75);
      expect(mixer.inspectSources()[0]?.disposition).toBe("virtual");
    } finally {
      await dispose();
    }
  });

  test("a stream that faded to silence is gone before the bus comes back", async () => {
    const { app, startMotor, platform, mixer, live, dispose } = await setup();
    try {
      startMotor();
      const old = live()[0]!;
      old.fire("canplay");
      await Promise.resolve();
      const fade = mixer.enter({ sfx: { volume: 0 } }, 1);
      platform.clock.advance(1000);
      app.frame(1);
      fade.leave(0);
      app.frame(0);
      expect(old.destroyed).toBe(true);
      expect(live()).toHaveLength(1);
    } finally {
      await dispose();
    }
  });

  test("sound resumes only when the game is neither hidden nor interrupted", async () => {
    const ctx = new FakeContext();
    const { platform, playMusic } = await setup({ audioContext: asContext(ctx) });
    const track = await playMusic("calm.mp3");
    const { audioInterruption } = platform;
    const orders = [
      [platform.hide, audioInterruption.begin, platform.show, audioInterruption.end],
      [audioInterruption.begin, platform.hide, audioInterruption.end, platform.show],
      [platform.hide, audioInterruption.begin, audioInterruption.end, platform.show],
    ];
    for (const order of orders) {
      const heard = order.map((event) => {
        event();
        expect(ctx.state === "running").toBe(track.playing);
        return track.playing;
      });
      expect(heard).toEqual([false, false, false, true]);
    }
  });

  test("a fade stands still while paused; a track that loads meanwhile starts on return", async () => {
    const { platform, mixer, streams, playMusic } = await setup();
    const calm = await playMusic("calm.mp3", { crossfade: 1 });
    platform.clock.advance(500);
    platform.hide();
    platform.clock.advance(60_000);
    expect(calm.volume).toBeCloseTo(0.5);
    const started = mixer.playMusic("boss.mp3", { crossfade: 1 });
    streams[1]?.fire("canplay");
    await started;
    expect(calm.destroyed).toBe(true);
    expect(streams[1]?.playing).toBe(false);
    platform.show();
    expect(streams[1]?.playing).toBe(true);
    platform.clock.advance(500);
    expect(streams[1]?.volume).toBeCloseTo(0.5);
  });

  test("a touch resumes a context the host left suspended, but not during an interruption", async () => {
    const ctx = new FakeContext();
    const { platform, mixer } = await setup({ audioContext: asContext(ctx) });
    const tap = () =>
      platform.input.emit({
        type: "pointerdown",
        id: 1,
        pointerType: "touch",
        x: 0,
        y: 0,
        buttons: 1,
      });
    ctx.state = "suspended";
    expect(mixer.outputReady).toBeFalse();
    tap();
    expect(ctx.state).toBe("running");
    expect(mixer.outputReady).toBeTrue();
    platform.audioInterruption.begin();
    tap();
    expect(ctx.state).toBe("suspended");
    expect(mixer.outputReady).toBeFalse();
  });

  test("stepping_once (F10) keeps streamed BGM paused while playing the single step's SFX, and resumes BGM on playing", async () => {
    const ctx = new FakeContext();
    ctx.state = "running";
    const { app, hit, playMusic } = await setup({ audioContext: asContext(ctx) });
    const bgm = await playMusic("calm.mp3", { crossfade: 0 });
    bgm.currentTime = 3.2;
    expect(bgm.playing).toBe(true);

    // Enter paused_idle: both context and BGM stream pause.
    app.setExecutionPhase("paused_idle");
    app.frame(1 / 60);
    expect(bgm.playing).toBe(false);

    // Single-step F10 (stepping_once): emit a hit sound, step, notifyTimelineSeek(1), frame!
    // Context wakes so SFX plays, while BGM stream MUST remain paused!
    emitSound(app.world, hit);
    app.setExecutionPhase("stepping_once");
    app.step();
    app.notifyTimelineSeek(1);
    app.frame(1 / 60);

    expect(ctx.state).toBe("running");
    expect(ctx.sources.length).toBeGreaterThanOrEqual(1);
    expect(bgm.playing).toBe(false);

    // Return to playing: BGM stream resumes from where it was!
    app.setExecutionPhase("playing");
    app.frame(0);
    expect(bgm.playing).toBe(true);
  });
});

describe("effects", () => {
  test("replacement contexts rebuild authored and snapshot filters using current capabilities", async () => {
    const filtered = () => {
      const ctx = new FakeContext();
      const frequencies: { value: number }[] = [];
      const createBiquadFilter = () => {
        const node = ctx.createGain();
        const frequency = { ...node.gain, exponentialRampToValueAtTime() {} };
        frequencies.push(frequency);
        return Object.assign(node, { frequency, Q: node.gain });
      };
      return { context: Object.assign(ctx, { createBiquadFilter }), frequencies };
    };
    const { platform, mixer, hit, dispose } = await setup({
      audioContext: filtered().context as unknown as AudioContext,
    });
    try {
      mixer.setEffects(DEFAULT_BUSES.sfx, [{ type: "highpass", frequency: 250 }]);
      mixer.enter({ sfx: { lowpass: 900 } });
      const loop = mixer.play(hit, { loop: true });
      const replace = (ctx: FakeContext) => {
        platform.hide();
        platform.setAudioContext(ctx as unknown as AudioContext);
        platform.show();
      };
      const limited = new FakeContext();
      replace(limited);
      await settle();
      expect(mixer.supports("lowpass")).toBe(false);
      for (const feature of ["voiceFilter", "voiceSend", "hrtf"] as const)
        expect(mixer.supports(feature)).toBeFalse();
      expect(limited.sources).toHaveLength(1);
      const next = filtered();
      replace(next.context);
      await settle();
      expect(mixer.supports("voiceFilter")).toBeTrue();
      expect(next.frequencies.map((frequency) => frequency.value)).toEqual(
        expect.arrayContaining([250, 900]),
      );
      expect(next.context.sources).toHaveLength(1);
      expect(mixer.isPlaying(loop)).toBe(true);
    } finally {
      await dispose();
    }
  });

  test("removing a loading loop cancels it before a late canplay during the fade", async () => {
    const { app, startMotor, live, dispose } = await setup();
    try {
      const motor = startMotor();
      const pending = live()[0]!;
      app.world.remove(motor, AudioSource2D);
      app.frame(0);
      pending.fire("canplay");
      await Promise.resolve();
      expect(pending.playedFrom).toEqual([]);
      expect(live()).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  test("losing and regaining the context changes the voice budget and recovers one loop at its phase", async () => {
    const first = new FakeContext();
    const next = new FakeContext();
    first.duration = next.duration = 4;
    const { app, platform, mixer, hit, live, dispose } = await setup(
      {
        audioContext: first as unknown as AudioContext,
      },
      4,
    );
    try {
      const motor = app.world.spawn();
      addTransform(app.world, motor);
      app.world.add(motor, AudioSource2D, { sound: hit, pitch: 2, priority: 2 });
      app.frame(0);
      app.frame(0.5);
      const transient = mixer.play(hit);
      const quieter = mixer.play(hit, { loop: true, priority: 1 });
      mixer.setVolume(DEFAULT_BUSES.sfx, 0.4);
      platform.hide();
      platform.setAudioContext(null);
      platform.show();
      expect(mixer.output).toEqual({
        path: "mini-stream",
        pan: "gain-only",
        rate: false,
        recovery: "seek",
      });
      expect(first.state).toBe("suspended");
      expect(mixer.supports("pitch")).toBe(false);
      for (const feature of ["voiceFilter", "voiceSend", "hrtf", "voiceDelay"] as const)
        expect(mixer.supports(feature)).toBeFalse();
      expect(mixer.isPlaying(transient)).toBe(false);
      expect(mixer.isPlaying(quieter)).toBe(false);
      first.sources[0]?.onended?.();
      app.frame(0.5);
      expect(mixer.isPlaying(mixer.play(hit))).toBe(false);
      expect(live()).toHaveLength(1);
      const stream = live()[0]!;
      stream.duration = 4;
      stream.fire("canplay");
      await Promise.resolve();
      expect(stream.playedFrom).toEqual([1.5]);
      expect(stream.volume).toBeCloseTo(0.4);
      platform.hide();
      platform.setAudioContext(next as unknown as AudioContext);
      platform.show();
      stream.fire("ended");
      await settle();
      app.frame(0);
      expect(mixer.output.path).toBe("mini-context");
      expect(mixer.supports("pitch")).toBe(true);
      expect(live()).toHaveLength(0);
      expect(next.sources.map((s) => s.played?.from)).toEqual([1.5]);
      expect(mixer.isPlaying(mixer.play(hit))).toBe(true);
    } finally {
      await dispose();
    }
  });

  test("a pending decode cannot reclaim a loop after switching to streams and back", async () => {
    const first = new FakeContext();
    const next = new FakeContext();
    const { app, platform, mixer, live, dispose, playMusic } = await setup({
      audioContext: first as unknown as AudioContext,
    });
    try {
      const track = await playMusic("score.mp3");
      const decoding = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const decode = first.decodeAudioData;
      Object.assign(first, {
        decodeAudioData: async () => {
          decoding.resolve();
          await release.promise;
          return decode();
        },
      });
      const wind = app.get(Assets).asset("sound", "wind.mp3");
      const voice = mixer.play(wind, { loop: true });
      await decoding.promise;
      platform.hide();
      platform.setAudioContext(null);
      platform.show();
      expect(mixer.output.path).toBe("mini-stream");
      const pending = live()[1]!;
      expect(pending.src).toBe("wind.mp3");
      platform.hide();
      platform.setAudioContext(next as unknown as AudioContext);
      platform.show();
      release.resolve();
      pending.fire("canplay");
      await Effect.runPromise(app.get(Assets).whenLoaded());
      expect(first.sources).toHaveLength(0);
      expect(first.state).toBe("suspended");
      expect(pending.playedFrom).toEqual([]);
      expect(next.sources).toHaveLength(1);
      expect(mixer.isPlaying(voice)).toBe(true);
      expect(live()).toEqual([track]);
      expect(track.playing).toBe(true);
    } finally {
      await dispose();
    }
  });

  test("an immediate loop keeps its handle, offset and bus rate across stream and context output", async () => {
    const { app, platform, mixer, hit, live, dispose } = await setup();
    try {
      mixer.setPlaybackRate(DEFAULT_BUSES.sfx, 0.5);
      const voice = mixer.play(hit, { loop: true, from: 0.25, pitch: 3 });
      const stream = live()[0]!;
      stream.duration = 4;
      stream.fire("canplay");
      await Promise.resolve();
      expect(stream.playedFrom).toEqual([0.25]);
      app.frame(0.5);
      const context = new FakeContext();
      context.duration = 4;
      platform.hide();
      platform.setAudioContext(context as unknown as AudioContext);
      platform.show();
      await Effect.runPromise(app.get(Assets).whenLoaded());
      expect(context.sources.map((s) => s.played?.from)).toEqual([0.75]);
      app.frame(1);
      platform.hide();
      platform.setAudioContext(null);
      platform.show();
      const recovered = live()[0]!;
      recovered.duration = 4;
      recovered.fire("canplay");
      await Promise.resolve();
      expect(recovered.playedFrom).toEqual([2.25]);
      mixer.stop(voice);
      expect(live()).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  test("they play on the host's audio context and take no stream", async () => {
    const ctx = new FakeContext();
    const { mixer, hit, streams } = await setup({ audioContext: ctx as unknown as AudioContext });
    const voice = mixer.play(hit);
    expect(ctx.sources).toHaveLength(1);
    ctx.sources[0]?.onended?.();
    expect(mixer.isPlaying(voice)).toBe(false);
    expect(streams).toEqual([]);
  });

  test("when memory runs out only the effects that play stay decoded, and the others still play", async () => {
    const ctx = new FakeContext();
    const { app, platform, mixer, hit } = await setup({
      audioContext: ctx as unknown as AudioContext,
    });
    const wind = app.get(Assets).asset("sound", "wind.mp3");
    await Effect.runPromise(app.get(Assets).whenLoaded());
    mixer.play(wind, { loop: true });
    mixer.play(hit);
    ctx.sources[1]?.onended?.();
    for (let i = 0; i < 20; i++) app.frame(0.1);
    platform.pressMemory("low");
    expect(ctx.decodes).toBe(2);
    platform.pressMemory("critical");
    mixer.play(wind);
    mixer.play(hit);
    await settle();
    expect(ctx.decodes).toBe(3);
    expect(ctx.sources).toHaveLength(4);
  });

  test("reports and applies the available pan method after each acquisition", async () => {
    const stereo = new FakeContext();
    const split = new FakeContext();
    Object.assign(split, {
      createStereoPanner: undefined,
      createChannelSplitter: () => stereo.createGain(),
      createChannelMerger: () => stereo.createGain(),
    });
    const limited = new FakeContext();
    Object.assign(limited, { createStereoPanner: undefined });
    const { app, platform, mixer, hit, dispose } = await setup({
      audioContext: stereo as unknown as AudioContext,
    });
    try {
      expect(mixer.output).toEqual({
        path: "mini-context",
        pan: "stereo",
        rate: true,
        recovery: "seek",
      });
      mixer.setListenerPoses([{ seat: 0, x: 0, y: 0, panDistance: 50 }]);
      const voice = mixer.playAt(
        hit,
        { x: 50, y: 0 },
        {
          loop: true,
          lowpassHz: 2400,
          highpassHz: 120,
          reverbSend: 0.5,
          relative: { x: 1, y: 2, z: 3 },
        },
      )!;
      for (const next of [split, limited]) {
        platform.hide();
        platform.setAudioContext(next as unknown as AudioContext);
        platform.show();
        await settle();
        expect(mixer.output.pan).toBe(next === split ? "split" : "gain-only");
        expect(next.sources).toHaveLength(1);
        expect(mixer.isPlaying(voice)).toBe(true);
        app.frame(0);
      }
      mixer.stop(voice);
    } finally {
      await dispose();
    }
  });

  test("a replacement resumes one loop with its current volume, trim and phase, and drops one-shots", async () => {
    const first = new FakeContext();
    const second = new FakeContext();
    first.duration = second.duration = 4.5;
    const { app, platform, mixer, hit, dispose } = await setup(
      { audioContext: first as unknown as AudioContext },
      undefined,
      { "hit.mp3": { duration: 4, delay: 0.25, gain: 1 } },
    );
    try {
      const loop = mixer.play(hit, { loop: true });
      const once = mixer.play(hit);
      mixer.fade(loop, 0.25, 0);
      app.frame(3);
      platform.hide();
      platform.setAudioContext(second as unknown as AudioContext);
      platform.show();
      app.frame(2);
      await settle();
      first.sources[0]?.onended?.();
      expect(second.state).toBe("running");
      expect(second.sources).toMatchObject([
        { loop: true, loopStart: 0.25, loopEnd: 4.25, played: { from: 1.25 } },
      ]);
      expect(second.gains.at(-1)?.gain.value).toBeCloseTo(0.25 * Math.SQRT2);
      expect([mixer.isPlaying(loop), mixer.isPlaying(once)]).toEqual([true, false]);
    } finally {
      await dispose();
    }
  });

  test("disposing the audio backend suspends the replacement context", async () => {
    const first = new FakeContext();
    const second = new FakeContext();
    const { platform, dispose } = await setup({ audioContext: first as unknown as AudioContext });
    platform.hide();
    platform.setAudioContext(second as unknown as AudioContext);
    platform.show();
    expect(second.state).toBe("running");

    await dispose();
    expect(second.state).toBe("suspended");
  });

  test("without a context they are streamed, within the limit and by priority", async () => {
    const { mixer, hit, live } = await setup({}, 5);
    expect(mixer.output).toEqual({
      path: "mini-stream",
      pan: "gain-only",
      rate: false,
      recovery: "seek",
    });
    const first = mixer.play(hit);
    const alarm = mixer.play(hit, { priority: 1, volume: 0.5 });
    const third = mixer.play(hit);
    expect([first, alarm, third].map((v) => mixer.isPlaying(v))).toEqual([false, true, true]);
    expect(live().map((s) => [s.src, s.volume])).toEqual([
      ["hit.mp3", 0.5],
      ["hit.mp3", 1],
    ]);
    live()[0]?.fire("ended");
    expect(mixer.isPlaying(alarm)).toBe(false);
    expect(live()).toHaveLength(1);
  });

  test("music and sounds that fade out count against the limit too, and the music plays on", async () => {
    const { app, platform, mixer, hit, live, playMusic, mostOpen } = await setup();
    await playMusic("a.mp3", { crossfade: 5 });
    await playMusic("b.mp3", { crossfade: 5 });
    const music = await playMusic("c.mp3", { crossfade: 5 });
    void mixer.playMusic("d.mp3");
    for (let round = 0; round < 6; round++) {
      const voices = Array.from({ length: 8 }, () => mixer.play(hit, { loop: true }));
      expect(voices.filter((v) => mixer.isPlaying(v))).toHaveLength(5);
      for (const stream of live()) if (stream.src === "hit.mp3") stream.fire("canplay");
      await Promise.resolve();
      for (const voice of voices) mixer.stop(voice, 2);
      platform.clock.advance(100);
      app.frame(0.1);
    }
    expect(mostOpen()).toBe(8);
    expect(live()).toHaveLength(8);
    expect([music.src, music.playing]).toEqual(["c.mp3", true]);
  });

  test("a stream waits for canplay and seeks the advancing loop at normal rate with distance gain", async () => {
    const { app, mixer, hit, live, dispose, platform } = await setup({}, undefined, {
      "hit.mp3": { gain: 1, delay: 0.25, duration: 4 },
    });
    try {
      const { world } = app;
      const ear = world.spawn();
      addTransform(world, ear);
      world.add(ear, AudioListener2D);
      const motor = world.spawn();
      addTransform(world, motor, { x: 550 });
      world.add(motor, AudioSource2D, { sound: hit, pitch: 2 });
      app.frame(0);
      const stream = live()[0]!;
      expect(stream.playing).toBe(false);
      app.frame(3);
      stream.duration = 4.5;
      stream.fire("canplay");
      await settle();
      expect(stream.playedFrom).toEqual([3.25]);
      stream.currentTime = 4.25;
      platform.clock.advance(20);
      expect(stream.seeks).toEqual([3.25, 0.25]);
      expect(stream.volume).toBeCloseTo(0.5);
      expect(mixer.inspectSources()[0]).toMatchObject({
        rate: 1,
        offset: 3,
        gain: 0.5,
        output: { pan: "gain-only", rate: false, recovery: "seek" },
      });
    } finally {
      await dispose();
    }
    expect(live()).toHaveLength(0);
  });

  test("a trimmed stream starts inside the file and ends before its end", async () => {
    const { platform, mixer, hit, live } = await setup({});
    const voice = mixer.play(hit, { from: 0.5, duration: 0.2 });
    const stream = live()[0] as FakeStream;
    stream.fire("canplay");
    await settle();
    expect(stream.playedFrom).toEqual([0.5]);
    stream.currentTime = 0.69;
    platform.clock.advance(16);
    expect(mixer.isPlaying(voice)).toBe(true);
    stream.currentTime = 0.71;
    platform.clock.advance(16);
    expect(mixer.isPlaying(voice)).toBe(false);
  });
});

test("a stream-only host rejects preparation without opening a test stream", async () => {
  const { mixer, streams, hit, dispose } = await setup();
  try {
    const failure = await Effect.runPromise(Effect.scoped(Effect.flip(mixer.prepareSounds([hit]))));
    expect(failure).toMatchObject({ reason: "capability", subject: "mini-stream" });
    expect(streams).toHaveLength(0);
  } finally {
    await dispose();
  }
});
