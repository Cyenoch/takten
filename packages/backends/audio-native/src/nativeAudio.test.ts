import { describe, expect, test, vi } from "bun:test";
import { Assets, assetsLayer, createAssets } from "@takten/assets";
import { DEFAULT_BUSES, type VoiceId } from "@takten/audio";
import { PlatformError } from "@takten/platform";
import { Deferred, Effect, Exit, Scope } from "effect";

import {
  clampBusGain,
  clampPan,
  clampPitch,
  clampSeconds,
  clampVolume,
  nativeAudio,
  type AudioAbiBindings,
} from "./index";

function makeFakeAudioBindings(initResult = 0) {
  const calls: unknown[][] = [];
  let voicePos = 0;
  const durations = new Map<number, number>();
  const finishedQueue: number[] = [];

  const bindings: AudioAbiBindings = {
    lastError(_host, outBuf) {
      const bytes = new TextEncoder().encode("no audio device");
      outBuf.set(bytes);
      return bytes.byteLength;
    },
    audioInit() {
      calls.push(["init"]);
      return initResult;
    },
    audioLoadBytes(_host, soundId, bytes) {
      calls.push(["load", soundId, bytes.byteLength]);
      return 0;
    },
    audioUnload(_host, soundId) {
      calls.push(["unload", soundId]);
    },
    audioSoundDuration(_host, soundId) {
      return durations.get(soundId) ?? -1;
    },
    audioDrainFinishedVoices(_host, outIds) {
      calls.push(["drain"]);
      const count = Math.min(outIds.length, finishedQueue.length);
      for (let i = 0; i < count; i++) outIds[i] = finishedQueue.shift()!;
      return count;
    },
    audioSetBusParent(_host, busId, parentId) {
      calls.push(["setBusParent", busId, parentId]);
    },
    audioPlay(_host, ...args) {
      calls.push(["play", ...args]);
      voicePos = args[8];
      return 0;
    },
    audioSetVoice(_host, voiceId, volume, pan, pitch, seconds) {
      calls.push(["setVoice", voiceId, volume, pan, pitch, seconds]);
    },
    audioStopVoice(_host, voiceId, fadeSec, delaySec = 0) {
      calls.push(["stopVoice", voiceId, fadeSec, delaySec]);
    },
    audioSeekVoice(_host, voiceId, seconds) {
      voicePos = seconds;
      calls.push(["seekVoice", voiceId, seconds]);
    },
    audioVoicePos() {
      return voicePos;
    },
    audioSetBusGain(_host, busId, gain, seconds) {
      calls.push(["setBusGain", busId, gain, seconds]);
    },
    audioSetBusEffects(_host, busId, effects, seconds) {
      calls.push(["setBusEffects", busId, [...effects], seconds]);
      return 0;
    },
    audioSetSuspended(_host, suspended) {
      calls.push(["setSuspended", suspended]);
    },
  };

  return {
    bindings,
    calls,
    setVoicePos(pos: number) {
      voicePos = pos;
    },
    setDuration(soundId: number, sec: number) {
      durations.set(soundId, sec);
    },
    pushFinished(...voiceIds: number[]) {
      finishedQueue.push(...voiceIds);
    },
  };
}

