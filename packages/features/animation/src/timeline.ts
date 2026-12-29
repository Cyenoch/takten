import { cubicBezier, solveCubicBezier, v2 } from "@takten/math";
import type { SceneTarget } from "@takten/scene/runtime";
import { easeFns, easeId, type EaseName } from "@takten/tween";
import Big from "big.js";

import type { KeyEase, KeyHandle } from "./clipDoc";
import { Curve, type CurveKey } from "./curve";

export const TIMELINE_VERSION = 1 as const;
export const TIMELINE_SUFFIX = ".timeline.json";

export type TimelineEase = KeyEase;
export type TimelineLoopMode = "none" | "loop";
export type TimelineValueKind = "number" | "integer" | "color" | "colorAlpha" | "discrete";
export type TimelineScalar = string | number | boolean;

export type TimelineJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly TimelineJsonValue[]
  | { readonly [key: string]: TimelineJsonValue };

export interface TimelineKeyHandle {
  readonly time: number;
  readonly value: number;
}

export interface TimelineTargetRef {
  readonly kind:
    | "entity"
    | "ui"
    | "camera"
    | "camera3d"
    | "actor"
    | "prop"
    | "subtitle"
    | "audio"
    | "subclip"
    | (string & {});
  readonly id: string;
  readonly property: string;
}

export interface TimelineKeyframeDoc<T extends TimelineScalar = TimelineScalar> {
  readonly value: T;
  readonly ease?: TimelineEase;
  readonly in?: TimelineKeyHandle;
  readonly out?: TimelineKeyHandle;
}

export interface TimelineTrackDoc<T extends TimelineScalar = TimelineScalar> {
  readonly target: TimelineTargetRef;
  readonly valueType?: TimelineValueKind;
  readonly ease?: TimelineEase;
  readonly shortest?: true;
  readonly keys: Readonly<Record<string, T | TimelineKeyframeDoc<T>>>;
}

export interface TimelineMarkerDoc {
  readonly time: number;
  readonly name: string;
  readonly payload?: TimelineJsonValue;
}

export interface TimelineCueDoc {
  readonly time: number;
  readonly target: TimelineTargetRef;
  readonly payload?: TimelineJsonValue;
}

/** Resolve the audio adapter's supported spellings, including the exact editable field. */
export function timelineCueSource({ payload, target }: TimelineCueDoc) {
  if (typeof payload === "string") return { path: ["payload"], sound: payload };
  if (isRecord(payload) && typeof payload["sound"] === "string")
    return { path: ["payload", "sound"], sound: payload["sound"] };
  return { path: ["target", "id"], sound: target.id };
}

export function timelineCueSound(cue: TimelineCueDoc): string {
  return timelineCueSource(cue).sound;
}

export interface TimelineSubClipDoc {
  readonly id?: string;
  readonly target: TimelineTargetRef;
  readonly clip: string;
  readonly start: number;
  readonly duration?: number;
  readonly clipIn?: number;
  readonly speed?: number;
  readonly loop?: TimelineLoopMode;
}

export interface SpatialShot {
  /** First included step in the parent timeline. */
  readonly time: number;
  readonly id: string;
  readonly camera: string;
}

export interface SpatialDirection {
  readonly stepRate: number;
  readonly scene: SceneTarget;
  readonly shots: readonly SpatialShot[];
}

export interface SpatialSequenceDoc extends TimelineDoc {
  readonly duration: number;
  readonly spatial: SpatialDirection;
}

/** Authoring document structure for a unified `.timeline.json` declarative timeline. */
export interface TimelineDoc {
  /** With spatial direction, every timestamp is a fixed step. */
  readonly spatial?: SpatialDirection;
  readonly formatVersion?: typeof TIMELINE_VERSION;
  readonly duration?: number;
  readonly loop?: TimelineLoopMode;
  readonly tracks?: readonly TimelineTrackDoc[];
  readonly markers?: readonly TimelineMarkerDoc[];
  readonly cues?: readonly TimelineCueDoc[];
  readonly subclips?: readonly TimelineSubClipDoc[];
}

export type TimelineRgba = readonly [number, number, number, number];
export type TimelineSampleValue = TimelineScalar | TimelineRgba;

export interface TimelineApplyContext {
  readonly timeline: string;
  readonly time: number;
  readonly scrub: boolean;
}

export interface TimelineTargetContext extends TimelineApplyContext {
  readonly valueType: TimelineValueKind;
}

export interface TimelineMarkerEvent {
  readonly timeline: string;
  readonly time: number;
  readonly name: string;
  readonly payload?: TimelineJsonValue;
}

export interface TimelineCueEvent {
  readonly timeline: string;
  readonly time: number;
  readonly target: TimelineTargetRef;
  readonly payload: TimelineJsonValue;
}

