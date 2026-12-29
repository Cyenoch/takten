import { MIX_RATE } from "@takten/audio-webaudio";
import { minimalToolEnv } from "@takten/tools-host";
import { Effect, Schema, Stream } from "effect";

export interface MovieFormat {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: number;
  readonly samples: number;
}

const media = Effect.fn("Movie.media")(function* (
  program: "ffmpeg" | "ffprobe",
  args: readonly string[],
  input?: Stream.Stream<Uint8Array, unknown>,
) {
  const executable = Bun.which(program);
  if (!executable) return yield* Effect.fail(new Error(`[movie] install ${program} on PATH`));
  const child = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.spawn([executable, "-v", "error", ...args], {
          env: minimalToolEnv(),
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        }),
      catch: (cause) => new Error(`[movie] cannot launch ${program}: ${cause}`, { cause }),
    }),
    (process) =>
      Effect.promise(async () => {
        if (process.exitCode === null && !process.signalCode) process.kill("SIGKILL");
        await process.exited;
      }),
  );
  const write = Effect.gen(function* () {
    if (input) {
      yield* Stream.runForEach(input, (bytes) =>
        Effect.tryPromise({
          try: async () => {
            await child.stdin.write(bytes);
            await child.stdin.flush();
          },
          catch: (cause) => new Error(`[movie] ${program} stopped reading: ${cause}`, { cause }),
        }),
      );
    }
    yield* Effect.tryPromise(async () => void (await child.stdin.end()));
  });
  const [code, stdout, stderr] = yield* Effect.all(
    [
      Effect.promise(() => child.exited),
      Effect.tryPromise(() => new Response(child.stdout).text()),
      Effect.tryPromise(() => new Response(child.stderr).text()),
      write,
    ],
    { concurrency: "unbounded" },
  );
  if (code !== 0 || stderr.trim()) {
    return yield* Effect.fail(new Error(`[movie] ${program} exited ${code}: ${stderr.trim()}`));
  }
  return stdout;
}, Effect.scoped);

export const checkMovieTools = Effect.fn("Movie.checkTools")(function* () {
  const encoders = yield* media("ffmpeg", ["-encoders"]);
  for (const name of ["libx264", "aac"]) {
    if (!encoders.split("\n").some((line) => line.trim().split(/\s+/)[1] === name)) {
      return yield* Effect.fail(new Error(`[movie] ffmpeg needs the ${name} encoder`));
    }
  }
  yield* media("ffprobe", ["-version"]);
});

const VIDEO_TICKS = 512;

export function encodePictures(
  path: string,
  fps: number,
  pictures: Stream.Stream<Uint8Array, unknown>,
) {
  return media(
    "ffmpeg",
    [
      "-xerror",
      "-n",
      "-f",
      "image2pipe",
      "-framerate",
      String(fps),
      "-c:v",
      "png",
      "-i",
      "pipe:0",
      "-an",
      "-vf",
      "scale=out_color_matrix=bt709:out_range=limited,format=yuv420p,setparams=color_primaries=bt709:colorspace=bt709:color_trc=bt709",
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "16",
      "-threads",
      "4",
      "-video_track_timescale",
      String(fps * VIDEO_TICKS),
      "-movie_timescale",
      String(MIX_RATE),
      path,
    ],
    pictures,
  );
}

export function muxSound(
  picture: string,
  path: string,
  format: MovieFormat,
  peak: number,
  pcm: Stream.Stream<Uint8Array, unknown>,
) {
  // Leave room for AAC inter-sample peaks and end a live loop without a click.
  const gain = Math.min(1, 0.85 / peak);
  const fade = Math.min(MIX_RATE / 100, Math.floor(format.samples / 2));
  return media(
    "ffmpeg",
    [
      "-xerror",
      "-n",
      "-i",
      picture,
      "-f",
      "f32le",
      "-ar",
      String(MIX_RATE),
      "-ac",
      "2",
      "-i",
      "pipe:0",
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-b:a",
      "320k",
      "-af",
      `volume=${gain},afade=t=out:ss=${format.samples - fade}:ns=${fade}`,
      "-video_track_timescale",
      String(format.fps * VIDEO_TICKS),
      "-movie_timescale",
      String(MIX_RATE),
      "-movflags",
      "+faststart",
      path,
    ],
    pcm,
  );
}

