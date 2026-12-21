import { Assets } from "@takten/assets";
import {
  DEFAULT_BUSES,
  type AudioBackend,
  type AudioDevice,
  type AudioDeviceHost,
  type AudioFeature,
  type BusEffect,
  type BusId,
  type MusicStart,
  type MusicTrack,
  type VoiceId,
  type VoiceParams,
  type VoiceStart,
} from "@takten/audio";
import { logger } from "@takten/log";
import { Platform, PlatformError, type DownloadError } from "@takten/platform";
import { NativeHost, type NativeHostBindings, type NativeHostPtr } from "@takten/platform/native";
import { Effect, Exit, FiberSet, Option } from "effect";

const log = logger("audio-native");

export type AudioAbiBindings = Pick<
  NativeHostBindings,
  | "lastError"
  | "audioInit"
  | "audioLoadBytes"
  | "audioUnload"
  | "audioPlay"
  | "audioSetVoice"
  | "audioStopVoice"
  | "audioSeekVoice"
  | "audioVoicePos"
  | "audioSetBusGain"
  | "audioSetSuspended"
>;

export type NativeLoadBytes = (
  path: string,
) => Effect.Effect<Uint8Array<ArrayBuffer>, DownloadError | PlatformError>;

export interface NativeAudioOptions {
  readonly loadBytes?: NativeLoadBytes;
  readonly bindings?: AudioAbiBindings;
  readonly hostPtr?: NativeHostPtr;
}

export function clampBusGain(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return 0;
  return gain;
}

export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume) || volume <= 0) return 0;
  return volume;
}

export function clampPan(pan: number): number {
  if (!Number.isFinite(pan)) return 0;
  if (pan < -1) return -1;
  if (pan > 1) return 1;
  return pan;
}

export function clampPitch(pitch: number): number {
  if (!Number.isFinite(pitch) || pitch <= 0) return 1;
  if (pitch < 0.0625) return 0.0625;
  if (pitch > 16) return 16;
  return pitch;
}

export function clampSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return seconds;
}

const STREAM_SOUND_ID_BASE = 0x4000_0000;
const STREAM_VOICE_ID_BASE = 0x4000_0000;

function readHostError(bindings: AudioAbiBindings, hostPtr: NativeHostPtr): string {
  const buf = new Uint8Array(512);
  const len = bindings.lastError(hostPtr, buf);
  return len > 0 ? new TextDecoder().decode(buf.subarray(0, Math.min(len, buf.byteLength))) : "";
}

/**
 * Native pure-Rust audio backend implementing `@takten/audio`'s `AudioBackend`
 * contract over `libtakten_native.{dylib,so,dll}`.
 */
