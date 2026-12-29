import type {
  SpatialSequenceDoc,
  TimelineKeyframeDoc,
  TimelineScalar,
  TimelineTargetRef,
} from "@takten/animation";
import { freeName, type CommandCall } from "@takten/commands";
import type { SceneTarget } from "@takten/scene";

export type SequenceItem =
  | { kind: "cut" | "clip" | "cue" | "marker"; index: number }
  | { kind: "key"; index: number; tick: number };

export function newSequence(scene: SceneTarget, stepRate: number): SpatialSequenceDoc {
  const coordinates = { x: 0, y: 1, z: 5, targetX: 0, targetY: 1, targetZ: 0, focalLength: 35 };
  return {
    formatVersion: 1,
    duration: 5 * stepRate,
    spatial: { scene, stepRate, shots: [{ time: 0, id: "main", camera: "main" }] },
    tracks: Object.entries(coordinates).map(([property, value]) => ({
      target: { kind: "camera3d", id: "main", property },
      keys: { 0: value },
    })),
  };
}

export function sequenceCommand(file: string, document: SpatialSequenceDoc): CommandCall {
  return { name: "document.write", input: { file, document } };
}

export function sameChannel(a: TimelineTargetRef, b: TimelineTargetRef) {
  return a.kind === b.kind && a.id === b.id && a.property === b.property;
}

export function setChannel(
  doc: SpatialSequenceDoc,
  target: TimelineTargetRef,
  tick: number,
  value: TimelineScalar | TimelineKeyframeDoc,
): SpatialSequenceDoc {
  const tracks = [...(doc.tracks ?? [])];
  const index = tracks.findIndex((track) => sameChannel(target, track.target));
  const track = tracks[index];
  if (track) {
    const last = track.keys[tick];
    const key = typeof last === "object" && typeof value !== "object" ? { ...last, value } : value;
    tracks[index] = { ...track, keys: { ...track.keys, [tick]: key } };
  } else {
    const discrete = typeof value === "string" || typeof value === "boolean";
    tracks.push({ target, keys: { [tick]: value }, ...(discrete && { valueType: "discrete" }) });
  }
  return { ...doc, tracks };
}

/** A shot reuses a camera. A duplicate gets its own independent set of channels. */
export function duplicateCamera(
  doc: SpatialSequenceDoc,
  from: string,
  id: string,
): SpatialSequenceDoc {
  const tracks = doc.tracks ?? [];
  const copies = tracks
    .filter((t) => t.target.kind === "camera3d" && t.target.id === from)
    .map((track) => ({ ...track, target: { ...track.target, id } }));
  return { ...doc, tracks: [...tracks, ...copies] };
}

export function cutTo(doc: SpatialSequenceDoc, tick: number, camera: string): SpatialSequenceDoc {
  const shots = doc.spatial.shots.slice();
  const i = shots.findIndex((shot) => shot.time === tick);
  if (i >= 0) shots[i] = { ...shots[i]!, camera };
  else {
    const id = freeName(camera, (name) => shots.some((shot) => shot.id === name));
    shots.push({ time: tick, camera, id });
    shots.sort((a, b) => a.time - b.time);
  }
  return { ...doc, spatial: { ...doc.spatial, shots } };
}

export function tickOfItem(doc: SpatialSequenceDoc, item: SequenceItem): number {
  switch (item.kind) {
    case "cut":
      return doc.spatial.shots[item.index]!.time;
    case "clip":
      return doc.subclips![item.index]!.start;
    case "cue":
      return doc.cues![item.index]!.time;
    case "marker":
      return doc.markers![item.index]!.time;
    case "key":
      return item.tick;
  }
}

export interface SequenceEdit {
  readonly doc: SpatialSequenceDoc;
  readonly items: readonly SequenceItem[];
}

/** Apply a whole gesture to its initial values, so keys may move through each other's old times. */
export function retimeSequence(
  doc: SpatialSequenceDoc,
  items: readonly SequenceItem[],
  move: ((tick: number) => number) | null,
  clone = false,
): SequenceEdit {
  const movedItems: SequenceItem[] = [];
  const selected = (kind: SequenceItem["kind"], index: number) =>
    items.some((item) => item.kind === kind && item.index === index);
  function update<T extends { readonly time: number }>(
    list: readonly T[],
    kind: "marker" | "cue" | "cut",
  ) {
    const changed = new Set<T>();
    const sorted = list
      .flatMap((entry, index) => {
        if (!selected(kind, index)) return [entry];
        if (!move) return [];
        const moved = { ...entry, time: move(entry.time) };
        changed.add(moved);
        return clone ? [entry, moved] : [moved];
      })
      .sort((a, b) => a.time - b.time);
    sorted.forEach((entry, index) => {
      if (changed.has(entry)) movedItems.push({ kind, index });
    });
    return sorted;
  }
  const shots = update(doc.spatial.shots, "cut");
  let copies = 0;
  const subclips = doc.subclips?.flatMap((clip, index) => {
    if (!selected("clip", index)) return [clip];
    if (!move) return [];
    const moved = { ...clip, start: move(clip.start) };
    if (clone) copies++;
    movedItems.push({ kind: "clip", index: index + copies });
    if (!clone) return [moved];
    if (clip.id)
      moved.id = freeName(clip.id, (name) => doc.subclips!.some((other) => other.id === name));
    return [clip, moved];
  });
  const tracks = doc.tracks?.flatMap((track, index) => {
    if (!selected("key", index)) return [track];
    const keys = { ...track.keys };
    const ticks = items.flatMap((item) =>
      item.kind === "key" && item.index === index ? [item.tick] : [],
    );
    if (!clone) for (const tick of ticks) delete keys[tick];
    if (move) {
      for (const tick of ticks) {
        const next = move(tick);
        if (Object.hasOwn(keys, next))
          throw new Error(
            track.target.id + "." + track.target.property + " · key collision at " + next,
          );
        keys[next] = track.keys[tick]!;
        movedItems.push({ kind: "key", index, tick: next });
      }
    }
    return Object.keys(keys).length ? [{ ...track, keys }] : [];
  });
  return {
    items: movedItems,
    doc: {
      ...doc,
      spatial: { ...doc.spatial, shots },
      ...(tracks && { tracks }),
      ...(subclips && { subclips }),
      ...(doc.markers && { markers: update(doc.markers, "marker") }),
      ...(doc.cues && { cues: update(doc.cues, "cue") }),
    },
  };
}
