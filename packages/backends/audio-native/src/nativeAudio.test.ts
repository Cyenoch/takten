import { describe, expect, test } from "bun:test";
import { Assets, type AssetLoader } from "@takten/assets";
import { DEFAULT_BUSES, type VoiceId } from "@takten/audio";
import { PlatformError } from "@takten/platform";
import { Effect, Layer, Scope } from "effect";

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

function makeFakeAssets() {
  const loaders = new Map<string, AssetLoader<any>>();
  const service = {
    setLoader(kind: string, loader: AssetLoader<any>) {
      loaders.set(kind, loader);
      return {
        release() {
          loaders.delete(kind);
        },
      };
    },
  };
  return {
    loaders,
    layer: Layer.succeed(Assets, service as any),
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
    const assets = makeFakeAssets();
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: () => Effect.succeed(new Uint8Array(8) as Uint8Array<ArrayBuffer>),
    });

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        backend
          .create({ busParents: [DEFAULT_BUSES.master], levels: {}, voiceEnded() {} })
          .pipe(Effect.provide(assets.layer)),
      ),
    );
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain("no audio device");
  });

  test("encodes voices, clamping, bus gains, suspend, music streaming, and cleans up on scope close", async () => {
    const fake = makeFakeAudioBindings(0);
    const assets = makeFakeAssets();
    const endedVoices: VoiceId[] = [];
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: (path) =>
        Effect.succeed(new Uint8Array(path.endsWith(".ogg") ? 32 : 16) as Uint8Array<ArrayBuffer>),
    });

    const scope = Effect.runSync(Scope.make());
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
        .pipe(Effect.provide(assets.layer), Effect.provideService(Scope.Scope, scope)),
    );

    expect(device.supports("pan")).toBe(true);
    expect(device.supports("pitch")).toBe(true);
    expect(device.supports("musicLayers")).toBe(true);
    expect(device.supports("lowpass")).toBe(false);
    expect(device.supports("reverb")).toBe(false);
    for (const feature of ["voiceFilter", "voiceSend", "hrtf", "voiceDelay"] as const)
      expect(device.supports(feature)).toBeFalse();

    // Load sound effect via registered asset loader
    const soundLoader = assets.loaders.get("sound")!;
    const soundId = await Effect.runPromise(soundLoader.load("sfx/hit.wav", (ask) => ask()));
    expect(soundId).toBe(1);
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
      sound: soundId,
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
      1.5,
      0,
      -1,
    ]);

    fake.setDuration(soundId, 4.5);
    device.startVoice(11 as VoiceId, {
      sound: soundId,
      path: "sfx/hit.wav",
      bus: DEFAULT_BUSES.sfx,
      volume: 1,
      pitch: 1,
      pan: 1,
      loop: true,
      from: 0,
      duration: undefined,
    });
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

    await Effect.runPromise(Scope.close(scope, Effect.void as any));
    expect(assets.loaders.has("sound")).toBe(false);
    expect(fake.calls).toContainEqual(["unload", soundId]);
  });

  test("openMusic unloads already-loaded layers when a subsequent layer fails", async () => {
    const fake = makeFakeAudioBindings(0);
    const assets = makeFakeAssets();
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: (path) =>
        path.includes("bad")
          ? Effect.fail(new PlatformError({ detail: "missing layer" }))
          : Effect.succeed(new Uint8Array(32) as Uint8Array<ArrayBuffer>),
    });

    const scope = Effect.runSync(Scope.make());
    const device = await Effect.runPromise(
      backend
        .create({ busParents: [DEFAULT_BUSES.master], levels: {}, voiceEnded() {} })
        .pipe(Effect.provide(assets.layer), Effect.provideService(Scope.Scope, scope)),
    );

    await expect(device.openMusic(["music/layer0.ogg", "music/bad.ogg"])).rejects.toThrow(
      /cannot load music/,
    );
    const loadedCalls = fake.calls.filter((c) => c[0] === "load");
    const unloadedCalls = fake.calls.filter((c) => c[0] === "unload");
    expect(loadedCalls.length).toBe(1);
    expect(unloadedCalls).toEqual([["unload", loadedCalls[0]![1]]]);

    await Effect.runPromise(Scope.close(scope, Effect.void as any));
  });

  test("drains sample-accurate voice completion without levels metadata and reads native sound duration", async () => {
    const fake = makeFakeAudioBindings(0);
    const assets = makeFakeAssets();
    const endedVoices: VoiceId[] = [];
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: () => Effect.succeed(new Uint8Array(32) as Uint8Array<ArrayBuffer>),
    });

    const scope = Effect.runSync(Scope.make());
    const device = await Effect.runPromise(
      backend
        .create({
          busParents: [DEFAULT_BUSES.master, DEFAULT_BUSES.master, 1 as any],
          levels: {}, // deliberately empty: no level JSON metadata
          voiceEnded: (v) => void endedVoices.push(v),
        })
        .pipe(Effect.provide(assets.layer), Effect.provideService(Scope.Scope, scope)),
    );

    // Multi-level bus hierarchy propagated to Rust mixer
    expect(fake.calls).toContainEqual(["setBusParent", 1, 0]);
    expect(fake.calls).toContainEqual(["setBusParent", 2, 1]);

    // Non-looping SFX without levels metadata completes via audioDrainFinishedVoices
    const soundLoader = assets.loaders.get("sound")!;
    const soundId = await Effect.runPromise(soundLoader.load("sfx/nolevel.wav", (ask) => ask()));
    device.startVoice(42 as VoiceId, {
      sound: soundId,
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
    // Any API touch (or poll tick) drains finished voices immediately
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

    await Effect.runPromise(Scope.close(scope, Effect.void as any));
  });
});