export function nativeAudio(
  options: NativeAudioOptions & {
    readonly loadBytes: NativeLoadBytes;
    readonly bindings: AudioAbiBindings;
    readonly hostPtr: NativeHostPtr;
  },
): AudioBackend<PlatformError, Assets>;
export function nativeAudio(
  options?: NativeAudioOptions,
): AudioBackend<PlatformError, Assets | NativeHost | Platform>;
export function nativeAudio(
  options: NativeAudioOptions = {},
): AudioBackend<PlatformError, Assets | NativeHost | Platform> {
  return {
    name: "native",
    capabilities: { deterministic: false, rollback: false, presentationOnly: true },
    create: (host) =>
      Effect.gen(function* () {
        const assets = yield* Assets;
        const maybeNativeHost =
          options.bindings && options.hostPtr !== undefined
            ? Option.none()
            : yield* Effect.serviceOption(NativeHost);
        const maybePlatform = options.loadBytes
          ? Option.none()
          : yield* Effect.serviceOption(Platform);

        const resolvedBindings =
          options.bindings ?? Option.getOrUndefined(maybeNativeHost)?.bindings;
        const resolvedHostPtr = options.hostPtr ?? Option.getOrUndefined(maybeNativeHost)?.ptr;
        const loadBytes = options.loadBytes ?? Option.getOrUndefined(maybePlatform)?.fetchBytes;

        if (!resolvedBindings || resolvedHostPtr === undefined) {
          return yield* new PlatformError({
            detail:
              "[audio-native] requires NativeHost in Context or options.bindings + options.hostPtr",
          });
        }
        if (!loadBytes) {
          return yield* new PlatformError({
            detail: "[audio-native] requires Platform in Context or options.loadBytes",
          });
        }

        const initCode = resolvedBindings.audioInit(resolvedHostPtr);
        if (initCode < 0) {
          const detail = readHostError(resolvedBindings, resolvedHostPtr);
          return yield* new PlatformError({
            detail: `[audio-native] tn_audio_init failed (code ${initCode})${detail ? `: ${detail}` : ""}`,
          });
        }

        const musicFibers = yield* FiberSet.make();
        const runMusic = yield* FiberSet.runtimePromise(musicFibers)<never>();
        const loadedSounds = new Map<number, string>();
        let nextSoundId = 1;
        let nextStreamSoundId = STREAM_SOUND_ID_BASE;
        let nextStreamVoiceId = STREAM_VOICE_ID_BASE;
        const activeMusicStops = new Set<() => void>();
        const activeVoices = new Map<VoiceId, { timer?: ReturnType<typeof setTimeout> }>();

        const device = new NativeAudioDevice(
          resolvedBindings,
          resolvedHostPtr,
          host,
          loadBytes,
          runMusic,
          () => nextStreamSoundId++,
          () => nextStreamVoiceId++,
          loadedSounds,
          activeMusicStops,
          activeVoices,
        );

        const loader = assets.setLoader<number>("sound", {
          load: (path) =>
            Effect.gen(function* () {
              const bytes = yield* loadBytes(path);
              const soundId = nextSoundId++;
              const rc = resolvedBindings.audioLoadBytes(resolvedHostPtr, soundId, bytes, false);
              if (rc < 0) {
                const detail = readHostError(resolvedBindings, resolvedHostPtr);
                return yield* new PlatformError({
                  detail: `[audio-native] failed to decode sound "${path}" (code ${rc})${detail ? `: ${detail}` : ""}`,
                });
              }
              loadedSounds.set(soundId, path);
              return soundId;
            }),
          unload(soundId) {
            if (loadedSounds.delete(soundId)) {
              resolvedBindings.audioUnload(resolvedHostPtr, soundId);
            }
          },
        });

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            loader.release();
            for (const stopMusic of activeMusicStops) stopMusic();
            activeMusicStops.clear();
            for (const [voiceId, entry] of activeVoices) {
              if (entry.timer !== undefined) clearTimeout(entry.timer);
              resolvedBindings.audioStopVoice(resolvedHostPtr, voiceId, 0);
            }
            activeVoices.clear();
            for (const soundId of loadedSounds.keys()) {
              resolvedBindings.audioUnload(resolvedHostPtr, soundId);
            }
            loadedSounds.clear();
          }),
        );

        return device;
      }),
  };
}

class NativeAudioDevice implements AudioDevice {
  readonly musicLookahead = 0.05;

  constructor(
    private readonly bindings: AudioAbiBindings,
    private readonly hostPtr: NativeHostPtr,
    private readonly host: AudioDeviceHost,
    private readonly loadBytes: NativeLoadBytes,
    private readonly runMusic: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
    private readonly allocStreamSoundId: () => number,
    private readonly allocStreamVoiceId: () => number,
    private readonly loadedSounds: Map<number, string>,
    private readonly activeMusicStops: Set<() => void>,
    private readonly activeVoices: Map<VoiceId, { timer?: ReturnType<typeof setTimeout> }>,
  ) {}

  supports(feature: AudioFeature): boolean {
    return feature === "pan" || feature === "pitch" || feature === "musicLayers";
  }

