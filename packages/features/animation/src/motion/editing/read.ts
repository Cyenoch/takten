import { canBeNamed, DataError, MODEL_SELECTOR_BYTES } from "@takten/assets";
import { sortedKeys } from "@takten/scene";
import { Schema as S, SchemaIssue } from "effect";
import { unitRotation } from "../curves";
import { motionOrder } from "../pose";
import type { MotionDocument, MotionRotation, MotionTrack } from "../types";

export const id = S.NonEmptyString;
const optional = S.optionalKey;
const number = S.Finite;
const index = S.Int.check(S.isGreaterThanOrEqualTo(0));
const text = new TextEncoder();
export function checkMotionSize(source: string, file: string) {
  const bytes = text.encode(source).length;
  if (bytes > 2097152) throw new DataError(file, [], "source: " + bytes + " bytes exceeds 2097152");
}
export const vector = S.mutable(S.Tuple([number, number, number]));
export const rotation = S.mutable(S.Tuple([number, number, number, number]));
export const values = S.mutable(S.Array(number));
export const path = S.Literals(["translation", "rotation", "scale", "weights"]);
export const interpolation = S.Literals(["STEP", "LINEAR", "CUBICSPLINE"]);
export const keySchema = S.Struct({
  time: number,
  value: values,
  inTangent: optional(values),
  outTangent: optional(values),
});
export const trackSchema = S.Struct({
  target: id,
  path,
  interpolation,
  keys: S.mutable(S.Array(keySchema)),
  locked: optional(S.Boolean),
});
export const clipSchema = S.Struct({
  name: id,
  scene: id,
  duration: number,
  tracks: S.mutable(S.Array(trackSchema)),
  source: optional(S.Struct({ selector: id, digest: id })),
});
export const jointSchema = S.Struct({
  label: optional(id),
  parent: optional(id),
  pivot: vector,
  rotation: optional(rotation),
});
export const socketSchema = S.Struct({
  label: optional(id),
  target: id,
  translation: vector,
  rotation: optional(rotation),
});
const targetSchema = S.Struct({
  index,
  label: S.String,
  externalId: optional(id),
  parent: optional(id),
  scenes: S.mutable(S.Array(id)),
  role: S.Literals(["joint", "node", "mesh"]),
  restLocal: S.Struct({ translation: vector, rotation, scale: vector, weights: optional(values) }),
  skins: S.mutable(
    S.Array(
      S.Struct({ skin: index, slot: index, inverseBind: values.check(S.isBetweenLength(16, 16)) }),
    ),
  ),
});
export const importedRigSchema = S.Struct({
  kind: S.Literal("imported"),
  digest: id,
  supplied: optional(S.mutable(S.Array(id))),
  targets: S.Record(id, targetSchema),
});
export const voxelRigSchema = S.Struct({
  kind: S.Literals(["skeleton", "parts"]),
  joints: S.Record(id, jointSchema),
  bindings: S.Record(id, id),
});
export const documentSchema = S.Struct({
  version: S.Literal(1),
  model: id,
  rig: S.Union([importedRigSchema, voxelRigSchema]),
  clips: S.Record(id, clipSchema),
  sockets: optional(S.Record(id, socketSchema)),
});
const decode = S.decodeUnknownSync(documentSchema, { onExcessProperty: "error" });

