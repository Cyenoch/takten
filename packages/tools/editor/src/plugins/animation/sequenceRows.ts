import {
  timelineCueSound,
  type CompiledSpatialSequence,
  type SpatialSequenceDoc,
  type TimelineCueDoc,
  type TimelineTargetRef,
} from "@takten/animation";
import { isObject } from "@takten/scene";

import type { TimelineKey, TimelineRow } from "../../ui/timeline";
import type { TimelineSpan } from "../../ui/timelineDraw";
import { clipWaveform, type Waveform } from "../../ui/waveform";
import { tickOfItem, type SequenceItem } from "./sequenceEditing";

export interface SequenceRow extends TimelineRow {
  readonly kind: SequenceItem["kind"];
  readonly items: readonly SequenceItem[];
  readonly target?: TimelineTargetRef;
}

export function cueOptions(cue: TimelineCueDoc) {
  const payload = isObject(cue.payload) ? cue.payload : {};
  const number = (name: string, defaultValue: number) => {
    const value = payload[name];
    return typeof value === "number" ? value : defaultValue;
  };
  return {
    pitch: number("pitch", 1),
    from: number("from", 0),
    duration: number("duration", 0),
    volume: number("volume", 1),
    priority: number("priority", 0),
  };
}

export function soundSources(doc: SpatialSequenceDoc): string[] {
  const clips =
    doc.subclips?.flatMap((clip) => (clip.target.kind === "audio" ? [clip.clip] : [])) ?? [];
  const cues =
    doc.cues?.flatMap((cue) => (cue.target.kind === "audio" ? [timelineCueSound(cue)] : [])) ?? [];
  return [...new Set([...clips, ...cues])].sort();
}

export function channelId({ kind, id, property }: TimelineTargetRef) {
  return JSON.stringify([kind, id, property]);
}

interface Entry {
  readonly item: SequenceItem;
  readonly span?: TimelineSpan;
}

/** Intervals may overlap on different bindings. Give simultaneous events distinct hit targets. */
export function sequenceRows(
  doc: SpatialSequenceDoc,
  sequence: CompiledSpatialSequence,
  waveforms: ReadonlyMap<string, Waveform>,
  curve: string | null,
): SequenceRow[] {
  const rows: SequenceRow[] = [];
  const { shots, stepRate } = doc.spatial;
  const seconds = (tick: number) => tick / stepRate;
  const startOf = (entry: Entry) => seconds(tickOfItem(doc, entry.item));
  function row(id: string, entries: Entry[], target?: TimelineTargetRef) {
    const kind = entries[0]!.item.kind;
    rows.push({
      id,
      kind,
      items: entries.map((entry) => entry.item),
      times: entries.map(startOf),
      spans: entries.flatMap((entry) => entry.span ?? []),
      moments: kind === "cue" || kind === "marker",
      ...(target && { target }),
    });
  }
  function lanes(id: string, entries: Entry[]) {
    const groups: Entry[][] = [];
    for (const entry of entries) {
      const time = startOf(entry);
      const group = groups.find((lane) => {
        const last = lane.at(-1)!;
        return startOf(last) < time && (last.span?.end ?? 0) <= time;
      });
      if (group) group.push(entry);
      else groups.push([entry]);
    }
    groups.forEach((lane, i) => row(id + i, lane));
  }
  row(
    "cuts",
    shots.map(({ time, camera }, index) => ({
      item: { kind: "cut", index },
      span: {
        start: seconds(time),
        end: seconds(shots[index + 1]?.time ?? doc.duration),
        label: camera,
      },
    })),
  );
  const clips = new Map<string, Entry[]>();
  for (const [index, clip] of (doc.subclips ?? []).entries()) {
    const id = channelId(clip.target);
    let entries = clips.get(id);
    if (!entries) clips.set(id, (entries = []));
    const sound = clip.target.kind === "audio" && waveforms.get(clip.clip);
    entries.push({
      item: { kind: "clip", index },
      span: {
        start: seconds(clip.start),
        end: seconds(clip.start + clip.duration!),
        label: clip.clip,
        ...(sound && { waveform: clipWaveform(sound, seconds(clip.clipIn ?? 0), clip.speed ?? 1) }),
      },
    });
  }
  for (const [id, entries] of clips) {
    const target = doc.subclips![entries[0]!.item.index]!.target;
    row(
      "clip" + id,
      entries.sort((a, b) => startOf(a) - startOf(b)),
      target,
    );
  }
  lanes(
    "cue",
    (doc.cues ?? []).map((cue, index): Entry => {
      const item = { kind: "cue", index } as const;
      if (cue.target.kind !== "audio") return { item };
      const sound = waveforms.get(timelineCueSound(cue));
      if (!sound) return { item };
      const { from, pitch, duration } = cueOptions(cue);
      const start = seconds(cue.time);
      const available = sound.duration - from;
      const length = (duration > 0 ? Math.min(duration, available) : available) / pitch;
      if (!(pitch > 0 && length > 0)) return { item };
      return {
        item,
        span: {
          start,
          end: Math.min(start + length, seconds(doc.duration)),
          waveform: clipWaveform(sound, from, pitch),
        },
      };
    }),
  );
  lanes(
    "marker",
    (doc.markers ?? []).map((_, index) => ({ item: { kind: "marker", index } })),
  );
  for (const [index, track] of (doc.tracks ?? []).entries()) {
    const id = channelId(track.target);
    const ticks = Object.keys(track.keys)
      .map(Number)
      .sort((a, b) => a - b);
    const sample = sequence.tracks[index]!;
    rows.push({
      id,
      kind: "key",
      target: track.target,
      times: ticks.map(seconds),
      items: ticks.map((tick) => ({ kind: "key", index, tick })),
      ...(id === curve &&
        sample.kind === "numeric" && { curve: (time) => sample.sample(time * stepRate) }),
    });
  }
  return rows;
}

/** Recompute lane positions after sorting a gesture or loading the file's actual duration. */
export function sequenceKeys(
  rows: readonly SequenceRow[],
  items: readonly SequenceItem[],
): TimelineKey[] {
  const keys: TimelineKey[] = [];
  for (const row of rows) {
    const sameKind = items.filter((item) => item.kind === row.kind);
    if (!sameKind.length) continue;
    row.items.forEach((entry, index) => {
      if (
        sameKind.some(
          (item) =>
            item.index === entry.index &&
            (entry.kind !== "key" || (item.kind === "key" && item.tick === entry.tick)),
        )
      )
        keys.push({ row: row.id, time: row.times[index]! });
    });
  }
  return keys;
}

export function selectedItems(rows: readonly SequenceRow[], keys: readonly TimelineKey[]) {
  return keys.flatMap((key) => {
    const row = rows.find((row) => row.id === key.row);
    return row?.items[row.times.indexOf(key.time)] ?? [];
  });
}
