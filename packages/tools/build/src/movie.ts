import { lstatSync } from "node:fs";
import { join, relative } from "node:path";
import { isSpatialSequence } from "@takten/animation";
import { parseTimeline, TIMELINE_SUFFIX } from "@takten/animation/documents";
import { MIX_RATE } from "@takten/audio-webaudio";
import {
  CliUsageError,
  readContainedFileUtf8,
  resolveContainedFile,
  temporaryFolder,
  type Project,
  type ToolHost,
} from "@takten/tools-host";
import { publishNewFile } from "@takten/tools-host/publish";
import { Effect, Schema, Stream } from "effect";
import { checkMovieTools, encodePictures, muxSound, verifyMovie } from "./movieEncoder";
import { PlayedGame } from "./playedGame";
import type { DisplayedFrame } from "./runtime/capturedCameras";
import { movieTiming } from "./runtime/movie";
import { MOVIE_DEFAULTS } from "./runtime/movieDefaults";
import type { PlayState } from "./runtime/play";
import type { DevServerServices } from "./services";

export type MovieResult = Effect.Success<ReturnType<typeof exportMovie>>;

export interface MovieProgress {
  readonly phase: "preparing" | "rendering" | "encoding" | "verifying";
  readonly frame: number;
  readonly frames: number;
}

export interface MovieOptions {
  /** Project-relative file, including the asset directory. */
  readonly file: string;
  readonly out: string;
  readonly seed?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  /** Restrict editor exports to the originating project. */
  readonly boundaryRoot?: string;
  readonly progress?: (event: MovieProgress) => void;
}

const dimension = Schema.Int.check(
  Schema.isBetween({ minimum: 2, maximum: 4096 }),
  Schema.isMultipleOf(2),
);
const settings = Schema.Struct({
  width: dimension,
  height: dimension,
  fps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 }))),
  seed: Schema.Number.check(Schema.isUint32()),
  out: Schema.String.check(Schema.isPattern(/^[^\0]+\.mp4$/i)),
});

function sequence(project: Project, file: string) {
  const source = resolveContainedFile(project.root, file, {
    exactCase: true,
    rejectHidden: true,
    field: "movie sequence",
  });
  const asset = relative(project.assetsDir, source.absPath).replaceAll("\\", "/");
  if (!asset.endsWith(TIMELINE_SUFFIX) || asset.startsWith("../")) {
    throw new Error(`[movie] ${file}: select a ${TIMELINE_SUFFIX} file in the asset directory`);
  }
  const doc = parseTimeline(readContainedFileUtf8(source.realPath), file);
  if (!isSpatialSequence(doc)) throw new Error(`[movie] ${file}: expected a spatial sequence`);
  return { asset, doc };
}

function checkRun(state: PlayState) {
  const failed = state.log.find((line) => line.level === "error" || line.level === "fatal");
  if (failed) throw new Error(`[movie] step ${failed.step}: ${failed.text}`);
  if (state.dropped)
    throw new Error(`[movie] step ${state.step}: ${state.dropped} dropped log lines`);
}

/** Use the selected build snapshot for both the scene launch and every asset read. */
export const exportMovie = Effect.fn("Movie.export")(function* (
  host: ToolHost | DevServerServices,
  options: MovieOptions,
) {
  const { file, progress, boundaryRoot } = options;
  const {
    width,
    height,
    fps: requestedFps,
    seed,
    out,
  } = yield* Schema.decodeUnknownEffect(settings)({
    width: MOVIE_DEFAULTS.width,
    height: MOVIE_DEFAULTS.height,
    seed: MOVIE_DEFAULTS.seed,
    ...options,
  }).pipe(Effect.mapError((cause) => new CliUsageError({ message: `[movie] ${cause.message}` })));
  progress?.({ phase: "preparing", frame: 0, frames: 0 });
  const project = yield* host.project.current;
  const { doc, asset } = yield* Effect.try({
    try: () => {
      if (lstatSync(out, { throwIfNoEntry: false })) {
        throw new Error(`[movie] output already exists: ${out}`);
      }
      return sequence(project, file);
    },
    catch: (cause) => cause,
  });
  const { stepRate, scene } = doc.spatial;
  const fps = requestedFps ?? MOVIE_DEFAULTS.fps(stepRate);
  if (fps > stepRate) {
    return yield* new CliUsageError({
      message: `[movie] ${file}: --fps exceeds the ${stepRate} Hz sequence clock`,
    });
  }
  const frames = Math.ceil((doc.duration * fps) / stepRate);
  const samples = Math.round((frames * MIX_RATE) / fps);
  const timing = yield* movieTiming
    .makeEffect({ file: asset, steps: doc.duration, stepRate, samples })
    .pipe(
      Effect.mapError(
        () => new Error(`[movie] ${file}: maximum 240 steps/second and 10 minutes per movie`),
      ),
    );
  const format = { width, height, fps, frames, samples };
  yield* checkMovieTools();
  const staging = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => temporaryFolder("takten-movie-"), catch: (cause) => cause }),
    (folder) => Effect.promise(() => folder[Symbol.asyncDispose]()),
  );
  const video = join(staging.path, "picture.mp4");
  const output = join(staging.path, "movie.mp4");
  const { game, state } = yield* PlayedGame.open(host, { scene, seed, width, height }, timing);
  yield* Effect.try({ try: () => checkRun(state), catch: (cause) => cause });
  const pictures: DisplayedFrame[] = [];
  const input = Stream.range(0, frames - 1, 1).pipe(
    Stream.mapEffect((index) => {
      const step = Math.floor((index * stepRate) / fps);
      return Effect.tryPromise({
        try: async (signal) => {
          checkRun(await game.movieStep(step));
          signal.throwIfAborted();
          const { bytes, ...frame } = await game.capture();
          if (frame.step !== step) throw new Error(`expected step ${step}, got ${frame.step}`);
          pictures.push(frame);
          progress?.({ phase: "rendering", frame: index + 1, frames });
          return bytes;
        },
        catch: (cause) =>
          new Error(`[movie] ${file} frame ${index} (step ${step}): ${cause}`, { cause }),
      });
    }),
  );
  yield* encodePictures(video, fps, input);
  progress?.({ phase: "encoding", frame: frames, frames });
  // The final sound may fall between the last output picture and the sequence boundary.
  const sound = yield* Effect.tryPromise({
    try: async () => {
      if (game.state.step < timing.steps - 1) checkRun(await game.movieStep(timing.steps - 1));
      const result = await game.movieSound();
      if (result.samples !== samples)
        throw new Error(`expected ${samples} samples, received ${result.samples}`);
      return result;
    },
    catch: (cause) => new Error(`[movie] ${file} audio: ${cause}`, { cause }),
  });
  const pcm = Stream.range(0, Math.ceil(samples / MIX_RATE) - 1, 1).pipe(
    Stream.mapEffect((i) =>
      Effect.tryPromise({
        try: () => game.moviePcm(i * MIX_RATE),
        catch: (cause) => new Error(`[movie] audio second ${i}: ${cause}`, { cause }),
      }),
    ),
  );
  yield* muxSound(video, output, format, sound.peak, pcm);
  progress?.({ phase: "verifying", frame: frames, frames });
  yield* verifyMovie(output, format);
  const path = yield* publishNewFile(output, out, { boundaryRoot });
  return {
    ...format,
    path,
    file,
    seed,
    stepRate,
    steps: timing.steps,
    sampleRate: MIX_RATE,
    launch: state.launch,
    pictures,
    peak: sound.peak,
    onsets: sound.onsets,
  };
}, Effect.scoped);
