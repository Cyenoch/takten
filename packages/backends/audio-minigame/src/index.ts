import { Assets, type AssetsApi } from "@takten/assets";
import {
  DEFAULT_BUSES,
  type AudioBackend,
  type AudioDevice,
  type AudioDeviceHost,
  type VoiceId,
  type VoiceParams,
  type VoiceStart,
} from "@takten/audio";
import { Effects } from "@takten/audio-webaudio";
import { logger } from "@takten/log";
import {
  listenScoped,
  Platform,
  type PlatformApi,
  type PlatformAudioContext,
} from "@takten/platform";
import { Effect, Exit, FiberSet, Option, Scope } from "effect";

import { Streams, type Stream } from "./streams";

const log = logger("audio");

export type AudioPlatform = Pick<
  PlatformApi,
  | "audioInterruption"
  | "clock"
  | "createAudioStream"
  | "fetchBytes"
  | "getAudioContext"
  | "input"
  | "lifecycle"
>;

export interface MiniGameAudioOptions {
  readonly platform?: AudioPlatform;
  /**
   * Bytes of decoded effects to keep, default 16 MiB: about 95 seconds of mono sound at 44.1 kHz. Beyond it the ones
   * unused for longest are decoded again when played.
   */
  readonly maxDecodedBytes?: number;
  /**
   * Streams that are open at once, at least 4, default 8; WeChat's guide says that Android plays at most 10. Music takes up
   * to 3 (playing, fading out, loading). On hosts without a usable Web Audio context effects get the rest.
   */
  readonly maxStreams?: number;
  /** Maximum concurrent `decodeAudioData` calls on the host's WebAudio context, default 4. */
  readonly maxConcurrentDecodes?: number;
}

type VoiceOutput = Pick<
  AudioDevice,
  "maxVoices" | "startVoice" | "setVoice" | "stopVoice" | "setBusGain" | "setBusEffects"
>;

/** The playing track, the one that fades out and the one that loads. */
const MUSIC_STREAMS = 3;

/**
 * Sound for WeChat and Douyin mini games.
 *
 * - Music is streamed, so it never sits in memory as PCM. A track that loops as a whole uses the host's loop. Custom loop
 *   points are approximate: the jump happens on the first display frame on which the host reports a position past
 *   `loopEnd`, plus the time its seek takes, so expect tens of milliseconds of extra sound and a possible gap. For a
 *   tight loop, ship the intro and the loop as separate files. Sections change as approximately, only the first layer
 *   of a section plays, and bus effects do not reach music; `AudioMixer.supports` tells.
 * - Effects are decoded and played by the host's Web Audio context. If it has no usable one they are streamed too: later
 *   to start, always centered, at their normal pitch.
 * - Output pauses while the game is hidden or interrupted (a call, an alarm) and resumes when neither holds.
 */
export function miniGameAudio(
  options: MiniGameAudioOptions & { readonly platform: AudioPlatform },
): AudioBackend<never, Assets>;
export function miniGameAudio(
  options?: MiniGameAudioOptions,
): AudioBackend<never, Assets | Platform>;
export function miniGameAudio(
  options: MiniGameAudioOptions = {},
): AudioBackend<never, Assets | Platform> {
  return {
    name: "minigame",
    capabilities: { deterministic: false, rollback: false, presentationOnly: true },
    create: (host) =>
      Effect.gen(function* () {
        const assets = yield* Assets;
        const maybePlatform = yield* Effect.serviceOption(Platform);
        const platform = options.platform ?? Option.getOrUndefined(maybePlatform);
        if (!platform) {
          return yield* Effect.die(
            new Error("[audio-minigame] needs Platform in Context or options.platform"),
          );
        }
        return yield* createDevice(assets, platform, host, options);
      }),
  };
}

