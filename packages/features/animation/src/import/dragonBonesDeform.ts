import type { Mat2d } from "@takten/math";
import type { TrackDoc } from "../clipDoc";
import { Curve, wrapKeys, type CurveKey } from "../curve";
import { serializeSkin, type SkinDoc } from "../skinDoc";
import type { RawFrame } from "./dragonBonesFormat";
import { numberTrack, round, type FrameTimes } from "./dragonBonesKeys";

/** One budget per armature. Reuse identical samples within each deformation track. */
export function createDeformationBaker(
  hz: number,
  fail: (where: string, message: string) => void,
  write: (name: string, text: string) => string,
) {
  let bakedVertices = 0;
  return function bake(
    at: string,
    { doc, place }: { doc: SkinDoc; place: Mat2d },
    frames: readonly RawFrame[],
    timing: FrameTimes,
  ): TrackDoc<string> {
    const vertices = Object.entries(doc.vertices);
    const samples = Math.ceil(timing.length * hz);
    bakedVertices += vertices.length * (samples + 1);
    if (
      !Number.isInteger(hz) ||
      hz < 1 ||
      hz > 240 ||
      !Number.isFinite(samples) ||
      samples > 10000 ||
      bakedVertices > 1000000 ||
      frames.length * vertices.length > 1000000
    )
      throw new Error(at + ": invalid bake rate or deformation budget exceeded");
    for (const frame of frames) {
      const { offset = 0, vertices: values = [] } = frame;
      if (
        !Number.isInteger(offset) ||
        offset < 0 ||
        offset + values.length > vertices.length * 2 ||
        !values.every(Number.isFinite)
      )
        throw new Error(at + ": invalid deform offsets");
    }
    // Every vertex uses the same easing. Report each conversion once for this track.
    const problems = new Set<string>();
    const curves = Array.from({ length: vertices.length * 2 }, (_, i) => {
      const values = frames.map((f) => f.vertices?.[i - (f.offset ?? 0)] ?? 0);
      const track = numberTrack(frames, values, 0, timing, (m) => problems.add(m));
      if (!track) return undefined;
      const keys = Object.entries(track.keys)
        .map(([time, value]): CurveKey => ({
          time: Number(time),
          ease: "linear",
          ...(typeof value === "number" ? { value } : value),
        }))
        .sort((a, b) => a.time - b.time);
      return new Curve(timing.loops ? wrapKeys(keys, timing.length) : keys, false, 1);
    });
    for (const problem of problems) fail(at, problem);
    const keys: Record<number, string> = {};
    const unique = new Map<string, string>();
    let previous: string | undefined;
    for (let i = 0; i <= samples; i++) {
      const time = round(Math.min(timing.length, i / hz));
      const posed = Object.fromEntries(
        vertices.map(([id, vertex], v) => {
          const x = curves[v * 2]?.sample(time) ?? 0,
            y = curves[v * 2 + 1]?.sample(time) ?? 0;
          return [
            id,
            {
              ...vertex,
              x: round(vertex.x + place.a * x + place.c * y),
              y: round(vertex.y + place.b * x + place.d * y),
            },
          ];
        }),
      );
      const text = serializeSkin({ ...doc, vertices: posed }, at);
      let file = unique.get(text);
      if (!file) {
        file = write(at + "-" + i, text);
        unique.set(text, file);
      }
      if (file !== previous) keys[time] = file;
      previous = file;
    }
    return { keys };
  };
}
