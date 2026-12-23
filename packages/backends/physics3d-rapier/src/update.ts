import type { EntityId } from "@takten/ecs";
import type { GeometryCatalog3D } from "@takten/physics3d";
import { bodyType, configureJoint, groups, shapeOf, constrainedVelocity } from "./create";
import type { Body, Collider, Definition, Joint } from "./definitions";
import type { Native } from "./native";

export function updateBody(n: Native, handle: number, old: Body, body: Body) {
  const { bodies } = n;
  if (old.type !== body.type) bodies.rbSetBodyType(handle, bodyType(n, body), true);
  if (old.gravityScale !== body.gravityScale) {
    bodies.rbSetGravityScale(handle, body.gravityScale, false);
    // Rapier 0.21's gravity setter leaves the sleep timer expired.
    if (body.type === "dynamic") bodies.rbWakeUp(handle);
  }
  if (old.linearDamping !== body.linearDamping)
    bodies.rbSetLinearDamping(handle, body.linearDamping);
  if (old.angularDamping !== body.angularDamping)
    bodies.rbSetAngularDamping(handle, body.angularDamping);
  if (old.ccd !== body.ccd) bodies.rbEnableCcd(handle, body.ccd);
  const t = body.lockTranslations,
    r = body.lockRotations;
  if (old.lockTranslations !== t)
    bodies.rbSetEnabledTranslations(handle, !(t & 1), !(t & 2), !(t & 4), true);
  if (old.lockRotations !== r)
    bodies.rbSetEnabledRotations(handle, !(r & 1), !(r & 2), !(r & 4), true);
  if (body.type !== "dynamic") return;
  const v = n.scratch;
  if (t && (old.type !== body.type || old.lockTranslations !== t)) {
    bodies.rbLinvel(handle, v);
    const linear = constrainedVelocity(n, t, v[0]!, v[1]!, v[2]!);
    try {
      bodies.rbSetLinvel(handle, linear, true);
    } finally {
      linear.free();
    }
  }
  if (r && (old.type !== body.type || old.lockRotations !== r)) {
    bodies.rbAngvel(handle, v);
    const angular = constrainedVelocity(n, r, v[0]!, v[1]!, v[2]!);
    try {
      bodies.rbSetAngvel(handle, angular, true);
    } finally {
      angular.free();
    }
  }
}

// Rapier caches manifold filtering across joint edits. Refresh only colliders
// with an existing narrow-phase pair on the opposite endpoint.
export function refreshJointContacts(
  n: Native,
  joint: Definition<Joint>,
  otherJoint: Definition<Joint> | undefined,
  retired: Set<EntityId>,
) {
  if (
    joint.data.contactsEnabled ||
    (otherJoint &&
      !otherJoint.data.contactsEnabled &&
      joint.a === otherJoint.a &&
      joint.b === otherJoint.b)
  )
    return;
  const a = n.bodyHandles.get(joint.a);
  const b = n.bodyHandles.get(joint.b);
  if (a === undefined || b === undefined) return;
  const dynamic = n.bodies.rbIsDynamic(a);
  const body = dynamic ? a : b;
  const other = dynamic ? joint.b : joint.a;
  const count = n.bodies.rbNumColliders(body);
  for (let i = 0; i < count; i++) {
    const handle = n.bodies.rbCollider(body, i);
    n.narrowPhase.contact_pairs_with(handle, (peer: number) => {
      if (n.owners.get(n.colliderIds.get(peer)!) === other) retired.add(n.colliderIds.get(handle)!);
    });
  }
}

export function shapeChanged(old: Collider, c: Collider) {
  if (old.shape !== c.shape) return true;
  switch (c.shape) {
    case "box":
      return old.hx !== c.hx || old.hy !== c.hy || old.hz !== c.hz;
    case "sphere":
      return old.radius !== c.radius;
    case "cylinder":
    case "capsule":
      return old.radius !== c.radius || old.halfHeight !== c.halfHeight;
    default:
      return old.geometry !== c.geometry;
  }
}