export function checkMotionFile(file: string) {
  if (!/^motions\/(?:[^/]+\/)*[^/]+\.motion3d\.json$/.test(file) || !relativePath(file)) {
    throw new DataError(file, [], "expected motions/<name>.motion3d.json");
  }
}
function relativePath(name: string) {
  return (
    canBeNamed(name) &&
    !name.includes("\\") &&
    !name.includes(":") &&
    !/\p{Cc}/u.test(name) &&
    name.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function normalize(value: number[], where: string, previous?: number[]): MotionRotation {
  if (value.every((v) => v === 0)) throw new Error(where + ": zero rotation");
  const length2 = value.reduce((sum, v) => sum + v * v, 0);
  if (!Number.isFinite(length2) || length2 === 0)
    throw new Error(where + ": invalid quaternion length");
  const q = Math.abs(length2 - 1) < 1e-15 ? (value as MotionRotation) : unitRotation(value);
  if (previous && q.reduce((sum, v, i) => sum + v * previous[i]!, 0) < 0)
    return [-q[0], -q[1], -q[2], -q[3]];
  return q;
}

function validateTrack(
  track: MotionTrack,
  duration: number,
  size: number,
  file: string,
  clip: string,
  index: number,
) {
  const cubic = track.interpolation === "CUBICSPLINE";
  const location = ["clips", clip, "tracks", index, "keys"];
  const channel = track.target + "." + track.path;
  if (track.keys.length < (cubic ? 2 : 1))
    throw new DataError(file, location, channel + ": insufficient keys for " + track.interpolation);
  for (const [i, key] of track.keys.entries()) {
    const invalid = (field: string, reason: string) =>
      new DataError(file, [...location, i, field], channel + " at " + key.time + ": " + reason);
    const prev = track.keys[i - 1];
    if (key.time < 0 || key.time > duration) throw invalid("time", "outside [0, " + duration + "]");
    if (prev && Math.fround(key.time) <= Math.fround(prev.time))
      throw invalid("time", "out of order or float32 collision");
    if (key.time < duration && Math.fround(key.time) === Math.fround(duration))
      throw invalid("time", "float32 collision with duration");
    if (!cubic && (key.inTangent || key.outTangent))
      throw invalid(key.inTangent ? "inTangent" : "outTangent", "tangents require CUBICSPLINE");
    for (const field of cubic
      ? (["value", "inTangent", "outTangent"] as const)
      : (["value"] as const)) {
      const data = key[field];
      if (!data || data.length !== size || data.some((v) => !Number.isFinite(Math.fround(v))))
        throw invalid(field, "expected " + size + " finite float32 components");
    }
    if (track.path === "rotation") {
      if (key.value.every((v) => v === 0)) throw invalid("value", "zero rotation");
      key.value = normalize(
        key.value,
        channel,
        track.interpolation === "LINEAR" ? prev?.value : undefined,
      );
    }
  }
}

function validate(doc: MotionDocument, file: string) {
  const { model, rig, clips, sockets } = doc;
  if (!relativePath(model) || !(rig.kind === "imported" ? /\.glb$/i : /\.voxel$/).test(model))
    throw new Error(
      "model: expected an asset-relative " + (rig.kind === "imported" ? "GLB" : "voxel") + " path",
    );
  const nodes = rig.kind === "imported" ? rig.targets : rig.joints;
  for (const record of [nodes, clips, sockets]) {
    for (const key of Object.keys(record))
      if (Object.hasOwn(Object.prototype, key)) throw new Error("Reserved ID " + key);
  }
  const ids = motionOrder(rig);
  const joints =
    rig.kind === "imported" ? ids.filter((key) => rig.targets[key]!.role === "joint") : ids;
  if (joints.length > 128) throw new Error("rig: " + joints.length + " joints exceeds 128");
  if (rig.kind === "imported") {
    const indices = new Set<number>();
    for (const [key, target] of Object.entries(rig.targets)) {
      if (indices.has(target.index))
        throw new Error("rig.targets." + key + ": duplicate index " + target.index);
      indices.add(target.index);
      target.restLocal.rotation = normalize(target.restLocal.rotation, "rig.targets." + key);
    }
  } else {
    const roots = ids.filter((key) => !rig.joints[key]!.parent);
    if (rig.kind === "skeleton" && roots.length !== 1)
      throw new Error("rig.joints: expected one root, got " + roots.join(", "));
    for (const [key, joint] of Object.entries(rig.joints)) {
      if (joint.pivot.some((v) => !Number.isSafeInteger(v * 2)))
        throw new Error("rig.joints." + key + ".pivot: expected half-cell increments");
      if (joint.rotation) joint.rotation = normalize(joint.rotation, "rig.joints." + key);
    }
    for (const [part, target] of Object.entries(rig.bindings)) {
      if (!Object.hasOwn(nodes, target))
        throw new Error("rig.bindings." + part + ": missing target " + target);
    }
  }
  for (const [key, socket] of Object.entries(sockets)) {
    if (!Object.hasOwn(nodes, socket.target))
      throw new Error("sockets." + key + ": missing target " + socket.target);
    if (socket.rotation) socket.rotation = normalize(socket.rotation, "sockets." + key);
  }
  const names = new Set<string>();
  const supplied = new Set(rig.kind === "imported" ? rig.supplied : []);
  const count = Object.keys(clips).length;
  if (count > 64) throw new Error("clips: " + count + " exceeds 64 takes");
  let total = 0;
  for (const [key, clip] of Object.entries(clips)) {
    const where = "clips." + key;
    if (supplied.has(clip.name))
      throw new DataError(file, ["clips", key, "name"], "duplicate supplied selector " + clip.name);
    if (names.has(clip.name)) throw new Error(where + ".name: duplicate selector " + clip.name);
    names.add(clip.name);
    if (text.encode(clip.name).length > MODEL_SELECTOR_BYTES || /[\ud800-\udfff]/u.test(clip.name))
      throw new Error(where + ".name: expected at most " + MODEL_SELECTOR_BYTES + " UTF-8 bytes");
    if (!(Math.fround(clip.duration) > 0 && Number.isFinite(Math.fround(clip.duration))))
      throw new Error(where + ".duration: expected positive float32 seconds");
    if (rig.kind !== "imported" && clip.scene !== "Model")
      throw new Error(where + ".scene: expected Model");
    const paths = new Set<string>();
    for (const [i, track] of clip.tracks.entries()) {
      const channel = track.target + "." + track.path;
      const at = where + ".tracks[" + i + "] " + channel;
      if (paths.has(channel)) throw new Error(at + ": duplicate channel");
      paths.add(channel);
      if (!Object.hasOwn(nodes, track.target)) throw new Error(at + ": missing target");
      const imported = rig.kind === "imported" ? rig.targets[track.target] : undefined;
      if (imported && !imported.scenes.includes(clip.scene))
        throw new Error(at + ": target outside scene " + clip.scene);
      const size =
        track.path === "weights"
          ? imported?.restLocal.weights?.length
          : track.path === "rotation"
            ? 4
            : 3;
      if (!size) throw new Error(at + ": target has no morph weights");
      validateTrack(track, clip.duration, size, file, key, i);
      total += track.keys.length;
    }
  }
  if (total > 65536) throw new Error("clips: " + total + " keys exceeds 65536");
}

// Authored IDs have no insertion order. Saving and reopening must preserve GLB indices and query pages.
function ordered<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(sortedKeys(record).map((key) => [key, record[key]!]));
}

export function readMotion(raw: unknown, file = "motion"): MotionDocument {
  try {
    const data = decode(raw);
    const { rig } = data;
    const doc: MotionDocument = {
      ...data,
      rig:
        rig.kind === "imported"
          ? { ...rig, targets: ordered(rig.targets) }
          : { ...rig, joints: ordered(rig.joints), bindings: ordered(rig.bindings) },
      clips: ordered(data.clips),
      sockets: ordered(data.sockets ?? {}),
    };
    validate(doc, file);
    checkMotionSize(JSON.stringify(doc) + "\n", file);
    return doc;
  } catch (error) {
    if (error instanceof DataError) throw error;
    if (S.isSchemaError(error)) {
      const issues = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues;
      const issue = issues.reduce((a, b) =>
        (a.path?.length ?? 0) > (b.path?.length ?? 0) ? a : b,
      );
      throw new DataError(
        file,
        issue.path?.map((k) => (typeof k === "object" ? String(k.key) : String(k))) ?? [],
        issue.message,
      );
    }
    if (error instanceof Error) throw new DataError(file, [], error.message);
    throw error;
  }
}