export interface TimelineSubClipState {
  readonly timeline: string;
  readonly time: number;
  readonly localTime: number;
  readonly clip: string;
  readonly start: number;
  readonly duration?: number;
  readonly clipIn: number;
  readonly speed: number;
  readonly active: boolean;
  readonly scrub: boolean;
}

/**
 * Pluggable target adapter contract (`kind -> adapter`) for `UnifiedTimelinePlayer`.
 * Uses plain TypeScript structures so external packages (`@takten/scene`, `@takten/ui`)
 * implement it without adding runtime dependencies on `@takten/animation`.
 */
export interface TimelineTargetAdapter {
  beginApply?(context: TimelineApplyContext): void;
  apply?(
    target: TimelineTargetRef,
    value: TimelineSampleValue,
    context: TimelineTargetContext,
  ): void;
  endApply?(context: TimelineApplyContext): void;
  onCue?(event: TimelineCueEvent): void;
  applySubClip?(target: TimelineTargetRef, state: TimelineSubClipState): void;
  reset?(): void;
  dispose?(): void;
}

export type CompiledTimelineTrack =
  | {
      readonly target: TimelineTargetRef;
      readonly valueType: "number" | "integer";
      readonly kind: "numeric";
      readonly sample: (time: number) => number;
    }
  | {
      readonly target: TimelineTargetRef;
      readonly valueType: "color" | "colorAlpha";
      readonly kind: "color";
      readonly sampleInto: (time: number, out: [number, number, number, number]) => void;
    }
  | {
      readonly target: TimelineTargetRef;
      readonly valueType: "discrete";
      readonly kind: "discrete";
      readonly sample: (time: number) => TimelineScalar;
    };

export type CompiledTimelineEvent =
  | {
      readonly kind: "marker";
      readonly time: number;
      readonly name: string;
      readonly payload?: TimelineJsonValue;
    }
  | {
      readonly kind: "cue";
      readonly time: number;
      readonly target: TimelineTargetRef;
      readonly payload: TimelineJsonValue;
    };

export interface CompiledTimelineSubClip {
  readonly id?: string;
  readonly target: TimelineTargetRef;
  readonly clip: string;
  readonly start: number;
  readonly duration?: number;
  readonly clipIn: number;
  readonly speed: number;
  readonly loop?: TimelineLoopMode;
}

export interface CompiledTimeline {
  readonly spatial?: SpatialDirection;
  readonly file: string;
  readonly duration: number;
  readonly loop: TimelineLoopMode;
  readonly tracks: readonly CompiledTimelineTrack[];
  readonly events: readonly CompiledTimelineEvent[];
  readonly subclips: readonly CompiledTimelineSubClip[];
}

export type TimelineSubClipSource = CompiledTimeline | TimelineDoc;

export type TimelineSubClipResolver =
  | ReadonlyMap<string, TimelineSubClipSource>
  | Readonly<Record<string, TimelineSubClipSource>>
  | ((clip: string) => TimelineSubClipSource | undefined);

export interface UnifiedTimelinePlayerOptions {
  readonly file?: string;
  readonly adapters?: Readonly<Record<string, TimelineTargetAdapter>>;
  readonly subclips?: TimelineSubClipResolver;
  readonly onMarker?: (event: TimelineMarkerEvent) => void;
  readonly onCue?: (event: TimelineCueEvent) => void;
  /**
   * Controls missing subclip resolution when `subclips` is provided or a `subclip` adapter
   * does not handle the entry directly. Default `"error"`.
   */
  readonly missingSubClip?: "error" | "ignore";
}

export interface TimelineSeekOptions {
  /**
   * When true, evaluates and applies deterministic target states (including sub-clips)
   * without firing markers or one-shot cues.
   */
  readonly scrub?: boolean;
}

interface ColorKey {
  readonly time: number;
  readonly value: readonly [number, number, number, number];
  readonly ease: TimelineEase;
  readonly in?: KeyHandle;
  readonly out?: KeyHandle;
}

interface DiscreteKey {
  readonly time: number;
  readonly value: TimelineScalar;
}

interface SubClipRuntime {
  readonly end: number;
  readonly exclusiveEnd: boolean;
  readonly hasEvents: boolean;
  readonly spec: CompiledTimelineSubClip;
  readonly nested: CompiledTimeline | undefined;
  readonly colorBufs: Map<CompiledTimelineTrack, [number, number, number, number]>;
  readonly children: readonly SubClipRuntime[];
}

// An event's local time is rootTime × rate + offset. Exact decimal endpoints
// let nested cuts distinguish the final marker from the first excluded one.
const ClipTime = Big();
const zero = ClipTime(0);
const one = ClipTime(1);

