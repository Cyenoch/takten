import { AnimationPart, AnimationPlayer, AnimationStateMachine } from "@takten/animation";
import {
  compileClip,
  normalizeClip,
  insertKey,
  unknownSequences,
  type AnimationSchema,
  type ClipDoc,
  type KeyRef,
  type MachineDoc,
  type MotionDoc,
  type TrackRef,
} from "@takten/animation/documents";
import {
  blendOf,
  KEY_EASES,
  parseTrackPath,
  TRACK_SECTIONS,
  trackPath,
  type TrackPath,
} from "@takten/animation/editing";
import { Assets } from "@takten/assets";
import type { CommandCall } from "@takten/commands";
import type { App } from "@takten/core";
import {
  DocumentError,
  isObject,
  own,
  type JsonValue,
  type ResolvedDocument,
  type ResolvedEntity,
  type ScalarFieldType,
} from "@takten/scene";
import { easeNames } from "@takten/tween";

import type { Problem } from "../../client/editor";
import { issueReason } from "../../client/issues";

type Entities = ResolvedDocument["entities"];

const isAnimated = ({ components }: ResolvedEntity): boolean =>
  AnimationStateMachine.name in components || AnimationPlayer.name in components;

/** The closest entity above it that plays clips. */
function ownerOf(entities: Entities, id: string): string | null {
  let at = entities.get(id)?.parent ?? null;
  while (at !== null) {
    const entity = entities.get(at);
    if (!entity) return null;
    if (isAnimated(entity)) return at;
    at = entity.parent;
  }
  return null;
}

/**
 * The entity whose clips are to be shown for a selection. `open` is the one that has a clip open: it stays as long as
 * only its own parts are selected, even those that play clips themselves, or nothing is.
 */
export function rootFor(
  entities: Entities,
  selection: readonly string[],
  open: string | null,
): string | null {
  const now = open === null ? undefined : entities.get(open);
  const stays = now !== undefined && isAnimated(now);
  if (stays && selection.every((id) => id === open || ownerOf(entities, id) === open)) return open;
  const roots = new Set(
    selection.map((id) => {
      const entity = entities.get(id);
      return entity && isAnimated(entity) ? id : ownerOf(entities, id);
    }),
  );
  const [root = null] = roots;
  return roots.size === 1 ? root : null;
}

const clipsIn = (motion: MotionDoc): readonly string[] => {
  if (motion.clip !== undefined) return [motion.clip];
  if (motion.blend) return Object.values(motion.blend.points).flatMap(clipsIn);
  return [...clipsIn(motion.add.base), ...clipsIn(motion.add.delta)];
};

/** The clips an entity can play, as far as its components and state machines say. */
export function clipsOf(
  { components }: ResolvedEntity,
  machineOf: (name: string) => MachineDoc | undefined,
): readonly string[] {
  const clips = new Set<string>();
  const machines = new Set<string>();
  const visit = (name: string) => {
    if (machines.has(name)) return;
    machines.add(name);
    for (const state of Object.values(machineOf(name)?.states ?? {})) {
      if (state.machine !== undefined) visit(state.machine);
      else for (const clip of clipsIn(state)) clips.add(clip);
    }
  };
  const machine = own(components, AnimationStateMachine.name);
  const player = own(components, AnimationPlayer.name);
  if (typeof machine?.["machine"] === "string") visit(machine["machine"]);
  for (const name of [player?.["clip"], player?.["reset"], machine?.["reset"]]) {
    if (typeof name === "string" && name !== "") clips.add(name);
  }
  return [...clips];
}

