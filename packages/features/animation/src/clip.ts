import type { AnyComponentDef, AnyDataComponentDef } from "@takten/ecs";
import type { AssetsApi } from "@takten/assets";
import type { Buses, EmitSoundOptions } from "@takten/audio";
import type { EmitEffectOptions } from "@takten/particles/emit";
import { animationWriteError, nameIndices, type NameList } from "@takten/scene/runtime";
import { Sprite, advanceAnimation, frameAt } from "@takten/sprite";
import type { TweenOutput } from "@takten/tween";

import type { AnimationEventDef, KeyDoc, SoundTrackDoc, SpriteTrackDoc, Timeline } from "./clipDoc";
import { Curve, unwrapAngles, wrapKeys, type CurveKey } from "./curve";
import type { Blend, ClipData, TrackData } from "./data";
import type { ModelBindingData } from "./modelData";
import { validateModelBinding } from "./modelValidation";
import { partId } from "./parts";
import type { Axis } from "./rootMotion";
import { TICKS_PER_STEP, toFadeSteps, toTicks, type LoopMode } from "./time";

export interface TrackPath {
  readonly part: string;
  readonly component: string;
  readonly field: string;
}

/** The path of a track, e.g. `arm:Transform2D.x`; without a part that of the animated entity itself. */
export const trackPath = ({ part, component, field }: TrackPath): string =>
  part === "" ? `${component}.${field}` : `${part}:${component}.${field}`;

export function parseTrackPath(path: string): TrackPath | undefined {
  const match = /^(?:([^:]+):)?([^:.]+)\.([^:.]+)$/.exec(path);
  if (!match) return undefined;
  return { part: match[1] ?? "", component: match[2] as string, field: match[3] as string };
}

/** One field of one part: what tracks of different clips have in common and where the mixed value goes. */
export interface Channel {
  /** As in the document, e.g. `arm:Transform2D.x`. */
  readonly path: string;
  /** Hash of `path`. */
  readonly key: number;
  readonly part: number;
  readonly component: AnyDataComponentDef;
  readonly field: string;
  readonly output: TweenOutput | undefined;
  readonly presentationOutput: TweenOutput | undefined;
  readonly blend: Blend;
  /** Set for the position and rotation of `Transform2D`, which can be root motion. */
  readonly axis: Axis | undefined;
}

export interface Track {
  readonly channel: Channel;
  /** `time` in ticks, inside the clip. */
  sample(time: number): number;
}

/** Something that happens at a point of a clip. Times in ticks. */
export type Cue = { readonly time: number; readonly part: number } & (
  | {
      readonly kind: "event";
      readonly direction?: "forward" | "reverse" | "both";
      readonly event: AnimationEventDef;
      readonly payload: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "sound";
      readonly sound: number;
      readonly options: EmitSoundOptions;
      readonly flat: boolean;
      readonly stopWithClip: boolean;
    }
  | {
      readonly kind: "effect";
      readonly effect: number;
      /** `scale` is on top of the part's. */
      readonly options: EmitEffectOptions;
    }
  | { readonly kind: "marker"; readonly name: string }
  | { readonly kind: "clip"; readonly clip: number }
);

/** A clip ready to play. Immutable, so it needs no place in the Arena. */
export interface Clip {
  readonly model?: ModelBindingData;
  readonly name: string;
  /** Ticks. */
  readonly length: number;
  readonly loop: LoopMode;
  readonly tracks: readonly Track[];
  /** In time order. */
  readonly cues: readonly Cue[];
  /** Steps of crossfade from other clips, by their names. */
  readonly fadeFrom: ReadonlyMap<string, number>;
}

export interface ClipContext {
  /** The App's components by name. */
  readonly components: ReadonlyMap<string, AnyComponentDef>;
  readonly events: readonly AnimationEventDef[];
  readonly names: Readonly<Record<string, NameList>>;
  readonly assets: AssetsApi;
  readonly buses: Buses<string>;
  readonly stepDt: number;
  readonly resolveAsset: (kind: string, path: string) => number;
  readonly hasPlugin: (name: string) => boolean;
  /** The channel of a field, the same one for every clip. */
  readonly channel: (path: TrackPath, def: AnyDataComponentDef, blend: Blend) => Channel;
}

/** The clip that each part plays at a time; undefined if its first one starts later. */
export function latestClips(
  clip: Clip,
  time: number,
): ReadonlyMap<number, Extract<Cue, { kind: "clip" }> | undefined> {
  const latest = new Map<number, Extract<Cue, { kind: "clip" }> | undefined>();
  for (const cue of clip.cues) {
    if (cue.kind !== "clip") continue;
    if (cue.time <= time) latest.set(cue.part, cue);
    else if (!latest.has(cue.part)) latest.set(cue.part, undefined);
  }
  return latest;
}

class SpriteTrack implements Track {
  private readonly state = { fps: 0, loop: false, playing: true, position: 0 };

  constructor(
    readonly channel: Channel,
    private readonly keys: readonly {
      readonly time: number;
      readonly frames: readonly number[];
      readonly fps: number;
      readonly loop: boolean;
    }[],
    private readonly tickSeconds: number,
  ) {}

