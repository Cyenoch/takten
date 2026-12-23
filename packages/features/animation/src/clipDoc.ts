import type { AnyDataComponentDef, AnyEventDef, EntityId, EventDef } from "@takten/ecs";
import {
  DocumentError,
  animationWriteError,
  isObject,
  normalizeField,
  own,
  sortedKeys,
  stringifyCanonical,
  type ComponentRegistry,
  type FieldType,
  type JsonObject,
  type JsonValue,
  type ScalarFieldType,
} from "@takten/scene";
import type { ParticlePriority } from "@takten/particles";
import { easeNames, type EaseName, type PropertyPath } from "@takten/tween";

import { parseTrackPath } from "./clip";
import type { Blend } from "./data";
import type { ModelBindingDoc } from "./modelData";
import { DocReader, type Section } from "./reader";
import { LOOP_MODES, type LoopMode } from "./time";

/** How a value gets from its key to the next one. `smooth` follows the neighbouring keys (Catmull-Rom). */
export type KeyEase = EaseName | "step" | "smooth" | "bezier";
export const KEY_EASES: readonly KeyEase[] = [...easeNames, "step", "smooth", "bezier"];

/** Bezier handle, relative to its key: seconds and value. */
export interface KeyHandle {
  readonly time: number;
  readonly value: number;
}

export interface KeyDoc<T> {
  readonly value: T;
  /** Until the next key; defaults to the track's `ease`. */
  readonly ease?: KeyEase;
  /** Used when the segment before this key is `bezier`; `time` is <= 0. */
  readonly in?: KeyHandle;
  /** Used when the segment after this key is `bezier`; `time` is >= 0. */
  readonly out?: KeyHandle;
}

/** Keys by their time in seconds. */
export type Timeline<T> = { readonly [seconds: number]: T };

export interface TrackDoc<T = number | boolean | string> {
  readonly keys: Timeline<T | KeyDoc<T>>;
  /** Default `linear`. */
  readonly ease?: KeyEase;
  /** Angles: turn the shorter way round between keys. Without it a key of `2 * PI` is a full turn. */
  readonly shortest?: boolean;
}

/** Plays texture sequences on `Sprite.texture`. */
export interface SpriteTrackDoc {
  /** Name of the `AnimationPart`; "" (the default) is the animated entity itself. */
  readonly part?: string;
  readonly keys: Timeline<{
    /** Name given to `assets.defineSequence`. */
    readonly sequence: string;
    /** Default 12. */
    readonly fps?: number;
    readonly loop?: boolean;
  }>;
}

export interface EventTrackDoc<TName extends string = string, TPayload = JsonObject> {
  readonly event: TName;
  readonly direction?: "forward" | "reverse" | "both";
  /** Whose id the event's `entity` gets. */
  readonly part?: string;
  readonly keys: Timeline<TPayload>;
}

export interface SoundTrackDoc {
  /** Where the sound comes from. */
  readonly part?: string;
  /** Name of an audio bus; default `sfx`. */
  readonly bus?: string;
  /** Heard everywhere at full volume instead of at the part's position. */
  readonly flat?: boolean;
  /**
   * Fades its sounds out when the clip ends, is paused or gives way to another one, or when the entity is gone, e.g.
   * for a charge that can be interrupted. In a state machine the state counts, not the clip. Without it they play to
   * their end. Starting the same clip again does not count.
   */
  readonly stopWithClip?: boolean;
  /** Sound path, or a path with settings. */
  readonly keys: Timeline<
    | string
    | {
        readonly sound: string;
        readonly volume?: number;
        readonly pitch?: number;
        /** Seconds into the file to start at. */
        readonly from?: number;
        /** Seconds of the file to play; default: up to its end. */
        readonly duration?: number;
      }
  >;
}

/** Plays particle effects at a part, turned and scaled like it. They stay where they started. */
export interface EffectTrackDoc {
  readonly part?: string;
  /** Name of a render layer; default: the first one. */
  readonly layer?: string;
  readonly zIndex?: number;
  /** On top of the scale of the part. */
  readonly scale?: number;
  /** Default: the one of the effect. */
  readonly priority?: ParticlePriority;
  /** Paths of effects that do not loop, e.g. `fx/dust.particle.json`. */
  readonly keys: Timeline<string>;
}

/** Starts clips on the `AnimationPlayer` of a part. */
export interface ClipTrackDoc {
  readonly part: string;
  /** Clip name; "" stops the part's player. */
  readonly keys: Timeline<string>;
}

