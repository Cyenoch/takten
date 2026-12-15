import {
  isObject,
  jsonPointer,
  stringifyCanonical,
  type JsonObject,
  type JsonValue,
} from "@takten/scene";
import { Effect, Result, Schema } from "effect";

import type { Timeline } from "./timeline";

/** What a drawing says about one clip. */
export interface DrawnClip {
  /** Track path to the picture of each frame that is shown. */
  readonly tracks: Readonly<Record<string, readonly string[]>>;
  readonly timeline: Timeline;
  /** Of each frame that is shown: equal if it looks the same. */
  readonly looks: readonly string[];
}

/** Stays the same in every version of Bun, because clips keep it. */
export const hashOf = (content: string | Uint8Array): string =>
  Bun.SHA256.hash(content, "hex").slice(0, 16);

const seconds = (ms: number): number => Math.round(ms * 1000) / 1_000_000;

const section = (doc: JsonObject, name: string): JsonObject => {
  const value = doc[name];
  return isObject(value) ? value : {};
};

const hashes = Schema.Record(Schema.String, Schema.String).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed({})),
);
/** `ClipImport` of `@takten/animation/documents`. */
const Imported = Schema.Struct({ length: Schema.Finite, tracks: hashes, frames: hashes });
type Imported = (typeof Imported)["Type"];

/**
 * What an import has noted in the clip about its own work. Names and pictures do not say whose a track is: somebody can
 * add one for a part that is called like a layer, and show pictures of the drawing in it.
 */
export function importOf(doc: JsonObject): Imported | undefined {
  if (doc["imported"] === undefined) return undefined;
  const parsed = Schema.decodeUnknownResult(Imported)(doc["imported"], {
    errors: "all",
    onExcessProperty: "error",
  });
  if (Result.isFailure(parsed)) {
    throw new Error(`"imported" is damaged: ${parsed.failure.message}`);
  }
  return parsed.success;
}

/** Whether a clip that an import made has anything that somebody else added or changed. */
export function hasAdditions(doc: JsonObject, { length, tracks }: Imported): boolean {
  const isAsWritten = ([path, track]: [string, JsonValue]) =>
    tracks[path] === hashOf(stringifyCanonical(track));
  return (
    doc["length"] !== length ||
    !Object.entries(section(doc, "tracks")).every(isAsWritten) ||
    Object.keys(doc).some((key) => !["tracks", "length", "loop", "imported"].includes(key))
  );
}

/** For each old frame, the new one that takes its place: the same picture, or else the one at its position. */
function successors(old: readonly string[], next: readonly string[]): number[] {
  const shorter = Math.min(old.length, next.length);
  let before = 0;
  while (before < shorter && old[before] === next[before]) before++;
  let after = 0;
  while (after < shorter - before && old.at(-1 - after) === next.at(-1 - after)) after++;
  const [oldEnd, nextEnd] = [old.length - after, next.length - after];
  return old.map((_, i) => {
    if (i < before) return i;
    if (i >= oldEnd) return i - oldEnd + nextEnd;
    return Math.min(i, Math.max(before, nextEnd - 1), next.length - 1);
  });
}

/** Where a time of the old clip is in the new one. */
function moveTimes(previous: Imported | undefined, next: DrawnClip): (ms: number) => number {
  const old = Object.entries(previous?.frames ?? {})
    .map(([time, look]) => ({ start: Number(time) * 1000, look }))
    .sort((a, b) => a.start - b.start);
  if (!previous || old.length === 0) return (ms) => ms;
  const to = successors(
    old.map(({ look }) => look),
    next.looks,
  );
  const { shown, length } = next.timeline;
  const oldLength = previous.length * 1000;
  return (ms) => {
    if (ms >= oldLength - 0.001) return length + Math.max(0, ms - oldLength);
    const i = Math.max(
      0,
      old.findLastIndex(({ start }) => start <= ms + 0.001),
    );
    const frame = shown[to[i] as number];
    if (!frame) return ms;
    const into = Math.max(0, ms - (old[i]?.start ?? 0));
    // Not into the next frame if this one is shorter now.
    return frame.start + (into < frame.duration ? into : frame.duration - 1);
  };
}

