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
    audioLoadBytes(_host, soundId, bytes, isStream) {
      calls.push(["load", soundId, bytes.byteLength, isStream]);
      return 0;
    },
    audioUnload(_host, soundId) {
      calls.push(["unload", soundId]);
    },
    audioPlay(_host, voiceId, soundId, busId, volume, pan, pitch, loop, fadeSec) {
      calls.push(["play", voiceId, soundId, busId, volume, pan, pitch, loop, fadeSec]);
      return 0;
    },
    audioSetVoice(_host, voiceId, volume, pan, pitch, seconds) {
      calls.push(["setVoice", voiceId, volume, pan, pitch, seconds]);
    },
    audioStopVoice(_host, voiceId, fadeSec) {
      calls.push(["stopVoice", voiceId, fadeSec]);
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
          levels: { "music/theme.ogg": { gain: 1, duration: 120, delay: 0 } },
          voiceEnded: (v) => void endedVoices.push(v),
        })
        .pipe(Effect.provide(assets.layer), Effect.provideService(Scope.Scope, scope)),
    );

    expect(device.supports("pan")).toBe(true);
    expect(device.supports("pitch")).toBe(true);
    expect(device.supports("musicLayers")).toBe(true);
    expect(device.supports("lowpass")).toBe(false);
    expect(device.supports("reverb")).toBe(false);

    // Load sound effect via registered asset loader
    const soundLoader = assets.loaders.get("sound")!;
    const soundId = await Effect.runPromise(soundLoader.load("sfx/hit.wav", (ask) => ask()));
    expect(soundId).toBe(1);
    expect(fake.calls).toContainEqual(["load", 1, 16, false]);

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
    expect(fake.calls).toContainEqual(["play", 10, soundId, DEFAULT_BUSES.sfx, 0, -1, 16, true, 0]);
    expect(fake.calls).toContainEqual(["seekVoice", 10, 1.5]);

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

    // Streamed music lifecycle
    const track = await device.openMusic(["music/theme.ogg"]);
    expect(track.duration).toBe(120);
    track.start({
      delay: 0,
      volumes: [0.6],
      fadeIn: 0.5,
      loop: true,
      loopStart: 0,
      loopEnd: undefined,
      onEnded() {},
    });
    expect(fake.calls.some((c) => c[0] === "load" && c[3] === true)).toBe(true);
    fake.setVoicePos(12.5);
    expect(track.position).toBe(12.5);
    track.pause?.();
    expect(track.position).toBe(12.5);
    track.seek?.(20);
    expect(track.position).toBe(20);
    track.resume?.();
    track.setVolume(0, 0.9, 0.2);
    track.stop(0.3, 0);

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

  test("music track fires onEnded after pause/resume and reschedules after seek", async () => {
    const fake = makeFakeAudioBindings(0);
    const assets = makeFakeAssets();
    const backend = nativeAudio({
      bindings: fake.bindings,
      hostPtr: 1,
      loadBytes: () => Effect.succeed(new Uint8Array(32) as Uint8Array<ArrayBuffer>),
    });

    const scope = Effect.runSync(Scope.make());
    const device = await Effect.runPromise(
      backend
        .create({
          busParents: [DEFAULT_BUSES.master, DEFAULT_BUSES.master],
          levels: { "music/short.ogg": { gain: 1, duration: 0.08, delay: 0 } },
          voiceEnded() {},
        })
        .pipe(Effect.provide(assets.layer), Effect.provideService(Scope.Scope, scope)),
    );

    const track = await device.openMusic(["music/short.ogg"]);
    let endedCount = 0;
    const ended = new Promise<void>((resolve) => {
      track.start({
        delay: 0,
        volumes: [1],
        fadeIn: 0,
        loop: false,
        loopStart: 0,
        loopEnd: undefined,
        onEnded: () => {
          endedCount += 1;
          resolve();
        },
      });
    });

    fake.setVoicePos(0.05);
    track.pause?.();
    // Seeking while playing should also reschedule; test pause -> resume -> seek close to end.
    track.resume?.();
    track.seek?.(0.07);
    await ended;
    expect(endedCount).toBe(1);

    await Effect.runPromise(Scope.close(scope, Effect.void as any));
  });
});