const clock = { start_pts: Schema.Literal(0), time_base: Schema.String, duration_ts: Schema.Int };
const probe = Schema.fromJsonString(
  Schema.Struct({
    streams: Schema.Tuple([
      Schema.Struct({
        ...clock,
        codec_name: Schema.Literal("h264"),
        width: Schema.Int,
        height: Schema.Int,
        pix_fmt: Schema.Literal("yuv420p"),
        color_space: Schema.Literal("bt709"),
        color_primaries: Schema.Literal("bt709"),
        color_transfer: Schema.Literal("bt709"),
        r_frame_rate: Schema.String,
        nb_frames: Schema.String,
      }),
      Schema.Struct({
        ...clock,
        codec_name: Schema.Literal("aac"),
        sample_rate: Schema.Literal(String(MIX_RATE)),
        channels: Schema.Literal(2),
      }),
    ]),
    packets: Schema.Array(
      Schema.Struct({
        stream_index: Schema.Literals([0, 1]),
        pts: Schema.Int,
        duration: Schema.Int,
      }),
    ),
  }),
);

export const verifyMovie = Effect.fn("Movie.verify")(function* (
  path: string,
  { width, height, fps, frames, samples }: MovieFormat,
) {
  const json = yield* media("ffprobe", [
    "-show_entries",
    "stream=codec_name,width,height,pix_fmt,color_space,color_primaries,color_transfer,sample_rate,channels,r_frame_rate,time_base,start_pts,duration_ts,nb_frames:packet=stream_index,pts,duration",
    "-of",
    "json",
    path,
  ]);
  const {
    streams: [video, audio],
    packets,
  } = yield* Schema.decodeUnknownEffect(probe)(json).pipe(
    Effect.mapError(
      (cause) => new Error(`[movie] invalid encoded streams: ${cause.message}`, { cause }),
    ),
  );
  if (
    video.width !== width ||
    video.height !== height ||
    video.r_frame_rate !== fps + "/1" ||
    video.time_base !== "1/" + fps * VIDEO_TICKS ||
    video.nb_frames !== String(frames) ||
    video.duration_ts !== frames * VIDEO_TICKS
  ) {
    return yield* Effect.fail(
      new Error(`[movie] expected ${frames} pictures at ${width}x${height} and ${fps} fps`),
    );
  }
  // H.264 packets arrive in decode order. Check every presentation timestamp.
  const pts = packets
    .filter((p) => p.stream_index === 0)
    .map((p) => p.pts)
    .sort((a, b) => a - b);
  if (pts.length !== frames || pts.some((tick, i) => tick !== i * VIDEO_TICKS)) {
    return yield* Effect.fail(new Error("[movie] missing, duplicate or mistimed video frame"));
  }
  // AAC can include encoder priming before zero and a padded final packet.
  let covered = 0;
  for (const packet of packets) {
    if (packet.stream_index !== 1 || packet.pts < 0) continue;
    if (packet.pts !== covered || packet.duration <= 0 || covered >= samples) {
      return yield* Effect.fail(new Error("[movie] audio discontinuity at sample " + covered));
    }
    covered += packet.duration;
  }
  if (audio.time_base !== "1/" + MIX_RATE || audio.duration_ts !== samples || covered < samples) {
    return yield* Effect.fail(
      new Error(
        `[movie] expected ${samples} stereo samples, got ${audio.duration_ts} at ${audio.time_base} covering ${covered} samples`,
      ),
    );
  }
});