/** Named callbacks for presentation playback. */
export interface MarkerTrackDoc {
  readonly part?: string;
  readonly keys: Timeline<string>;
}

/** The parts of a clip that have tracks. */
export const TRACK_SECTIONS = [
  "tracks",
  "sprites",
  "events",
  "markers",
  "sounds",
  "effects",
  "clips",
] as const;
export type TrackSection = (typeof TRACK_SECTIONS)[number];

const EFFECT_PRIORITIES: readonly ParticlePriority[] = ["impact", "secondary", "ambient"];

/** What `@takten/media/aseprite` has put into a clip, so that its next import knows its own work. Games do not get it. */
export interface ClipImport {
  /** Seconds. */
  readonly length: number;
  /** Property tracks, with a hash of what the import wrote. */
  readonly tracks?: { readonly [path: string]: string };
  /** Frames of the drawing by the time in seconds at which they start, with a hash of their pixels. */
  readonly frames?: { readonly [seconds: number]: string };
}

/**
 * An animation as written in a file. Objects keyed by id or time instead of arrays, like every document, so
 * edits merge. Property tracks are keyed by path: `Transform2D.x`, or `arm:Transform2D.x` for the part `arm`.
 */
export interface ClipDoc {
  readonly model?: ModelBindingDoc;
  /** Seconds; default: the time of the last key. At least one step. */
  readonly length?: number;
  /** Default `none`. */
  readonly loop?: LoopMode;
  /** Seconds of crossfade from particular clips, by their names, in place of `AnimationPlayer.fade`. */
  readonly fadeFrom?: { readonly [clip: string]: number };
  readonly tracks?: { readonly [path: string]: TrackDoc };
  readonly sprites?: { readonly [id: string]: SpriteTrackDoc };
  readonly events?: { readonly [id: string]: EventTrackDoc };
  readonly markers?: { readonly [id: string]: MarkerTrackDoc };
  readonly sounds?: { readonly [id: string]: SoundTrackDoc };
  readonly effects?: { readonly [id: string]: EffectTrackDoc };
  readonly clips?: { readonly [id: string]: ClipTrackDoc };
  readonly imported?: ClipImport;
}

/** Events a clip may send name the entity they are about. */
export type AnimationEventDef = EventDef<string, { entity: EntityId }>;

// ---- Typed builder ----

type OnPart<TPath extends string> = TPath | `${string}:${TPath}`;

type TypedTracks<C extends AnyDataComponentDef> = {
  readonly [P in OnPart<PropertyPath<C>>]?: TrackDoc<number | string>;
} & { readonly [P in OnPart<PropertyPath<C, "bool">>]?: TrackDoc<boolean> };

type TypedEventTrack<E extends AnyEventDef> =
  E extends EventDef<infer TName, infer TPayload>
    ? EventTrackDoc<TName, Partial<Omit<TPayload, "entity">>>
    : never;

export interface TypedClipDoc<C extends AnyDataComponentDef, E extends AnyEventDef> extends Omit<
  ClipDoc,
  "tracks" | "events"
> {
  readonly tracks?: TypedTracks<C>;
  readonly events?: { readonly [id: string]: TypedEventTrack<E> };
}

/**
 * Returns a function that writes clips in TypeScript. Property paths, value types, event names and payloads are
 * checked against the given definitions; the result is the same document a file holds.
 *
 *     const clip = clipBuilder({ components: [Transform2D], events: [HitboxOn] });
 *     const swing = clip({ tracks: { "arm:Transform2D.rotation": { keys: { 0: 0, 0.2: 1.5 } } } });
 */
export function clipBuilder<
  const C extends readonly AnyDataComponentDef[],
  const E extends readonly AnimationEventDef[] = [],
>(_uses: {
  readonly components: C;
  readonly events?: E;
}): (doc: TypedClipDoc<C[number], E[number]>) => ClipDoc {
  return (doc) => doc as ClipDoc;
}

// ---- Reading and writing files ----

/** What clips may refer to: the project's registry, and the events that `animationPlugin` gets. */
export interface AnimationSchema {
  readonly registry: ComponentRegistry;
  readonly events?: readonly AnimationEventDef[];
}

/** Angles and colours are the fields registered as such. Names, paths, flags and bits only switch. */
export function blendOf(type: ScalarFieldType): Blend {
  if (type.kind === "color") return "color";
  if (type.kind !== "number" && type.kind !== "integer") return "discrete";
  return type.angle ? "angle" : "number";
}

/** Type of the field that a track path names. */
export function trackType(registry: ComponentRegistry, path: string): FieldType | undefined {
  const at = parseTrackPath(path);
  return at && registry.get(at.component)?.fields.get(at.field);
}

