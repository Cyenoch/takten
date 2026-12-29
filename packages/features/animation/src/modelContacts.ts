import type { EntityId, World } from "@takten/ecs";
import { affine3D, detAtan2, type Affine3D, type Quaternion, type Vec3 } from "@takten/math";
import { identityPose, inverse, product, type PoseHierarchy, type PoseNode } from "./modelCurves";
import {
  add,
  align,
  checkChain,
  cross,
  dot,
  length,
  point,
  project,
  jointRotation,
  reach,
  rotate,
  setJointRotation,
  sub,
  turn,
  unit,
} from "./modelIk";

const zero = { x: 0, y: 0, z: 0 };
const up = { x: 0, y: 1, z: 0 };
const tolerance = 1e-7;

export interface ContactPlane3D {
  readonly point: Vec3;
  /** Points to the free side of the surface. */
  readonly normal: Vec3;
}

export interface PartnerJoint {
  readonly world: World;
  readonly entity: EntityId;
}

export type ContactTarget3D =
  | Vec3
  | { readonly delta: Vec3 }
  | { readonly joint: string; readonly offset?: Vec3; readonly actor?: PartnerJoint };

interface ContactChain {
  readonly start: string;
  readonly middle: string;
  /** Omit to retain the authored plane of the limb. */
  readonly pole?: Vec3;
}

type Surface = ContactPlane3D | ((probe: Readonly<Vec3>) => ContactPlane3D | undefined);

export type ModelContact3D = {
  readonly id: string;
  readonly joint: string;
  /** A descendant carrying the point, e.g. a toe or a tool grip. */
  readonly marker?: string;
  /** Local to the marker, or to the joint when no marker is given. */
  readonly offset?: Vec3;
  readonly weight?: number;
  /** Independent skin joints retain their scale. Turns require positive uniform parent scales. */
  readonly followers?: readonly { readonly joint: string; readonly driver: string }[];
} & (
  | (ContactChain & {
      readonly kind: "plant";
      readonly plane: Surface;
      /** The planted anchor in current model space. Overrides stride while locked. */
      readonly lock?: Vec3;
      readonly stride?: { readonly direction: Vec3; readonly scale: number };
      /** Separation from the plane, in model units. */
      readonly gap?: number;
      /** Maximum tilt from model up in radians. */
      readonly tilt?: number;
    })
  | (ContactChain & { readonly kind: "pin"; readonly target: ContactTarget3D })
  | { readonly kind: "warp"; readonly target?: ContactTarget3D; readonly rotation?: Quaternion }
  | {
      readonly kind: "clearance";
      readonly plane: Surface;
      readonly radius?: number;
      /** Omit to measure without correcting. */
      readonly turn?: { readonly axis: Vec3; readonly limit: number };
    }
);

export interface ModelContactResult {
  readonly id: string;
  readonly joint: string;
  readonly kind: ModelContact3D["kind"];
  readonly position: Vec3;
  readonly target: Vec3;
  readonly weight: number;
  /** Unit normal in model space when a surface was sampled. */
  readonly normal?: Vec3;
  readonly residual: number;
  readonly penetration: number;
  readonly reachable: boolean;
}

/** A smooth entry and release in the caller's time units. The plateau includes both endpoints. */
export function contactWeight(
  time: number,
  start: number,
  plant: number,
  release: number,
  end: number,
): number {
  if (!(
    start <= plant &&
    plant <= release &&
    release <= end &&
    Number.isFinite(time + start + plant + release + end)
  ))
    throw new Error("[animation] expected a finite, ordered contact interval");
  if (time < start || time > end) return 0;
  const x =
    time < plant
      ? (time - start) / (plant - start)
      : time > release
        ? (end - time) / (end - release)
        : 1;
  return x * x * (3 - 2 * x);
}

/** Bring a world plane into model space, including a tilted or nonuniform parent. */
export function contactPlane(
  modelToWorld: Readonly<Affine3D>,
  plane: ContactPlane3D,
): ContactPlane3D {
  const m = modelToWorld;
  const { x, y, z } = plane.normal;
  return {
    point: affine3D.transformPoint(
      { ...zero },
      affine3D.invert(affine3D.identity(), m),
      plane.point,
    ),
    normal: unit({
      x: m.m00 * x + m.m10 * y + m.m20 * z,
      y: m.m01 * x + m.m11 * y + m.m21 * z,
      z: m.m02 * x + m.m12 * y + m.m22 * z,
    }),
  };
}

export type ResolvePartner = (actor: PartnerJoint, joint: string, offset: Vec3) => Vec3;
type At = (id: string) => PoseNode;
type Measurement = {
  -readonly [Field in keyof ModelContactResult]: ModelContactResult[Field];
};

