import { Schema } from "effect";

export const movieRequest = Schema.Struct({
  file: Schema.NonEmptyString,
  expectedRevision: Schema.NonEmptyString,
});

export const movieEvent = Schema.TaggedUnion({
  Progress: {
    phase: Schema.Literals(["preparing", "rendering", "encoding", "verifying"]),
    frame: Schema.Natural,
    frames: Schema.Natural,
  },
  Complete: {
    path: Schema.NonEmptyString,
    frames: Schema.Natural,
    fps: Schema.Natural,
    revision: Schema.NonEmptyString,
  },
  Failed: { message: Schema.String },
});