/** Entities by the names that tracks of a clip on `root` have for them, from top to bottom; `root` itself is "". */
export function partsOf(entities: Entities, root: string): ReadonlyMap<string, string> {
  const children = new Map<string, ResolvedEntity[]>();
  for (const entity of entities.values()) {
    if (entity.parent === null) continue;
    const list = children.get(entity.parent);
    if (list) list.push(entity);
    else children.set(entity.parent, [entity]);
  }
  const parts = new Map([["", root]]);
  const visit = (id: string) => {
    for (const child of children.get(id) ?? []) {
      const name = own(child.components, AnimationPart.name)?.["id"];
      if (typeof name === "string" && name !== "" && !parts.has(name)) parts.set(name, child.id);
      if (!isAnimated(child)) visit(child.id);
    }
  };
  visit(root);
  return parts;
}

/** A name for a part that `parts` does not have: that of the entity, with a number if it is taken. */
export function newPartName(parts: ReadonlyMap<string, string>, entity: string): string {
  const name = entity.slice(entity.lastIndexOf("/") + 1);
  let n = 1;
  const numbered = () => (n === 1 ? name : `${name}-${n}`);
  while (parts.has(numbered())) n++;
  return numbered();
}

/** An import wrote it and would write it again. */
export const isImported = ({ imported }: ClipDoc, { section, id }: TrackRef): boolean =>
  section === "tracks" && Object.hasOwn(imported?.tracks ?? {}, id);

/**
 * What commands by hand become while the clip shows: what it has a track for becomes a key at `time`, and the rest goes
 * where it always goes. Changes of tracks that an import wrote are left out, and `refused` hears of them.
 */
export function recordInto(
  commands: readonly CommandCall[],
  into: {
    /** Scene or prefab. */
    readonly file: string;
    readonly clipFile: string;
    readonly doc: ClipDoc;
    readonly time: number;
    /** Name of the part that an entity is. */
    readonly partOf: (entity: string) => string | undefined;
    readonly refused: () => void;
  },
): readonly CommandCall[] {
  const { file, clipFile, doc, time } = into;
  const values: Record<string, JsonValue> = {};
  const rest = commands.flatMap((command): CommandCall[] => {
    if (command.name !== "component.set") return [command];
    const input = command.input as {
      readonly file: string;
      readonly entity: string;
      readonly component: string;
      readonly fields: Readonly<Record<string, JsonValue>>;
    };
    const part = input.file === file ? into.partOf(input.entity) : undefined;
    if (part === undefined) return [command];
    const { component } = input;
    const fields: Record<string, JsonValue> = {};
    let isRecorded = false;
    for (const [field, value] of Object.entries(input.fields)) {
      const id = trackPath({ part, component, field });
      if (!own(doc.tracks, id)) {
        fields[field] = value;
        continue;
      }
      isRecorded = true;
      if (isImported(doc, { section: "tracks", id })) into.refused();
      else values[id] = value;
    }
    if (!isRecorded) return [command];
    return Object.keys(fields).length === 0 ? [] : [{ ...command, input: { ...input, fields } }];
  });
  if (Object.keys(values).length === 0) return rest;
  return [...rest, { name: "clip.record", input: { file: clipFile, time, values } }];
}

/** The commands that make one clip of another: each track that differs is set as a whole. */
export function changesOf(file: string, before: ClipDoc, after: ClipDoc): readonly CommandCall[] {
  const set = (path: readonly string[], value: unknown): CommandCall => ({
    name: "data.set",
    input: { file, path, ...(value !== undefined && { value: value as JsonValue }) },
  });
  const tracks = TRACK_SECTIONS.flatMap((section): CommandCall[] => {
    const [old, next] = [before[section], after[section]];
    if (old === next) return [];
    if (!old || !next) return [set([section], next)];
    return [...new Set([...Object.keys(old), ...Object.keys(next)])]
      .filter((id) => old[id] !== next[id])
      .map((id) => set([section, id], next[id]));
  });
  const settings = (["length", "loop"] as const)
    .filter((key) => before[key] !== after[key])
    .map((key) => set([key], after[key]));
  return [...settings, ...tracks];
}