function targetPoint(raw: ContactTarget3D, current: Vec3, at: At, resolve?: ResolvePartner): Vec3 {
  if ("delta" in raw) return add(current, raw.delta);
  if (!("joint" in raw)) return raw;
  const { actor, joint, offset = zero } = raw;
  if (!actor) return affine3D.transformPoint({ ...zero }, at(joint).global, offset);
  if (!resolve)
    throw new Error(`[animation] contact with ${actor.entity}.${joint} requires a sampled partner`);
  return resolve(actor, joint, offset);
}

function tilt(node: PoseNode, rotation: Quaternion, weight: number) {
  const before = { ...node.local };
  rotate(node, rotation);
  if (weight < 1) affine3D.interpolate(node.local, before, node.local, weight);
}

// The chain reaches the ankle/wrist, with the authored roll restored around the chosen marker.
function place(
  pose: PoseHierarchy,
  c: Extract<ModelContact3D, { kind: "plant" | "pin" }>,
  at: At,
  shift: Vec3,
) {
  if (length(shift) < 1e-10) return true;
  if (c.pole && !Number.isFinite(length(c.pole)))
    throw new Error(`[animation] invalid bend direction for "${c.id}"`);
  const joint = at(c.joint);
  const orientation = jointRotation(joint);
  const root = point(at(c.start));
  const axis = sub(point(joint), root);
  const upper = sub(point(at(c.middle)), root);
  const pole = c.pole ?? (length(axis) > tolerance ? project(upper, unit(axis)) : upper);
  const result = reach(
    pose,
    {
      kind: "reach",
      start: c.start,
      middle: c.middle,
      end: c.joint,
      target: add(point(joint), shift),
      pole,
    },
    at,
  );
  setJointRotation(joint, orientation);
  pose.compose();
  return result.reachable;
}

function setPoint(node: PoseNode, target: Vec3) {
  if (node.parent)
    affine3D.transformPoint(
      target,
      affine3D.invert(affine3D.identity(), node.parent.global),
      target,
    );
  Object.assign(node.local, target);
}

// On a turn, signed distance is a*cos(theta) + b*sin(theta) plus the axial projection.
// Use the nearer crossing. If it is out of reach, stop at the best allowed orientation.
function clear(p: Vec3, pivot: Vec3, normal: Vec3, depth: number, axis: Vec3, limit: number) {
  const lever = sub(p, pivot);
  const a = dot(normal, project(lever, axis));
  const b = dot(normal, cross(axis, lever));
  const r = Math.sqrt(a * a + b * b);
  if (r < tolerance) return 0;
  const peak = detAtan2(b, a);
  const d = Math.min(r, a + depth);
  const span = detAtan2(Math.sqrt(Math.max(0, r * r - d * d)), d);
  const angle = Math.max(0, Math.abs(peak) - span);
  return Math.sign(peak) * Math.min(limit, angle);
}

function follow(pose: PoseHierarchy, at: At, followers: NonNullable<ModelContact3D["followers"]>) {
  const offsets = followers.map(({ joint, driver: driverId }) => {
    const bone = at(joint);
    const driver = at(driverId);
    const offset = sub(point(bone), point(driver));
    const delta = identityPose();
    inverse(delta, jointRotation(driver));
    return { bone, driver, offset, delta, orientation: jointRotation(bone) };
  });
  return () => {
    for (const { bone, driver, offset, delta, orientation } of offsets) {
      // Transfer only the driver's rigid motion. Its inherited scale can contain float32 noise.
      product(delta, jointRotation(driver), delta);
      if (bone.parent && (delta.qx || delta.qy || delta.qz)) checkChain(bone.parent);
      Object.assign(delta, point(driver));
      affine3D.transformPoint(offset, affine3D.fromTRS(affine3D.identity(), delta), offset);
      setPoint(bone, offset);
      product(orientation, delta, orientation);
      setJointRotation(bone, orientation);
      bone.compose();
    }
    pose.compose();
  };
}

function measure(c: ModelContact3D, at: At, out: Vec3) {
  return affine3D.transformPoint(out, at(c.marker ?? c.joint).global, c.offset ?? zero);
}

