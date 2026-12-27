import {
  Assets,
  prepared,
  type AssetsApi,
  type LoaderBinding,
  type Preparation,
} from "@takten/assets";
import {
  DEFAULT_BUSES,
  soundTrim,
  type AudioBackend,
  type AudioDevice,
  type AudioDeviceHost,
  type AudioFeature,
  type BusEffect,
  type BusId,
  type MusicStart,
  type MusicTrack,
  type SoundProof,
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
  | "audioSoundDuration"
  | "audioDrainFinishedVoices"
  | "audioSetBusParent"
  | "audioPlay"
  | "audioSetVoice"
  | "audioStopVoice"
  | "audioSeekVoice"
  | "audioVoicePos"
  | "audioSetBusGain"
  | "audioSetBusEffects"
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

        // Propagate bus parent hierarchy to the Rust mixer so nested bus gain/mute cascades accurately.
        for (let busId = 1; busId < host.busParents.length; busId++) {
          const parentId = host.busParents[busId];
          if (parentId !== undefined && parentId < busId) {
            resolvedBindings.audioSetBusParent?.(resolvedHostPtr, busId, parentId);
          }
        }

        const fibers = yield* FiberSet.make();
        const runMusic = yield* FiberSet.runtimePromise(fibers)<never>();
        const runLoad = yield* FiberSet.runtime(fibers)<never>();
        let nextSoundId = 1;
        let nextStreamSoundId = STREAM_SOUND_ID_BASE;
        let nextStreamVoiceId = STREAM_VOICE_ID_BASE;

        const loader = assets.setLoader<DecodedSound>("sound", {
          load: (path) =>
            Effect.gen(function* () {
              const bytes = yield* loadBytes(path);
              const id = nextSoundId++;
              const rc = resolvedBindings.audioLoadBytes(resolvedHostPtr, id, bytes);
              if (rc < 0) {
                const detail = readHostError(resolvedBindings, resolvedHostPtr);
                return yield* new PlatformError({
                  detail: `[audio-native] failed to decode sound "${path}" (code ${rc})${detail ? `: ${detail}` : ""}`,
                });
              }
              return {
                id,
                duration: resolvedBindings.audioSoundDuration?.(resolvedHostPtr, id) ?? Infinity,
              };
            }),
          unload: ({ id }) => resolvedBindings.audioUnload(resolvedHostPtr, id),
        });

        const device = new NativeAudioDevice(
          resolvedBindings,
          resolvedHostPtr,
          host,
          loadBytes,
          runMusic,
          () => nextStreamSoundId++,
          () => nextStreamVoiceId++,
          assets,
          loader,
          runLoad,
        );

        yield* Effect.addFinalizer(() => Effect.sync(() => device.dispose()));

        return device;
      }),
  };
}

interface DecodedSound {
  readonly id: number;
  readonly duration: number;
}

const FINISHED_POLL_INTERVAL_MS = 16;

class NativeAudioDevice implements AudioDevice {
  readonly clampRate = clampPitch;
  readonly output = { path: "native", pan: "native", rate: true, recovery: "seek" } as const;
  readonly musicLookahead = 0.05;
  private readonly finishedBuf = new Uint32Array(64);
  private readonly loops = new Set<VoiceId>();
  private readonly oneShots = new Set<VoiceId>();
  private readonly activeMusicStops = new Set<() => void>();
  private readonly musicEndCallbacks = new Map<number, () => void>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;
  private readonly pending = new Map<VoiceId, VoiceStart>();