const createDevice = (
  assets: AssetsApi,
  platform: AudioPlatform,
  host: AudioDeviceHost,
  options: MiniGameAudioOptions,
): Effect.Effect<AudioDevice, never, Scope.Scope> =>
  Effect.gen(function* () {
    const {
      maxDecodedBytes = 16 * 1024 * 1024,
      maxStreams = 8,
      maxConcurrentDecodes = 4,
    } = options;
    if (!(maxStreams > MUSIC_STREAMS)) {
      return yield* Effect.die(
        new Error(`[audio-minigame] maxStreams must be at least 4, got ${maxStreams}`),
      );
    }
    const backendScope = yield* Effect.scope;
    const fibers = yield* FiberSet.make();
    const runFork = yield* FiberSet.runtime(fibers)<never>();
    const runPromise = yield* FiberSet.runtimePromise(fibers)<never>();

    const { lifecycle, audioInterruption } = platform;
    const streams = new Streams(platform, host.busParents);
    yield* Effect.addFinalizer(() => Effect.sync(() => streams.dispose()));

    let context = platform.getAudioContext();
    yield* Effect.addFinalizer(() => {
      const current = context;
      return current ? Effect.promise(() => setRunning(current, false)) : Effect.void;
    });
    const effects = context
      ? yield* Effects.make({
          name: "audio-minigame",
          context,
          host,
          assets,
          loadBytes: platform.fetchBytes,
          now: platform.clock.now,
          maxDecodedBytes,
          maxConcurrentDecodes,
        })
      : undefined;

    /** Opens a music stream inside a child `Scope` via `acquireRelease`, closing that scope when the stream closes. */
    const openMusicStream = (path: string): Effect.Effect<Stream> =>
      Effect.gen(function* () {
        let childScope: Scope.Closeable | undefined;
        childScope = yield* Scope.fork(backendScope);
        return yield* Scope.provide(childScope)(
          streams.acquire(path, () => {
            if (childScope) {
              const toClose = childScope;
              childScope = undefined;
              runFork(Scope.close(toClose, Exit.void));
            }
          }),
        );
      });

    const voices: VoiceOutput =
      effects ?? (yield* makeStreamVoices(assets, host, streams, maxStreams - MUSIC_STREAMS));

    let timelineSuspended = false;
    const isSuspended = () =>
      timelineSuspended || lifecycle.hidden || audioInterruption.interrupted;
    const sync = () => {
      const suspended = isSuspended();
      if (!suspended) {
        const current = platform.getAudioContext();
        if (effects && current && current !== context) {
          context = current;
          effects.replaceContext(current);
        }
      }
      streams.setSuspended(suspended);
      if (context) setRunning(context, !suspended);
    };

    yield* listenScoped(lifecycle.onHide, sync);
    yield* listenScoped(lifecycle.onShow, sync);
    yield* listenScoped(audioInterruption.onBegin, sync);
    yield* listenScoped(audioInterruption.onEnd, sync);
    // Some clients only let a context run after a touch.
    yield* listenScoped(platform.input.onEvent, (event) => {
      if (event.type !== "pointerdown" || !context || isSuspended()) return;
      if (context.state !== "running") setRunning(context, true);
    });
    sync();

    let opening: Stream | undefined;
    let leaving: Stream | undefined;
    return {
      ...(voices.maxVoices !== undefined && { maxVoices: voices.maxVoices }),
      startVoice: (voice, start) => voices.startVoice(voice, start),
      setVoice: (voice, params, seconds) => voices.setVoice(voice, params, seconds),
      stopVoice: (voice, fade) => voices.stopVoice(voice, fade),
      // About what a host takes to start a file that is ready; `delay` is not kept.
      musicLookahead: 0.05,
      supports: (feature) =>
        feature !== "musicEffects" && feature !== "musicLayers" && !!effects?.supports(feature),
      setBusGain(bus, gain, seconds) {
        voices.setBusGain(bus, gain, seconds);
        streams.setBusGain(bus, gain, seconds);
      },
      setBusEffects: (bus, effects, seconds) => voices.setBusEffects(bus, effects, seconds),
      setTimelineSuspended(suspended) {
        timelineSuspended = suspended;
        sync();
      },
      openMusic: ([path = ""]) =>
        runPromise(
          Effect.gen(function* () {
            // Hosts limit how many streams exist, and only the latest track will start.
            opening?.close();
            const stream = yield* openMusicStream(path);
            opening = stream;
            yield* Effect.tryPromise({
              try: () => stream.ready,
              catch: (cause) =>
                new Error(`[audio-minigame] cannot load music "${path}": ${String(cause)}`, {
                  cause,
                }),
            }).pipe(
              Effect.onInterrupt(() => Effect.sync(() => stream.close())),
              Effect.ensuring(
                Effect.sync(() => {
                  if (opening === stream) opening = undefined;
                }),
              ),
            );
            let started = false;
            return {
              get duration() {
                return stream.duration;
              },
              get position() {
                return started ? stream.position : 0;
              },
              start({ volumes: [volume = 1], fadeIn, loop, loopStart, loopEnd, onEnded }) {
                started = true;
                const bus = DEFAULT_BUSES.music;
                stream.start({ bus, volume, fadeIn, loop, loopStart, loopEnd, onEnded });
              },
              setVolume: (_file, volume, seconds) => stream.moveTo(volume, seconds),
              pause: () => stream.pauseTrack(),
              resume: () => stream.resumeTrack(),
              seek: (seconds) => stream.seek(seconds),
              stop(fade) {
                // One track fades out at a time, so quick changes never hold more than `MUSIC_STREAMS`.
                if (started && leaving !== stream) {
                  leaving?.close();
                  leaving = stream;
                }
                stream.stop(fade);
              },
            };
          }),
        ),
    };
  });