const keysOf = (doc: ClipDoc, { section, id }: TrackRef): Readonly<Record<string, JsonValue>> =>
  ((own(doc[section] as never, id) as { readonly keys?: never } | undefined)?.keys ??
    {}) as Readonly<Record<string, JsonValue>>;

/** The key as it is in the file; undefined if there is none. */
export const keyAt = (doc: ClipDoc, { time, ...track }: KeyRef): JsonValue | undefined =>
  own(keysOf(doc, track), String(time));

const known = new WeakMap<object, readonly number[]>();

/** Times of the keys of a track, in order. */
export function timesOf(doc: ClipDoc, track: TrackRef): readonly number[] {
  const keys = keysOf(doc, track);
  let times = known.get(keys);
  if (!times) {
    times = Object.keys(keys)
      .map(Number)
      .sort((a, b) => a - b);
    known.set(keys, times);
  }
  return times;
}

export const allKeys = (doc: ClipDoc): readonly KeyRef[] =>
  TRACK_SECTIONS.flatMap((section) =>
    Object.keys(doc[section] ?? {}).flatMap((id) =>
      timesOf(doc, { section, id }).map((time) => ({ section, id, time })),
    ),
  );

export interface CopiedTrack extends TrackRef {
  /** The track without its keys. */
  readonly settings: Readonly<Record<string, JsonValue>>;
  /** With seconds from the first key that was copied. */
  readonly keys: readonly (readonly [seconds: number, value: JsonValue])[];
}

export function copyKeys(doc: ClipDoc, refs: readonly KeyRef[]): readonly CopiedTrack[] {
  const start = Math.min(...refs.map(({ time }) => time));
  const tracks = new Map<string, CopiedTrack>();
  for (const ref of refs) {
    const value = keyAt(doc, ref);
    if (value === undefined) continue;
    const { section, id, time } = ref;
    const name = `${section}/${id}`;
    const { keys: _, ...settings } = own(doc[section] as never, id) as unknown as Record<
      string,
      JsonValue
    >;
    const track = tracks.get(name) ?? { section, id, settings, keys: [] };
    tracks.set(name, { ...track, keys: [...track.keys, [time - start, value]] });
  }
  return [...tracks.values()];
}

export const roundTime = (seconds: number): number => Math.round(seconds * 1e6) / 1e6;

/** Puts them at a time, with tracks that the clip does not have. Those that an import wrote are left out. */
export function pasteKeys(
  doc: ClipDoc,
  copied: readonly CopiedTrack[],
  time: number,
): { readonly doc: ClipDoc; readonly keys: readonly KeyRef[] } {
  let next = doc;
  const refs: KeyRef[] = [];
  for (const { section, id, settings, keys } of copied) {
    if (isImported(doc, { section, id })) continue;
    for (const [after, value] of keys) {
      const ref = { section, id, time: roundTime(time + after) };
      refs.push(ref);
      if (own(next[section] as never, id) !== undefined) next = insertKey(next, ref, value);
      else {
        const track = { ...settings, keys: { [String(ref.time)]: value } };
        next = withRoom({ ...next, [section]: { ...next[section], [id]: track } }, [ref]);
      }
    }
  }
  return { doc: next, keys: refs };
}

export interface ClonedKeyEntry {
  readonly key: KeyRef;
  readonly value: JsonValue;
}

/**
 * Clones `refs` to `time + seconds` without deleting the original keys in `doc`.
 * Preserves each key's value and easing curve and expands `doc.length` when needed.
 */
