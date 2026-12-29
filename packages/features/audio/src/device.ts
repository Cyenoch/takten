import type { Preparation } from "@takten/assets";
import type { AudioFeature, BusEffect } from "./busEffects";
import type { BusId } from "./buses";

declare const VOICE_ID: unique symbol;

/** One playing sound. Never reused within an App. */
export type VoiceId = number & { readonly [VOICE_ID]: true };

/** What was measured about a sound file. */
export interface SoundLevel {
  /** Linear gain that makes it as loud as the others. */
  readonly gain: number;
  /** Seconds of the sound itself. */
  readonly duration: number;
  /** Seconds of silence that the encoder put in front of it. Some hosts remove it; their buffer is not longer than `duration`. */
  readonly delay: number;
}

/** By path. */
export type SoundLevels = Readonly<Record<string, SoundLevel>>;

export interface SoundTrim {
  readonly start: number;
  readonly duration: number;
}

/** Encoder padding in seconds, only when the host kept it in the file. */
export function soundTrim(level: SoundLevel | undefined, seconds: number): SoundTrim | undefined {
  if (!level || !Number.isFinite(seconds) || seconds <= level.duration + 0.001) return;
  const { duration, delay } = level;
  return { start: Math.min(delay, seconds - duration), duration };
}

export interface VoiceAcoustics {
  readonly lowpassHz?: number;
  readonly highpassHz?: number;
  /** Wet gain, 0 to 1. */
  readonly reverbSend?: number;
  /** Opt into binaural panning using listener-space metres (-Z ahead). */
  readonly relative?: Readonly<import("@takten/math").Vec3>;
}

export interface VoiceParams extends VoiceAcoustics {
  /** Linear gain. */
  readonly volume: number;
  /** Playback rate; 2 is one octave up. */
  readonly pitch: number;
  /** -1 left .. 1 right */
  readonly pan: number;
}

export interface VoiceStart extends VoiceParams {
  /** Seconds until onset on devices with voiceDelay. */
  readonly delay?: number;
  /** Asset handle of kind "sound". */
  readonly sound: number;
  readonly path: string;
  readonly bus: BusId;
  readonly loop: boolean;
  /** Seconds into the file to start at. */
  readonly from: number;
  /** Seconds of the file to play; undefined is up to its end. Not used with `loop`. */
  readonly duration: number | undefined;
}

export interface MusicStart {
  /** Seconds from now; counts like `position`. A device may ignore it if its `musicLookahead` is short. */
  readonly delay: number;
  /** Linear gain of each file given to `openMusic`. */
  readonly volumes: readonly number[];
  /** Seconds; 0 starts at full volume, so the first beat keeps its attack. */
  readonly fadeIn: number;
  readonly loop: boolean;
  /** Seconds into the file. Playback starts at 0, so anything before `loopStart` is an intro played once. */
  readonly loopStart: number;
  /** Seconds into the file; undefined is the end of the file. */
  readonly loopEnd: number | undefined;
  /** The track reached its end by itself (never called for a looping or stopped track). */
  onEnded(): void;
}

/** Music that is ready to start. Holds its memory or stream until `stop`. */
export interface MusicTrack {
  /** Seconds; Infinity if the host does not tell. */
  readonly duration: number;
  /** Seconds into the file that is heard now; 0 before the start. Goes back when it loops. */
  readonly position: number;
  start(options: MusicStart): void;
  /** Moves the volume of one of the files. */
  setVolume(file: number, volume: number, seconds: number): void;
  /** Fades out, beginning `delay` seconds from now, and releases the track. Also releases one that was never started. */
  stop(fadeSeconds: number, delay: number): void;
  /** Pauses playback in place during timeline pause/scrubbing without releasing the track. */
  pause?(): void;
  /** Resumes a timeline-paused track. */
  resume?(): void;
  /** Seeks into the track in seconds (used when resuming from a scrubbed timeline position). */
  seek?(seconds: number): void;
}

export interface AudioOutput {
  readonly path: "web" | "mini-context" | "mini-stream" | "native" | "silent";
  readonly pan: "stereo" | "split" | "gain-only" | "native" | "trace";
  readonly rate: boolean;
  readonly recovery: "seek" | "restart" | "trace";
}

export interface AudioDeviceHost {
  /** After releasing the old voice output, request fresh starts for surviving loops on the new one. */
  outputChanged?(): void;
  /** Re-read the current logical offset when a decoded or replaced buffer becomes available. */
  loopPosition?(voice: VoiceId, playableSeconds: number): number | undefined;
  /** The bus each bus feeds, by id; always a lower one. The master, bus 0, has itself. */
  readonly busParents: readonly BusId[];
  /** For cutting off what encoders added; the mixer applies the gains. */
  readonly levels: SoundLevels;
  /**
   * The device must call this once for every voice that ends without `stopVoice`: finished, failed to load, or
   * dropped because the output is locked or suspended. May be called from inside `startVoice`.
   */
  voiceEnded(voice: VoiceId): void;
}

/**
 * What a backend implements. Buses, spatial math and event handling are shared and live in the mixer.
 * A device also registers the loader for assets of kind "sound" and releases it in `dispose`.
 */
export interface SoundProof {
  readonly kind: "sound";
  readonly handle: number;
  readonly revision: string;
  readonly output: Exclude<AudioOutput["path"], "silent">;
  readonly outputGeneration: number;
}
export interface AudioDevice {
  prepareSounds?(handles: readonly number[]): Preparation<readonly SoundProof[]>;
  readonly output: AudioOutput;
  /** Whether a one-shot can start now, including any gesture required by the host. */
  readonly outputReady?: boolean;
  /** Host visibility or audio interruption can pause playback while App frames continue. */
  readonly hostSuspended?: boolean;
  /** Applies output-specific limits before tracking the logical playback rate. */
  readonly clampRate?: (rate: number) => number;
  /** How many voices the output can play, where that may be less than the plugin's `maxVoices`. */
  readonly maxVoices?: number;
  /**
   * Seconds before a beat at which the next section of the music is handed over. Long enough to outlast a slow frame if
   * `MusicStart.delay` is kept exactly, otherwise about as long as the host takes to start a file.
   */
  readonly musicLookahead: number;
  supports(feature: AudioFeature): boolean;
  startVoice(voice: VoiceId, start: VoiceStart): void;
  /** Moves a playing voice to new parameters over `seconds`. */
  setVoice(voice: VoiceId, params: VoiceParams, seconds: number): void;
  stopVoice(voice: VoiceId, fadeSeconds: number): void;
  /**
   * Music is separate from voices because its files are long: a platform with little memory must stream them
   * (WeChat and Douyin: InnerAudioContext), never decode them to PCM. Opened by path, not as an asset, because assets
   * stay loaded. Several files are layers that play in step; only a device with `musicLayers` gets more than one.
   * Rejects with the path when one cannot be opened.
   * Only the track of the latest call is ever started; an older call that is still open may resolve to a dead track.
   */
  openMusic(paths: readonly string[]): Promise<MusicTrack>;
  /** Moves a bus to a linear gain over `seconds`; 0 is as fast as it goes without a click. Every bus starts at 1. */
  setBusGain(bus: BusId, gain: number, seconds: number): void;
  /**
   * Replaces the effects of a bus, all of them supported. The same kinds in the same order only move to their new values
   * over `seconds`.
   */
  setBusEffects(bus: BusId, effects: readonly BusEffect[], seconds: number): void;
  /** Async devices resolve resume with output availability. Only a paused audition waits for it. */
  setTimelineSuspended?(suspended: boolean): void | Promise<boolean>;
}