function moveKeys(track: JsonValue, move: (ms: number) => number): JsonValue {
  if (!isObject(track) || !isObject(track["keys"])) return track;
  const keys: Record<string, JsonValue> = {};
  const inOrder = Object.entries(track["keys"]).sort(([a], [b]) => Number(a) - Number(b));
  for (const [time, value] of inOrder) {
    let ms = move(Number(time) * 1000);
    // Two frames became one; both keys stay.
    while (Object.hasOwn(keys, seconds(ms))) ms++;
    keys[seconds(ms)] = value;
  }
  return { ...track, keys };
}

/** The sections of a clip without what the last import wrote. */
function additionsOf(doc: JsonObject, imported: Imported | undefined): JsonObject {
  const { imported: _, tracks: _tracks, ...rest } = doc;
  const added = Object.entries(section(doc, "tracks")).filter(
    ([path]) => !Object.hasOwn(imported?.tracks ?? {}, path),
  );
  return { ...rest, tracks: Object.fromEntries(added) };
}

/** Every text in it, with the keys that lead there. */
function* textsIn(
  value: JsonValue,
  path: readonly string[] = [],
): Generator<[string, readonly string[]]> {
  if (typeof value === "string") yield [value, path];
  else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) yield* textsIn(item, [...path, key]);
  }
}

function drawnTracks({ tracks, timeline }: DrawnClip): [path: string, track: JsonObject][] {
  const keys = (pictures: readonly string[]) =>
    Object.fromEntries(pictures.map((at, i) => [seconds(timeline.shown[i]?.start ?? 0), at]));
  return Object.entries(tracks).map(([path, pictures]) => [path, { keys: keys(pictures) }]);
}

/**
 * What others have added to `previous` and has no place in the next clip. `isGone` says whether a path is a picture that
 * no drawing has now.
 */
export function withoutPlace(
  next: DrawnClip,
  previous: JsonObject,
  isGone: (path: string) => boolean,
): { readonly path: string; readonly message: string }[] {
  const additions = additionsOf(previous, importOf(previous));
  const tracks = section(additions, "tracks");
  const taken = drawnTracks(next).filter(
    ([path, track]) =>
      tracks[path] !== undefined && stringifyCanonical(tracks[path]) !== stringifyCanonical(track),
  );
  const gone = [...textsIn(additions)].filter(([text]) => isGone(text));
  return [
    ...taken.map(([path]) => ({
      path: jsonPointer(["tracks", path]),
      message: `the drawing becomes the track "${path}", but there is one that the import did not write; rename the layer or the part, or delete the track`,
    })),
    ...gone.map(([text, path]) => ({
      path: jsonPointer(path),
      message: `it shows ${text}, which no drawing has any more; choose another one there`,
    })),
  ];
}

/** The document of a clip. What others have added to `previous` stays, on the frame it was on; see `withoutPlace`. */
export function clipDocument(next: DrawnClip, previous: JsonObject): JsonObject {
  const { timeline, looks } = next;
  const imported = importOf(previous);
  const additions = additionsOf(previous, imported);
  const starts = timeline.shown.map(({ start }) => seconds(start));
  const atFrames = (values: readonly string[]): JsonObject =>
    Object.fromEntries(values.map((value, i) => [starts[i], value]));
  const drawn = drawnTracks(next);
  // An equal one that somebody else has added stays theirs.
  const own = drawn.filter(([path]) => !Object.hasOwn(section(additions, "tracks"), path));

  const move = moveTimes(imported, next);
  // Tracks of every type have `keys` by their time.
  const moved = Object.entries(additions).map(([name, entries]): [string, JsonValue] => {
    if (!isObject(entries)) return [name, entries];
    const tracks = Object.entries(entries).map(([id, track]) => [id, moveKeys(track, move)]);
    return [name, Object.fromEntries(tracks) as JsonObject];
  });
  const { loop: _, ...doc } = Object.fromEntries(moved) as JsonObject;
  const length = seconds(timeline.length);
  return {
    ...doc,
    ...(timeline.loop && { loop: "loop" }),
    length,
    tracks: { ...section(doc, "tracks"), ...Object.fromEntries(drawn) },
    imported: {
      length,
      tracks: Object.fromEntries(
        own.map(([path, track]) => [path, hashOf(stringifyCanonical(track))]),
      ),
      frames: atFrames(looks),
    },
  };
}
