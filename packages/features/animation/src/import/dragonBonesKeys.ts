import type { KeyDoc, KeyEase, TrackDoc } from "../clipDoc";
import type { RawFrame } from "./dragonBonesFormat";

/** Part of an easing: Bezier from the end of the part before (or 0, 0) to the last point. */
type Segment = readonly [number, number, number, number, number, number];
type Easing = KeyEase | readonly Segment[];

export const round = (value: number): number => Math.round(value * 1e5) / 1e5 + 0;

/** DragonBones takes a positive half turn at a tie. */
export const nearestAngle = (angle: number, before: number) =>
  angle + 2 * Math.PI * Math.round((before - angle) / (2 * Math.PI));

/** The easing until the next frame, or a text that says why there is none like it. */
function easingOf({ curve, tweenEasing }: RawFrame): Easing | { readonly problem: string } {
  if (curve) {
    // c1, c2, then for each further part its start, c1 and c2. The first starts at 0, 0, the last ends at 1, 1.
    if (curve.length % 6 !== 4) return { problem: `a curve of ${curve.length} numbers` };
    const points = [...curve, 1, 1];
    return Array.from(
      { length: points.length / 6 },
      (_, i) => points.slice(i * 6, i * 6 + 6) as unknown as Segment,
    );
  }
  if (typeof tweenEasing !== "number" || tweenEasing === -2) return "step";
  if (tweenEasing === 0) return "linear";
  if (tweenEasing === 2) return "sineInOut";
  if (tweenEasing > 1) return { problem: `an easing of ${tweenEasing}` };
  // Between linear and t * t, or its mirror image. Both are Beziers.
  const bend = Math.abs(tweenEasing) / 3;
  return tweenEasing < 0
    ? [[1 / 3, 1 / 3 - bend, 2 / 3, 2 / 3 - bend, 1, 1]]
    : [[1 / 3, 1 / 3 + bend, 2 / 3, 2 / 3 + bend, 1, 1]];
}

interface Key {
  time: number;
  value: number;
  ease: KeyEase;
  in?: { time: number; value: number };
  out?: { time: number; value: number };
}

export interface FrameTimes {
  readonly frameRate: number;
  /** Seconds. */
  readonly length: number;
  readonly loops: boolean;
}

interface TimedFrame {
  /** Seconds. */
  readonly time: number;
  readonly frame: RawFrame;
  readonly index: number;
}

export function timed(frames: readonly RawFrame[], frameRate: number): TimedFrame[] {
  let at = 0;
  return frames.map((frame, index) => {
    const time = round(at / frameRate);
    at += frame.duration ?? 1;
    return { time, frame, index };
  });
}

/** Without the frames that are never seen: of those at the same time only the last is. */
export const seen = (frames: readonly RawFrame[], frameRate: number): TimedFrame[] =>
  timed(frames, frameRate).filter(({ time }, i, all) => all[i + 1]?.time !== time);

/** A track through the values of the frames, or undefined if it only ever holds `rest`. */
export function numberTrack(
  frames: readonly RawFrame[],
  values: readonly number[],
  rest: number,
  { frameRate, length, loops }: FrameTimes,
  fail: (message: string) => void,
  rotation = false,
): TrackDoc<number> | undefined {
  if (values.every((v) => round(v) === round(rest))) return undefined;
  const at = seen(frames, frameRate);
  const keys = at.map(({ time, index }): Key => ({
    time,
    value: round(values[index] as number),
    ease: "linear",
  }));
  const between: Key[] = [];
  // Only the closing segment ignores the authored number of turns.
  if (rotation && loops && keys.length > 1 && keys.at(-1)!.time < length) {
    const value = nearestAngle(values[at[0]!.index]!, values[at.at(-1)!.index]!);
    keys.push({ time: length, value: round(value), ease: "linear" });
  }
  keys.forEach((key, i) => {
    // The last frame runs into the first one if it lasts a while in an animation that loops.
    const next = keys[i + 1] ?? (loops && keys.length > 1 ? keys[0] : undefined);
    const duration = (keys[i + 1]?.time ?? length) - key.time;
    if (!next || duration <= 0) return;
    const easing = easingOf((at[i] as (typeof at)[number]).frame);
    if (typeof easing === "string") {
      key.ease = easing;
      return;
    }
    if ("problem" in easing) {
      fail(`${easing.problem} became linear`);
      return;
    }
    const change = next.value - key.value;
    if (change === 0) return;
    let from = key;
    let [fromX, fromY] = [0, 0];
    easing.forEach(([x1, y1, x2, y2, x, y], part) => {
      const last = part === easing.length - 1;
      const to: Key = last
        ? next
        : {
            time: round(key.time + x * duration),
            value: round(key.value + y * change),
            ease: "linear",
          };
      from.ease = "bezier";
      from.out = { time: round((x1 - fromX) * duration), value: round((y1 - fromY) * change) };
      to.in = { time: round((x2 - x) * duration), value: round((y2 - y) * change) };
      if (!last) between.push(to);
      from = to;
      [fromX, fromY] = [x, y];
    });
  });
  const out: Record<string, number | KeyDoc<number>> = {};
  for (const { time, ...key } of [...keys, ...between]) {
    out[time] = key.ease === "linear" && !key.in ? key.value : key;
  }
  return { keys: out };
}

/** A track of something that switches. */
export function switchTrack<T extends number | boolean>(
  frames: readonly RawFrame[],
  values: readonly T[],
  rest: T,
  frameRate: number,
): TrackDoc<T> | undefined {
  if (values.every((v) => v === rest)) return undefined;
  const keys: Record<string, T> = {};
  let before: T | undefined;
  for (const { time, index } of seen(frames, frameRate)) {
    const value = values[index] as T;
    if (value !== before) keys[time] = value;
    before = value;
  }
  return typeof rest === "number" ? { keys, ease: "step" } : { keys };
}