interface EventWindow {
  readonly start: Big;
  readonly end: Big;
  /** The window starts at this clip's entry, including a cut inherited from a parent. */
  readonly atEntry: boolean;
  readonly boundary: "open" | "include" | "restart";
  readonly includeEnd: boolean;
  readonly offset: Big;
  readonly rate: Big;
}

interface ScheduledDispatch {
  readonly restart: boolean;
  readonly elapsed: Big;
  readonly rate: Big;
  readonly timelineFile: string;
  readonly event: CompiledTimelineEvent;
}

const HEX_COLOR_RE = /^#(?:[\da-f]{6}|[\da-f]{8})$/i;
const THIRD = 1 / 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseHexRgba(hex: string): readonly [number, number, number, number] {
  const digits = hex.slice(1);
  if (digits.length === 6) {
    const rgb = parseInt(digits, 16);
    return [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255, 1];
  }
  if (digits.length === 8) {
    const rgb = parseInt(digits.slice(0, 6), 16);
    const alpha = parseInt(digits.slice(6), 16) / 255;
    return [(rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255, alpha];
  }
  throw new Error(`[animation] invalid hex color "${hex}"`);
}

function mixRgbaInto(
  from: readonly [number, number, number, number],
  to: readonly [number, number, number, number],
  t: number,
  out: [number, number, number, number],
): void {
  const alpha = v2.lerpScalar(from[3], to[3], t);
  if (alpha <= 0) {
    out[0] = to[0];
    out[1] = to[1];
    out[2] = to[2];
    out[3] = 0;
    return;
  }
  const invA = 1 / alpha;
  out[0] = v2.clamp(v2.lerpScalar(from[0] * from[3], to[0] * to[3], t) * invA, 0, 255);
  out[1] = v2.clamp(v2.lerpScalar(from[1] * from[3], to[1] * to[3], t) * invA, 0, 255);
  out[2] = v2.clamp(v2.lerpScalar(from[2] * from[3], to[2] * to[3], t) * invA, 0, 255);
  out[3] = Math.min(1, alpha);
}

function evalProgress(
  ease: TimelineEase,
  x: number,
  outHandle: KeyHandle | undefined,
  inHandle: KeyHandle | undefined,
  span: number,
): number {
  if (ease === "step") return 0;
  if (ease === "smooth") {
    return x * x * (3 - 2 * x);
  }
  if (ease === "bezier") {
    const x1 = outHandle ? Math.min(1, Math.max(0, Math.abs(outHandle.time) / span)) : THIRD;
    const x2 = 1 - (inHandle ? Math.min(1, Math.max(0, Math.abs(inHandle.time) / span)) : THIRD);
    const u = solveCubicBezier(x1, x2, x);
    return cubicBezier(0, outHandle?.value ?? 0, 1 + (inHandle?.value ?? 0), 1, u);
  }
  return easeFns[easeId(ease as EaseName)]!(x);
}

function buildColorSampler(
  keys: readonly ColorKey[],
): (time: number, out: [number, number, number, number]) => void {
  return (time: number, out: [number, number, number, number]): void => {
    const last = keys.length - 1;
    if (time <= keys[0]!.time) {
      const c = keys[0]!.value;
      out[0] = c[0];
      out[1] = c[1];
      out[2] = c[2];
      out[3] = c[3];
      return;
    }
    if (time >= keys[last]!.time) {
      const c = keys[last]!.value;
      out[0] = c[0];
      out[1] = c[1];
      out[2] = c[2];
      out[3] = c[3];
      return;
    }
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (keys[mid]!.time <= time) lo = mid;
      else hi = mid;
    }
    const start = keys[lo]!;
    const end = keys[hi]!;
    if (time === start.time || start.ease === "step" || end.time === start.time) {
      const c = start.value;
      out[0] = c[0];
      out[1] = c[1];
      out[2] = c[2];
      out[3] = c[3];
      return;
    }
    const span = end.time - start.time;
    const x = (time - start.time) / span;
    const t = evalProgress(start.ease, x, start.out, end.in, span);
    mixRgbaInto(start.value, end.value, t, out);
  };
}

/** Last key at or before a sample, with a hold before the first key. */
export function timelineKeyAt<T extends { readonly time: number }>(
  keys: readonly T[],
  time: number,
): T {
  let lo = 0;
  let hi = keys.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid]!.time <= time) lo = mid;
    else hi = mid;
  }
  return keys[lo]!;
}

export function inferTrackValueKind(track: TimelineTrackDoc): TimelineValueKind {
  if (track.valueType) return track.valueType;
  if (track.target.kind === "camera3d" && track.target.property === "track") return "discrete";
  const entries = Object.values(track.keys);
  let allHex = true;
  let anyAlphaHex = false;
  let firstKind: "number" | "boolean" | "string" | undefined;
  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i]!;
    const val = isRecord(raw) ? raw["value"] : raw;
    const kind = typeof val as "number" | "boolean" | "string";
    firstKind ??= kind;
    if (kind !== "string" || !HEX_COLOR_RE.test(val as string)) {
      allHex = false;
    } else if ((val as string).length === 9) {
      anyAlphaHex = true;
    }
  }
  if (firstKind === "number") return "number";
  if (allHex && firstKind === "string") return anyAlphaHex ? "colorAlpha" : "color";
  return "discrete";
}

