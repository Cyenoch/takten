import type {
  RawGenericJoint,
  RawShape,
  RawVector,
} from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import type { EntityId, World } from "@takten/ecs";
import type { Pose3D, Quaternion } from "@takten/math";
import { Velocity3D, validateVelocity3D, type GeometryCatalog3D } from "@takten/physics3d";
import type { Body, Collider, Definition, Joint } from "./definitions";
import { zero, type Native } from "./native";

function rotation(n: Native, p: Quaternion) {
  return new n.raw.RawRotation(p.qx, p.qy, p.qz, p.qw);
}

export function bodyType(n: Native, body: Body) {
  const types = n.raw.RawRigidBodyType;
  return body.type === "fixed"
    ? types.Fixed
    : body.type === "dynamic"
      ? types.Dynamic
      : types.KinematicPositionBased;
}

export function constrainedVelocity(n: Native, mask: number, x: number, y: number, z: number) {
  return new n.raw.RawVector(mask & 1 ? 0 : x, mask & 2 ? 0 : y, mask & 4 ? 0 : z);
}

export function createBody(n: Native, id: EntityId, body: Body, pose: Pose3D, world?: World) {
  const v = world?.has(id, Velocity3D) ? world.get(id, Velocity3D) : undefined;
  if (v) validateVelocity3D(v, id);
  const t = body.lockTranslations,
    r = body.lockRotations;
  const position = n.vector(pose),
    orientation = rotation(n, pose),
    origin = n.vector(zero);
  const moving = v && body.type !== "fixed";
  const linear = moving
    ? constrainedVelocity(n, body.type === "dynamic" ? t : 0, v.x, v.y, v.z)
    : n.vector(zero);
  const angular = moving
    ? constrainedVelocity(n, body.type === "dynamic" ? r : 0, v.wx, v.wy, v.wz)
    : n.vector(zero);
  try {
    const handle = n.bodies.createRigidBody(
      true,
      position,
      orientation,
      body.gravityScale,
      0,
      true,
      origin,
      linear,
      angular,
      origin,
      orientation,
      !(t & 1),
      !(t & 2),
      !(t & 4),
      !(r & 1),
      !(r & 2),
      !(r & 4),
      body.linearDamping,
      body.angularDamping,
      bodyType(n, body),
      body.canSleep,
      false,
      0,
      body.ccd,
      0,
      0,
      0,
    );
    n.bodyHandles.set(id, handle);
    n.bodyIds.set(handle, id);
  } finally {
    angular.free();
    linear.free();
    origin.free();
    orientation.free();
    position.free();
  }
}

export function shapeOf(
  n: Native,
  { id, data: c }: Definition<Collider>,
  catalog: GeometryCatalog3D,
) {
  const Shape = n.raw.RawShape;
  switch (c.shape) {
    case "box":
      return Shape.cuboid(c.hx, c.hy, c.hz);
    case "capsule":
      return Shape.capsule(c.halfHeight, c.radius);
    case "cylinder":
      return Shape.cylinder(c.halfHeight, c.radius);
    case "sphere":
      return Shape.ball(c.radius);
  }
  const entry = catalog.shapes[c.geometry]!;
  switch (entry.kind) {
    case "hull":
    case "trimesh": {
      const shape =
        entry.kind === "hull"
          ? Shape.convexHull(entry.vertices)
          : Shape.trimesh(entry.vertices, entry.indices, 0);
      if (!shape) throw new Error(`[physics3d] ${id} Collider3D invalid ${c.shape}`);
      return shape;
    }
    case "compound": {
      const positions = new Float32Array(entry.parts.length * 3);
      const rotations = new Float32Array(entry.parts.length * 4);
      const shapes = entry.parts.map((part, i) => {
        positions.set([part.x, part.y, part.z], 3 * i);
        rotations.set([part.qx, part.qy, part.qz, part.qw], 4 * i);
        return part.shape === "box"
          ? Shape.cuboid(part.hx, part.hy, part.hz)
          : Shape.cylinder(part.halfHeight, part.radius);
      });
      // Rapier takes ownership of the child shapes when building the compound.
      return Shape.compound(shapes, positions, rotations, 0);
    }
    case "heightfield": {
      const scale = new n.raw.RawVector(entry.width, 1, entry.depth);
      try {
        return Shape.heightfield(entry.rows, entry.columns, entry.heights, scale, 0);
      } finally {
        scale.free();
      }
    }
  }
}

const allCollisionTypes = 60943; // Rapier ActiveCollisionTypes.ALL, including fixed sensors against kinematics.
const collisionEvents = 1;