  constructor(
    private readonly bindings: AudioAbiBindings,
    private readonly hostPtr: NativeHostPtr,
    private readonly host: AudioDeviceHost,
    private readonly loadBytes: NativeLoadBytes,
    private readonly runMusic: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
    private readonly allocStreamSoundId: () => number,
    private readonly allocStreamVoiceId: () => number,
    private readonly assets: AssetsApi,
    private readonly loader: LoaderBinding<DecodedSound>,
    private readonly runLoad: (task: Effect.Effect<void>) => void,
  ) {}

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    this.musicEndCallbacks.clear();
    this.updatePolling();
    for (const stopMusic of this.activeMusicStops) stopMusic();
    for (const voices of [this.loops, this.oneShots]) {
      for (const voice of voices) this.bindings.audioStopVoice(this.hostPtr, voice, 0, 0);
      voices.clear();
    }
    this.loader.release();
  }

  private updatePolling(): void {
    const pendingEnd = this.oneShots.size > 0 || this.musicEndCallbacks.size > 0;
    if (pendingEnd && !this.disposed && this.bindings.audioDrainFinishedVoices) {
      this.pollTimer ??= setInterval(() => this.drainFinishedVoices(), FINISHED_POLL_INTERVAL_MS);
    } else if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  /** Drains sample-accurate naturally finished voice IDs from the Rust mixer. */
  private drainFinishedVoices(): void {
    if (this.pollTimer === undefined || !this.bindings.audioDrainFinishedVoices) return;
    while (true) {
      const count = this.bindings.audioDrainFinishedVoices(this.hostPtr, this.finishedBuf);
      if (count <= 0) break;
      const n = Math.min(count, this.finishedBuf.length);
      for (let i = 0; i < n; i++) {
        const id = this.finishedBuf[i]!;
        if (this.oneShots.delete(id as VoiceId) || this.loops.delete(id as VoiceId)) {
          this.host.voiceEnded(id as VoiceId);
        } else {
          const onEnded = this.musicEndCallbacks.get(id);
          if (onEnded) {
            this.musicEndCallbacks.delete(id);
            onEnded();
          }
        }
      }
      if (count < this.finishedBuf.length) break;
    }
    this.updatePolling();
  }

  supports(feature: AudioFeature): boolean {
    return (
      feature === "pan" ||
      feature === "pitch" ||
      feature === "musicLayers" ||
      feature === "musicEffects" ||
      feature === "lowpass" ||
      feature === "highpass" ||
      feature === "compressor"
    );
  }

  prepareSounds(handles: readonly number[]): Preparation<readonly SoundProof[]> {
    // The loader publishes only after the host has decoded the clip. Prefetch holds those exact versions.
    return this.assets
      .prefetch({
        id: "native sounds",
        revision: "1",
        roots: handles.map((handle) => ({ asset: "sound", path: this.assets.nameOf(handle) })),
      })
      .pipe(
        Effect.map((lease) => {
          const proofs = handles.map((handle): SoundProof => ({
            kind: "sound",
            handle,
            output: "native",
            outputGeneration: 1,
            revision: String(this.loader.get(handle)!.id),
          }));
          return prepared(proofs, () => {
            if (this.disposed) return "audio device closed";
            const state = lease.inspect();
            return state.kind === "invalidated" ? state.reason : undefined;
          });
        }),
      );
  }

  startVoice(voice: VoiceId, start: VoiceStart): void {
    const sound = this.loader.get(start.sound);
    if (sound) return this.play(voice, start, sound);
    if (this.assets.declare("sound", start.path) !== start.sound) {
      this.host.voiceEnded(voice);
      return;
    }
    this.pending.set(voice, start);
    this.runLoad(
      this.assets.whenLoaded([start.sound]).pipe(
        Effect.match({
          onFailure: (error) => {
            if (!this.pending.delete(voice)) return;
            log.error("cannot play {path}", { path: start.path, error });
            this.host.voiceEnded(voice);
          },
          onSuccess: () => {
            const current = this.pending.get(voice);
            if (!current) return;
            this.pending.delete(voice);
            const ready = this.loader.get(current.sound);
            if (ready) this.play(voice, current, ready);
            else this.host.voiceEnded(voice);
          },
        }),
      ),
    );
  }

  private play(voice: VoiceId, start: VoiceStart, { id: soundId, duration }: DecodedSound): void {
    const trim = soundTrim(this.host.levels[start.path], duration);
    const playable = trim?.duration ?? duration;
    const offset = start.loop
      ? (this.host.loopPosition?.(voice, playable) ?? start.from)
      : start.from;
    const fromSec = clampSeconds(offset + (trim?.start ?? 0));
    let endSec = trim ? trim.start + trim.duration : -1;
    if (!start.loop && start.duration !== undefined && Number.isFinite(start.duration)) {
      endSec = fromSec + clampSeconds(start.duration);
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
      fromSec,
      trim?.start ?? 0,
      endSec,
    );
    if (rc < 0) {
      log.warn("tn_audio_play failed", { voice, soundId, path: start.path, code: rc });
      this.host.voiceEnded(voice);
      return;
    }
    if (start.loop) {
      this.loops.add(voice);
    } else {
      this.oneShots.add(voice);
      this.updatePolling();
    }
  }

  setVoice(voice: VoiceId, params: VoiceParams, seconds: number): void {
    const waiting = this.pending.get(voice);
    if (waiting) {
      this.pending.set(voice, { ...waiting, ...params });
      return;
    }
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
    if (this.pending.delete(voice)) return;
    if (this.oneShots.delete(voice)) this.updatePolling();
    else this.loops.delete(voice);
    this.bindings.audioStopVoice(this.hostPtr, voice, clampSeconds(fadeSeconds), 0);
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
          const rc = bindings.audioLoadBytes(hostPtr, soundId, bytes);
          if (rc < 0) {
            return yield* Effect.fail(
              new Error(`[audio-native] cannot open music stream "${path}" (code ${rc})`),
            );
          }
          const nativeDur = bindings.audioSoundDuration?.(hostPtr, soundId);
          const duration =
            nativeDur !== undefined && Number.isFinite(nativeDur) && nativeDur > 0
              ? nativeDur
              : (host.levels[path]?.duration ?? Infinity);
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
    const { bindings, hostPtr, activeMusicStops, musicEndCallbacks } = this;
    const totalDuration = loaded.reduce((max, item) => Math.max(max, item.duration), 0) || Infinity;
    const primary = loaded[0];
    let started = false;
    let stopped = false;
    let paused = false;
    let pausedPos = 0;
    let lastVolumes = loaded.map(() => 1);
    let lastLoop = false;
    let lastLoopStart = 0;
    let lastLoopEnd: number | undefined;
    let lastOnEnded: (() => void) | undefined;

    const clearMusicEndCallback = () => {
      if (primary && musicEndCallbacks.delete(primary.voiceId)) this.updatePolling();
    };

    const registerMusicEndCallback = () => {
      clearMusicEndCallback();
      if (!lastLoop && lastOnEnded && primary && !stopped && !paused) {
        const onEnded = lastOnEnded;
        musicEndCallbacks.set(primary.voiceId, () => {
          if (!stopped && !paused) onEnded();
        });
        this.updatePolling();
      }
    };

    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      clearMusicEndCallback();
      activeMusicStops.delete(cleanup);
      for (const item of loaded) {
        bindings.audioStopVoice(hostPtr, item.voiceId, 0, 0);
        bindings.audioUnload(hostPtr, item.soundId);
      }
    };
    activeMusicStops.add(cleanup);

    const startVoices = (fromSeconds: number, fadeIn: number) => {
      const endSec =
        lastLoopEnd !== undefined && Number.isFinite(lastLoopEnd) && lastLoopEnd > 0
          ? lastLoopEnd
          : -1;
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
          clampSeconds(fromSeconds),
          lastLoop ? lastLoopStart : 0,
          lastLoop ? endSec : -1,
        );
      }
      registerMusicEndCallback();
    };

    const drainFinished = () => this.drainFinishedVoices();
    return {
      duration: totalDuration,
      get position() {
        drainFinished();
        if (paused) return pausedPos;
        if (!primary || !started || stopped) return 0;
        const pos = bindings.audioVoicePos(hostPtr, primary.voiceId);
        return Number.isFinite(pos) && pos >= 0 ? pos : 0;
      },
      start(options: MusicStart) {
        if (stopped) return;
        drainFinished();
        started = true;
        paused = false;
        lastLoop = options.loop;
        lastLoopStart = clampSeconds(options.loopStart);
        lastLoopEnd =
          options.loopEnd !== undefined && Number.isFinite(options.loopEnd) && options.loopEnd > 0
            ? options.loopEnd
            : undefined;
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
      stop(fadeSeconds, delay) {
        if (stopped) return;
        stopped = true;
        clearMusicEndCallback();
        activeMusicStops.delete(cleanup);
        const fade = clampSeconds(fadeSeconds);
        const safeDelay = clampSeconds(delay);
        for (const item of loaded) {
          bindings.audioStopVoice(hostPtr, item.voiceId, fade, safeDelay);
          bindings.audioUnload(hostPtr, item.soundId);
        }
      },
      pause() {
        if (stopped || !started || paused) return;
        pausedPos = primary ? Math.max(0, bindings.audioVoicePos(hostPtr, primary.voiceId)) : 0;
        paused = true;
        clearMusicEndCallback();
        for (const item of loaded) {
          bindings.audioStopVoice(hostPtr, item.voiceId, 0, 0);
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
      },
    };
  }

  setBusGain(bus: BusId, gain: number, seconds: number): void {
    this.bindings.audioSetBusGain(this.hostPtr, bus, clampBusGain(gain), clampSeconds(seconds));
  }

  setBusEffects(bus: BusId, effects: readonly BusEffect[], seconds: number): void {
    const chain = new Float32Array(effects.length * 5);
    for (const [index, effect] of effects.entries()) {
      const offset = index * 5;
      switch (effect.type) {
        case "lowpass":
        case "highpass":
          chain[offset] = effect.type === "lowpass" ? 1 : 2;
          chain[offset + 1] = effect.frequency;
          chain[offset + 2] = effect.resonance ?? -3;
          break;
        case "compressor":
          chain[offset] = 3;
          chain[offset + 1] = effect.threshold ?? -24;
          chain[offset + 2] = effect.ratio ?? 4;
          chain[offset + 3] = effect.attack ?? 0.003;
          chain[offset + 4] = effect.release ?? 0.25;
          break;
        default:
          throw new Error(`[audio-native] unsupported bus effect: ${effect.type}`);
      }
    }
    const rc = this.bindings.audioSetBusEffects(this.hostPtr, bus, chain, clampSeconds(seconds));
    if (rc < 0) {
      const detail = readHostError(this.bindings, this.hostPtr);
      throw new Error(
        `[audio-native] failed to set effects on bus ${bus} (code ${rc})${detail ? `: ${detail}` : ""}`,
      );
    }
  }

  setTimelineSuspended(suspended: boolean): void {
    this.drainFinishedVoices();
    this.bindings.audioSetSuspended(this.hostPtr, suspended);
  }
}