function isCompiledTimeline(input: TimelineDoc | CompiledTimeline): input is CompiledTimeline {
  return "events" in input && Array.isArray(input.events);
}

/**
 * Compiles a declarative `TimelineDoc` into deterministic curve/step samplers, sorted events,
 * and sub-clip descriptors. Reuses `@takten/animation`'s `Curve` and angle unwrapping.
 */
export function compileTimeline(doc: TimelineDoc, file = "<timeline.json>"): CompiledTimeline {
  const tracks: CompiledTimelineTrack[] = [];
  let maxTime = 0;

  for (const track of doc.tracks ?? []) {
    const entries = Object.keys(track.keys)
      .map((ts) => ({ time: Number(ts), raw: track.keys[ts]! }))
      .sort((a, b) => a.time - b.time);
    if (entries.length === 0) {
      throw new Error(
        `[animation] ${file}: track ${track.target.kind}:${track.target.id}.${track.target.property} has no keyframes`,
      );
    }
    const lastTime = entries[entries.length - 1]!.time;
    if (lastTime > maxTime) maxTime = lastTime;

    const valueType = inferTrackValueKind(track);
    const trackEase: TimelineEase = track.ease ?? (valueType === "discrete" ? "step" : "linear");

    if (valueType === "discrete") {
      const discreteKeys: DiscreteKey[] = entries.map(({ time, raw }) => ({
        time,
        value: (isRecord(raw) ? raw["value"] : raw) as TimelineScalar,
      }));
      tracks.push({
        target: track.target,
        valueType,
        kind: "discrete",
        sample: (time) => timelineKeyAt(discreteKeys, time).value,
      });
      continue;
    }

    if (valueType === "color" || valueType === "colorAlpha") {
      const colorKeys: ColorKey[] = entries.map(({ time, raw }) => {
        const isObj = isRecord(raw);
        const hex = String(isObj ? raw["value"] : raw);
        return {
          time,
          value: parseHexRgba(hex),
          ease: isObj ? ((raw["ease"] as TimelineEase | undefined) ?? trackEase) : trackEase,
          ...(isObj && raw["in"] !== undefined && { in: raw["in"] as KeyHandle }),
          ...(isObj && raw["out"] !== undefined && { out: raw["out"] as KeyHandle }),
        };
      });
      tracks.push({
        target: track.target,
        valueType,
        kind: "color",
        sampleInto: buildColorSampler(colorKeys),
      });
      continue;
    }

    const curveKeys: CurveKey[] = entries.map(({ time, raw }) => {
      const isObj = isRecord(raw);
      const val = Number(isObj ? raw["value"] : raw);
      return {
        time,
        value: val,
        ease: isObj ? ((raw["ease"] as TimelineEase | undefined) ?? trackEase) : trackEase,
        ...(isObj && raw["in"] !== undefined && { in: raw["in"] as KeyHandle }),
        ...(isObj && raw["out"] !== undefined && { out: raw["out"] as KeyHandle }),
      };
    });
    const curve = new Curve(curveKeys, false, 1, track.shortest);
    const isInt = valueType === "integer";
    tracks.push({
      target: track.target,
      valueType,
      kind: "numeric",
      sample: isInt ? (t) => Math.round(curve.sample(t)) : (t) => curve.sample(t),
    });
  }

  const eventsWithSort: { readonly sort: number; readonly event: CompiledTimelineEvent }[] = [];
  const markers = doc.markers ?? [];
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i]!;
    const time = Object.is(marker.time, -0) ? 0 : marker.time;
    if (time > maxTime) maxTime = time;
    eventsWithSort.push({
      sort: i,
      event: {
        kind: "marker",
        time,
        name: marker.name,
        ...(marker.payload !== undefined && { payload: marker.payload }),
      },
    });
  }

  const cues = doc.cues ?? [];
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i]!;
    const time = Object.is(cue.time, -0) ? 0 : cue.time;
    if (time > maxTime) maxTime = time;
    eventsWithSort.push({
      sort: markers.length + i,
      event: {
        kind: "cue",
        time,
        target: cue.target,
        payload: cue.payload ?? null,
      },
    });
  }

  const events = eventsWithSort
    .sort((a, b) => a.event.time - b.event.time || a.sort - b.sort)
    .map((entry) => entry.event);

  const subclips: CompiledTimelineSubClip[] = (doc.subclips ?? []).map((sc) => {
    const start = Object.is(sc.start, -0) ? 0 : sc.start;
    const clipIn = Object.is(sc.clipIn ?? 0, -0) ? 0 : (sc.clipIn ?? 0);
    const speed = sc.speed ?? 1;
    if (sc.duration !== undefined) {
      const end = ClipTime(start).plus(sc.duration).toNumber();
      if (end > maxTime) maxTime = end;
    } else if (start > maxTime) {
      maxTime = start;
    }
    return {
      ...(sc.id !== undefined && { id: sc.id }),
      target: sc.target,
      clip: sc.clip,
      start,
      ...(sc.duration !== undefined && { duration: sc.duration }),
      clipIn,
      speed,
      ...(sc.loop !== undefined && { loop: sc.loop }),
    };
  });

  return {
    file,
    ...(doc.spatial && { spatial: doc.spatial }),
    duration: doc.duration ?? maxTime,
    loop: doc.loop ?? "none",
    tracks,
    events,
    subclips,
  };
}

