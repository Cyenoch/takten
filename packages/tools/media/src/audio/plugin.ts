import { AssetsServiceKey, BuildServiceKey, scanAssets } from "@takten/build";
import {
  configFile,
  definePlugin,
  matchesAny,
  platformOf,
  type Project,
  type Target,
} from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";

import { cached } from "../cache";
import { loopProblems } from "./loop";
import {
  decode,
  DECODED_TYPES,
  extensionOf,
  integratedLoudness,
  MP3_DELAY,
  peakLoudness,
  peakOf,
  samplesOf,
  secondsOf,
  toMono,
  toMp3,
  type Signal,
} from "./signal";

const globs = Schema.Array(Schema.String.check(Schema.isMinLength(1)));
const seconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
/** LUFS. */
const loudness = Schema.Finite.check(Schema.isBetween({ minimum: -60, maximum: 0 }));
/** Variable bit rate, 0 is the best. Worse than 6 the encoder lowers the sample rate. */
const quality = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }));

const targetAudioOverride = Schema.Struct({
  quality: Schema.optionalKey(
    Schema.Struct({
      music: Schema.optionalKey(quality),
      effects: Schema.optionalKey(quality),
    }),
  ),
  reencodeMp3: Schema.optionalKey(Schema.Boolean),
});

export type TargetAudioOverride = Schema.Schema.Type<typeof targetAudioOverride>;

export const name = "audio";

