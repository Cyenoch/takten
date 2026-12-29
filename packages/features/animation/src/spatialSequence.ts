import {
  affine3D,
  detAtan2,
  detCos,
  detHypot,
  detSin,
  type Affine3D,
  type Vec3,
} from "@takten/math";

import type { SpatialCameraSample } from "@takten/render";
import {
  compileTimeline,
  mapSubClipLocalTime,
  timelineKeyAt,
  type CompiledTimeline,
  type CompiledTimelineTrack,
  type CompiledTimelineSubClip,
  type CompiledTimelineEvent,
  type TimelineSampleValue,
  type SpatialDirection,
  type SpatialSequenceDoc,
  type SpatialShot,
  type TimelineDoc,
} from "./timeline";

export type { SpatialCameraSample } from "@takten/render";

export type SpatialSubjectResolver = (id: string) => Readonly<Vec3> | undefined;

export interface SpatialClipSample extends CompiledTimelineSubClip {
  readonly duration: number;
  /** Source position in steps, including clip-in and playback rate. */
  readonly localTime: number;
}

export interface CompiledSpatialSequence extends CompiledTimeline {
  readonly spatial: SpatialDirection;
  readonly stepRate: number;
  shotAt(step: number): SpatialShot;
  valueAt(
    kind: string,
    id: string,
    property: string,
    step: number,
  ): TimelineSampleValue | undefined;
  clipAt(kind: string, id: string, property: string, step: number): SpatialClipSample | undefined;
  /** Events on one fixed step, in dispatch order. Sampling has no side effects. */
  eventsAt(step: number): readonly CompiledTimelineEvent[];
  /** Samples eye and aim in sequence coordinates, then applies the optional stage transform. */
  cameraAt(
    step: number,
    resolve?: SpatialSubjectResolver,
    stage?: Readonly<Affine3D>,
  ): SpatialCameraSample;
}

export function isSpatialSequence(doc: TimelineDoc): doc is SpatialSequenceDoc {
  return doc.spatial !== undefined && doc.duration !== undefined;
}

type Channels<T> = Map<string, Map<string, Map<string, T>>>;

function channelsFor<T>(index: Channels<T>, kind: string, id: string) {
  let roles = index.get(kind);
  if (!roles) index.set(kind, (roles = new Map()));
  let properties = roles.get(id);
  if (!properties) roles.set(id, (properties = new Map()));
  return properties;
}

function sampleCamera(
  timeline: CompiledTimeline,
  channels: ReadonlyMap<string, CompiledTimelineTrack>,
  camera: string,
  step: number,
  resolve?: SpatialSubjectResolver,
  stage?: Readonly<Affine3D>,
): SpatialCameraSample {
  function fail(reason: string): never {
    throw new Error(`[animation] ${timeline.file}: camera "${camera}" at step ${step}: ${reason}`);
  }
  function number(name: string, initial?: number) {
    const channel = channels.get(name);
    if (!channel && initial !== undefined) return initial;
    if (channel?.kind !== "numeric") return fail("expected numeric " + name);
    const value = channel.sample(step);
    if (!Number.isFinite(value)) fail("invalid " + name);
    return value;
  }
  function positive(name: string, initial?: number) {
    const value = number(name, initial);
    if (value <= 0) fail(name + " must be positive");
    return value;
  }
  const track = channels.get("track");
  const role = track?.kind === "discrete" ? track.sample(step) : undefined;
  const subject = typeof role === "string" && role ? resolve?.(role) : undefined;
  if (role && !subject) fail(`unresolved subject "${role}"`);
  const eye = { x: number("x"), y: number("y"), z: number("z") };
  const target = {
    x: number("targetX") + (subject?.x ?? 0),
    y: number("targetY") + (subject?.y ?? 0),
    z: number("targetZ") + (subject?.z ?? 0),
  };
  if (stage) {
    affine3D.transformPoint(eye, stage, eye);
    affine3D.transformPoint(target, stage, target);
  }
  const { x, y, z } = eye;
  const { x: targetX, y: targetY, z: targetZ } = target;
  const distance = detHypot(detHypot(targetX - x, targetZ - z), targetY - y);
  if (!(distance > 0 && Number.isFinite(distance))) fail("invalid aim distance");
  const sensorHeight = positive("sensorHeight", 24);
  let focalLength: number;
  let fovY: number;
  if (channels.has("focalLength")) {
    focalLength = positive("focalLength");
    fovY = 2 * detAtan2(sensorHeight / 2, focalLength);
  } else {
    fovY = (positive("fovY") * Math.PI) / 180;
    if (fovY >= Math.PI) fail("fovY must be below 180 degrees");
    focalLength = (sensorHeight * detCos(fovY / 2)) / (2 * detSin(fovY / 2));
  }
  if (!(fovY > 0 && fovY < Math.PI && Number.isFinite(focalLength) && focalLength > 0))
    fail("invalid focal length or vertical field of view");
  const focusDistance = positive("focusDistance", distance);
  const aperture = channels.has("aperture") ? positive("aperture") : undefined;
  const maxBlurRadius = number("maxBlurRadius", 8);
  if (maxBlurRadius < 0) fail("maxBlurRadius must be nonnegative");
  if (aperture && focusDistance <= focalLength / 1000)
    fail("focusDistance must exceed the focal length");
  return {
    x,
    y,
    z,
    targetX,
    targetY,
    targetZ,
    fovY,
    focalLength,
    sensorHeight,
    focusDistance,
    ...(aperture !== undefined && { aperture }),
    maxBlurRadius,
  };
}

