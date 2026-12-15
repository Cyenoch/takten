import { CommandError } from "@takten/commands";
import { isObject, sortedKeys, type JsonValue } from "@takten/scene";

import type { ClipDoc, KeyHandle, TrackSection } from "./clipDoc";

/**
 * Edits of clip documents for an animation editor. Each returns a new document and leaves the old one as it is, so an
 * undo step is the document before it. What they return is valid if what they got was. They throw `CommandError`; the
 * commands in `commands.ts` run them on the files of a session.
 */

/** The parts of a clip that have keys, e.g. `{ section: "tracks", id: "arm:Transform2D.x" }`. */
export interface TrackRef {
  readonly section: TrackSection;
  readonly id: string;
}

export interface KeyRef extends TrackRef {
  /** Seconds, as in the document. */
  readonly time: number;
}

type Keys = Readonly<Record<string, JsonValue>>;
type AnyTrack = { readonly keys: Keys };

const invalid = (message: string) =>
  new CommandError({ code: "INVALID_INPUT", message: `[animation] ${message}` });

/** Millionths of a second: far finer than a tick, and adding times leaves no `0.30000000000000004`. */
const round = (seconds: number): number => Math.round(seconds * 1e6) / 1e6;
const keyOf = (seconds: number): string => String(round(seconds));
/** Seconds. Keys of a track that are closer are one to a game, which refuses to load both. */
const APART = 2e-5;

/** The keys without those that are in the way of one at a time. */
const without = (keys: Keys, at: string): Record<string, JsonValue> =>
  Object.fromEntries(
    Object.entries(keys).filter(([other]) => Math.abs(Number(other) - Number(at)) >= APART),
  );

const tracksOf = (doc: ClipDoc, section: TrackRef["section"]) =>
  (doc[section] ?? {}) as Readonly<Record<string, AnyTrack>>;

/** Replaces the keys of a track; a track without keys is removed, since a file cannot hold one. */
function withKeys(doc: ClipDoc, { section, id }: TrackRef, keys: Keys): ClipDoc {
  const { [id]: track, ...others } = tracksOf(doc, section);
  const tracks = Object.keys(keys).length === 0 ? others : { ...others, [id]: { ...track, keys } };
  const { [section]: _, ...rest } = doc;
  const next = Object.keys(tracks).length === 0 ? rest : { ...rest, [section]: tracks };
  if (doc.length === undefined) return next as ClipDoc;
  const last = Math.max(0, ...Object.keys(keys).map(Number));
  return { ...next, length: Math.max(doc.length, last) } as ClipDoc;
}

/** The chosen times of each track that has any. */
function byTrack(doc: ClipDoc, refs: readonly KeyRef[]) {
  const out = new Map<string, { readonly ref: TrackRef; readonly times: Set<string> }>();
  for (const { section, id, time } of refs) {
    const at = keyOf(time);
    if (!Object.hasOwn(tracksOf(doc, section)[id]?.keys ?? {}, at)) {
      throw invalid(`${section} "${id}" has no key at ${at}`);
    }
    const name = `${section}/${id}`;
    const entry = out.get(name) ?? { ref: { section, id }, times: new Set<string>() };
    entry.times.add(at);
    out.set(name, entry);
  }
  return [...out.values()];
}

/** Gives the chosen keys new times. They replace keys that are in their way, except each other. */
function retime(
  doc: ClipDoc,
  refs: readonly KeyRef[],
  timeOf: (seconds: number) => number,
  valueOf: (value: JsonValue, track: TrackRef) => JsonValue = (value) => value,
): ClipDoc {
  let next = doc;
  for (const { ref, times } of byTrack(doc, refs)) {
    const { keys } = tracksOf(doc, ref.section)[ref.id] as AnyTrack;
    const moved = [...times]
      .map(Number)
      .sort((a, b) => a - b)
      .map((at) => ({ from: String(at), to: keyOf(timeOf(at)) }));
    const inWay = (at: string) => moved.some(({ to }) => Math.abs(Number(to) - Number(at)) < APART);
    const out: Record<string, JsonValue> = {};
    for (const at of sortedKeys(keys)) {
      if (!times.has(at) && !inWay(at)) out[at] = keys[at] as JsonValue;
    }
    moved.forEach(({ from, to }, i) => {
      const before = moved[i - 1];
      if (before && Number(to) - Number(before.to) < APART) {
        throw invalid(`${ref.section} "${ref.id}": two keys would be at ${to}`);
      }
      out[to] = valueOf(keys[from] as JsonValue, ref);
    });
    next = withKeys(next, ref, out);
  }
  return next;
}