export function cloneKeys(
  doc: ClipDoc,
  refs: readonly KeyRef[],
  seconds: number,
): {
  readonly doc: ClipDoc;
  readonly keys: readonly KeyRef[];
  readonly entries: readonly ClonedKeyEntry[];
} {
  if (Math.abs(seconds) < 1e-6 || refs.length === 0) {
    return { doc, keys: [], entries: [] };
  }
  let next = doc;
  const keys: KeyRef[] = [];
  const entries: ClonedKeyEntry[] = [];
  for (const ref of refs) {
    if (isImported(doc, ref)) continue;
    const raw = keyAt(doc, ref);
    if (raw === undefined) continue;
    const targetTime = roundTime(ref.time + seconds);
    if (targetTime < 0) continue;
    const value = structuredClone(raw);
    const targetKey: KeyRef = { section: ref.section, id: ref.id, time: targetTime };
    next = insertKey(next, targetKey, value);
    keys.push(targetKey);
    entries.push({ key: targetKey, value });
  }
  return { doc: next, keys, entries };
}

export interface KeyEaseInfo {
  readonly keys: readonly KeyRef[];
  readonly options: readonly string[];
  readonly current: string | null;
}

/** Formats an interpolation/easing identifier as a readable English title. */
export function easeOptionLabel(ease: string): string {
  switch (ease) {
    case "linear":
      return "Linear";
    case "step":
      return "Step";
    case "smooth":
      return "Smooth";
    case "bezier":
      return "Bezier";
    default: {
      const match = /^([a-z]+)(InOut|OutIn|In|Out)$/.exec(ease);
      if (!match) return ease;
      const [, family, ends] = match;
      const cap = family!.charAt(0).toUpperCase() + family!.slice(1);
      const endLabel = ends === "InOut" ? "In Out" : ends === "OutIn" ? "Out In" : ends!;
      return `${cap} ${endLabel}`;
    }
  }
}

/** Computes available easing options and shared current ease for editable smooth property keys. */
export function keyEaseInfo(
  doc: ClipDoc,
  keys: readonly KeyRef[],
  typeOf: (path: TrackPath) => ScalarFieldType | undefined,
): KeyEaseInfo | null {
  const editable = keys.filter((ref) => !isImported(doc, ref));
  if (editable.length === 0) return null;
  const paths = editable.map((ref) =>
    ref.section === "tracks" ? parseTrackPath(ref.id) : undefined,
  );
  if (paths.some((p) => p === undefined)) return null;
  const types = paths.map((p) => typeOf(p as TrackPath));
  if (types.some((t) => !t || blendOf(t) === "discrete")) return null;

  const isColor = types.some((t) => t?.kind === "color");
  const eases = new Set(
    editable.map((ref) => {
      const key = keyAt(doc, ref);
      return String((isObject(key) && own(key, "ease")) || doc.tracks?.[ref.id]?.ease || "linear");
    }),
  );
  const current = eases.size === 1 ? ([...eases][0] ?? "linear") : null;
  const allowed = KEY_EASES.filter(
    (name) => !(name === "bezier" && current !== name) && !(isColor && name === "smooth"),
  );
  const ordered = [
    ...["linear", "step", "smooth", ...easeNames.filter((n) => n !== "linear")].filter((id) =>
      allowed.includes(id as never),
    ),
    ...allowed.filter(
      (id) =>
        id !== "linear" && id !== "step" && id !== "smooth" && !easeNames.includes(id as never),
    ),
  ];
  return { keys: editable, options: ordered, current };
}

/** Applies an easing curve to every key in `keys`, returning the updated `ClipDoc`. */
export function withKeysEase(doc: ClipDoc, keys: readonly KeyRef[], ease: string): ClipDoc {
  return keys.reduce((now, ref) => {
    const key = keyAt(now, ref);
    if (key === undefined) return now;
    const { ease: _, ...rest } = isObject(key) ? key : { value: key as JsonValue };
    return insertKey(now, ref, { ...rest, ease });
  }, doc);
}

/** A clip with a length of its own gets longer if keys need it. */
export function withRoom(doc: ClipDoc, keys: readonly KeyRef[]): ClipDoc {
  if (doc.length === undefined) return doc;
  return { ...doc, length: Math.max(doc.length, ...keys.map(({ time }) => time)) };
}

