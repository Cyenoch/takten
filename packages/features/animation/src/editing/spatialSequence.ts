import type { Schema } from "effect";

import { timelineCueSource, type TimelineDoc, type TimelineTrackDoc } from "../timeline";

const coordinates = ["x", "y", "z", "targetX", "targetY", "targetZ"];
const lens = ["focalLength", "fovY", "focusDistance", "sensorHeight", "aperture", "maxBlurRadius"];

function cameraIssues(track: TimelineTrackDoc, i: number, issues: Schema.FilterIssue[]) {
  const path = ["tracks", i];
  const { property } = track.target;
  if (property === "track") {
    for (const [time, raw] of Object.entries(track.keys)) {
      const value = typeof raw === "object" ? raw.value : raw;
      if (typeof value !== "string" || value.trim() !== value) {
        issues.push({
          path: [...path, "keys", time],
          issue: "expected a role name or an empty string",
        });
      }
    }
    if (track.valueType !== undefined && track.valueType !== "discrete") {
      issues.push({ path: [...path, "valueType"], issue: "tracking requires discrete role names" });
    }
    return;
  }
  if (!coordinates.includes(property) && !lens.includes(property)) {
    issues.push({
      path: [...path, "target", "property"],
      issue: "unknown camera channel " + property,
    });
    return;
  }
  if (track.shortest)
    issues.push({ path: [...path, "shortest"], issue: "camera channels use physical units" });
  if (track.valueType && track.valueType !== "number" && track.valueType !== "integer") {
    issues.push({ path: [...path, "valueType"], issue: "expected a numeric camera channel" });
    return;
  }
  for (const [time, raw] of Object.entries(track.keys)) {
    const value = typeof raw === "object" ? raw.value : raw;
    if (
      typeof value !== "number" ||
      (lens.includes(property) &&
        (property === "maxBlurRadius"
          ? value < 0
          : value <= 0 || (property === "fovY" && value >= 180)))
    ) {
      issues.push({ path: [...path, "keys", time], issue: "invalid camera " + property });
    }
  }
}

/** Cross-track checks on the decoded document. Paths use the author's original order. */
export function spatialIssues(doc: TimelineDoc): Schema.FilterIssue[] {
  if (!doc.spatial) return [];
  const issues: Schema.FilterIssue[] = [];
  const { shots } = doc.spatial;
  const duration = doc.duration ?? 0;
  if (!Number.isSafeInteger(duration) || duration <= 0)
    issues.push({ path: ["duration"], issue: "expected a positive integer step count" });
  if (doc.loop === "loop")
    issues.push({ path: ["loop"], issue: "a spatial sequence has a finite duration" });
  function step(time: number, path: readonly PropertyKey[], last = duration - 1) {
    if (!Number.isSafeInteger(time) || time > last)
      issues.push({ path, issue: "expected an integer step from 0 through " + last });
  }

  const cameras = new Map<string, Map<string, number>>();
  for (const [i, track] of (doc.tracks ?? []).entries()) {
    for (const time of Object.keys(track.keys))
      step(Number(time), ["tracks", i, "keys", time], duration);
    const { kind, id, property } = track.target;
    if (kind !== "camera3d") continue;
    cameraIssues(track, i, issues);
    let channels = cameras.get(id);
    if (!channels) cameras.set(id, (channels = new Map()));
    channels.set(property, i);
  }
  for (const [id, channels] of cameras) {
    const first = channels.values().next().value!;
    const missing = coordinates.filter((name) => !channels.has(name));
    const angle = channels.get("fovY");
    const focal = channels.get("focalLength");
    if (angle === undefined && focal === undefined) missing.push("fovY or focalLength");
    if (angle !== undefined && focal !== undefined)
      issues.push({
        path: ["tracks", Math.max(angle, focal), "target", "property"],
        issue: id + " has two lens drivers",
      });
    if (missing.length)
      issues.push({
        path: ["tracks", first, "target"],
        issue: id + " needs " + missing.join(", "),
      });
  }
  if (!shots.length)
    issues.push({ path: ["spatial", "shots"], issue: "expected a cut at step zero" });
  for (const [i, shot] of shots.entries()) {
    const path = ["spatial", "shots", i];
    step(shot.time, [...path, "time"]);
    if (i === 0 ? shot.time !== 0 : shot.time <= shots[i - 1]!.time)
      issues.push({
        path: [...path, "time"],
        issue: "cuts must start at zero and strictly increase",
      });
    if (!cameras.has(shot.camera))
      issues.push({ path: [...path, "camera"], issue: "unknown camera " + shot.camera });
  }
  for (const [i, marker] of (doc.markers ?? []).entries())
    step(marker.time, ["markers", i, "time"]);
  for (const [i, cue] of (doc.cues ?? []).entries()) {
    step(cue.time, ["cues", i, "time"]);
    if (cue.target.kind !== "audio") continue;
    const { path, sound } = timelineCueSource(cue);
    if (!sound.trim()) issues.push({ path: ["cues", i, ...path], issue: "expected a sound path" });
  }

  const ends = new Map<string, number>();
  const spans = [...(doc.subclips ?? []).entries()].sort((a, b) => a[1].start - b[1].start);
  for (const [i, span] of spans) {
    const path = ["subclips", i];
    step(span.start, [...path, "start"]);
    const length = span.duration ?? 0;
    if (!Number.isSafeInteger(length) || length <= 0 || span.start + length > duration)
      issues.push({
        path: [...path, "duration"],
        issue: "expected a positive step count within the sequence",
      });
    if (!Number.isSafeInteger(span.clipIn ?? 0))
      issues.push({ path: [...path, "clipIn"], issue: "expected an integer source step" });
    if (span.loop === "loop")
      issues.push({
        path: [...path, "loop"],
        issue: "bind repetition to the action's own playback mode",
      });
    const { kind, id, property } = span.target;
    const key = JSON.stringify([kind, id, property]);
    if (span.start < (ends.get(key) ?? 0))
      issues.push({
        path: [...path, "start"],
        issue: "overlapping spans on " + id + "." + property,
      });
    ends.set(key, span.start + length);
  }
  return issues;
}