function trackFieldType(
  reader: DocReader,
  path: readonly string[],
  name: string,
  components: ComponentRegistry,
): ScalarFieldType | undefined {
  const track = parseTrackPath(name);
  if (!track) {
    reader.fail(path, `expected a path such as "Transform2D.x" or "arm:Transform2D.x"`);
    return undefined;
  }
  const component = components.get(track.component);
  const type = component?.fields.get(track.field);
  const denied = animationWriteError(component?.labels.get(track.field));
  if (!component) reader.fail(path, `unknown component "${track.component}"`);
  else if (!type) reader.fail(path, `${track.component} has no field "${track.field}"`);
  else if (denied) reader.fail(path, `${track.component}.${track.field}: ${denied}`);
  else if (type.kind === "entity" || type.kind === "list") {
    reader.fail(path, `${track.component}.${track.field} cannot be animated`);
  } else return type;
  return undefined;
}

function readHandle(key: Section, name: "in" | "out"): void {
  if (!key.has(name)) return;
  const handle = key.reader.section([...key.path, name], key.source[name], ["time", "value"]);
  if (name === "in") handle.number("time", undefined, -Infinity, 0);
  else handle.number("time", undefined, 0);
  handle.number("value");
  key.out[name] = handle.out;
}

function exampleValueFor(type: ScalarFieldType): string {
  switch (type.kind) {
    case "boolean":
      return "true";
    case "integer":
      return "1";
    case "color":
      return type.alpha ? '"#ff8800ff"' : '"#ff8800"';
    case "asset":
      return JSON.stringify(`path/to.${type.asset}`);
    case "enum":
      return type.names
        ? JSON.stringify(`<${type.names}>`)
        : JSON.stringify(sortedKeys(type.values)[0] ?? "value");
    case "flags":
      return JSON.stringify(`<${type.names}>`);
    default:
      return "0";
  }
}

function readTrack(section: Section, type: ScalarFieldType): JsonValue {
  const { reader } = section;
  const discrete = blendOf(type) === "discrete";
  const exampleValue = exampleValueFor(type);
  const trackExample = `{ "keys": { "0": ${exampleValue} } }`;
  const trackEase = section.choice("ease", KEY_EASES, "linear");
  section.flag("shortest");
  if (discrete) {
    for (const name of ["ease", "shortest"]) {
      if (section.has(name)) {
        section.fail(name, "this field switches at its keys and cannot use ease or shortest");
      }
    }
  }
  section.timeline((path, raw) => {
    const value = (at: readonly string[], v: JsonValue | undefined) => {
      if (type.kind === "boolean" && typeof v !== "boolean") {
        reader.fail(
          at,
          `expected boolean true or false (numeric 0/1 keyframes are not supported; e.g. ${trackExample}), got ${JSON.stringify(v)}`,
        );
        return undefined;
      }
      if (
        (type.kind === "number" || type.kind === "integer") &&
        (typeof v !== "number" || !Number.isFinite(v))
      ) {
        reader.fail(
          at,
          `expected a finite ${type.kind === "integer" ? "integer" : "number"} keyframe value (e.g. ${trackExample}), got ${JSON.stringify(v)}`,
        );
        return undefined;
      }
      return normalizeField(type, v, "full", (message) => reader.fail(at, message));
    };
    if (!isObject(raw)) return value(path, raw);
    const key = reader.section(
      path,
      raw,
      discrete ? ["value"] : ["value", "ease", "in", "out"],
      discrete
        ? (name) =>
            `unexpected key "${name}"; discrete fields switch at each key and only support "value"`
        : undefined,
    );
    if (!Object.hasOwn(raw, "value")) {
      reader.fail(
        path,
        `keyframe object must have a "value" field (e.g. { "value": ${exampleValue} } or ${exampleValue} directly)`,
      );
      return undefined;
    }
    const normalized = value([...path, "value"], raw["value"]);
    key.choice("ease", KEY_EASES, trackEase);
    readHandle(key, "in");
    readHandle(key, "out");
    if (normalized === undefined) return undefined;
    return Object.keys(key.out).length === 0 ? normalized : { ...key.out, value: normalized };
  }, `{ "0": ${exampleValue} }`);
  return section.out;
}