function resolveSubClipSource(
  resolver: TimelineSubClipResolver | undefined,
  clip: string,
): CompiledTimeline | undefined {
  if (!resolver) return undefined;
  let found: TimelineSubClipSource | undefined;
  if (typeof resolver === "function") {
    found = resolver(clip);
  } else if (resolver instanceof Map) {
    found = resolver.get(clip);
  } else {
    const rec = resolver as Readonly<Record<string, TimelineSubClipSource>>;
    found = Object.hasOwn(rec, clip) ? rec[clip] : undefined;
  }
  if (!found) return undefined;
  return isCompiledTimeline(found) ? found : compileTimeline(found, clip);
}

function collectTimelineColorBuffers(
  timeline: CompiledTimeline,
  out: Map<CompiledTimelineTrack, [number, number, number, number]>,
): void {
  for (let i = 0; i < timeline.tracks.length; i++) {
    const track = timeline.tracks[i]!;
    if (track.kind === "color") out.set(track, [0, 0, 0, 0]);
  }
}

function subClipEndTime(
  spec: CompiledTimelineSubClip,
  nested: CompiledTimeline | undefined,
): number {
  if (spec.duration !== undefined) return ClipTime(spec.start).plus(spec.duration).toNumber();
  if (!nested) return Number.POSITIVE_INFINITY;
  const loop = spec.loop ?? nested.loop;
  if (loop === "loop") return Number.POSITIVE_INFINITY;
  return spec.start + Math.max(0, nested.duration - spec.clipIn) / spec.speed;
}

export function mapSubClipLocalTime(
  time: number,
  spec: CompiledTimelineSubClip,
  nested: CompiledTimeline | undefined,
): number {
  const raw = Math.max(0, time - spec.start) * spec.speed + spec.clipIn;
  if (!nested) return raw;
  const loop = spec.loop ?? nested.loop;
  if (nested.duration <= 0) return 0;
  if (loop === "loop") {
    const wrapped = raw % nested.duration;
    return wrapped === 0 && raw > 0 ? 0 : wrapped;
  }
  return Math.min(nested.duration, raw);
}

/**
 * Single unified deterministic timeline player driving multi-target tracks (entity, UI, camera,
 * custom), named markers, typed cues, and nested sub-clips through pluggable `TimelineTargetAdapter`s.
 */
export class UnifiedTimelinePlayer {
  readonly timeline: CompiledTimeline;
  readonly duration: number;
  readonly loop: TimelineLoopMode;
  paused = false;

  private readonly adapters: ReadonlyMap<string, TimelineTargetAdapter>;
  private readonly uniqueAdapters: readonly TimelineTargetAdapter[];
  private readonly colorBufs = new Map<CompiledTimelineTrack, [number, number, number, number]>();
  private readonly subclips: readonly SubClipRuntime[];
  private readonly onMarker: ((event: TimelineMarkerEvent) => void) | undefined;
  private readonly onCue: ((event: TimelineCueEvent) => void) | undefined;
  private _time = 0;
  private _atStart = true;
  private _epoch = 0;
  private _disposed = false;

