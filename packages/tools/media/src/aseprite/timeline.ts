import type { AsepriteFile } from "aseprite-io";

type Tag = AsepriteFile["tags"][number];

/** A frame of the file, for as long as it is shown. */
export interface Shown {
  readonly frame: number;
  /** Milliseconds. */
  readonly start: number;
  readonly duration: number;
}

export interface Timeline {
  readonly name: string;
  readonly shown: readonly Shown[];
  /** Milliseconds. */
  readonly length: number;
  readonly loop: boolean;
}

/** Of one clip, with all its rounds. */
const MAX_SHOWN = 100_000;

const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The frames of one round, or of all rounds if the tag says how many there are. */
function framesOf({ fromFrame, toFrame, direction, repeat }: Tag): number[] {
  const forward = range(fromFrame, toFrame);
  const backward = forward.toReversed();
  const there = direction === "reverse" || direction === "ping-pong-reverse" ? backward : forward;
  if (direction === "forward" || direction === "reverse") {
    return Array.from({ length: Math.max(1, repeat) }, () => there).flat();
  }
  const back = there.toReversed();
  // The frame at which it turns is shown once, also where the next round starts.
  if (repeat === 0) return [...there, ...back.slice(1, -1)];
  return Array.from({ length: repeat }, (_, pass) =>
    (pass % 2 === 0 ? there : back).slice(pass === 0 ? 0 : 1),
  ).flat();
}

/** What each tag plays. A file with several frames and no tags is one animation, called `name`. */
export function timelines(file: AsepriteFile, name: string): Timeline[] {
  const { frames, tags } = file;
  const all: Tag = {
    name,
    fromFrame: 0,
    toFrame: frames.length - 1,
    direction: "forward",
    repeat: 0,
  };
  const played = tags.length > 0 ? tags : frames.length > 1 ? [all] : [];
  return played.map((tag) => {
    const { fromFrame, toFrame, repeat } = tag;
    if (fromFrame > toFrame || toFrame >= frames.length) {
      throw new Error(
        `the tag "${tag.name}" goes from frame ${fromFrame + 1} to ${toFrame + 1}, but the file has ${frames.length}`,
      );
    }
    if ((toFrame - fromFrame + 1) * Math.max(1, repeat) > MAX_SHOWN) {
      throw new Error(`the tag "${tag.name}" shows more than ${MAX_SHOWN} frames with its repeats`);
    }
    let length = 0;
    const shown = framesOf(tag).map((frame) => {
      const duration = frames[frame]?.durationMs ?? 0;
      if (duration === 0) throw new Error(`frame ${frame + 1} is shown for 0 ms`);
      const start = length;
      length += duration;
      return { frame, start, duration };
    });
    return { name: tag.name, shown, length, loop: tag.repeat === 0 };
  });
}
