import {
  editMotion,
  type MotionClip,
  type MotionDocument,
  type MotionChange,
  type MotionTrack,
  type MotionPath,
  type MotionPose,
  type MotionTransform,
} from "@takten/animation/motion";
import type { TimelineKey } from "../../ui/timeline";

export function channel(track: Pick<MotionTrack, "target" | "path">) {
  return track.target + ":" + track.path;
}

export function groupedKeys(keys: readonly TimelineKey[]) {
  const rows = new Map<string, Set<number>>();
  for (const { row, time } of keys) {
    let times = rows.get(row);
    if (!times) rows.set(row, (times = new Set()));
    times.add(time);
  }
  return rows;
}

export function selectedKeys(clip: MotionClip, keys: readonly TimelineKey[]) {
  const rows = groupedKeys(keys);
  return clip.tracks.flatMap((track) => {
    const selected = rows.get(channel(track));
    if (!selected) return [];
    const filtered = track.keys.filter((key) => selected.has(key.time));
    return filtered.length ? [{ ...track, keys: filtered }] : [];
  });
}

export function copyPose(pose: MotionPose, targets: string[]) {
  return targets.map((target) => structuredClone(pose.local[target]!));
}
export function pastePose(
  snapshot: MotionTransform[],
  targets: string[],
  clip: string,
  time: number,
): MotionChange[] {
  const paths: MotionPath[] = ["translation", "rotation", "scale", "weights"];
  return snapshot.flatMap((local, index) =>
    paths.flatMap((path): MotionChange[] => {
      const value = local[path];
      return value ? [{ kind: "setKey", target: targets[index]!, path, time, clip, value }] : [];
    }),
  );
}

export type KeyEdit =
  | { kind: "shift"; seconds: number; clone?: boolean }
  | { kind: "scale"; pivot: number; factor: number }
  | { kind: "delete" }
  | { kind: "paste"; copied: MotionTrack[]; time: number };

/** Report every affected row before applying the shared motion commands to the gesture's initial document. */
export function editKeys(
  document: MotionDocument,
  id: string,
  selection: readonly TimelineKey[],
  edit: KeyEdit,
) {
  const original = document.clips[id]!;
  const selected = edit.kind === "paste" ? edit.copied : selectedKeys(original, selection);
  const keep = edit.kind === "paste" || (edit.kind === "shift" && edit.clone);
  const offset =
    edit.kind === "paste"
      ? edit.time - Math.min(...selected.map((track) => track.keys[0]!.time))
      : 0;
  const keys: TimelineKey[] = [];
  const conflicts: string[] = [];
  const changes: MotionChange[] = [];
  let duration = original.duration;
  for (const track of selected) {
    const row = channel(track);
    const source = original.tracks.find((t) => channel(t) === row);
    if (source?.locked) throw new Error(row + " is locked");
    if (source && source.interpolation !== track.interpolation)
      throw new Error(row + " uses " + source.interpolation);
    const { target, path } = track;
    const selection = { clip: id, target, path, times: track.keys.map((k) => k.time) };
    if (edit.kind === "delete") {
      changes.push({ ...selection, kind: "deleteKeys" });
      continue;
    }
    const removed = new Set(track.keys);
    const kept = source?.keys.filter((k) => keep || !removed.has(k)) ?? [];
    const occupied = new Set(kept.map((key) => Math.fround(key.time)));
    const moved = track.keys.map((key) => {
      const time =
        edit.kind === "scale"
          ? edit.pivot + (key.time - edit.pivot) * edit.factor
          : key.time + (edit.kind === "shift" ? edit.seconds : offset);
      if (occupied.has(Math.fround(time))) conflicts.push(row + " at " + time + " s");
      occupied.add(Math.fround(time));
      keys.push({ row, time });
      duration = Math.max(duration, time);
      return { ...key, time };
    });
    if (edit.kind === "paste")
      changes.push({
        kind: "setTrack",
        clip: id,
        track: {
          ...track,
          locked: false,
          keys: [...kept, ...moved].sort((a, b) => a.time - b.time),
        },
      });
    else if (edit.kind === "scale")
      changes.push({ ...selection, kind: "scaleKeys", anchor: edit.pivot, factor: edit.factor });
    else
      changes.push({
        ...selection,
        kind: edit.clone ? "duplicateKeys" : "moveKeys",
        offset: edit.seconds,
      });
  }
  if (conflicts.length) throw new Error("Key collision: " + conflicts.join(", "));
  if (duration !== original.duration) changes.unshift({ kind: "setDuration", clip: id, duration });
  // An in-range move preserves the key count and can only change the selected rows.
  // Keep the shared interpolation and validation rules without cloning every other take
  // on each pointer move. The workspace applies the batch to the full document on release.
  if (changes.length && !keep && edit.kind !== "delete" && duration === original.duration) {
    const affected = new Set(selected.map(channel));
    const tracks = original.tracks.filter((track) => affected.has(channel(track)));
    const subset = { ...document, clips: { [id]: { ...original, tracks } } };
    const updated = editMotion(subset, { changes }).clips[id]!.tracks;
    const replacements = new Map(updated.map((track) => [channel(track), track]));
    const clip = {
      ...original,
      tracks: original.tracks.map((track) => replacements.get(channel(track)) ?? track),
    };
    return { clip, keys, changes };
  }
  const clip = changes.length ? editMotion(document, { changes }).clips[id]! : original;
  return { clip, keys, changes };
}