  startVoice(voice: VoiceId, start: VoiceStart): void {
    const soundId = start.sound;
    if (soundId <= 0 || !this.loadedSounds.has(soundId)) {
      this.host.voiceEnded(voice);
      return;
    }
    const rc = this.bindings.audioPlay(
      this.hostPtr,
      voice,
      soundId,
      start.bus,
      clampVolume(start.volume),
      clampPan(start.pan),
      clampPitch(start.pitch),
      start.loop,
      0,
    );
    if (rc < 0) {
      log.warn("tn_audio_play failed", { voice, soundId, path: start.path, code: rc });
      this.host.voiceEnded(voice);
      return;
    }
    if (start.from > 0) {
      this.bindings.audioSeekVoice(this.hostPtr, voice, clampSeconds(start.from));
    }

    const entry: { timer?: ReturnType<typeof setTimeout> } = {};
    this.activeVoices.set(voice, entry);

    if (!start.loop) {
      const level = this.host.levels[start.path];
      const baseDuration = start.duration ?? level?.duration;
      if (baseDuration !== undefined && Number.isFinite(baseDuration) && baseDuration > 0) {
        const remaining = Math.max(0, baseDuration - Math.max(0, start.from));
        const rate = clampPitch(start.pitch);
        const ms = Math.ceil((remaining / rate) * 1000);
        entry.timer = setTimeout(() => {
          if (!this.activeVoices.delete(voice)) return;
          this.host.voiceEnded(voice);
        }, ms);
      }
    }
  }

  setVoice(voice: VoiceId, params: VoiceParams, seconds: number): void {
    this.bindings.audioSetVoice(
      this.hostPtr,
      voice,
      clampVolume(params.volume),
      clampPan(params.pan),
      clampPitch(params.pitch),
      clampSeconds(seconds),
    );
  }

