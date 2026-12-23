import { Schema as S } from "effect";
import {
  clipSchema,
  documentSchema,
  id,
  importedRigSchema,
  interpolation,
  jointSchema,
  keySchema,
  path,
  rotation,
  socketSchema,
  trackSchema,
  vector,
  voxelRigSchema,
} from "./read";

const optional = S.optionalKey;
const kind = S.Literal;
const n = S.Finite;
const strings = S.Array(id);
const pairs = S.Record(id, id);
const axis = S.Literals(["x", "y", "z"]);
const space = S.Literals(["local", "model"]);
const clip = { clip: id };
const channel = { ...clip, target: id, path };
const selection = { ...channel, times: S.Array(n).check(S.isMinLength(1)) };
const collision = optional(S.Literals(["reject", "replace"]));
const control = {
  ...clip,
  time: n,
  target: vector,
  space: kind("model"),
  maxResidual: n.check(S.isGreaterThanOrEqualTo(0)),
  weight: optional(n),
};
const pose = {
  ...clip,
  time: n,
  targets: strings.check(S.isMinLength(1)),
  paths: optional(S.Array(path)),
};
const change = S.Union([
  S.Struct({ kind: kind("addClip"), ...clip, name: id, scene: id, duration: n }),
  S.Struct({ kind: kind("copyClip"), ...clip, from: id, name: id, targets: optional(strings) }),
  S.Struct({ kind: kind("importClip"), ...clip, take: clipSchema }),
  S.Struct({
    kind: kind("copyAction"),
    ...clip,
    source: importedRigSchema,
    take: clipSchema,
    name: id,
    scene: id,
    targets: optional(strings),
    mapping: optional(pairs),
    omit: optional(strings),
  }),
  S.Struct({ kind: kind("renameClip"), ...clip, name: id }),
  S.Struct({ kind: kind("deleteClip"), ...clip }),
  S.Struct({ kind: kind("setDuration"), ...clip, duration: n }),
  S.Struct({ kind: kind("setTrack"), ...clip, track: trackSchema }),
  S.Struct({ kind: kind("deleteTrack"), ...channel }),
  S.Struct({ kind: kind("lockTrack"), ...channel, locked: S.Boolean }),
  S.Struct({
    kind: kind("setKey"),
    ...channel,
    ...keySchema.fields,
    space: optional(space),
    interpolation: optional(interpolation),
  }),
  S.Struct({ kind: kind("deleteKey"), ...channel, time: n }),
  S.Struct({ kind: kind("deleteKeys"), ...selection }),
  S.Struct({ kind: kind("moveKeys"), ...selection, offset: n, collision }),
  S.Struct({ kind: kind("duplicateKeys"), ...selection, offset: n, collision }),
  S.Struct({ kind: kind("scaleKeys"), ...selection, anchor: n, factor: n, collision }),
  S.Struct({ kind: kind("setInterpolation"), ...channel, interpolation }),
  S.Struct({
    kind: kind("resampleRotation"),
    ...clip,
    target: id,
    rate: n.check(S.isGreaterThan(0)),
    maxAngle: n
      .check(S.isGreaterThanOrEqualTo(0))
      .annotate({ description: "Maximum sampled angular error in radians" }),
  }),
  S.Struct({ kind: kind("retime"), ...clip, factor: n }),
  S.Struct({ kind: kind("trim"), ...clip, from: n, to: n }),
  S.Struct({ kind: kind("split"), ...clip, time: n, into: id, name: id }),
  S.Struct({ kind: kind("resetPose"), ...pose }),
  S.Struct({
    kind: kind("copyPose"),
    ...pose,
    fromClip: id,
    fromTime: n,
    mapping: optional(pairs),
  }),
  S.Struct({ kind: kind("mirrorPose"), ...pose, pairs, axis }),
  S.Struct({
    kind: kind("reach"),
    ...control,
    start: id,
    middle: id,
    end: id,
    pole: vector,
    offset: optional(vector),
  }),
  S.Struct({
    kind: kind("aim"),
    ...control,
    node: id,
    forward: vector,
    up: vector,
    limit: optional(n),
  }),
  S.Struct({ kind: kind("setSocket"), socket: id, ...socketSchema.fields }),
  S.Struct({ kind: kind("deleteSocket"), socket: id }),
  S.Struct({ kind: kind("setRig"), rig: voxelRigSchema }),
  S.Struct({ kind: kind("rebind"), rig: importedRigSchema, mapping: pairs }),
  S.Struct({ kind: kind("addJoint"), joint: id, ...jointSchema.fields }),
  S.Struct({ kind: kind("renameJoint"), joint: id, label: id }),
  S.Struct({ kind: kind("deleteJoint"), joint: id }),
  S.Struct({ kind: kind("setPivot"), joint: id, pivot: vector, rotation: optional(rotation) }),
  S.Struct({
    kind: kind("reparent"),
    joint: id,
    parent: S.NullOr(id),
    acceptKeyChanges: optional(S.Boolean),
  }),
  S.Struct({
    kind: kind("mirrorSubtree"),
    joint: id,
    axis,
    plane: n,
    pairs,
    parts: optional(pairs),
  }),
  S.Struct({ kind: kind("bind"), part: id, joint: id }),
  S.Struct({ kind: kind("reassign"), part: id, joint: id }),
  S.Struct({ kind: kind("unbind"), part: id }),
]);
export type MotionChange = typeof change.Type;

const contact = S.Struct({
  ...clip,
  time: n,
  socket: id,
  space: kind("model"),
  point: vector,
  maxDistance: n.check(S.isGreaterThanOrEqualTo(0)),
});
const guards = S.Struct({
  unchangedTargets: optional(strings),
  contacts: optional(S.Array(contact).check(S.isMaxLength(2048))),
});
export const editFields = {
  expectedModelDigest: optional(id),
  expectedDependencies: optional(S.Record(id, S.NullOr(id))),
  create: optional(documentSchema),
  changes: optional(S.Array(change).check(S.isBetweenLength(1, 2048))),
  guards: optional(guards),
};
export const editInput = S.Struct({ file: optional(id), ...editFields });
export type MotionEditInput = typeof editInput.Type;