/** Pictures for each second; undefined if they do not follow each other evenly. */
export function pictureRate(times: readonly number[]): number | undefined {
  const [first = 0, second] = times;
  if (second === undefined) return undefined;
  const gap = ((times.at(-1) as number) - first) / (times.length - 1);
  const isEven = times.every((time, i) => Math.abs(time - (first + i * gap)) < 2e-5);
  return isEven ? Math.round(1000 / gap) / 1000 : undefined;
}

/** Makes `pictures` the whole track, evenly from `start` on. The last one is shown as long as the others. */
export function withPictures(
  doc: ClipDoc,
  id: string,
  start: number,
  pictures: readonly string[],
  rate: number,
): ClipDoc {
  const old = timesOf(doc, { section: "tracks", id });
  const oldRate = pictureRate(old);
  const keys = Object.fromEntries(
    pictures.map((picture, i) => [roundTime(start + i / rate), picture]),
  );
  const next = { ...doc, tracks: { ...doc.tracks, [id]: { keys } } };
  const end = roundTime(start + pictures.length / rate);
  // A clip that ended with the pictures still does.
  const oldEnd = oldRate === undefined ? undefined : (old.at(-1) as number) + 1 / oldRate;
  const endsWithThem = oldEnd !== undefined && Math.abs((doc.length ?? 0) - oldEnd) < 2e-5;
  const others = allKeys(next).filter((ref) => ref.section !== "tracks" || ref.id !== id);
  const least = endsWithThem ? Math.max(0, ...others.map(({ time }) => time)) : (doc.length ?? 0);
  return { ...next, length: Math.max(least, end) };
}

/** Whether a key is at the time, or so close that nobody could tell the two apart. */
export const closeTime = (
  times: readonly number[],
  time: number,
  stepDt: number,
): number | undefined => times.find((at) => Math.abs(at - time) < stepDt / 10);

/**
 * Where the playhead goes for a time: a step, or the end, which need not be one. If a key is almost there, then to that
 * key, so that a change does not add another one beside it.
 */
export function snapPlayhead(
  seconds: number,
  stepDt: number,
  length: number,
  times: readonly number[],
): number {
  const step = roundTime(Math.round(seconds / stepDt) * stepDt);
  const at = step > length || Math.abs(length - seconds) < Math.abs(step - seconds) ? length : step;
  return Math.min(length, Math.max(0, closeTime(times, at, stepDt) ?? at));
}

const unescape = (segment: string) => segment.replaceAll("~1", "/").replaceAll("~0", "~");

/** Located issues in a clip that only the compiler or running app can know. */
export function clipProblems(
  file: string,
  doc: ClipDoc,
  schema: AnimationSchema,
  app: App | null,
): readonly Problem[] {
  const issues: Problem[] = [];
  try {
    if (doc.model) normalizeClip(doc, file, schema);
    else compileClip(doc, file, schema);
  } catch (error) {
    if (!(error instanceof DocumentError)) throw error;
    for (const issue of error.issues) issues.push({ ...issue, severity: "error" });
  }
  const assets = app?.tryGet(Assets);
  if (assets) {
    for (const issue of unknownSequences(doc, file, (name) => assets.hasSequence(name))) {
      issues.push({ ...issue, severity: "error" });
    }
  }
  return issues;
}

/** Issues of a clip grouped by timeline row id, in the language of the editor. */
export function rowIssues(problems: readonly Problem[]): ReadonlyMap<string, string> {
  const byRow = new Map<string, Set<string>>();
  for (const problem of problems) {
    const [section, id] = problem.path.split("/").slice(1).map(unescape);
    if (!section || !id) continue;
    const row = `${section}/${id}`;
    const list = byRow.get(row) ?? new Set<string>();
    list.add(issueReason(problem));
    byRow.set(row, list);
  }
  return new Map([...byRow].map(([row, lines]) => [row, [...lines].join("\n")]));
}