function solve(
  pose: PoseHierarchy,
  c: ModelContact3D,
  at: At,
  out: Measurement,
  resolve?: ResolvePartner,
) {
  const joint = at(c.joint);
  const weight = c.weight ?? 1;
  const before = measure(c, at, out.position);
  if (c.marker && c.marker !== c.joint) {
    let parent = at(c.marker).parent;
    while (parent && parent !== joint) parent = parent.parent;
    if (!parent)
      throw new Error(`[animation] marker "${c.marker}" must descend from contact "${c.joint}"`);
  }
  if (!c.id || !(weight >= 0 && weight <= 1) || !Number.isFinite(length(before)))
    throw new Error(`[animation] invalid contact "${c.id}" on ${c.joint}`);
  out.id = c.id;
  out.joint = c.joint;
  out.kind = c.kind;
  out.weight = weight;
  out.reachable = true;
  out.normal = undefined;
  Object.assign(out.target, before);
  let rotation: Quaternion | undefined;
  if (c.kind === "plant" || c.kind === "clearance") {
    let sample = before;
    if (c.kind === "plant") {
      if (c.lock) sample = c.lock;
      else if (c.stride) {
        const dir = unit(c.stride.direction);
        const stride = dot(sub(before, point(at(c.start))), dir);
        sample = add(before, dir, stride * (c.stride.scale - 1));
      }
    }
    const plane = typeof c.plane === "function" ? c.plane(sample) : c.plane;
    if (!plane) {
      out.reachable = false;
      return;
    }
    const normal = (out.normal = unit(plane.normal));
    const height = dot(sub(sample, plane.point), normal);
    if (c.kind === "clearance") {
      const radius = c.radius ?? 0;
      const depth = radius - height;
      const limit = c.turn?.limit ?? 0;
      if (!(limit >= 0 && limit <= Math.PI && radius >= 0 && Number.isFinite(depth)))
        throw new Error(`[animation] invalid clearance "${c.id}"`);
      Object.assign(out.target, add(before, normal, depth));
      if (depth > 0 && c.turn && weight) {
        const axis = unit(c.turn.axis);
        const angle = clear(before, point(joint), normal, depth, axis, limit);
        if (angle) {
          checkChain(joint);
          const carry = c.followers?.length ? follow(pose, at, c.followers) : undefined;
          rotate(joint, turn(axis, angle * weight));
          pose.compose();
          carry?.();
        }
      }
      return;
    }
    const limit = c.tilt ?? Math.PI;
    if (!(limit >= 0 && limit <= Math.PI && (!c.stride || c.stride.scale >= 0)))
      throw new Error(`[animation] invalid plant "${c.id}"`);
    Object.assign(out.target, add(sample, normal, (c.gap ?? 0) - height));
    if (limit && normal.y < 1 - 1e-12) rotation = align(up, normal, limit).rotation;
  } else {
    if (c.target) Object.assign(out.target, targetPoint(c.target, before, at, resolve));
    if (c.kind === "warp") rotation = c.rotation;
  }
  if (!Number.isFinite(length(out.target)))
    throw new Error(`[animation] non-finite target for contact "${c.id}"`);
  if (!weight) return;
  const shift = sub(out.target, before);
  if (!rotation && length(shift) < 1e-10) return;
  const move = add(before, shift, weight);
  const applyFollowers = c.followers?.length ? follow(pose, at, c.followers) : undefined;
  if (rotation) {
    checkChain(joint);
    tilt(joint, affine3D.normalizeRotation({ ...rotation }), weight);
    pose.compose();
    measure(c, at, before);
  }
  const delta = sub(move, before);
  if (c.kind === "warp") {
    if (length(delta) > 1e-10) {
      setPoint(joint, add(point(joint), delta));
      pose.compose();
    }
  } else out.reachable = place(pose, c, at, delta);
  applyFollowers?.();
}

export class PoseContacts {
  readonly results: Measurement[] = [];
  constructor(private readonly pose: PoseHierarchy) {}
  private readonly at = (id: string) => {
    const node = this.pose.byId.get(id);
    if (!node)
      throw new Error(`[animation] unknown contact joint "${id}" in ${this.pose.sceneData.name}`);
    return node;
  };

  solve(contacts: readonly ModelContact3D[], resolve?: ResolvePartner) {
    for (let i = 0; i < contacts.length; i++) {
      const c = contacts[i]!;
      const out = (this.results[i] ??= {
        id: c.id,
        joint: c.joint,
        kind: c.kind,
        target: { ...zero },
        position: { ...zero },
        residual: 0,
        weight: 0,
        penetration: 0,
        reachable: true,
      });
      solve(this.pose, c, this.at, out, resolve);
    }
    this.results.length = contacts.length;
    // A later contact can move an earlier probe. Report the geometry actually drawn.
    for (let i = 0; i < contacts.length; i++) {
      const c = contacts[i]!,
        out = this.results[i]!;
      const p = measure(c, this.at, out.position);
      if (
        (c.kind === "pin" || c.kind === "warp") &&
        c.target &&
        "joint" in c.target &&
        !c.target.actor
      )
        Object.assign(out.target, targetPoint(c.target, p, this.at));
      const diff = sub(out.target, p);
      out.penetration = out.normal ? Math.max(0, dot(out.normal, diff)) : 0;
      out.residual = c.kind === "clearance" ? out.penetration : length(diff);
      if (c.kind === "clearance") {
        out.reachable = out.reachable && out.penetration < tolerance;
        Object.assign(out.target, add(p, out.normal ?? zero, out.penetration));
      }
    }
    return this.results;
  }
}