function readEventTrack(section: Section, events: readonly AnimationEventDef[]): JsonValue {
  const { reader } = section;
  section.text("part", "");
  section.choice("direction", ["both", "forward", "reverse"], "both");
  const name = section.text("event");
  const def = events.find((e) => e.name === name);
  if (!def) {
    const known = events.map((e) => e.name).join(", ") || "none";
    section.fail("event", `unknown event "${name}"; animationPlugin({ events }) has ${known}`);
  }
  const sample = (def?.factory() ?? {}) as Readonly<Record<string, unknown>>;
  section.timeline((path, raw) => {
    const payload = reader.object(path, raw);
    if (!def) return payload;
    for (const [field, value] of Object.entries(payload)) {
      const at = [...path, field];
      if (field === "entity") reader.fail(at, `"entity" is filled in when the event is sent`);
      else if (!Object.hasOwn(sample, field)) reader.fail(at, `${name} has no field "${field}"`);
      else if (typeof value !== typeof sample[field] || isObject(value)) {
        reader.fail(at, `expected a ${typeof sample[field]}`);
      }
    }
    return payload;
  }, '{ "0.2": {} }');
  return section.out;
}

function readSoundTrack(section: Section): JsonValue {
  section.text("part", "");
  section.text("bus", "sfx");
  section.flag("flat");
  section.flag("stopWithClip");
  section.timeline((path, raw) => {
    if (typeof raw === "string" && raw !== "") return raw;
    const key = section.reader.section(path, raw, ["sound", "volume", "pitch", "from", "duration"]);
    const sound = key.text("sound");
    key.number("volume", 1, 0);
    key.number("pitch", 1, 0.01);
    key.number("from", 0, 0);
    if (key.has("duration")) key.number("duration", undefined, 0.001);
    return Object.keys(key.out).length === 1 ? sound : key.out;
  }, '{ "0": "sfx/step.mp3" }');
  return section.out;
}

function readEffectTrack(section: Section): JsonValue {
  section.text("part", "");
  if (section.has("layer")) section.text("layer");
  if (section.has("zIndex")) section.number("zIndex");
  section.number("scale", 1, 0);
  if (section.has("priority")) {
    const priority = section.source["priority"] as ParticlePriority;
    if (EFFECT_PRIORITIES.includes(priority)) section.out["priority"] = priority;
    else section.fail("priority", `expected one of ${EFFECT_PRIORITIES.join(", ")}`);
  }
  section.timeline((path, raw) => {
    if (typeof raw === "string" && raw !== "") return raw;
    section.reader.fail(path, "expected the path of an effect");
    return undefined;
  }, '{ "0": "fx/dust.particle.json" }');
  return section.out;
}

function readSpriteTrack(section: Section): JsonValue {
  section.text("part", "");
  section.timeline((path, raw) => {
    const key = section.reader.section(path, raw, ["sequence", "fps", "loop"]);
    key.text("sequence");
    key.number("fps", 12, 0);
    key.flag("loop");
    return key.out;
  }, '{ "0": { "sequence": "walk", "fps": 12 } }');
  return section.out;
}

function readClipTrack(section: Section): JsonValue {
  section.text("part");
  section.timeline((path, raw) => {
    if (typeof raw === "string") return raw;
    section.reader.fail(path, `expected the name of a clip, or "" to stop`);
    return undefined;
  }, '{ "0": "hero/shout.clip.json" }');
  return section.out;
}

function readImport(section: Section): JsonValue {
  const text = (path: readonly string[], _key: string, value: JsonValue) => {
    if (typeof value === "string" && value !== "") return value;
    section.reader.fail(path, "expected a hash");
    return undefined;
  };
  section.number("length", undefined, 0);
  section.map("tracks", text);
  section.map("frames", text);
  return section.out;
}

/**
 * Checks a clip and brings it into canonical form: defaults left out. Throws `DocumentError`. Tracks that are `===` in
 * `previous`, which is canonical, are not read again.
 */