describe("audio parameter clamping", () => {
  test("clamps bus gain, volume, pan, pitch, and seconds safely", () => {
    expect(clampBusGain(-0.5)).toBe(0);
    expect(clampBusGain(Number.NaN)).toBe(0);
    expect(clampBusGain(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampBusGain(0.75)).toBe(0.75);

    expect(clampVolume(-1)).toBe(0);
    expect(clampVolume(Number.NaN)).toBe(0);
    expect(clampVolume(1.5)).toBe(1.5);

    expect(clampPan(-3)).toBe(-1);
    expect(clampPan(5)).toBe(1);
    expect(clampPan(Number.NaN)).toBe(0);
    expect(clampPan(-0.25)).toBe(-0.25);

    expect(clampPitch(0)).toBe(1);
    expect(clampPitch(-2)).toBe(1);
    expect(clampPitch(Number.NaN)).toBe(1);
    expect(clampPitch(0.01)).toBe(0.0625);
    expect(clampPitch(64)).toBe(16);
    expect(clampPitch(1.5)).toBe(1.5);

    expect(clampSeconds(-1)).toBe(0);
    expect(clampSeconds(Number.NaN)).toBe(0);
    expect(clampSeconds(0.25)).toBe(0.25);
  });
});

describe("nativeAudio", () => {
  test("fails explicitly when tn_audio_init returns negative code", async () => {
    const fake = makeFakeAudioBindings(-1);
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: () => Effect.succeed(new Uint8Array(8) as Uint8Array<ArrayBuffer>),
    });

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        backend
          .create({ busParents: [DEFAULT_BUSES.master], levels: {}, voiceEnded() {} })
          .pipe(Effect.provide(assetsLayer)),
      ),
    );
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain("no audio device");
  });

  test("encodes voices, clamping, bus gains, suspend, music streaming, and cleans up on scope close", async () => {
    const fake = makeFakeAudioBindings(0);
    const endedVoices: VoiceId[] = [];
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: (path) =>
        Effect.succeed(new Uint8Array(path.endsWith(".ogg") ? 32 : 16) as Uint8Array<ArrayBuffer>),
    });

    const scope = Effect.runSync(Scope.make());
    const assets = await Effect.runPromise(createAssets.pipe(Scope.provide(scope)));
    const device = await Effect.runPromise(
      backend
        .create({
          busParents: [DEFAULT_BUSES.master, DEFAULT_BUSES.master, DEFAULT_BUSES.master],
          levels: {
            "music/theme.ogg": { gain: 1, duration: 120, delay: 0 },
            "sfx/hit.wav": { gain: 1, duration: 4, delay: 0.25 },
          },
          loopPosition: (voice, duration) => (voice === 11 ? 7 % duration : undefined),
          voiceEnded: (v) => void endedVoices.push(v),
        })
        .pipe(Effect.provideService(Assets, assets), Scope.provide(scope)),
    );

    expect(device.supports("pan")).toBe(true);
    expect(device.supports("pitch")).toBe(true);
    expect(device.supports("musicLayers")).toBe(true);
    expect(device.supports("lowpass")).toBe(true);
    expect(device.supports("compressor")).toBe(true);
    expect(device.supports("musicEffects")).toBe(true);
    device.setBusEffects(
      DEFAULT_BUSES.sfx,
      [
        { type: "lowpass", frequency: 940 },
        { type: "compressor", ratio: 3.5, attack: 0 },
      ],
      0.25,
    );
    expect(fake.calls).toContainEqual([
      "setBusEffects",
      DEFAULT_BUSES.sfx,
      [1, 940, -3, 0, 0, 3, -24, 3.5, 0, 0.25],
      0.25,
    ]);
    fake.bindings.audioSetBusEffects = () => -2;
    expect(() => device.setBusEffects(DEFAULT_BUSES.sfx, [], 0)).toThrow(
      `bus ${DEFAULT_BUSES.sfx} (code -2): no audio device`,
    );
    expect(device.supports("reverb")).toBe(false);
    for (const feature of ["voiceFilter", "voiceSend", "hrtf", "voiceDelay"] as const)
      expect(device.supports(feature)).toBeFalse();

    // Load sound effect via registered asset loader
    fake.setDuration(1, 4.5);
    const sound = assets.byPath("sound", "sfx/hit.wav");
    await Effect.runPromise(assets.whenLoaded([sound]));
    const soundId = fake.calls.find(([kind]) => kind === "load")![1] as number;
    expect(fake.calls).toContainEqual(["load", 1, 16]);
    expect(fake.calls).toContainEqual(["setBusParent", 1, 0]);
    expect(fake.calls).toContainEqual(["setBusParent", 2, 0]);

    // Missing sound immediately triggers voiceEnded
    device.startVoice(99 as VoiceId, {
      sound: 999,
      path: "sfx/missing.wav",
      bus: DEFAULT_BUSES.sfx,
      volume: 1,
      pitch: 1,
      pan: 0,
      loop: false,
      from: 0,
      duration: undefined,
    });
    expect(endedVoices).toEqual([99 as VoiceId]);

    // Play voice with out-of-range params clamped + non-zero `from` seek
    device.startVoice(10 as VoiceId, {
      relative: { x: 2, y: 3, z: -4 },
      lowpassHz: 2400,
      highpassHz: 125,
      reverbSend: 0.3,
      sound,
      path: "sfx/hit.wav",
      bus: DEFAULT_BUSES.sfx,
      volume: -0.5,
      pitch: 99,
      pan: -5,
      loop: true,
      from: 1.5,
      duration: undefined,
    });
    expect(fake.calls).toContainEqual([
      "play",
      10,
      soundId,
      DEFAULT_BUSES.sfx,
      0,
      -1,
      16,
      true,
      0,
      1.75,
      0.25,
      4.25,
    ]);

    const hit = {
      sound,
      path: "sfx/hit.wav",
      bus: DEFAULT_BUSES.sfx,
      volume: 1,
      pitch: 1,
      pan: 0,
      loop: false,
      from: 0.5,
      duration: undefined,
    };
    device.startVoice(11 as VoiceId, { ...hit, loop: true, pan: 1, from: 0 });
    expect(fake.calls).toContainEqual([
      "play",
      11,
      soundId,
      DEFAULT_BUSES.sfx,
      1,
      1,
      1,
      true,
      0,
      3.25,
      0.25,
      4.25,
    ]);
    device.stopVoice(11 as VoiceId, 0);

    // This decoder kept the 250 ms encoder delay and padding at the end.
    device.startVoice(12 as VoiceId, hit);
    device.startVoice(13 as VoiceId, { ...hit, duration: 0.25 });
    expect(fake.calls.filter(([kind]) => kind === "play").slice(-2)).toEqual([
      ["play", 12, soundId, DEFAULT_BUSES.sfx, 1, 0, 1, false, 0, 0.75, 0.25, 4.25],
      ["play", 13, soundId, DEFAULT_BUSES.sfx, 1, 0, 1, false, 0, 0.75, 0.25, 1],
    ]);

    device.setVoice(10 as VoiceId, { volume: 0.8, pan: 2, pitch: 0.5 }, -1);
    expect(fake.calls).toContainEqual(["setVoice", 10, 0.8, 1, 0.5, 0]);

    device.setBusGain(DEFAULT_BUSES.sfx, -2, 0.25);
    expect(fake.calls).toContainEqual(["setBusGain", DEFAULT_BUSES.sfx, 0, 0.25]);

    device.setBusGain(DEFAULT_BUSES.music, Number.NaN, -3);
    expect(fake.calls).toContainEqual(["setBusGain", DEFAULT_BUSES.music, 0, 0]);

    device.setTimelineSuspended?.(true);
    expect(fake.calls).toContainEqual(["setSuspended", true]);
    device.setTimelineSuspended?.(false);
    expect(fake.calls).toContainEqual(["setSuspended", false]);

    // Streamed music lifecycle with loopStart/loopEnd and delayed stop
    const track = await device.openMusic(["music/theme.ogg"]);
    expect(track.duration).toBe(120);
    track.start({
      delay: 0,
      volumes: [0.6],
      fadeIn: 0.5,
      loop: true,
      loopStart: 4.5,
      loopEnd: 60.0,
      onEnded() {},
    });
    expect(fake.calls.some((c) => c[0] === "load" && c[2] === 32)).toBe(true);
    expect(fake.calls.some((c) => c[0] === "play" && c[10] === 4.5 && c[11] === 60.0)).toBe(true);
    fake.setVoicePos(12.5);
    expect(track.position).toBe(12.5);
    track.pause?.();
    expect(track.position).toBe(12.5);
    track.seek?.(20);
    expect(track.position).toBe(20);
    track.resume?.();
    expect(
      fake.calls.some((c) => c[0] === "play" && c[9] === 20 && c[10] === 4.5 && c[11] === 60),
    ).toBe(true);
    track.setVolume(0, 0.9, 0.2);
    track.stop(0.3, 0.15);
    expect(fake.calls.some((c) => c[0] === "stopVoice" && c[2] === 0.3 && c[3] === 0.15)).toBe(
      true,
    );

    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(fake.calls).toContainEqual(["unload", soundId]);
  });

  test("polls for finite voices only, even when an ambient loop stays live", async () => {
    const fake = makeFakeAudioBindings();
    const ended: number[] = [];
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: () => Effect.succeed(new Uint8Array(32)),
    });
    const scope = Effect.runSync(Scope.make());
    const assets = await Effect.runPromise(createAssets.pipe(Scope.provide(scope)));
    const device = await Effect.runPromise(
      backend
        .create({
          busParents: [DEFAULT_BUSES.master],
          levels: {},
          voiceEnded: (id) => void ended.push(id),
        })
        .pipe(Effect.provideService(Assets, assets), Scope.provide(scope)),
    );
    const path = "sfx/wind.wav";
    const sound = assets.byPath("sound", path);
    await Effect.runPromise(assets.whenLoaded([sound]));
    const track = await device.openMusic(["music/short.ogg"]);
    const start = {
      sound,
      path,
      bus: DEFAULT_BUSES.master,
      volume: 1,
      pitch: 1,
      pan: 0,
      loop: false,
      from: 0,
      duration: undefined,
    };
    const drains = () => fake.calls.filter(([kind]) => kind === "drain").length;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      device.startVoice(1 as VoiceId, { ...start, loop: true });
      device.startVoice(2 as VoiceId, start);
      device.startVoice(3 as VoiceId, start);
      fake.pushFinished(2);
      vi.advanceTimersByTime(50);
      expect(ended).toEqual([2]);
      fake.pushFinished(3);
      vi.advanceTimersByTime(50);
      expect(ended).toEqual([2, 3]);
      const idle = drains();
      vi.advanceTimersByTime(1_000);
      expect(drains()).toBe(idle);
      expect(vi.getTimerCount()).toBe(0);

      device.startVoice(4 as VoiceId, start);
      device.stopVoice(4 as VoiceId, 0);
      expect(vi.getTimerCount()).toBe(0);

      let musicEnded = 0;
      track.start({
        delay: 0,
        volumes: [1],
        fadeIn: 0,
        loop: false,
        loopStart: 0,
        loopEnd: undefined,
        onEnded: () => musicEnded++,
      });
      track.pause?.();
      expect(vi.getTimerCount()).toBe(0);
      track.resume?.();
      device.startVoice(5 as VoiceId, start);
      fake.pushFinished(4, 5);
      vi.advanceTimersByTime(50);
      expect(ended).toEqual([2, 3, 5]);
      expect(musicEnded).toBe(0);
      fake.pushFinished(0x4000_0000);
      vi.advanceTimersByTime(50);
      expect(musicEnded).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      vi.useRealTimers();
    }
    expect(fake.calls).toContainEqual(["stopVoice", 1, 0, 0]);
  });

  test("cold loops share decoding with preparation, honor changes and never revive stopped voices", async () => {
    const fake = makeFakeAudioBindings();
    const source = Deferred.makeUnsafe<Uint8Array<ArrayBuffer>>();
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: () => Deferred.await(source),
    });
    const scope = Effect.runSync(Scope.make());
    const assets = await Effect.runPromise(createAssets.pipe(Scope.provide(scope)));
    const device = await Effect.runPromise(
      backend
        .create({
          busParents: [DEFAULT_BUSES.master],
          levels: {},
          loopPosition: () => 0.8,
          voiceEnded: () => {
            throw new Error("stopped loops must not report natural completion");
          },
        })
        .pipe(Effect.provideService(Assets, assets), Scope.provide(scope)),
    );
    const path = "sfx/wind.wav";
    const sound = assets.declare("sound", path);
    const start = {
      sound,
      path,
      bus: DEFAULT_BUSES.master,
      volume: 1,
      pan: 0,
      pitch: 1,
      loop: true,
      from: 0,
      duration: undefined,
    };
    device.startVoice(1 as VoiceId, start);
    device.startVoice(2 as VoiceId, start);
    device.stopVoice(1 as VoiceId, 0);
    device.setVoice(2 as VoiceId, { volume: 0.4, pan: 0.5, pitch: 1.1 }, 0);
    const preparation = Effect.runPromise(
      device.prepareSounds!([sound]).pipe(Scope.provide(scope)),
    );
    expect(fake.calls.some(([kind]) => kind === "play")).toBe(false);
    await Effect.runPromise(Deferred.succeed(source, new Uint8Array(24)));
    const lease = await preparation;
    expect(lease.inspect().kind).toBe("ready");
    expect(fake.calls.filter(([kind]) => kind === "load")).toEqual([["load", 1, 24]]);
    expect(fake.calls.filter(([kind]) => kind === "play")).toEqual([
      ["play", 2, 1, DEFAULT_BUSES.master, 0.4, 0.5, 1.1, true, 0, 0.8, 0, -1],
    ]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(fake.calls.filter(([kind]) => kind === "unload")).toEqual([["unload", 1]]);
  });

  test("openMusic unloads already-loaded layers when a subsequent layer fails", async () => {
    const fake = makeFakeAudioBindings(0);
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: (path) =>
        path.includes("bad")
          ? Effect.fail(new PlatformError({ detail: "missing layer" }))
          : Effect.succeed(new Uint8Array(32) as Uint8Array<ArrayBuffer>),
    });

    const scope = Effect.runSync(Scope.make());
    const assets = await Effect.runPromise(createAssets.pipe(Scope.provide(scope)));
    const device = await Effect.runPromise(
      backend
        .create({ busParents: [DEFAULT_BUSES.master], levels: {}, voiceEnded() {} })
        .pipe(Effect.provideService(Assets, assets), Scope.provide(scope)),
    );

    await expect(device.openMusic(["music/layer0.ogg", "music/bad.ogg"])).rejects.toThrow(
      /cannot load music/,
    );
    const loadedCalls = fake.calls.filter((c) => c[0] === "load");
    const unloadedCalls = fake.calls.filter((c) => c[0] === "unload");
    expect(loadedCalls.length).toBe(1);
    expect(unloadedCalls).toEqual([["unload", loadedCalls[0]![1]]]);

    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  test("drains sample-accurate voice completion without levels metadata and reads native sound duration", async () => {
    const fake = makeFakeAudioBindings(0);
    const endedVoices: VoiceId[] = [];
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: () => Effect.succeed(new Uint8Array(32) as Uint8Array<ArrayBuffer>),
    });

    const scope = Effect.runSync(Scope.make());
    const assets = await Effect.runPromise(createAssets.pipe(Scope.provide(scope)));
    const device = await Effect.runPromise(
      backend
        .create({
          busParents: [DEFAULT_BUSES.master, DEFAULT_BUSES.master, 1 as any],
          levels: {}, // deliberately empty: no level JSON metadata
          voiceEnded: (v) => void endedVoices.push(v),
        })
        .pipe(Effect.provideService(Assets, assets), Scope.provide(scope)),
    );

    // Multi-level bus hierarchy propagated to Rust mixer
    expect(fake.calls).toContainEqual(["setBusParent", 1, 0]);
    expect(fake.calls).toContainEqual(["setBusParent", 2, 1]);

    // Non-looping SFX without levels metadata completes via audioDrainFinishedVoices
    const sound = assets.declare("sound", "sfx/nolevel.wav");
    const lease = await Effect.runPromise(
      device.prepareSounds!([sound]).pipe(Scope.provide(scope)),
    );
    expect(lease.inspect()).toMatchObject({
      kind: "ready",
      evidence: [{ kind: "sound", handle: sound, output: "native" }],
    });
    const soundId = fake.calls.find(([kind]) => kind === "load")![1] as number;
    device.startVoice(42 as VoiceId, {
      sound,
      path: "sfx/nolevel.wav",
      bus: DEFAULT_BUSES.sfx,
      volume: 1,
      pitch: 1,
      pan: 0,
      loop: false,
      from: 0.2,
      duration: 0.5,
    });
    expect(fake.calls).toContainEqual([
      "play",
      42,
      soundId,
      DEFAULT_BUSES.sfx,
      1,
      0,
      1,
      false,
      0,
      0.2,
      0,
      0.7,
    ]);
    fake.pushFinished(42);
    // Suspending or resuming the timeline also drains completed voices.
    device.setTimelineSuspended?.(false);
    expect(endedVoices).toEqual([42 as VoiceId]);

    // Music without levels metadata reads duration from Rust tn_audio_sound_duration and ends via mixer drain
    fake.setDuration(0x4000_0000, 3.25);
    const track = await device.openMusic(["music/short.ogg"]);
    expect(track.duration).toBe(3.25);

    let endedCount = 0;
    track.start({
      delay: 0,
      volumes: [1],
      fadeIn: 0,
      loop: false,
      loopStart: 0,
      loopEnd: undefined,
      onEnded: () => {
        endedCount += 1;
      },
    });

    fake.setVoicePos(1.5);
    track.pause?.();
    track.resume?.();
    track.seek?.(3.0);
    // Simulate Rust mixer completing the primary music voice (0x4000_0000)
    fake.pushFinished(0x4000_0000);
    void track.position;
    expect(endedCount).toBe(1);

    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(lease.inspect().kind).toBe("invalidated");
    expect(fake.calls).toContainEqual(["unload", soundId]);
  });
});
