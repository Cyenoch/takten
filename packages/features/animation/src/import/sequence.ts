import { parseTexturePath } from "@takten/assets";
import type { ClipDoc, MarkerTrackDoc } from "../clipDoc";

export interface ExportFrame {
  readonly texture: string;
  readonly milliseconds: number;
  readonly markers?: readonly string[];
}

/** Stable track IDs keep simultaneous cues in source order when the clip is sorted by key. */
export function markerTracks(
  cues: readonly { time: number; name: string }[],
): Record<string, MarkerTrackDoc> {
  return Object.fromEntries(
    cues.map(({ time, name }, i) => {
      if (!name.trim()) throw new Error("empty marker name at " + time + " s");
      return ["cue" + String(i).padStart(10, "0"), { keys: { [time]: name } }];
    }),
  );
}

/** Build a Sprite track from image exports in presentation order. */
export function imageSequenceClip(frames: readonly ExportFrame[]): ClipDoc {
  if (!frames.length || frames.length > 100000) throw new Error("expected 1 to 100000 frames");
  const keys: Record<number, string> = {};
  let elapsed = 0;
  const cues: { time: number; name: string }[] = [];
  for (const [i, { texture, milliseconds, markers }] of frames.entries()) {
    if (
      !texture ||
      !Number.isSafeInteger(milliseconds) ||
      milliseconds <= 0 ||
      !Number.isSafeInteger(elapsed + milliseconds)
    )
      throw new Error(
        "frame " + i + " needs a texture and a positive duration in whole milliseconds",
      );
    parseTexturePath(texture);
    const time = elapsed / 1000;
    keys[time] = texture;
    for (const name of markers ?? []) cues.push({ time, name });
    elapsed += milliseconds;
  }
  return {
    length: elapsed / 1000,
    tracks: { "Sprite.texture": { keys } },
    markers: markerTracks(cues),
  };
}