  sample(time: number): number {
    let i = this.keys.length - 1;
    while (i > 0 && (this.keys[i] as { time: number }).time > time) i--;
    const { time: start, frames, fps, loop } = this.keys[i] as (typeof this.keys)[number];
    const { state } = this;
    state.fps = fps;
    state.loop = loop;
    state.position = 0;
    advanceAnimation(state, Math.max(0, time - start) * this.tickSeconds, frames.length);
    return frames[frameAt(state.position, frames.length)] as number;
  }
}

/** Turns compiled data into a clip for this App. */
export function loadClip(name: string, doc: ClipData, context: ClipContext): Clip {
  const { stepDt } = context;
  const ticks = (seconds: number) => toTicks(seconds, stepDt, name);

  function timeline<T>(at: string, keys: Timeline<T>): { time: number; value: T }[] {
    const out = Object.entries(keys)
      .map(([seconds, value]) => ({ time: ticks(Number(seconds)), value }))
      .sort((a, b) => a.time - b.time);
    out.forEach((key, i) => {
      if (i > 0 && out[i - 1]?.time === key.time) {
        throw new Error(`[animation] ${name}: ${at} has two keys within a thousandth of a step`);
      }
    });
    return out;
  }

  const entries = <T>(section: { readonly [id: string]: T } | undefined): [string, T][] =>
    Object.keys(section ?? {})
      .sort()
      .map((id) => [id, section?.[id] as T]);

  const property = entries(doc.tracks).map(([path, track]) => ({
    path,
    track,
    keys: timeline(path, track.keys),
  }));
  const sprites = entries(doc.sprites).map(([id, track]) => ({
    id,
    track,
    keys: timeline(id, track.keys),
  }));

  const cues: Cue[] = [];
  for (const [id, { part, event, keys, direction }] of entries(doc.events)) {
    const def = context.events.find((e) => e.name === event);
    if (!def) {
      throw new Error(
        `[animation] ${name}: unknown event "${event}"; add it to animationPlugin({ events })`,
      );
    }
    for (const { time, value } of timeline(id, keys)) {
      cues.push({
        kind: "event",
        ...(direction && { direction }),
        time,
        part: partId(part ?? ""),
        event: def,
        payload: value,
      });
    }
  }
  for (const [id, { part, keys }] of entries(doc.markers)) {
    for (const { time, value } of timeline(id, keys)) {
      cues.push({ kind: "marker", time, part: partId(part ?? ""), name: value });
    }
  }
  for (const [id, track] of entries(doc.sounds)) {
    for (const { time, value } of timeline(id, track.keys)) {
      cues.push({ time, ...compileSound(name, track, value, context) });
    }
  }
  for (const [id, track] of entries(doc.effects)) {
    if (!context.hasPlugin("particles")) {
      throw new Error(`[animation] ${name} plays particle effects, which needs particlesPlugin`);
    }
    const { part, layer, zIndex, scale = 1, priority } = track;
    const options: EmitEffectOptions = {
      layer:
        layer === undefined ? 0 : nameIndex(`${name}: effects "${id}"`, "layer", layer, context),
      ...(zIndex !== undefined && { zIndex }),
      scale,
      ...(priority && { priority }),
    };
    for (const { time, value } of timeline(id, track.keys)) {
      const effect = context.resolveAsset("particle", value);
      cues.push({ kind: "effect", time, part: partId(part ?? ""), effect, options });
    }
  }
  for (const [id, { part, keys }] of entries(doc.clips)) {
    for (const { time, value } of timeline(id, keys)) {
      const clip = value === "" ? 0 : context.resolveAsset("animation", value);
      cues.push({ kind: "clip", time, part: partId(part), clip });
    }
  }
  // Stable: cues at the same time stay in document order, events before sounds before effects before clips.
  cues.sort((a, b) => a.time - b.time);

  const lastKey = Math.max(
    0,
    ...[...property, ...sprites].map(({ keys }) => keys.at(-1)?.time ?? 0),
    cues.at(-1)?.time ?? 0,
  );
  const duration = doc.length ?? doc.model?.take?.duration;
  const requested = duration === undefined ? lastKey : ticks(duration);
  const length = doc.model ? requested : Math.max(TICKS_PER_STEP, requested);
  if (doc.model) {
    const fail = (field: string, reason: string): never => {
      throw new Error(`[animation] ${name} model.${field} (${doc.model?.source}): ${reason}`);
    };
    validateModelBinding(doc.model, fail);
    if (length === 0) fail("clip", "duration rounds to zero ticks");
  }
  if (lastKey > length) throw new Error(`[animation] ${name}: there are keys after its end`);
  const loop = doc.loop ?? "none";

  const tracks: Track[] = property.map(({ path, track, keys }) => {
    const at = parseTrackPath(path);
    const def = at && context.components.get(at.component);
    if (!at || !def || !("schema" in def) || !Object.hasOwn(def.schema, at.field)) {
      throw new Error(`[animation] ${name}: ${path} is not a field of a component of this App`);
    }
    const denied = animationWriteError(def.schema[at.field]?.authoring);
    if (denied) throw new Error(`[animation] ${name}: ${path}: ${denied}`);
    const channel = context.channel(at, def as AnyDataComponentDef, track.blend);
    return compileTrack(`${name}: ${path}`, channel, track, keys, length, loop, context);
  });
  for (const { id, track, keys } of sprites) {
    tracks.push(compileSprites(name, id, track, keys, context));
  }
  const paths = tracks.map((t) => t.channel.path);
  const twice = paths.find((path, i) => paths.indexOf(path) !== i);
  if (twice !== undefined) throw new Error(`[animation] ${name}: two tracks write ${twice}`);
  const fadeFrom = new Map(
    entries(doc.fadeFrom).map(([from, seconds]) => [from, toFadeSteps(seconds, stepDt)]),
  );
  return { name, length, loop, tracks, cues, fadeFrom, ...(doc.model && { model: doc.model }) };
}

