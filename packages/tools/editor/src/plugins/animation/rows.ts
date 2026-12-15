import type { ClipDoc, KeyRef, TrackRef } from "@takten/animation/documents";
import {
  blendOf,
  parseTrackPath,
  trackCurve,
  TRACK_SECTIONS,
  trackType,
  type TrackPath,
  type TrackSection,
} from "@takten/animation/editing";
import type { AnimationEventDef } from "@takten/animation";
import { isObject, own, type ComponentRegistry, type ScalarFieldType } from "@takten/scene";

import { t } from "../../client/api";
import type { IconSource } from "../../ui";
import type { TimelineKey, TimelineRow } from "../../ui/timeline";
import { rowOf } from "./editing";
import { isImported, keyAt, timesOf } from "./model";
import { fieldTitle } from "./names";

const words = t.animation;

export const DIAMOND = { path: "M8 3 13 8l-5 5-5-5z" };
/** The same with lines so close that it is full. */
export const FULL_DIAMOND = {
  path: "M8 3 13 8l-5 5-5-5zM8 4.4 11.6 8 8 11.6 4.4 8zM8 5.8 10.2 8 8 10.2 5.8 8zM8 7.2v1.6",
};
/** Only the left side. */
export const HALF_DIAMOND = {
  path: "M8 3 13 8l-5 5-5-5zM7.6 4.8 4.4 8l3.2 3.2M7.4 6.4 5.8 8l1.6 1.6M7.2 7.4v1.2",
};

const ICONS: Readonly<Record<TrackSection, IconSource>> = {
  tracks: "timeline",
  sprites: "sprite",
  events: { path: "M4 14V2.5h8l-2 3 2 3H4" },
  markers: { path: "M4 14V2.5h8l-2 3 2 3H4" },
  sounds: "audioSource",
  effects: "particles",
  clips: "animation",
};

export interface ClipRow extends TimelineRow {
  readonly title: string;
  /** Says more than the title, e.g. the path of the track. */
  readonly hint: string;
  readonly icon?: IconSource;
  /** Of one track or of a part with all of its tracks. */
  readonly tracks: readonly TrackRef[];
  readonly isGroup: boolean;
  readonly folded: boolean;
  /** Below a group. */
  readonly nested: boolean;
  readonly path: TrackPath | undefined;
  readonly type: ScalarFieldType | undefined;
  /** Name of a part that does not exist. */
  readonly missing: string | null;
  /** Problem on this track, in the language of the editor. */
  readonly issue?: string;
  /** It has numbers that can be shown as a curve. */
  readonly hasCurve: boolean;
}

export interface RowOptions {
  readonly registry: ComponentRegistry;
  readonly events: readonly AnimationEventDef[];
  readonly parts: ReadonlyMap<string, string>;
  readonly stepDt: number;
  /** Name of the animated entity. */
  readonly root: string;
  readonly folded: ReadonlySet<string>;
  /** Ids of the rows that show their curve. */
  readonly curves: ReadonlySet<string>;
  /** Problems by row id. */
  readonly issues?: ReadonlyMap<string, string>;
}

/** What tells a track from others of its kind. */
function momentTitle(doc: ClipDoc, ref: TrackRef): string {
  const { section, id } = ref;
  if (section === "events") return doc.events?.[id]?.event ?? id;
  const [time] = timesOf(doc, ref);
  const key = time === undefined ? undefined : keyAt(doc, { ...ref, time });
  const file = isObject(key) ? own(key, "sound") : key;
  if (section === "markers" && typeof key === "string") return key;
  const isFile = section === "sounds" || section === "effects";
  if (!isFile || typeof file !== "string") return words.sections[section];
  return file.slice(file.lastIndexOf("/") + 1);
}