/** Index an already validated spatial timeline once when its asset version loads. */
export function compileSpatialSequence(
  doc: SpatialSequenceDoc,
  file = "<timeline.json>",
): CompiledSpatialSequence {
  const timeline = compileTimeline(doc, file);
  const { spatial } = doc;
  const tracks: Channels<CompiledTimelineTrack> = new Map();
  for (const track of timeline.tracks) {
    const { kind, id, property } = track.target;
    channelsFor(tracks, kind, id).set(property, track);
  }
  const spans: Channels<{ time: number; span: CompiledTimelineSubClip }[]> = new Map();
  for (const span of [...timeline.subclips].sort((a, b) => a.start - b.start)) {
    const { kind, id, property } = span.target;
    const channels = channelsFor(spans, kind, id);
    let entries = channels.get(property);
    if (!entries) channels.set(property, (entries = []));
    entries.push({ time: span.start, span });
  }
  const events = new Map<number, CompiledTimelineEvent[]>();
  const empty: readonly CompiledTimelineEvent[] = [];
  for (const event of timeline.events) {
    let at = events.get(event.time);
    if (!at) events.set(event.time, (at = []));
    at.push(event);
  }
  const shotAt = (step: number) => timelineKeyAt(spatial.shots, step);
  return {
    ...timeline,
    spatial,
    stepRate: spatial.stepRate,
    shotAt,
    eventsAt: (step) => events.get(step) ?? empty,
    valueAt(kind, id, property, step) {
      const track = tracks.get(kind)?.get(id)?.get(property);
      if (track?.kind !== "color") return track?.sample(step);
      const color: [number, number, number, number] = [0, 0, 0, 0];
      track.sampleInto(step, color);
      return color;
    },
    clipAt(kind, id, property, step) {
      const entries = spans.get(kind)?.get(id)?.get(property);
      if (!entries) return;
      const { span } = timelineKeyAt(entries, step);
      const duration = span.duration!;
      if (step < span.start || step >= span.start + duration) return;
      return { ...span, duration, localTime: mapSubClipLocalTime(step, span, undefined) };
    },
    cameraAt(step, resolve, stage) {
      const { camera } = shotAt(step);
      const channels = tracks.get("camera3d")?.get(camera);
      if (!channels) throw new Error(`[animation] ${file}: unknown camera "${camera}"`);
      return sampleCamera(timeline, channels, camera, step, resolve, stage);
    },
  };
}