/**
 * Sets the key of a track at a time, as the value is written in a file: `12`, or `{ value: 12, ease: "smooth" }`.
 * A property track is created when it does not exist; other tracks need settings first, so they must exist.
 */
export function insertKey(doc: ClipDoc, at: KeyRef, value: JsonValue): ClipDoc {
  if (!(at.time >= 0 && at.time < Infinity)) {
    throw invalid(`a key cannot be at ${at.time} seconds`);
  }
  const track = tracksOf(doc, at.section)[at.id];
  if (!track && at.section !== "tracks") {
    throw invalid(`there is no track "${at.id}" in ${at.section}`);
  }
  const time = keyOf(at.time);
  return withKeys(doc, at, { ...without(track?.keys ?? {}, time), [time]: value });
}

/**
 * Sets the values of several properties at a time, by their track, as an editor does while it records. Keys that are
 * there already keep their ease and handles.
 */
export function recordKeys(
  doc: ClipDoc,
  time: number,
  values: Readonly<Record<string, JsonValue>>,
): ClipDoc {
  let next = doc;
  for (const [id, value] of Object.entries(values)) {
    const known = tracksOf(next, "tracks")[id]?.keys[keyOf(time)];
    const key = isObject(known) ? { ...known, value } : value;
    next = insertKey(next, { section: "tracks", id, time }, key);
  }
  return next;
}

export function deleteKeys(doc: ClipDoc, refs: readonly KeyRef[]): ClipDoc {
  let next = doc;
  for (const { ref, times } of byTrack(doc, refs)) {
    const { keys } = tracksOf(doc, ref.section)[ref.id] as AnyTrack;
    const left = Object.entries(keys).filter(([at]) => !times.has(at));
    next = withKeys(next, ref, Object.fromEntries(left));
  }
  return next;
}

/** Moves keys by `seconds`, all by the same: the whole selection stops when its first key is at 0. */
export function moveKeys(doc: ClipDoc, refs: readonly KeyRef[], seconds: number): ClipDoc {
  if (!Number.isFinite(seconds)) throw invalid(`keys cannot move by ${seconds}`);
  const by = Math.max(seconds, -Math.min(...refs.map((ref) => ref.time)));
  return retime(doc, refs, (time) => time + by);
}

/** Moves keys away from `pivot` by `factor`, or towards it below 1, with the lengths of their Bezier handles. */
export function scaleKeys(
  doc: ClipDoc,
  refs: readonly KeyRef[],
  pivot: number,
  factor: number,
): ClipDoc {
  if (!(factor > 0 && factor < Infinity && Number.isFinite(pivot))) {
    throw invalid(`keys cannot be scaled by ${factor} around ${pivot}`);
  }
  const timeOf = (time: number) => pivot + (time - pivot) * factor;
  const first = Math.min(...refs.map((ref) => ref.time));
  if (round(timeOf(first)) < 0) {
    throw invalid(`scaling would put the key at ${first} before the start`);
  }
  const handle = (h: KeyHandle): KeyHandle => ({ ...h, time: round(h.time * factor) });
  return retime(doc, refs, timeOf, (value, { section }) => {
    // The payload of an event may have fields of the same names.
    if (section !== "tracks") return value;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    const key = value as { readonly in?: KeyHandle; readonly out?: KeyHandle };
    return {
      ...value,
      ...(key.in && { in: handle(key.in) }),
      ...(key.out && { out: handle(key.out) }),
    } as JsonValue;
  });
}