  constructor(
    timeline: TimelineDoc | CompiledTimeline,
    options: UnifiedTimelinePlayerOptions = {},
  ) {
    this.timeline = isCompiledTimeline(timeline)
      ? timeline
      : compileTimeline(timeline, options.file);
    this.duration = this.timeline.duration;
    this.loop = this.timeline.loop;
    this.onMarker = options.onMarker;
    this.onCue = options.onCue;

    const adapterMap = new Map<string, TimelineTargetAdapter>();
    const seenAdapters = new Set<TimelineTargetAdapter>();
    if (options.adapters) {
      for (const [kind, adapter] of Object.entries(options.adapters)) {
        adapterMap.set(kind, adapter);
        seenAdapters.add(adapter);
      }
    }
    this.adapters = adapterMap;
    this.uniqueAdapters = Array.from(seenAdapters);

    collectTimelineColorBuffers(this.timeline, this.colorBufs);

    const missingSubClip = options.missingSubClip ?? "error";
    const ancestorsByTimeline = new Set<CompiledTimeline>([this.timeline]);
    const ancestorsByName = new Set<string>([this.timeline.file]);
    const ancestorChain: string[] = [this.timeline.file];

    const buildSubClips = (parent: CompiledTimeline): SubClipRuntime[] => {
      const list: SubClipRuntime[] = [];
      for (let i = 0; i < parent.subclips.length; i++) {
        const spec = parent.subclips[i]!;
        if (ancestorsByName.has(spec.clip)) {
          throw new Error(
            `[animation] UnifiedTimelinePlayer(${this.timeline.file}): subclip cycle detected (${[...ancestorChain, spec.clip].join(" -> ")})`,
          );
        }
        const nested = resolveSubClipSource(options.subclips, spec.clip);
        if (nested && ancestorsByTimeline.has(nested)) {
          throw new Error(
            `[animation] UnifiedTimelinePlayer(${this.timeline.file}): subclip cycle detected (${[...ancestorChain, spec.clip].join(" -> ")})`,
          );
        }
        const hasAdapter = Boolean(adapterMap.get(spec.target.kind)?.applySubClip);
        if (!nested && !hasAdapter && missingSubClip === "error") {
          throw new Error(
            `[animation] UnifiedTimelinePlayer(${this.timeline.file}): cannot resolve subclip "${spec.clip}"`,
          );
        }
        const nestedColors = new Map<CompiledTimelineTrack, [number, number, number, number]>();
        let children: SubClipRuntime[] = [];
        if (nested) {
          collectTimelineColorBuffers(nested, nestedColors);
          ancestorsByName.add(spec.clip);
          ancestorsByTimeline.add(nested);
          ancestorChain.push(spec.clip);
          children = buildSubClips(nested);
          ancestorChain.pop();
          ancestorsByTimeline.delete(nested);
          ancestorsByName.delete(spec.clip);
        }
        list.push({
          spec,
          nested,
          colorBufs: nestedColors,
          children,
          end: subClipEndTime(spec, nested),
          hasEvents: !!nested?.events.length || children.some((child) => child.hasEvents),
          exclusiveEnd: parent.spatial !== undefined,
        });
      }
      return list;
    };

    this.subclips = buildSubClips(this.timeline);
  }

  get time(): number {
    return this._time;
  }

  get isFinished(): boolean {
    return this.loop === "none" && !this._atStart && this._time >= this.duration;
  }

  /** Resets the playback cursor to `0` and notifies adapters without mutating scene/UI state. */
  reset(): void {
    this._epoch++;
    this._time = 0;
    this._atStart = true;
    for (let i = 0; i < this.uniqueAdapters.length; i++) {
      this.uniqueAdapters[i]!.reset?.();
    }
  }

  /**
   * Evaluates the timeline deterministically at `time`.
   * With `{ scrub: true }`, samples and applies all tracks and sub-clips without firing markers or cues.
   */
  seek(time: number, options?: TimelineSeekOptions): void {
    if (this._disposed) return;
    if (!Number.isFinite(time) || time < 0) {
      throw new RangeError(
        `[animation] UnifiedTimelinePlayer(${this.timeline.file}).seek: time must be a finite number >= 0, got ${time}`,
      );
    }
    const scrub = Boolean(options?.scrub);
    if (scrub) {
      this._epoch++;
      const target = this.normalizeSeekTime(time);
      this._time = target;
      this._atStart = target === 0;
      this.applyState(target, true);
      return;
    }

    if (time > this._time && !this.isFinished) {
      this.advanceInternal(time - this._time);
      return;
    }

    this._epoch++;
    const target = this.normalizeSeekTime(time);
    this._time = target;
    this._atStart = target === 0;
    this.applyState(target, false);
  }

  /** Advances playback by `dt` seconds, firing markers and cues in exact timestamp order. */
  advance(dt: number): void {
    if (this._disposed || this.paused) return;
    if (!Number.isFinite(dt) || dt < 0) {
      throw new RangeError(
        `[animation] UnifiedTimelinePlayer(${this.timeline.file}).advance: dt must be a finite number >= 0, got ${dt}`,
      );
    }
    if (dt === 0 || this.isFinished) return;
    this.advanceInternal(dt);
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._epoch++;
    for (let i = 0; i < this.uniqueAdapters.length; i++) {
      this.uniqueAdapters[i]!.dispose?.();
    }
  }