export function needsFreshContact(
  n: Native,
  old: Definition<Collider>,
  next: Definition<Collider>,
) {
  if (old.data.sensor || next.data.sensor || !shapeChanged(old.data, next.data)) return false;
  // Rapier 0.21 can retain old contact points after both setShape and setHalfExtents.
  let paired = false;
  n.narrowPhase.contact_pairs_with(n.colliderHandles.get(old.id)!, () => {
    paired = true;
  });
  return paired;
}

export function updateCollider(
  n: Native,
  handle: number,
  previous: Definition<Collider>,
  next: Definition<Collider>,
  catalog: GeometryCatalog3D,
  massChanged: Set<EntityId>,
) {
  const { colliders } = n;
  const old = previous.data,
    c = next.data;
  if (old.friction !== c.friction) colliders.coSetFriction(handle, c.friction);
  if (old.restitution !== c.restitution) colliders.coSetRestitution(handle, c.restitution);
  if (groups(old) !== groups(c)) colliders.coSetCollisionGroups(handle, groups(c));
  if (old.sensor !== c.sensor) colliders.coSetSensor(handle, c.sensor);
  const density = c.sensor ? 0 : c.density;
  if ((old.sensor ? 0 : old.density) !== density) {
    colliders.coSetDensity(handle, density);
    massChanged.add(next.a);
  }

  const from = previous.local ?? old,
    to = next.local ?? c;
  const moved = from.x !== to.x || from.y !== to.y || from.z !== to.z;
  const rotated = from.qx !== to.qx || from.qy !== to.qy || from.qz !== to.qz || from.qw !== to.qw;
  const resized = shapeChanged(old, c);
  if (moved) colliders.coSetTranslationWrtParent(handle, to.x, to.y, to.z);
  if (rotated) colliders.coSetRotationWrtParent(handle, to.qx, to.qy, to.qz, to.qw);
  if (resized) {
    const shape = shapeOf(n, next, catalog);
    try {
      colliders.coSetShape(handle, shape);
    } finally {
      shape.free();
    }
  }
  if (density > 0 && (moved || rotated || resized)) massChanged.add(next.a);
}

// The raw API can enable limits and motors, but cannot remove them or redefine a joint's axis.
export function replaceJoint(previous: Definition<Joint>, next: Definition<Joint>) {
  const old = previous.data,
    j = next.data;
  return (
    previous.a !== next.a ||
    previous.b !== next.b ||
    old.type !== j.type ||
    (old.motor && !j.motor) ||
    (old.limited && !j.limited) ||
    ((j.type === "prismatic" || j.type === "revolute") &&
      (old.axisX !== j.axisX || old.axisY !== j.axisY || old.axisZ !== j.axisZ))
  );
}

export function updateJoint(
  n: Native,
  handle: number,
  old: Joint,
  { data: j, a, b }: Definition<Joint>,
) {
  if (old.ax !== j.ax || old.ay !== j.ay || old.az !== j.az) {
    const anchor = new n.raw.RawVector(j.ax, j.ay, j.az);
    try {
      n.joints.jointSetAnchor1(handle, anchor);
    } finally {
      anchor.free();
    }
  }
  if (old.bx !== j.bx || old.by !== j.by || old.bz !== j.bz) {
    const anchor = new n.raw.RawVector(j.bx, j.by, j.bz);
    try {
      n.joints.jointSetAnchor2(handle, anchor);
    } finally {
      anchor.free();
    }
  }
  if (j.type === "fixed") {
    if (old.aqx !== j.aqx || old.aqy !== j.aqy || old.aqz !== j.aqz || old.aqw !== j.aqw) {
      const frame = new n.raw.RawRotation(j.aqx, j.aqy, j.aqz, j.aqw);
      try {
        n.joints.jointSetFrameX1(handle, frame);
      } finally {
        frame.free();
      }
    }
    if (old.bqx !== j.bqx || old.bqy !== j.bqy || old.bqz !== j.bqz || old.bqw !== j.bqw) {
      const frame = new n.raw.RawRotation(j.bqx, j.bqy, j.bqz, j.bqw);
      try {
        n.joints.jointSetFrameX2(handle, frame);
      } finally {
        frame.free();
      }
    }
  }
  configureJoint(n, handle, j, old);
  n.bodies.rbWakeUp(n.bodyHandles.get(a)!);
  n.bodies.rbWakeUp(n.bodyHandles.get(b)!);
}
