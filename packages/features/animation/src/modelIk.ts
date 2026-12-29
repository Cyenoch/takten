import {
  affine3D,
  detAtan2,
  detCos,
  detSin,
  type Affine3D,
  type Pose3D,
  type Quaternion,
  type Vec3,
} from "@takten/math";
import { solveTwoBone } from "./ikSolvers";
import { identityPose, inverse, PoseHierarchy, product, type PoseNode } from "./modelCurves";
import type { ModelSceneData } from "./modelData";

export type ModelControl3D = {
  readonly target: Vec3;
  readonly weight?: number;
} & (
  | {
      readonly kind: "reach";
      readonly start: string;
      readonly middle: string;
      readonly end: string;
      /** Model-space bend direction. */
      readonly pole: Vec3;
      /** Fixed point in end-node space. */
      readonly offset?: Vec3;
    }
  | {
      readonly kind: "aim";
      readonly node: string;
      /** Local axis. */
      readonly forward: Vec3;
      /** Model-space up direction. */
      readonly up: Vec3;
      readonly limit?: number;
    }
);

export interface ModelControlResult {
  readonly position: Vec3;
  readonly transform: Readonly<Affine3D>;
  /** Model units for reach, radians for aim. */
  readonly residual: number;
  readonly reachable: boolean;
  readonly fallback: boolean;
}

const epsilon = 1e-10;
const zero = { x: 0, y: 0, z: 0 };
const X = { x: 1, y: 0, z: 0 };
const Y = { x: 0, y: 1, z: 0 };
const Z = { x: 0, y: 0, z: 1 };
export const point = (node: PoseNode): Vec3 => ({
  x: node.global.m03,
  y: node.global.m13,
  z: node.global.m23,
});
export const dot = (a: Vec3, b: Vec3) => a.x * b.x + a.y * b.y + a.z * b.z;
export const length = (a: Vec3) => Math.sqrt(dot(a, a));
export const add = (a: Vec3, b: Vec3, k = 1) => ({
  x: a.x + b.x * k,
  y: a.y + b.y * k,
  z: a.z + b.z * k,
});
export const sub = (a: Vec3, b: Vec3) => add(a, b, -1);
export const cross = (a: Vec3, b: Vec3) => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
export const unit = (v: Vec3) => {
  const n = length(v);
  if (!(n > epsilon && Number.isFinite(n)))
    throw new Error("[animation] expected a finite nonzero axis");
  return { x: v.x / n, y: v.y / n, z: v.z / n };
};
export const project = (v: Vec3, axis: Vec3) => add(v, axis, -dot(v, axis));
function perpendicular(axis: Vec3) {
  let least = X;
  for (const candidate of [Y, Z])
    if (Math.abs(dot(axis, candidate)) < Math.abs(dot(axis, least))) least = candidate;
  return unit(project(least, axis));
}

function direction(matrix: Affine3D, v: Vec3): Vec3 {
  return unit({
    x: matrix.m00 * v.x + matrix.m01 * v.y + matrix.m02 * v.z,
    y: matrix.m10 * v.x + matrix.m11 * v.y + matrix.m12 * v.z,
    z: matrix.m20 * v.x + matrix.m21 * v.y + matrix.m22 * v.z,
  });
}

export function checkChain(node: PoseNode, until?: PoseNode): void {
  for (let at: PoseNode | undefined = node; at; at = at.parent) {
    const { scaleX, scaleY, scaleZ } = at.local;
    if (
      scaleX <= 0 ||
      Math.abs(scaleX - scaleY) > 1e-6 * scaleX ||
      Math.abs(scaleX - scaleZ) > 1e-6 * scaleX
    )
      throw new Error(`[animation] IK node "${at.id}" requires positive uniform inherited scale`);
    if (at === until && at !== node) return;
  }
  if (until) throw new Error(`[animation] IK "${node.id}" must descend from "${until.id}"`);
}

export function turn(axis: Vec3, angle: number): Quaternion {
  const sin = detSin(angle / 2);
  return { qx: axis.x * sin, qy: axis.y * sin, qz: axis.z * sin, qw: detCos(angle / 2) };
}

export function align(from: Vec3, to: Vec3, limit = Math.PI) {
  const axis = cross(from, to);
  const sine = length(axis);
  const angle = detAtan2(sine, dot(from, to));
  const fallback = sine < epsilon && dot(from, to) < 0;
  return {
    angle,
    fallback,
    rotation: turn(sine < epsilon ? perpendicular(from) : unit(axis), Math.min(limit, angle)),
  };
}

// Imported rigid chains can carry independent float32 scale noise. Composing the keyed
// rotations avoids decomposing the small shear that this introduces in a global matrix.
export function jointRotation(node: PoseNode | undefined): Quaternion {
  const rotation = identityPose();
  for (let at = node; at; at = at.parent) product(rotation, at.local, rotation);
  return rotation;
}

/** Set a model-space orientation without changing the joint's local scale. */
export function setJointRotation(node: PoseNode, orientation: Quaternion) {
  const parent = jointRotation(node.parent);
  inverse(parent, parent);
  product(node.local, parent, orientation);
}

/** Apply a model-space rotation through the current parent. Preserve the existing twist. */
export function rotate(node: PoseNode, rotation: Quaternion) {
  const result = identityPose();
  if (node.parent) {
    const parent = jointRotation(node.parent);
    inverse(result, parent);
    product(result, result, rotation);
    product(result, result, parent);
    product(node.local, result, node.local);
  } else product(node.local, rotation, node.local);
}