  private normalizeSeekTime(time: number): number {
    if (this.duration === 0) return 0;
    if (this.loop === "loop") {
      const wrapped = time % this.duration;
      return wrapped === 0 && time > 0 ? 0 : wrapped;
    }
    return Math.min(this.duration, time);
  }

  private advanceInternal(dt: number): void {
    if (this.loop === "none") {
      const prev = this._time;
      const wasAtStart = this._atStart;
      const next = Math.min(this.duration, prev + dt);
      const epoch = ++this._epoch;
      this._atStart = false;
      this._time = next;
      if (!this.fireWindow(prev, next, wasAtStart, epoch)) return;
      if (this._epoch !== epoch) return;
      this.applyState(next, false);
      return;
    }

    if (this.duration === 0) {
      const epoch = ++this._epoch;
      if (this._atStart) {
        this._atStart = false;
        this._time = 0;
        if (!this.fireWindow(0, 0, true, epoch)) return;
      } else {
        this._time = 0;
      }
      if (this._epoch !== epoch) return;
      this.applyState(0, false);
      return;
    }

    const epoch = ++this._epoch;
    let remaining = dt;
    while (remaining > 0) {
      const prev = this._time;
      const wasAtStart = this._atStart;
      const space = this.duration - prev;
      if (remaining < space) {
        const next = prev + remaining;
        this._atStart = false;
        this._time = next;
        remaining = 0;
        if (!this.fireWindow(prev, next, wasAtStart, epoch)) return;
      } else {
        this._atStart = false;
        this._time = this.duration;
        if (!this.fireWindow(prev, this.duration, wasAtStart, epoch)) return;
        remaining -= space;
        this._time = 0;
        this._atStart = true;
      }
    }
    if (this._epoch !== epoch) return;
    this.applyState(this._time, false);
  }

  private collectEventsInTimeline(
    timeline: CompiledTimeline,
    subclips: readonly SubClipRuntime[],
    window: EventWindow,
    out: ScheduledDispatch[],
  ): void {
    const { start, end, boundary, includeEnd, rate, offset } = window;
    const includeStart = boundary !== "open";
    const { events } = timeline;
    // Seek straight to the first event, retaining ties at a clip's entry.
    let first = 0;
    let limit = events.length;
    while (first < limit) {
      const mid = (first + limit) >>> 1;
      const time = events[mid]!.time;
      if (includeStart ? start.lte(time) : start.lt(time)) limit = mid;
      else first = mid + 1;
    }
    for (let i = first; i < events.length; i++) {
      const event = events[i]!;
      if (includeEnd ? end.lt(event.time) : end.lte(event.time)) break;
      out.push({
        restart: boundary === "restart" && start.eq(event.time),
        elapsed: ClipTime(event.time).minus(offset),
        rate,
        timelineFile: timeline.file,
        event,
      });
    }

    for (const { spec, nested, children, exclusiveEnd, hasEvents } of subclips) {
      if (!nested || !hasEvents || end.lt(spec.start)) continue;
      const entry = ClipTime(spec.start);
      const exit = spec.duration === undefined ? undefined : entry.plus(spec.duration);
      if (exit?.lt(start)) continue;
      const left = start.lt(entry) ? entry : start;
      const right = exit?.lt(end) ? exit : end;
      const entryBoundary = left.gt(start) ? "include" : boundary;
      const exits = (right.lt(end) || includeEnd) && !(exclusiveEnd && exit?.eq(right));
      if (left.eq(right) && (entryBoundary === "open" || !exits)) continue;

      // local = (parent - start) × speed + clipIn - cycle
      const shift = ClipTime(spec.clipIn).minus(entry.times(spec.speed));
      const rawStart = left.times(spec.speed).plus(shift);
      const rawEnd = right.times(spec.speed).plus(shift);
      const sourceRate = rate.times(spec.speed);
      const sourceOffset = offset.times(spec.speed).plus(shift);
      const duration = ClipTime(nested.duration);
      const loops = (spec.loop ?? nested.loop) === "loop" && nested.duration > 0;
      let localStart = loops ? rawStart.mod(duration) : rawStart;
      let cycle = rawStart.minus(localStart);
      // A normal wrap defers time zero to the next advance. A parent entering
      // on the same boundary already fired that marker at its clip-in point.
      const atEntry = window.atEntry || left.eq(entry);
      let opening = entryBoundary;
      if (loops && localStart.eq(0) && !atEntry) opening = "restart";
      if (opening === "open" && localStart.eq(duration)) continue;
      while (localStart.lte(duration)) {
        const remaining = rawEnd.minus(cycle);
        const wraps = remaining.gt(duration);
        this.collectEventsInTimeline(
          nested,
          children,
          {
            start: localStart,
            end: wraps ? duration : remaining,
            atEntry,
            boundary: opening,
            includeEnd: wraps || exits,
            offset: sourceOffset.minus(cycle),
            rate: sourceRate,
          },
          out,
        );
        if (!loops || !wraps) break;
        localStart = zero;
        cycle = cycle.plus(duration);
        opening = "restart";
      }
    }
  }