export function normalizeClip(
  raw: unknown,
  file: string,
  schema: AnimationSchema,
  previous?: ClipDoc,
): ClipDoc {
  const reader = new DocReader(file);
  const doc = reader.section([], raw, [
    "length",
    "loop",
    "model",
    "fadeFrom",
    "tracks",
    "sprites",
    "events",
    "markers",
    "sounds",
    "effects",
    "clips",
    "imported",
  ]);
  if (doc.has("length")) doc.number("length", undefined, 0);
  if (doc.has("model")) {
    const model = reader.section(["model"], doc.source["model"], [
      "source",
      "scene",
      "clip",
      "mask",
      "includeDescendants",
      "rootMotion",
    ]);
    model.text("source");
    model.text("clip");
    model.text("scene", "");
    if (model.has("mask")) {
      const mask = model.source["mask"];
      if (
        !Array.isArray(mask) ||
        !mask.length ||
        !mask.every((id) => typeof id === "string" && id.length > 0) ||
        new Set(mask).size !== mask.length
      )
        model.fail("mask", "expected a nonempty list of distinct target IDs");
      else model.out["mask"] = mask;
    }
    if (model.flag("includeDescendants") && !model.has("mask"))
      model.fail("includeDescendants", "requires a mask");
    if (model.has("rootMotion")) {
      const root = reader.section(["model", "rootMotion"], model.source["rootMotion"], [
        "node",
        "x",
        "y",
        "z",
        "yaw",
      ]);
      root.text("node");
      const axes = ["x", "y", "z", "yaw"].map((axis) => root.flag(axis));
      if (!axes.includes(true)) model.fail("rootMotion", "select a translation axis or yaw");
      model.out["rootMotion"] = root.out;
    }
    doc.out["model"] = model.out;
  }
  doc.choice("loop", LOOP_MODES, "none");
  doc.map("fadeFrom", (path, _clip, seconds) => {
    if (typeof seconds === "number" && seconds >= 0) return seconds;
    reader.fail(path, "expected a number of seconds >= 0");
    return undefined;
  });
  const tracks = (
    section: TrackSection,
    read: (path: readonly string[], track: JsonValue, id: string) => JsonValue | undefined,
  ) => {
    const known = (previous?.[section] ?? {}) as unknown as JsonObject;
    doc.map(section, (path, id, track) =>
      own(known, id) === track ? track : read(path, track, id),
    );
  };
  tracks("tracks", (path, track, name) => {
    const type = trackFieldType(reader, path, name, schema.registry);
    if (!type) return undefined;
    const section = reader.trackSection(
      path,
      track,
      ["keys", "ease", "shortest"],
      `{ "keys": { "0": ${exampleValueFor(type)} } }`,
    );
    return section && readTrack(section, type);
  });
  tracks("sprites", (path, track) => {
    const section = reader.trackSection(
      path,
      track,
      ["part", "keys"],
      '{ "keys": { "0": { "sequence": "walk", "fps": 12 } } }',
    );
    return section && readSpriteTrack(section);
  });
  tracks("events", (path, track) => {
    const section = reader.trackSection(
      path,
      track,
      ["event", "part", "keys", "direction"],
      '{ "event": "Hit", "keys": { "0.2": {} } }',
    );
    return section && readEventTrack(section, schema.events ?? []);
  });
  tracks("markers", (path, track) => {
    const marker = reader.trackSection(
      path,
      track,
      ["part", "keys"],
      '{ "keys": { "0.25": "land" } }',
    );
    if (!marker) return undefined;
    marker.text("part", "");
    marker.timeline((at, value) => {
      if (typeof value === "string" && value.trim() !== "") return value;
      reader.fail(at, "expected a marker name");
      return undefined;
    }, '{ "0.25": "land" }');
    return marker.out;
  });
  tracks("sounds", (path, track) => {
    const section = reader.trackSection(
      path,
      track,
      ["part", "bus", "flat", "stopWithClip", "keys"],
      '{ "keys": { "0": "sfx/step.mp3" } }',
    );
    return section && readSoundTrack(section);
  });
  tracks("effects", (path, track) => {
    const section = reader.trackSection(
      path,
      track,
      ["part", "layer", "zIndex", "scale", "priority", "keys"],
      '{ "keys": { "0": "fx/dust.particle.json" } }',
    );
    return section && readEffectTrack(section);
  });
  tracks("clips", (path, track) => {
    const section = reader.trackSection(
      path,
      track,
      ["part", "keys"],
      '{ "part": "face", "keys": { "0": "hero/shout.clip.json" } }',
    );
    return section && readClipTrack(section);
  });
  if (doc.has("imported")) {
    const keys = ["length", "tracks", "frames"];
    doc.out["imported"] = readImport(reader.section(["imported"], doc.source["imported"], keys));
  }
  reader.finish();
  return doc.out as ClipDoc;
}

export function parseJson(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new DocumentError({
      issues: [{ file, path: "", message: `not valid JSON: ${String(error)}` }],
    });
  }
}

export const parseClip = (text: string, file: string, schema: AnimationSchema): ClipDoc =>
  normalizeClip(parseJson(text, file), file, schema);

/** The text of the file; a canonical file that is read and written again does not change. */
export const serializeClip = (doc: ClipDoc, file: string, schema: AnimationSchema): string =>
  stringifyCanonical(normalizeClip(doc, file, schema) as unknown as JsonObject);