function setRunning(context: PlatformAudioContext, running: boolean): Promise<void> {
  // Not skipped by `state`: a resume that is still under way would win over a later hide.
  return (running ? context.resume() : context.suspend()).catch((error: unknown) => {
    log.error("the audio context could not change state", { error });
  });
}

/** Effects for hosts without Web Audio. The bus gains are already part of `streams`. */
const makeStreamVoices = (
  assets: AssetsApi,
  host: AudioDeviceHost,
  streams: Streams,
  maxVoices: number,
): Effect.Effect<VoiceOutput, never, Scope.Scope> =>
  Effect.gen(function* () {
    const playing = new Map<VoiceId, Stream>();
    /** Oldest first. The mixer does not count them, but the host does. */
    const fading = new Set<Stream>();
    const makeRoom = () => {
      for (const stream of fading) {
        if (!stream.isOpen) fading.delete(stream);
      }
      for (const stream of fading) {
        if (playing.size + fading.size < maxVoices) return;
        stream.close();
        fading.delete(stream);
      }
    };
    // Nothing to load ahead: each voice opens the file itself.
    const loader = assets.setLoader("sound", {
      load: () => Effect.succeed(null),
      unload() {},
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        playing.clear();
        fading.clear();
        loader.release();
      }),
    );
    return {
      maxVoices,
      startVoice(voice: VoiceId, start: VoiceStart) {
        if (!start.loop && streams.suspended) {
          host.voiceEnded(voice);
          return;
        }
        makeRoom();
        const stream = streams.create(start.path);
        playing.set(voice, stream);
        const end = () => {
          if (playing.delete(voice)) host.voiceEnded(voice);
        };
        stream.ready.catch((error: unknown) => {
          log.error("cannot play {path}", { path: start.path, error });
          end();
        });
        stream.start({
          bus: start.bus,
          volume: start.volume,
          fadeIn: 0,
          loop: start.loop,
          loopStart: 0,
          loopEnd: undefined,
          from: start.from,
          end: start.duration === undefined ? undefined : start.from + start.duration,
          onEnded: end,
        });
      },
      setVoice: (voice: VoiceId, params: VoiceParams, seconds) =>
        playing.get(voice)?.moveTo(params.volume, seconds),
      stopVoice(voice, fade) {
        const stream = playing.get(voice);
        if (!stream) return;
        playing.delete(voice);
        stream.stop(fade);
        fading.add(stream);
      },
      setBusGain() {},
      setBusEffects() {},
    };
  });