/** A value as the field stores it. */
function valueOf(
  at: string,
  track: TrackData,
  value: number | string,
  context: ClipContext,
): number {
  if (typeof value === "number") return value;
  if (track.asset !== undefined) return value === "" ? 0 : context.resolveAsset(track.asset, value);
  const index = (name: string) => nameIndex(at, track.names as string, name, context);
  if (!track.mask) return index(value);
  let bits = 0;
  for (const name of value.split(" ")) if (name !== "") bits |= 1 << index(name);
  return bits >>> 0;
}

/** Index of a name in one of the project's lists. */
function nameIndex(at: string, list: string, name: string, { names }: ClipContext): number {
  const known = names[list];
  if (!known)
    throw new Error(`[animation] ${at} names a ${list}, but animationPlugin({ names }) has none`);
  const index = nameIndices(list, known).get(name);
  if (index === undefined) throw new Error(`[animation] ${at}: there is no ${list} "${name}"`);
  return index;
}

/** The curve of a track with keys in ticks, whose values are numbers already. */
export function curveOf(
  { blend, ease, shortest }: TrackData,
  written: readonly { readonly time: number; readonly key: KeyDoc<number> }[],
  length: number,
  loop: LoopMode,
  stepDt: number,
): Curve {
  const trackEase = blend === "discrete" ? "step" : (ease ?? "linear");
  let keys = written.map(({ time, key }): CurveKey => ({
    ...key,
    time,
    ease: key.ease ?? trackEase,
  }));
  if (loop === "loop") keys = wrapKeys(keys, length);
  if (shortest) keys = unwrapAngles(keys);
  return new Curve(keys, blend === "color", TICKS_PER_STEP / stepDt);
}

function compileTrack(
  at: string,
  channel: Channel,
  track: TrackData,
  written: readonly { readonly time: number; readonly value: TrackData["keys"][number] }[],
  length: number,
  loop: LoopMode,
  context: ClipContext,
): Track {
  const keys = written.map(({ time, value: raw }) => {
    const key = typeof raw === "object" ? raw : { value: raw };
    return { time, key: { ...key, value: valueOf(at, track, key.value, context) } };
  });
  const eases = keys.map(({ key }) => key.ease ?? track.ease);
  if (track.blend === "color" && eases.some((ease) => ease === "bezier" || ease === "smooth")) {
    throw new Error(`[animation] ${at}: a colour cannot use "bezier" or "smooth"`);
  }
  const curve = curveOf(track, keys, length, loop, context.stepDt);
  return { channel, sample: (time) => curve.sample(time) };
}

function compileSprites(
  clip: string,
  id: string,
  track: SpriteTrackDoc,
  keys: readonly { readonly time: number; readonly value: SpriteTrackDoc["keys"][number] }[],
  { assets, channel, stepDt, resolveAsset }: ClipContext,
): Track {
  const path = { part: track.part ?? "", component: Sprite.name, field: "texture" };
  return new SpriteTrack(
    channel(path, Sprite, "discrete"),
    keys.map(({ time, value: { sequence, fps = 12, loop = false } }) => {
      if (!assets.hasSequence(sequence)) {
        throw new Error(
          `[animation] ${clip}: sprites "${id}": no sequence named "${sequence}"; call defineSequence first`,
        );
      }
      return {
        time,
        frames: assets.frames(resolveAsset("sequence", sequence)) as readonly number[],
        fps,
        loop,
      };
    }),
    stepDt / TICKS_PER_STEP,
  );
}

function compileSound(
  clip: string,
  track: SoundTrackDoc,
  key: SoundTrackDoc["keys"][number],
  { buses, resolveAsset }: ClipContext,
) {
  const busName = track.bus ?? "sfx";
  const bus = Object.hasOwn(buses, busName) ? buses[busName as keyof typeof buses] : undefined;
  if (bus === undefined) throw new Error(`[animation] ${clip}: there is no audio bus "${busName}"`);
  const { sound, ...settings } = typeof key === "string" ? { sound: key } : key;
  return {
    kind: "sound" as const,
    part: partId(track.part ?? ""),
    sound: resolveAsset("sound", sound),
    options: { bus, ...settings },
    flat: track.flat ?? false,
    stopWithClip: track.stopWithClip ?? false,
  };
}
