import { Assets } from "@takten/assets";
import type {
  AudioBackend,
  AudioFeature,
  BusEffect,
  BusId,
  MusicStart,
  VoiceId,
  VoiceParams,
  VoiceStart,
} from "@takten/audio";
import { Effect } from "effect";

export type SilentAudioCall =
  | ({ readonly type: "start"; readonly voice: VoiceId } & VoiceStart)
  | ({ readonly type: "set"; readonly voice: VoiceId; readonly seconds: number } & VoiceParams)
  | { readonly type: "stop"; readonly voice: VoiceId; readonly fade: number }
  | ({ readonly type: "musicStart"; readonly paths: readonly string[] } & Omit<
      MusicStart,
      "onEnded"
    >)
  | {
      readonly type: "musicVolume";
      readonly path: string | undefined;
      readonly volume: number;
      readonly seconds: number;
    }
  | {
      readonly type: "musicStop";
      readonly paths: readonly string[];
      readonly fade: number;
      readonly delay: number;
    }
  | { readonly type: "musicPause"; readonly paths: readonly string[] }
  | { readonly type: "musicResume"; readonly paths: readonly string[] }
  | { readonly type: "musicSeek"; readonly paths: readonly string[]; readonly seconds: number }
  | { readonly type: "suspend"; readonly suspended: boolean }
  | { readonly type: "bus"; readonly bus: BusId; readonly gain: number; readonly seconds: number }
  | {
      readonly type: "effects";
      readonly bus: BusId;
      readonly effects: readonly BusEffect[];
      readonly seconds: number;
    };

export interface SilentAudio extends AudioBackend<never, Assets> {
  /** What the device was asked to do, oldest first. Keeps the last `maxCalls`. */
  readonly calls: readonly SilentAudioCall[];
  /** Paths of the sound effects started, oldest first. */
  played(): string[];
  clear(): void;
  /** Seconds into the playing music. Stands still unless it is set, so sections only change when a test moves it. */
  musicPosition: number;
}

export interface SilentAudioOptions {
  readonly maxCalls?: number;
  /** What `supports` denies, to test how a game does on such a host. */
  readonly unsupported?: readonly AudioFeature[];
}

/**
 * No output. Nothing needs loading, and sounds have no length: a voice that does not loop ends as soon as it starts;
 * loops and music play until stopped.
 */
export function silentAudio(options: SilentAudioOptions = {}): SilentAudio {
  const { maxCalls = 1000, unsupported = [] } = options;
  const calls: SilentAudioCall[] = [];
  const record = (call: SilentAudioCall) => {
    calls.push(call);
    if (calls.length > maxCalls) calls.shift();
  };
  const audio: SilentAudio = {
    name: "silent",
    capabilities: { deterministic: true, rollback: true, presentationOnly: true },
    calls,
    played: () => calls.flatMap((c) => (c.type === "start" ? [c.path] : [])),
    clear() {
      calls.length = 0;
    },
    musicPosition: 0,
    create: (host) =>
      Effect.gen(function* () {
        const assets = yield* Assets;
        const loader = assets.setLoader("sound", {
          load: () => Effect.succeed(null),
          unload() {},
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => loader.release()));
        return {
          output: {
            path: "silent",
            pan: unsupported.includes("pan") ? "gain-only" : "trace",
            rate: !unsupported.includes("pitch"),
            recovery: "trace",
          },
          startVoice(voice, start) {
            record({ type: "start", voice, ...start });
            if (!start.loop) host.voiceEnded(voice);
          },
          setVoice: (voice, params, seconds) => record({ type: "set", voice, seconds, ...params }),
          stopVoice: (voice, fade) => record({ type: "stop", voice, fade }),
          musicLookahead: 0.1,
          supports: (feature) => feature !== "voiceDelay" && !unsupported.includes(feature),
          openMusic: async (paths) => ({
            duration: Infinity,
            get position() {
              return audio.musicPosition;
            },
            start({ delay, volumes, fadeIn, loop, loopStart, loopEnd }) {
              const timing = { delay, fadeIn, loop, loopStart, loopEnd };
              record({ type: "musicStart", paths, volumes, ...timing });
            },
            setVolume: (file, volume, seconds) =>
              record({ type: "musicVolume", path: paths[file], volume, seconds }),
            stop: (fade, delay) => record({ type: "musicStop", paths, fade, delay }),
            pause: () => record({ type: "musicPause", paths }),
            resume: () => record({ type: "musicResume", paths }),
            seek(seconds) {
              audio.musicPosition = seconds;
              record({ type: "musicSeek", paths, seconds });
            },
          }),
          setBusGain: (bus, gain, seconds) => record({ type: "bus", bus, gain, seconds }),
          setBusEffects: (bus, effects, seconds) =>
            record({ type: "effects", bus, effects, seconds }),
          setTimelineSuspended: (suspended) => record({ type: "suspend", suspended }),
        };
      }),
  };
  return audio;
}