/** Property tracks by part, from the top of the figure down, and then everything that happens at a moment. */
export function rowsOf(doc: ClipDoc, options: RowOptions): readonly ClipRow[] {
  const { registry, events, parts, stepDt, root, folded, curves, issues } = options;
  const schema = { registry, events };
  const byPart = new Map<string, { readonly path: TrackPath; readonly ref: TrackRef }[]>();
  for (const part of parts.keys()) byPart.set(part, []);
  for (const id of Object.keys(doc.tracks ?? {})) {
    const path = parseTrackPath(id) as TrackPath;
    const list = byPart.get(path.part) ?? [];
    list.push({ path, ref: { section: "tracks", id } });
    byPart.set(path.part, list);
  }
  const common = { folded: false, nested: false, isGroup: false, hasCurve: false };
  const rows: ClipRow[] = [];
  for (const [part, tracks] of byPart) {
    if (tracks.length === 0) continue;
    const id = `part/${part}`;
    const isFolded = folded.has(id);
    const missing = parts.has(part) ? null : part;
    const refs = tracks.map(({ ref }) => ref);
    const times = new Set(refs.flatMap((ref) => timesOf(doc, ref)));
    const name = part === "" ? root : part;
    rows.push({
      ...common,
      id,
      title: name,
      hint: name,
      times: [...times].sort((a, b) => a - b),
      summary: true,
      tracks: refs,
      isGroup: true,
      folded: isFolded,
      path: undefined,
      type: undefined,
      missing,
      readOnly: refs.every((ref) => isImported(doc, ref)),
    });
    if (isFolded) continue;
    for (const { path, ref } of tracks) {
      const row = rowOf(ref);
      const type = trackType(registry, ref.id) as ScalarFieldType | undefined;
      const blend = type && blendOf(type);
      const hasCurve = blend === "number" || blend === "angle";
      const issue = issues?.get(row);
      rows.push({
        ...common,
        id: row,
        title: fieldTitle(registry, path.component, path.field),
        hint: ref.id,
        nested: true,
        times: timesOf(doc, ref),
        tracks: [ref],
        path,
        type,
        missing,
        ...(issue !== undefined && { issue }),
        hasCurve,
        readOnly: isImported(doc, ref),
        curve: curves.has(row) ? trackCurve(doc, ref.id, schema, stepDt) : undefined,
      });
    }
  }
  for (const section of TRACK_SECTIONS) {
    if (section === "tracks") continue;
    for (const [id, track] of Object.entries(doc[section] ?? {})) {
      const part = (track as { readonly part?: string }).part ?? "";
      const name = momentTitle(doc, { section, id });
      const row = rowOf({ section, id });
      const issue = issues?.get(row);
      rows.push({
        ...common,
        id: row,
        title: part === "" ? name : `${name} · ${part}`,
        hint: id,
        icon: ICONS[section],
        times: timesOf(doc, { section, id }),
        moments: true,
        tracks: [{ section, id }],
        path: undefined,
        type: undefined,
        missing: parts.has(part) ? null : part,
        ...(issue !== undefined && { issue }),
      });
    }
  }
  return rows;
}

/** The keys of the tracks behind a key on the screen. */
export const refsOf = (
  doc: ClipDoc,
  rows: readonly ClipRow[],
  keys: readonly TimelineKey[],
): readonly KeyRef[] => {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return keys.flatMap(({ row, time }) =>
    (byId.get(row)?.tracks ?? [])
      .filter((ref) => timesOf(doc, ref).includes(time))
      .map((ref) => ({ ...ref, time })),
  );
};

/** The selected keys as the rows show them. One that stands for several is selected if all of them are. */
export function selectedIn(
  doc: ClipDoc,
  rows: readonly ClipRow[],
  keys: readonly KeyRef[],
): ReadonlyMap<string, ReadonlySet<number>> {
  const selected = new Map<string, Set<number>>();
  for (const ref of keys) {
    const row = rowOf(ref);
    const times = selected.get(row) ?? new Set();
    selected.set(row, times.add(ref.time));
  }
  for (const { id, isGroup, tracks, times } of rows) {
    if (!isGroup) continue;
    const chosen = new Set(tracks.flatMap((ref) => [...(selected.get(rowOf(ref)) ?? [])]));
    const whole = times.filter(
      (time) =>
        chosen.has(time) &&
        tracks.every(
          (ref) => selected.get(rowOf(ref))?.has(time) || !timesOf(doc, ref).includes(time),
        ),
    );
    if (whole.length > 0) selected.set(id, new Set(whole));
  }
  return selected;
}