  private fireWindow(start: number, end: number, inclusiveStart: boolean, epoch: number): boolean {
    if (!this.timeline.events.length && !this.subclips.length) return true;
    const queue: ScheduledDispatch[] = [];
    this.collectEventsInTimeline(
      this.timeline,
      this.subclips,
      {
        start: ClipTime(start),
        end: ClipTime(end),
        atEntry: start === 0,
        boundary: inclusiveStart ? "include" : "open",
        includeEnd: true,
        offset: zero,
        rate: one,
      },
      queue,
    );
    // Compare the root times elapsed / rate without rounding a quotient.
    // A split advance dispatches the closing frame before the next loop's
    // first frame. Preserve that order for a single advance across both.
    queue.sort(
      (a, b) =>
        a.elapsed.times(b.rate).cmp(b.elapsed.times(a.rate)) ||
        Number(a.restart) - Number(b.restart),
    );

    for (let i = 0; i < queue.length; i++) {
      if (this._epoch !== epoch) return false;
      const { timelineFile, event } = queue[i]!;
      if (event.kind === "marker") {
        this.onMarker?.({
          timeline: timelineFile,
          time: event.time,
          name: event.name,
          ...(event.payload !== undefined && { payload: event.payload }),
        });
      } else {
        const cueEvent: TimelineCueEvent = {
          timeline: timelineFile,
          time: event.time,
          target: event.target,
          payload: event.payload,
        };
        this.adapters.get(event.target.kind)?.onCue?.(cueEvent);
        if (this._epoch !== epoch) return false;
        this.onCue?.(cueEvent);
      }
      if (this._epoch !== epoch) return false;
    }
    return this._epoch === epoch;
  }

  private applyTimelineTracks(
    timeline: CompiledTimeline,
    colorBufs: ReadonlyMap<CompiledTimelineTrack, [number, number, number, number]>,
    time: number,
    scrub: boolean,
  ): void {
    const contextBase = { timeline: timeline.file, time, scrub };
    for (let i = 0; i < timeline.tracks.length; i++) {
      const track = timeline.tracks[i]!;
      const adapter = this.adapters.get(track.target.kind);
      if (!adapter?.apply) continue;
      let value: TimelineSampleValue;
      if (track.kind === "color") {
        const buf = colorBufs.get(track)!;
        track.sampleInto(time, buf);
        value = buf;
      } else {
        value = track.sample(time);
      }
      adapter.apply(track.target, value, {
        ...contextBase,
        valueType: track.valueType,
      });
    }
  }

  private applySubClips(
    subclips: readonly SubClipRuntime[],
    parentFile: string,
    parentTime: number,
    scrub: boolean,
  ): void {
    for (let i = 0; i < subclips.length; i++) {
      const { spec, nested, colorBufs, children, end, exclusiveEnd } = subclips[i]!;
      const active =
        parentTime >= spec.start && (exclusiveEnd ? parentTime < end : parentTime <= end);
      const localTime = active ? mapSubClipLocalTime(parentTime, spec, nested) : 0;

      if (active && nested) {
        this.applyTimelineTracks(nested, colorBufs, localTime, scrub);
        if (children.length > 0) {
          this.applySubClips(children, nested.file, localTime, scrub);
        }
      }

      this.adapters.get(spec.target.kind)?.applySubClip?.(spec.target, {
        timeline: parentFile,
        time: parentTime,
        localTime,
        clip: spec.clip,
        start: spec.start,
        ...(spec.duration !== undefined && { duration: spec.duration }),
        clipIn: spec.clipIn,
        speed: spec.speed,
        active,
        scrub,
      });
    }
  }

  private applyState(time: number, scrub: boolean): void {
    if (this._disposed) return;
    const context: TimelineApplyContext = {
      timeline: this.timeline.file,
      time,
      scrub,
    };

    for (let i = 0; i < this.uniqueAdapters.length; i++) {
      this.uniqueAdapters[i]!.beginApply?.(context);
    }

    this.applyTimelineTracks(this.timeline, this.colorBufs, time, scrub);
    this.applySubClips(this.subclips, this.timeline.file, time, scrub);

    for (let i = 0; i < this.uniqueAdapters.length; i++) {
      this.uniqueAdapters[i]!.endApply?.(context);
    }
  }
}

export function createUnifiedTimelinePlayer(
  timeline: TimelineDoc | CompiledTimeline,
  options?: UnifiedTimelinePlayerOptions,
): UnifiedTimelinePlayer {
  return new UnifiedTimelinePlayer(timeline, options);
}