/** Patterns are relative to the assets folder. */
export const Config = Schema.Struct({
  /** Stays in stereo, and its loudness is that of the whole piece. Every other sound is an effect. */
  music: globs.pipe(Schema.withDecodingDefaultKey(Effect.succeed(["music/**", "bgm/**"]))),
  /** What has to repeat without a gap or click, from `start` to `end` in seconds, by default as a whole. */
  loops: Schema.Array(
    Schema.Struct({
      include: globs.check(Schema.isMinLength(1)),
      start: seconds.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
      end: Schema.optionalKey(seconds),
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Effects that stay in stereo, which takes twice the memory. */
  stereo: globs.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Files that are shipped as they are and have no entry in `@project/sounds`. */
  keep: globs.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  loudness: Schema.Struct({
    music: loudness.pipe(Schema.withDecodingDefaultKey(Effect.succeed(-16))),
    effects: loudness.pipe(Schema.withDecodingDefaultKey(Effect.succeed(-16))),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  quality: Schema.Struct({
    music: quality.pipe(Schema.withDecodingDefaultKey(Effect.succeed(3))),
    effects: quality.pipe(Schema.withDecodingDefaultKey(Effect.succeed(4))),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  /** Re-encode source `.mp3` assets during release builds (default: `false`, keep source `.mp3` as-is). */
  reencodeMp3: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Per-target overrides for `quality` and `reencodeMp3`. */
  targets: Schema.optionalKey(
    Schema.Struct({
      web: Schema.optionalKey(targetAudioOverride),
      native: Schema.optionalKey(targetAudioOverride),
      wechat: Schema.optionalKey(targetAudioOverride),
      douyin: Schema.optionalKey(targetAudioOverride),
    }),
  ),
});
type AudioConfig = Schema.Schema.Type<typeof Config>;

function resolveTargetAudio(config: AudioConfig, target: Target) {
  const override = config.targets?.[platformOf(target)];
  return {
    reencodeMp3: override?.reencodeMp3 ?? config.reencodeMp3,
    quality: {
      music: override?.quality?.music ?? config.quality.music,
      effects: override?.quality?.effects ?? config.quality.effects,
    },
  };
}

/** What games get about a sound, from the module `@project/sounds`. */
export interface SoundInfo {
  /** Seconds of the sound itself, exact to the sample. */
  readonly duration: number;
  /** LUFS of the original: the whole piece for music, the loudest 400 ms for effects. */
  readonly loudness: number;
  /** Highest level between samples of the original, in dBTP. */
  readonly peak: number;
  /** Linear. Brings the sound to the loudness of the project, or as near as it gets without clipping. */
  readonly gain: number;
  /** Seconds of silence in front of it, if the host does not remove what the encoder added; its buffer is then longer than `duration`. */
  readonly delay: number;
}

const SOUND_TYPES = ["wav", "flac", "ogg", "mp3", "m4a", "aac", "webm"];
/** dBTP that a sound may reach after its gain. */
const MAX_PEAK = -1;

const round = (value: number, digits: number): number => Number(value.toFixed(digits));

/** Errors name the file. */
async function about<T>(path: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    throw new Error(`[audio] ${path}: ${(cause as Error).message}`, { cause });
  }
}

/** The sound as it is played: effects are mono, because they are placed in the world and take half the memory. */
async function load(
  path: string,
  bytes: Uint8Array,
  config: AudioConfig,
  reencodeMp3 = false,
): Promise<Signal> {
  const signal = await decode(path, bytes);
  const stereo = matchesAny(config.music, path) || matchesAny(config.stereo, path);
  // An mp3 kept as-is keeps its channels; when explicitly re-encoded, non-stereo effects downmix to mono.
  return stereo || (extensionOf(path) === "mp3" && !reencodeMp3) ? signal : toMono(signal);
}

async function describe(path: string, bytes: Uint8Array, config: AudioConfig): Promise<SoundInfo> {
  const signal = await load(path, bytes, config);
  const isMusic = matchesAny(config.music, path);
  // Music of less than 400 ms has no integrated loudness.
  const measured = (isMusic ? integratedLoudness(signal) : undefined) ?? peakLoudness(signal);
  if (measured === undefined) throw new Error('it is silent; if that is right, list it in "keep"');
  const peak = peakOf(signal);
  const target = isMusic ? config.loudness.music : config.loudness.effects;
  return {
    duration: secondsOf(signal),
    loudness: round(measured, 2),
    peak: round(peak, 2),
    gain: round(10 ** (Math.min(target - measured, MAX_PEAK - peak) / 20), 4),
    delay: round(MP3_DELAY / signal.rate, 6),
  };
}

const loopOf = ({ loops }: AudioConfig, path: string) =>
  loops.find(({ include }) => matchesAny(include, path));

/** `original` is what `signal` was encoded from. */
function checkLoop(path: string, signal: Signal, original: Signal, config: AudioConfig): void {
  const loop = loopOf(config, path);
  if (!loop) return;
  const start = Math.round(loop.start * signal.rate);
  const end = loop.end === undefined ? samplesOf(signal) : Math.round(loop.end * signal.rate);
  if (end > samplesOf(signal) || start >= end) {
    throw new Error(
      `the loop from ${loop.start} s to ${loop.end ?? "the end"} is not inside its ${secondsOf(signal).toFixed(3)} s`,
    );
  }
  const problems = loopProblems(signal, start, end, original);
  if (problems.length > 0) throw new Error(`as a loop it has ${problems.join(", and ")}`);
}

async function sounds(project: Project, config: AudioConfig): Promise<Record<string, SoundInfo>> {
  const infos: Record<string, SoundInfo> = {};
  for (const { path, file } of scanAssets(project)) {
    if (!SOUND_TYPES.includes(extensionOf(path)) || matchesAny(config.keep, path)) continue;
    infos[path] = await about(path, async () => {
      const bytes = await Bun.file(file).bytes();
      const options = {
        path,
        music: config.music,
        stereo: config.stereo,
        loudness: config.loudness,
      };
      const json = await cached(project, "sound-info", bytes, options, async () =>
        new TextEncoder().encode(JSON.stringify(await describe(path, bytes, config))),
      );
      return JSON.parse(new TextDecoder().decode(json)) as SoundInfo;
    });
  }
  return infos;
}

/** Converts sounds to mp3 for releases, checks loops, and tells games how long and loud each sound is. */
export const audioPlugin = definePlugin({
  name,
  Config,
  requires: [AssetsServiceKey, BuildServiceKey],
  layer: (config: AudioConfig) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        const build = yield* BuildServiceKey;

        yield* build.module(
          "sounds",
          {
            inputs: ["code", "assetPaths", "assetContent"],
            async source(project) {
              const infos = await sounds(project, config);
              return `// Generated from the sounds in the assets folder; do not edit.
export interface SoundInfo {
  readonly duration: number;
  readonly loudness: number;
  readonly peak: number;
  readonly gain: number;
  readonly delay: number;
}

/** By path in the assets folder. Durations in seconds, loudness in LUFS, peak in dBTP, gain linear. */
export const sounds: Readonly<Record<string, SoundInfo>> = ${JSON.stringify(infos, null, 2)};
`;
            },
          },
          name,
        );

        yield* assets.importer(
          "audio",
          {
            extensions: DECODED_TYPES,
            async convert({ path, content }, { project, target, signal: abort }) {
              if (target === "dev" || matchesAny(config.keep, path)) return undefined;
              return about(path, async () => {
                const bytes = await content.bytes();
                const isMp3 = extensionOf(path) === "mp3";
                const targetAudio = resolveTargetAudio(config, target);
                const reencodeMp3 = isMp3 && targetAudio.reencodeMp3;
                // Every host plays mp3. Without explicit `reencodeMp3`, keep it as-is (still checking loops).
                if (isMp3 && !reencodeMp3 && !loopOf(config, path)) return undefined;
                const signal = await load(path, bytes, config, reencodeMp3);
                checkLoop(path, signal, signal, config);
                if (isMp3 && !reencodeMp3) return undefined;
                const isMusic = matchesAny(config.music, path);
                const options = {
                  channels: signal.channels.length,
                  quality: isMusic ? targetAudio.quality.music : targetAudio.quality.effects,
                };
                const mp3 = await cached(
                  project,
                  "mp3",
                  bytes,
                  options,
                  () => toMp3(signal, options.quality),
                  abort,
                );
                checkLoop(path, await decode("result.mp3", mp3), signal, config);
                return {
                  name: isMp3 ? path : `${path}.mp3`,
                  content: new Blob([new Uint8Array(mp3)]),
                };
              });
            },
          },
          name,
        );

        // Mini games stream music, and the volume of a stream ends at 1.
        yield* build.check(
          "music-loudness",
          async ({ project, target }) => {
            if (target === "web") return [];
            return Object.entries(await sounds(project, config))
              .filter(([path, { gain }]) => matchesAny(config.music, path) && gain > 1)
              .map(([path, { gain }]) => ({
                severity: "warning" as const,
                message: `${path} is ${(20 * Math.log10(gain)).toFixed(1)} dB too quiet, and ${target} cannot play music louder than the file; raise the file or lower "loudness.music"`,
              }));
          },
          name,
        );

        // A loop that nobody finds would never be checked.
        yield* build.check(
          "audio-loops",
          ({ project }) => {
            const paths = scanAssets(project).map((asset) => asset.path);
            return config.loops
              .flatMap(({ include }) => include)
              .filter((pattern) => !paths.some((path) => matchesAny([pattern], path)))
              .map(
                (pattern) => `${configFile(project.root)}: no sound matches the loop "${pattern}"`,
              );
          },
          name,
        );
      }),
    ),
});

export default audioPlugin;
