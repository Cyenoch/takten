import { affine3D, type Pose3D } from "@takten/math";
import type { MotionClip, MotionKey, MotionRotation, MotionTrack } from "./types";

export function unitRotation(value: readonly number[]): MotionRotation {
  const { qx, qy, qz, qw } = affine3D.normalizeRotation({
    qx: value[0]!,
    qy: value[1]!,
    qz: value[2]!,
    qw: value[3]!,
  });
  return [qx, qy, qz, qw];
}

function rotationPose(value: number[]): Pose3D {
  return {
    x: 0,
    y: 0,
    z: 0,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
    qx: value[0]!,
    qy: value[1]!,
    qz: value[2]!,
    qw: value[3]!,
  };
}

/** Index of the last key at or before time. */
function floorKey(keys: MotionKey[], time: number) {
  let lo = 0,
    hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (keys[mid]!.time <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Hermite derivatives are per second in glTF. */
function cubic(a: MotionKey, b: MotionKey, time: number, derivative = false) {
  const span = b.time - a.time;
  const t = (time - a.time) / span;
  const t2 = t * t;
  const end = derivative ? (6 * t * (1 - t)) / span : t2 * (3 - 2 * t);
  const left = derivative ? (3 * t - 1) * (t - 1) : span * t * (t - 1) * (t - 1);
  const right = derivative ? t * (3 * t - 2) : span * t2 * (t - 1);
  return a.value.map(
    (v, i) =>
      (derivative ? 0 : v) +
      end * (b.value[i]! - v) +
      left * a.outTangent![i]! +
      right * b.inTangent![i]!,
  );
}

export function sampleMotionTrack(track: MotionTrack, time: number): number[] {
  if (!Number.isFinite(time)) throw new Error("Expected finite sample time");
  const { keys, path, interpolation } = track;
  const index = floorKey(keys, time);
  const a = keys[Math.max(0, index)]!;
  const b = keys[index + 1];
  if (index < 0 || !b || time === a.time || interpolation === "STEP") return [...a.value];
  if (interpolation === "CUBICSPLINE") {
    const value = cubic(a, b, time);
    return path === "rotation" ? unitRotation(value) : value;
  }
  const t = (time - a.time) / (b.time - a.time);
  if (path === "rotation") {
    const start = rotationPose(a.value);
    const { qx, qy, qz, qw } = affine3D.interpolate(start, start, rotationPose(b.value), t);
    return [qx, qy, qz, qw];
  }
  return a.value.map((v, i) => v + (b.value[i]! - v) * t);
}

function boundary(track: MotionTrack, time: number): MotionKey {
  const index = floorKey(track.keys, time);
  const a = track.keys[index],
    b = track.keys[index + 1];
  if (a?.time === time) return { ...a };
  const value = sampleMotionTrack(track, time);
  if (track.interpolation !== "CUBICSPLINE") return { time, value };
  if (a && b && track.path === "rotation")
    throw new Error(
      track.target +
        " rotation at " +
        time +
        ": resample cubic rotations before splitting inside a segment",
    );
  const tangent = a && b ? cubic(a, b, time, true) : value.map(() => 0);
  return { time, value, inTangent: tangent, outTangent: [...tangent] };
}

export function trimMotionClip(clip: MotionClip, from: number, to: number): MotionClip {
  if (!(0 <= from && from < to && to <= clip.duration))
    throw new Error(clip.name + ": invalid trim range " + from + ".." + to);
  const tracks = clip.tracks.map((track) => {
    const keys = [
      boundary(track, from),
      ...track.keys.filter((k) => k.time > from && k.time < to).map((key) => ({ ...key })),
      boundary(track, to),
    ];
    if (track.interpolation === "CUBICSPLINE") {
      const first = track.keys[0]!.time,
        last = track.keys.at(-1)!.time;
      for (const key of keys) {
        if (key.time === first && from < first) key.inTangent = key.value.map(() => 0);
        if (key.time === last && to > last) key.outTangent = key.value.map(() => 0);
      }
    }
    for (const key of keys) key.time -= from;
    return { ...track, keys };
  });
  return { ...clip, duration: to - from, tracks };
}

/** Include both one-sided limits of STEP changes even between regular frames. */
export function motionSampleTimes(
  clip: MotionClip,
  requested: readonly number[] = [],
  rate = 60,
  from = 0,
  to = clip.duration,
): number[] {
  if (!(Number.isFinite(rate) && rate > 0 && 0 <= from && from <= to && to <= clip.duration))
    throw new Error(clip.name + ": invalid sampling range or rate");
  const times = new Set([from, to]);
  const count = Math.floor((to - from) * rate);
  const limit = () => {
    throw new Error(clip.name + ": sample limit 2048 exceeded, narrow the interval");
  };
  if (count >= 2048) limit();
  for (let i = 1; i <= count; i++) times.add(Math.min(to, from + i / rate));
  for (const time of requested) {
    if (!(time >= from && time <= to))
      throw new Error(clip.name + ": requested time " + time + " outside range");
    times.add(time);
  }
  for (const track of clip.tracks) {
    for (const [index, { time }] of track.keys.entries()) {
      if (time < from || time > to) continue;
      times.add(time);
      if (track.interpolation === "STEP" && index > 0 && time > from) {
        times.add(
          Math.max(
            from,
            track.keys[index - 1]!.time,
            time - Math.max(Number.MIN_VALUE, time * Number.EPSILON),
          ),
        );
      }
    }
  }
  if (times.size > 2048) limit();
  return [...times].sort((a, b) => a - b);
}