export function reach(
  pose: PoseHierarchy,
  control: Extract<ModelControl3D, { kind: "reach" }>,
  get: (id: string) => PoseNode,
): ModelControlResult {
  const { target, pole, offset = zero, weight = 1 } = control;
  if (!Number.isFinite(length(offset)))
    throw new Error(`[animation] ${control.end} requires a finite IK offset`);
  const start = get(control.start);
  const mid = get(control.middle);
  const end = get(control.end);
  checkChain(start);
  checkChain(mid, start);
  checkChain(end, mid);
  const tip = () => affine3D.transformPoint({ ...zero }, end.global, offset);
  const origin = point(start);
  const upper = sub(point(mid), origin);
  const lower = sub(tip(), point(mid));
  const a = length(upper);
  const b = length(lower);
  if (!(a > epsilon && b > epsilon))
    throw new Error(`[animation] ${start.id} → ${mid.id} → ${end.id}: zero-length IK segment`);
  const goal = sub(target, origin);
  const distance = length(goal);
  let fallback = distance < epsilon;
  const current = sub(tip(), origin);
  const x = unit(fallback ? (length(current) < epsilon ? upper : current) : goal);
  let y = project(pole, x);
  if (length(y) < epsilon) {
    fallback = true;
    y = project(upper, x);
    if (length(y) < epsilon) y = perpendicular(x);
  }
  y = unit(y);
  const bend = { x: a, y: 0 };
  const endpoint = { x: a + b, y: 0 };
  solveTwoBone([{ x: 0, y: 0 }, bend, endpoint], { x: distance, y: 0 }, true);
  const beforeStart = { ...start.local };
  const beforeMid = { ...mid.local };
  const first = align(unit(upper), unit(add(add(zero, x, bend.x), y, bend.y)));
  rotate(start, first.rotation);
  pose.compose();
  const second = align(
    unit(sub(tip(), point(mid))),
    unit(sub(add(origin, x, endpoint.x), point(mid))),
  );
  rotate(mid, second.rotation);
  affine3D.interpolate(start.local, beforeStart, start.local, weight);
  affine3D.interpolate(mid.local, beforeMid, mid.local, weight);
  pose.compose();
  const position = tip();
  return {
    position,
    transform: { ...end.global, m03: position.x, m13: position.y, m23: position.z },
    residual: length(sub(target, position)),
    reachable: distance >= Math.abs(a - b) - epsilon && distance <= a + b + epsilon,
    fallback: fallback || first.fallback || second.fallback,
  };
}

function aim(
  pose: PoseHierarchy,
  node: PoseNode,
  control: Extract<ModelControl3D, { kind: "aim" }>,
): ModelControlResult {
  checkChain(node);
  const { target, forward, up, weight = 1, limit = Math.PI } = control;
  if (!(limit >= 0 && limit <= Math.PI))
    throw new Error(`[animation] ${node.id} aim limit must be in [0, pi]`);
  const position = point(node);
  const goal = sub(target, position);
  if (length(goal) < epsilon)
    return {
      position,
      transform: { ...node.global },
      residual: 0,
      fallback: true,
      reachable: false,
    };
  const desired = unit(goal);
  const axis = unit(forward);
  const current = direction(node.global, axis);
  const correction = align(current, desired, limit);
  const original = { ...node.local };
  rotate(node, correction.rotation);
  node.compose();
  const aimed = direction(node.global, axis);
  const localUp = Math.abs(dot(axis, Y)) > 1 - epsilon ? Z : Y;
  const from = unit(project(direction(node.global, localUp), aimed));
  const projected = project(up, aimed);
  const fallback = length(projected) < epsilon;
  const to = fallback ? perpendicular(aimed) : unit(projected);
  const roll = detAtan2(dot(aimed, cross(from, to)), dot(from, to));
  rotate(node, turn(aimed, roll));
  affine3D.interpolate(node.local, original, node.local, weight);
  pose.compose();
  const actual = direction(node.global, axis);
  return {
    position,
    transform: { ...node.global },
    residual: align(actual, desired).angle,
    reachable: correction.angle <= limit + epsilon,
    fallback: fallback || correction.fallback,
  };
}

export function applyModelControls(
  pose: PoseHierarchy,
  controls: readonly ModelControl3D[],
): ModelControlResult[] {
  const get = (id: string) => {
    const node = pose.byId.get(id);
    if (!node) throw new Error(`[animation] unknown IK node "${id}" in ${pose.sceneData.name}`);
    return node;
  };
  return controls.map((control) => {
    const { weight = 1 } = control;
    const hint = control.kind === "reach" ? control.pole : control.up;
    if (
      !(weight >= 0 && weight <= 1) ||
      !Number.isFinite(length(control.target)) ||
      !Number.isFinite(length(hint))
    )
      throw new Error("[animation] IK requires finite targets, hints and weight in [0, 1]");
    return control.kind === "reach"
      ? reach(pose, control, get)
      : aim(pose, get(control.node), control);
  });
}

/** Editor and headless solver. Local transforms follow the scene's parent-first order. */
export function solveModelControls(
  scene: ModelSceneData,
  locals: readonly Pose3D[],
  controls: readonly ModelControl3D[],
): ModelControlResult[] {
  if (locals.length !== scene.nodes.length)
    throw new Error(`[animation] ${scene.name}: expected ${scene.nodes.length} local poses`);
  const pose = new PoseHierarchy(scene);
  pose.nodes.forEach((node, i) =>
    affine3D.normalizeRotation(Object.assign(node.local, locals[i]!)),
  );
  pose.compose();
  const results = applyModelControls(pose, controls);
  pose.nodes.forEach((node, i) => Object.assign(locals[i]!, node.local));
  return results;
}
