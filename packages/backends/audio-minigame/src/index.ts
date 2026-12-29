import { PreparationFailure, Assets, type AssetsApi } from "@takten/assets";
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
  | "prepareAsset"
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

type VoiceOutput = Pick<AudioDevice, "startVoice" | "setVoice" | "stopVoice">;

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

    const openOutput = Effect.fnUntraced(function* (context: PlatformAudioContext | undefined) {
      const scope = yield* Scope.fork(backendScope);
      if (!context) {
        const voices = yield* makeStreamVoices(
          assets,
          host,
          streams,
          maxStreams - MUSIC_STREAMS,
        ).pipe(Scope.provide(scope));
        return { scope, voices, context, effects: undefined };
      }
      const effects = yield* Effects.make({
        name: "audio-minigame",
        context,
        busGains: streams.buses,
        host: {
          ...host,
          voiceEnded(voice) {
            if (scope.state._tag !== "Closed") host.voiceEnded(voice);
          },
        },
        assets,
        loadBytes: (path) =>
          platform.prepareAsset
            ? platform.prepareAsset(path).pipe(Effect.andThen(() => platform.fetchBytes(path)))
            : platform.fetchBytes(path),
        now: platform.clock.now,
        maxDecodedBytes,
        maxConcurrentDecodes,
      }).pipe(Scope.provide(scope));
      return { scope, voices: effects, context, effects };
    });
    let output = yield* openOutput(platform.getAudioContext());
    yield* Effect.addFinalizer(() => {
      const current = output.context;
      return current ? Effect.promise(() => suspend(current)) : Effect.void;
    });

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

    let timelineSuspended = false;
    const hostSuspended = () => lifecycle.hidden || audioInterruption.interrupted;
    const isSuspended = () => timelineSuspended || hostSuspended();
    const switchOutput = Effect.fnUntraced(function* (context: PlatformAudioContext | undefined) {
      if (context && output.effects) {
        output.effects.replaceContext(context);
        output.context = context;
      } else {
        // Only a change of output type replaces the asset loader. Music stays in the backend scope.
        yield* Scope.close(output.scope, Exit.void);
        output = yield* openOutput(context);
      }
      host.outputChanged?.();
    });
    const resume = async (context: PlatformAudioContext) => {
      try {
        await context.resume();
      } catch (error) {
        logStateError(error);
        return false;
      }
      if (context !== output.context || context.state !== "running") return false;
      if (!isSuspended()) return true;
      // A cancelled audition or interruption may have suspended the device before resume finished.
      await suspend(context);
      return false;
    };
    const sync = (): void | Promise<boolean> => {
      const suspended = isSuspended();
      if (!suspended) {
        const current = platform.getAudioContext();
        if (current !== output.context) runFork(switchOutput(current));
      }
      streams.setSuspended(suspended);
      const { context } = output;
      if (!context) return;
      if (!suspended) return resume(context);
      output.effects?.suspendPreparation();
      void suspend(context);
    };

    yield* listenScoped(lifecycle.onHide, sync);
    yield* listenScoped(lifecycle.onShow, sync);
    yield* listenScoped(audioInterruption.onBegin, sync);
    yield* listenScoped(audioInterruption.onEnd, sync);
    // Some clients only let a context run after a touch.
    yield* listenScoped(platform.input.onEvent, (event) => {
      const { context } = output;
      if (event.type !== "pointerdown" || !context || isSuspended()) return;
      if (context.state !== "running") void resume(context);
    });
    sync();

    let opening: Stream | undefined;
    let leaving: Stream | undefined;
    return {
      get hostSuspended() {
        return hostSuspended();
      },
      get outputReady() {
        return !isSuspended() && (!output.context || output.context.state === "running");
      },
      get output() {
        const { effects } = output;
        return effects
          ? ({
              path: "mini-context",
              pan: effects.panMethod,
              rate: true,
              recovery: "seek",
            } as const)
          : ({ path: "mini-stream", pan: "gain-only", rate: false, recovery: "seek" } as const);
      },
      get maxVoices() {
        return output.effects ? Infinity : maxStreams - MUSIC_STREAMS;
      },
      prepareSounds: (handles) =>
        output.effects?.prepareSounds(handles, "mini-context", () => !isSuspended()) ??
        Effect.fail(
          new PreparationFailure({
            subject: "mini-stream",
            reason: "capability",
            detail: "Streaming output cannot certify decoded residency",
          }),
        ),
      startVoice: (voice, start) => output.voices.startVoice(voice, start),
      setVoice: (voice, params, seconds) => output.voices.setVoice(voice, params, seconds),
      stopVoice: (voice, fade) => output.voices.stopVoice(voice, fade),
      // About what a host takes to start a file that is ready; `delay` is not kept.
      musicLookahead: 0.05,
      supports: (feature) =>
        feature !== "musicEffects" &&
        feature !== "musicLayers" &&
        !!output.effects?.supports(feature),
      setBusGain(bus, gain, seconds) {
        output.effects?.setBusGain(bus, gain, seconds);
        streams.setBusGain(bus, gain, seconds);
      },
      setBusEffects: (bus, effects, seconds) =>
        output.effects?.setBusEffects(bus, effects, seconds),
      setTimelineSuspended(suspended) {
        timelineSuspended = suspended;
        return sync();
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

function suspend(context: PlatformAudioContext): Promise<void> {
  return context.suspend().catch(logStateError);
}

function logStateError(error: unknown): void {
  log.error("the audio context could not change state", { error });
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
        for (const stream of playing.values()) stream.close();
        for (const stream of fading) stream.close();
        playing.clear();
        fading.clear();
        loader.release();
      }),
    );
    return {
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
          level: start.loop ? host.levels[start.path] : undefined,
          loopPosition:
            start.loop && host.loopPosition
              ? (duration) => host.loopPosition?.(voice, duration) ?? start.from
              : undefined,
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
        if (stream.isOpen) fading.add(stream);
      },
    };
  });