  stopVoice(voice: VoiceId, fadeSeconds: number): void {
    const entry = this.activeVoices.get(voice);
    if (entry) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      this.activeVoices.delete(voice);
    }
    this.bindings.audioStopVoice(this.hostPtr, voice, clampSeconds(fadeSeconds));
  }

  openMusic(paths: readonly string[]): Promise<MusicTrack> {
    const loadBytes = this.loadBytes;
    const bindings = this.bindings;
    const hostPtr = this.hostPtr;
    const host = this.host;
    const allocStreamSoundId = this.allocStreamSoundId;
    const allocStreamVoiceId = this.allocStreamVoiceId;
    const loaded: { path: string; soundId: number; voiceId: number; duration: number }[] = [];
    return this.runMusic(
      Effect.gen(function* () {
        for (const path of paths) {
          const bytes = yield* loadBytes(path).pipe(
            Effect.mapError(
              (cause) =>
                new Error(`[audio-native] cannot load music "${path}": ${cause.message}`, {
                  cause,
                }),
            ),
          );
          const soundId = allocStreamSoundId();
          const rc = bindings.audioLoadBytes(hostPtr, soundId, bytes, true);
          if (rc < 0) {
            return yield* Effect.fail(
              new Error(`[audio-native] cannot open music stream "${path}" (code ${rc})`),
            );
          }
          const duration = host.levels[path]?.duration ?? Infinity;
          loaded.push({
            path,
            soundId,
            voiceId: allocStreamVoiceId(),
            duration,
          });
        }
        return loaded;
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : Effect.sync(() => {
                for (const item of loaded) {
                  bindings.audioUnload(hostPtr, item.soundId);
                }
              }),
        ),
      ),
    ).then((items) => this.createMusicTrack(items));
  }

  private createMusicTrack(
    loaded: { path: string; soundId: number; voiceId: number; duration: number }[],
  ): MusicTrack {
    const { bindings, hostPtr, activeMusicStops } = this;
    const totalDuration = loaded.reduce((max, item) => Math.max(max, item.duration), 0) || Infinity;
    let started = false;
    let stopped = false;
    let paused = false;
    let pausedPos = 0;
    let lastVolumes = loaded.map(() => 1);
    let lastLoop = false;
    let lastOnEnded: (() => void) | undefined;
    let endedTimer: ReturnType<typeof setTimeout> | undefined;

    const clearEndedTimer = () => {
      if (endedTimer !== undefined) {
        clearTimeout(endedTimer);
        endedTimer = undefined;
      }
    };

    const scheduleEndedTimer = (fromSeconds: number) => {
      clearEndedTimer();
      if (!lastLoop && lastOnEnded && Number.isFinite(totalDuration) && totalDuration > 0) {
        const onEnded = lastOnEnded;
        const remaining = Math.max(0, totalDuration - fromSeconds);
        endedTimer = setTimeout(
          () => {
            endedTimer = undefined;
            if (!stopped && !paused) onEnded();
          },
          Math.ceil(remaining * 1000),
        );
      }
    };

    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      clearEndedTimer();
      activeMusicStops.delete(cleanup);
      for (const item of loaded) {
        bindings.audioStopVoice(hostPtr, item.voiceId, 0);
        bindings.audioUnload(hostPtr, item.soundId);
      }
    };
    activeMusicStops.add(cleanup);

    const startVoices = (fromSeconds: number, fadeIn: number) => {
      for (let i = 0; i < loaded.length; i++) {
        const item = loaded[i]!;
        const vol = clampVolume(lastVolumes[i] ?? 1);
        bindings.audioPlay(
          hostPtr,
          item.voiceId,
          item.soundId,
          DEFAULT_BUSES.music,
          vol,
          0,
          1,
          lastLoop,
          clampSeconds(fadeIn),
        );
        if (fromSeconds > 0) {
          bindings.audioSeekVoice(hostPtr, item.voiceId, clampSeconds(fromSeconds));
        }
      }
      scheduleEndedTimer(fromSeconds);
    };

    return {
      duration: totalDuration,
      get position() {
        if (paused) return pausedPos;
        const primary = loaded[0];
        if (!primary || !started || stopped) return 0;
        const pos = bindings.audioVoicePos(hostPtr, primary.voiceId);
        return Number.isFinite(pos) && pos >= 0 ? pos : 0;
      },
      start(options: MusicStart) {
        if (stopped) return;
        started = true;
        paused = false;
        lastLoop = options.loop;
        lastOnEnded = options.onEnded;
        lastVolumes = loaded.map((_, i) => options.volumes[i] ?? 1);
        startVoices(0, options.fadeIn);
      },
      setVolume(file, volume, seconds) {
        if (stopped) return;
        const item = loaded[file];
        if (!item) return;
        const v = clampVolume(volume);
        lastVolumes[file] = v;
        if (!paused) {
          bindings.audioSetVoice(hostPtr, item.voiceId, v, 0, 1, clampSeconds(seconds));
        }
      },
      stop(fadeSeconds) {
        if (stopped) return;
        stopped = true;
        clearEndedTimer();
        activeMusicStops.delete(cleanup);
        const fade = clampSeconds(fadeSeconds);
        for (const item of loaded) {
          bindings.audioStopVoice(hostPtr, item.voiceId, fade);
          bindings.audioUnload(hostPtr, item.soundId);
        }
      },
      pause() {
        if (stopped || !started || paused) return;
        const primary = loaded[0];
        pausedPos = primary ? Math.max(0, bindings.audioVoicePos(hostPtr, primary.voiceId)) : 0;
        paused = true;
        clearEndedTimer();
        for (const item of loaded) {
          bindings.audioStopVoice(hostPtr, item.voiceId, 0);
        }
      },
      resume() {
        if (stopped || !started || !paused) return;
        paused = false;
        startVoices(pausedPos, 0);
      },
      seek(seconds) {
        if (stopped) return;
        const target = clampSeconds(seconds);
        if (paused) {
          pausedPos = target;
          return;
        }
        for (const item of loaded) {
          bindings.audioSeekVoice(hostPtr, item.voiceId, target);
        }
        if (started) {
          scheduleEndedTimer(target);
        }
      },
    };
  }

  setBusGain(bus: BusId, gain: number, seconds: number): void {
    this.bindings.audioSetBusGain(this.hostPtr, bus, clampBusGain(gain), clampSeconds(seconds));
  }

  setBusEffects(_bus: BusId, _effects: readonly BusEffect[], _seconds: number): void {
    // DSP bus effects are unsupported in ABI v1 (declared honestly via supports()).
  }

  setTimelineSuspended(suspended: boolean): void {
    this.bindings.audioSetSuspended(this.hostPtr, suspended);
  }
}