export function groups(c: Collider) {
  return ((c.membership << 16) | c.filter) >>> 0;
}

export function createCollider(
  n: Native,
  def: Definition<Collider>,
  catalog: GeometryCatalog3D,
  space: "body" | "world" = "body",
) {
  return attachCollider(n, def, shapeOf(n, def, catalog), space);
}

/** Takes ownership of the shape wrapper. Rapier retains the geometry on the collider. */
export function attachCollider(
  n: Native,
  def: Definition<Collider>,
  shape: RawShape,
  space: "body" | "world" = "body",
) {
  const { id, a: body, data: c } = def;
  const frame = def.local ?? c;
  const offset = n.vector(frame),
    orientation = rotation(n, frame),
    origin = n.vector(zero);
  try {
    const handle = n.colliders.createCollider(
      true,
      shape,
      offset,
      orientation,
      0,
      0,
      origin,
      origin,
      orientation,
      c.sensor ? 0 : c.density,
      c.friction,
      c.restitution,
      0,
      0,
      c.sensor,
      groups(c),
      0xffffffff,
      allCollisionTypes,
      0,
      collisionEvents,
      0,
      0,
      space === "body",
      space === "body" ? n.bodyHandles.get(body)! : 0,
      n.bodies,
    );
    if (handle === undefined) throw new Error(`[physics3d] ${id} Collider3D rejected by Rapier`);
    n.colliderHandles.set(id, handle);
    n.colliderIds.set(handle, id);
    n.owners.set(id, body);
  } finally {
    origin.free();
    orientation.free();
    offset.free();
    shape.free();
  }
}

function parameters(n: Native, j: Joint, a: RawVector, b: RawVector): RawGenericJoint | undefined {
  const Joint = n.raw.RawGenericJoint;
  if (j.type === "spherical") return Joint.spherical(a, b);
  if (j.type === "fixed") {
    const frameA = new n.raw.RawRotation(j.aqx, j.aqy, j.aqz, j.aqw);
    const frameB = new n.raw.RawRotation(j.bqx, j.bqy, j.bqz, j.bqw);
    try {
      return Joint.fixed(a, frameA, b, frameB);
    } finally {
      frameB.free();
      frameA.free();
    }
  }
  const length = Math.sqrt(j.axisX * j.axisX + j.axisY * j.axisY + j.axisZ * j.axisZ);
  const axis = new n.raw.RawVector(j.axisX / length, j.axisY / length, j.axisZ / length);
  try {
    return j.type === "revolute"
      ? Joint.revolute(a, b, axis)
      : Joint.prismatic(a, b, axis, j.limited, j.min, j.max);
  } finally {
    axis.free();
  }
}

export function createJoint(n: Native, { id, data: j, a, b }: Definition<Joint>) {
  const anchorA = new n.raw.RawVector(j.ax, j.ay, j.az);
  const anchorB = new n.raw.RawVector(j.bx, j.by, j.bz);
  let joint: RawGenericJoint | undefined;
  try {
    joint = parameters(n, j, anchorA, anchorB);
    if (!joint) throw new Error(`[physics3d] ${id} invalid Joint3D axis`);
    const handle = n.joints.createJoint(joint, n.bodyHandles.get(a)!, n.bodyHandles.get(b)!, true);
    n.jointHandles.set(id, handle);
    configureJoint(n, handle, j);
  } finally {
    joint?.free();
    anchorB.free();
    anchorA.free();
  }
}

export function configureJoint(n: Native, handle: number, j: Joint, old?: Joint) {
  if (old?.contactsEnabled !== j.contactsEnabled)
    n.joints.jointSetContactsEnabled(handle, j.contactsEnabled);
  const axis = j.type === "revolute" ? n.raw.RawJointAxis.AngX : n.raw.RawJointAxis.LinX;
  if (j.limited && (!old?.limited || old.min !== j.min || old.max !== j.max))
    n.joints.jointSetLimits(handle, axis, j.min, j.max);
  if (!j.motor) return;
  if (
    !old?.motor ||
    old.targetPosition !== j.targetPosition ||
    old.targetVelocity !== j.targetVelocity ||
    old.stiffness !== j.stiffness ||
    old.damping !== j.damping
  )
    n.joints.jointConfigureMotor(
      handle,
      axis,
      j.targetPosition,
      j.targetVelocity,
      j.stiffness,
      j.damping,
    );
  if (!old?.motor || old.maxForce !== j.maxForce)
    n.joints.jointSetMotorMaxForce(handle, axis, j.maxForce);
}
