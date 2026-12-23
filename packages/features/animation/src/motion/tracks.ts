import { detAtan2 } from "@takten/math";
import type { MotionChange } from "./editing/changes";
import { trimMotionClip, motionSampleTimes, sampleMotionTrack } from "./curves";
import { copyMotionClip } from "./mapping";
import { get, insert } from "./rig";
import type {
  MotionClip,
  MotionDocument,
  MotionInterpolation,
  MotionKey,
  MotionPath,
  MotionTrack,
} from "./types";

function writable(track: MotionTrack) {
  if (track.locked) throw new Error(track.target + "." + track.path + " is locked");
}

function retimed(key: MotionKey, time: number, factor: number): MotionKey {
  if (!(factor > 0)) throw new Error("Expected positive time scale");
  return {
    ...key,
    time,
    ...(key.inTangent && {
      inTangent: key.inTangent.map((v) => v / factor),
      outTangent: key.outTangent!.map((v) => v / factor),
    }),
  };
}

function setInterpolation(track: MotionTrack, interpolation: MotionInterpolation) {
  if (track.interpolation === interpolation) return;
  track.interpolation = interpolation;
  for (const key of track.keys) {
    if (interpolation === "CUBICSPLINE") {
      key.inTangent = key.value.map(() => 0);
      key.outTangent = key.value.map(() => 0);
    } else {
      delete key.inTangent;
      delete key.outTangent;
    }
  }
}

export function setKey(
  clip: MotionClip,
  target: string,
  path: MotionPath,
  key: MotionKey,
  interpolation?: MotionInterpolation,
) {
  let track = clip.tracks.find((t) => t.target === target && t.path === path);
  if (!track) {
    track = { target, path, interpolation: interpolation ?? "LINEAR", keys: [] };
    clip.tracks.push(track);
  }
  writable(track);
  if (interpolation) setInterpolation(track, interpolation);
  const index = track.keys.findIndex((k) => k.time === key.time);
  const old = track.keys[index];
  if (track.interpolation === "CUBICSPLINE") {
    key.inTangent ??= old?.inTangent ?? key.value.map(() => 0);
    key.outTangent ??= old?.outTangent ?? key.value.map(() => 0);
  }
  if (old) track.keys[index] = key;
  else {
    track.keys.push(key);
    track.keys.sort((a, b) => a.time - b.time);
  }
}

type Selection = Extract<MotionChange, { times: readonly number[] } | { kind: "deleteKey" }>;
function editSelection(track: MotionTrack, change: Selection) {
  const times = new Set(change.kind === "deleteKey" ? [change.time] : change.times);
  const selected = track.keys.filter((k) => times.has(k.time));
  if (selected.length !== times.size)
    throw new Error(
      track.target + "." + track.path + ": missing key among " + [...times].join(", "),
    );
  const kept =
    change.kind === "duplicateKeys" ? track.keys : track.keys.filter((k) => !times.has(k.time));
  if (change.kind === "deleteKeys" || change.kind === "deleteKey") {
    track.keys = kept;
    return;
  }
  const moved = selected.map((key) =>
    change.kind === "scaleKeys"
      ? retimed(key, change.anchor + (key.time - change.anchor) * change.factor, change.factor)
      : { ...key, time: key.time + change.offset },
  );
  const destinations = new Set(moved.map((k) => k.time));
  const collisions = kept.filter((k) => destinations.has(k.time));
  if (collisions.length && change.collision !== "replace")
    throw new Error(
      track.target +
        "." +
        track.path +
        ": collisions at " +
        collisions.map((k) => k.time).join(", "),
    );
  track.keys = [...kept.filter((k) => !destinations.has(k.time)), ...moved].sort(
    (a, b) => a.time - b.time,
  );
}

type TimelineChange = Exclude<
  Extract<MotionChange, { clip: string }>,
  {
    kind: "resampleRotation" | "reach" | "aim" | "setKey" | "resetPose" | "copyPose" | "mirrorPose";
  }
>;
export function changeTimeline(doc: MotionDocument, change: TimelineChange) {
  const { clips } = doc;
  const id = change.clip;
  switch (change.kind) {
    case "addClip":
      insert(clips, id, {
        name: change.name,
        scene: change.scene,
        duration: change.duration,
        tracks: [],
      });
      return;
    case "importClip":
      insert(clips, id, change.take);
      return;
    case "copyAction": {
      if (doc.rig.kind !== "imported") throw new Error("copyAction requires a destination GLB rig");
      const { clip, omitted } = copyMotionClip(change.take, change.source, doc.rig, change);
      if (JSON.stringify([...(change.omit ?? [])].sort()) !== JSON.stringify(omitted.sort()))
        throw new Error("Confirm omitted channels: " + omitted.join(", "));
      insert(clips, id, clip);
      return;
    }
    case "copyClip": {
      const source = get(clips, change.from);
      const targets = change.targets && new Set(change.targets);
      const tracks = targets
        ? source.tracks.filter((track) => targets.has(track.target))
        : source.tracks;
      for (const key of targets ?? []) {
        if (!tracks.some((track) => track.target === key))
          throw new Error("Missing source track for " + key);
      }
      insert(clips, id, structuredClone({ ...source, name: change.name, tracks }));
      return;
    }
  }
  const clip = get(clips, id);
  switch (change.kind) {
    case "renameClip":
      clip.name = change.name;
      return;
    case "deleteClip":
      clip.tracks.forEach(writable);
      delete clips[id];
      return;
    case "setDuration":
      clip.duration = change.duration;
      return;
    case "retime":
      clip.tracks.forEach(writable);
      for (const track of clip.tracks)
        track.keys = track.keys.map((k) => retimed(k, k.time * change.factor, change.factor));
      clip.duration *= change.factor;
      return;
    case "trim":
      clip.tracks.forEach(writable);
      clips[id] = trimMotionClip(clip, change.from, change.to);
      return;
    case "split":
      clip.tracks.forEach(writable);
      insert(clips, change.into, {
        ...trimMotionClip(clip, change.time, clip.duration),
        name: change.name,
      });
      clips[id] = trimMotionClip(clip, 0, change.time);
      return;
    case "setTrack": {
      const { target, path } = change.track;
      const i = clip.tracks.findIndex((t) => t.target === target && t.path === path);
      if (i < 0) clip.tracks.push(change.track);
      else {
        writable(clip.tracks[i]!);
        clip.tracks[i] = change.track;
      }
      return;
    }
  }
  const index = clip.tracks.findIndex((t) => t.target === change.target && t.path === change.path);
  const track = clip.tracks[index];
  if (!track) throw new Error(id + ": missing track " + change.target + "." + change.path);
  if (change.kind === "lockTrack") {
    track.locked = change.locked;
    return;
  }
  writable(track);
  if (change.kind === "setInterpolation") setInterpolation(track, change.interpolation);
  else if (change.kind !== "deleteTrack") editSelection(track, change);
  if (change.kind === "deleteTrack" || !track.keys.length) clip.tracks.splice(index, 1);
}

/** Check quarter, midpoint and three-quarter samples between the new keys. */
export function resampleRotation(
  doc: MotionDocument,
  change: Extract<MotionChange, { kind: "resampleRotation" }>,
) {
  const clip = get(doc.clips, change.clip);
  const track = clip.tracks.find((t) => t.target === change.target && t.path === "rotation");
  if (track?.interpolation !== "CUBICSPLINE")
    throw new Error(change.target + ": expected a cubic rotation");
  writable(track);
  const times = motionSampleTimes({ ...clip, tracks: [track] }, [], change.rate);
  if ((times.length - 1) * 4 + 1 > 2048)
    throw new Error("Resampling exceeds the 2048 sample limit");
  const keys = times.map((time) => ({ time, value: sampleMotionTrack(track, time) }));
  const linear: MotionTrack = { ...track, interpolation: "LINEAR", keys };
  let maxAngle = 0,
    worstTime = 0;
  for (let i = 1; i < times.length; i++) {
    const start = times[i - 1]!,
      end = times[i]!;
    for (let j = 1; j < 4; j++) {
      const t = start + ((end - start) * j) / 4;
      const source = sampleMotionTrack(track, t);
      const sampled = sampleMotionTrack(linear, t);
      const cosine = Math.min(1, Math.abs(source.reduce((sum, v, k) => sum + v * sampled[k]!, 0)));
      const angle = 2 * detAtan2(Math.sqrt(1 - cosine * cosine), cosine);
      if (angle > maxAngle) {
        maxAngle = angle;
        worstTime = t;
      }
    }
  }
  if (maxAngle > change.maxAngle)
    throw new Error(
      change.target +
        ": angular error " +
        maxAngle +
        " at " +
        worstTime +
        " exceeds " +
        change.maxAngle +
        " radians",
    );
  Object.assign(track, linear);
  return {
    clip: change.clip,
    target: change.target,
    rate: change.rate,
    maxAngle,
    worstTime,
    samples: 4 * (times.length - 1) + 1,
  };
}
