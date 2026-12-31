import { entitySlot, NULL_ENTITY, With, type EntityId, type World } from "@takten/ecs";
import { affine3D, type Pose3D } from "@takten/math";
import {
  CharacterController3D,
  Collider3D,
  JointBodyA3D,
  JointBodyB3D,
  RigidBody3D,
  validateRigidPose3D,
  validateRigidBody3D,
  validateCollider3D,
  validateJoint3D,
  validateCharacterController3D,
  type GeometryCatalog3D,
  type CharacterMotion3D,
  type CharacterMotors3D,
} from "@takten/physics3d";
import { Transform3D, ChildOf, currentTransform3D } from "@takten/transform";
import { createBody, createCollider, createJoint } from "./create";
import {
  Tables,
  colliderFrame,
  rigid,
  sameFrame,
  type Body,
  type Definition,
  type Collider,
} from "./definitions";
import { checkHeight, planCharacter, type CharacterInput, type CharacterPlan } from "./character";
import { zero, type Native } from "./native";
import type { Queries } from "./queries";
import type { Input } from "./requests";
import { StaticControllers } from "./staticIndex";
import type { StaticScene } from "./staticMotor";
import {
  needsFreshContact,
  refreshJointContacts,
  replaceJoint,
  shapeChanged,
  updateBody,
  updateCollider,
  updateJoint,
} from "./update";

const colliderHierarchyComponents = [RigidBody3D, Collider3D] as const;

export interface Motion {
  readonly from: Pose3D;
  readonly to: Pose3D;
}
export interface Controller {
  readonly input: CharacterInput;
  readonly plan: CharacterPlan;
}
function changedPose(n: Native, handle: number, a: Pose3D) {
  const v = n.scratch;
  n.bodies.rbTranslation(handle, v);
  if (Math.fround(a.x) !== v[0] || Math.fround(a.y) !== v[1] || Math.fround(a.z) !== v[2])
    return true;
  n.bodies.rbRotation(handle, v);
  const sign = a.qx * v[0]! + a.qy * v[1]! + a.qz * v[2]! + a.qw * v[3]! < 0 ? -1 : 1;
  return (
    Math.abs(a.qx - sign * v[0]!) > 1e-6 ||
    Math.abs(a.qy - sign * v[1]!) > 1e-6 ||
    Math.abs(a.qz - sign * v[2]!) > 1e-6 ||
    Math.abs(a.qw - sign * v[3]!) > 1e-6
  );
}

function bodyPose(world: World, id: EntityId, body: Body, local: Pose3D) {
  validateRigidPose3D(local, id);
  let nested = false;
  for (let p = world.getTarget(id, ChildOf); p !== NULL_ENTITY; p = world.getTarget(p, ChildOf)) {
    if (world.has(p, RigidBody3D))
      throw new Error(`[physics3d] ${id} RigidBody3D has a body ancestor ${p}`);
    if (!world.has(p, Transform3D)) continue;
    if (body.type !== "fixed")
      throw new Error(`[physics3d] ${id} ${body.type} body must be a spatial root`);
    validateRigidPose3D(world.get(p, Transform3D), p);
    nested = true;
  }
  return nested ? rigid(affine3D.decompose(currentTransform3D(world, id))) : local;
}
export function colliderOwner(world: World, id: EntityId) {
  for (let p = id; p !== NULL_ENTITY; p = world.getTarget(p, ChildOf))
    if (world.has(p, RigidBody3D)) return p;
  throw new Error(`[physics3d] ${id} Collider3D has no RigidBody3D ancestor`);
}

export class Assembly {
  unstableLayers = 0;
  reusedSweeps = 0;
  readonly tables;
  readonly staticControllers;
  readonly controllers: Controller[] = [];
  readonly rotationLocks: { id: EntityId; mask: number; before: Float32Array }[] = [];
  readonly motions = new Map<EntityId, Motion>();
  readonly placements = new Map<EntityId, Pose3D>();
  readonly retired = new Set<EntityId>();
  private readonly removedBodies = new Set<EntityId>();
  private readonly massChanged = new Set<EntityId>();
  private readonly characterIds: EntityId[] = [];
  private readonly collectCharacter = (id: EntityId) => {
    this.characterIds.push(id);
  };
  private readonly characters;
  private readonly transforms;
  private colliderHierarchy = -1;
  private indexedColliders: Map<EntityId, Definition<Collider>> | undefined;
  private readonly solids = new Map<EntityId, Definition<Collider> | null>();
  private readonly local: Pose3D = {
    x: 0,
    y: 0,
    z: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
  };
  constructor(
    private readonly world: World,
    private readonly catalog: GeometryCatalog3D,
    scratchCapacity: number,
    private readonly predictions: ReadonlyMap<EntityId, { scene: StaticScene }>,
  ) {
    this.tables = new Tables(world);
    this.staticControllers = new StaticControllers(catalog, scratchCapacity);
    this.transforms = world.readColumns(Transform3D);
    this.characters = world.query(With(CharacterController3D));
  }

  // The scratch pose is valid until the next read.
  private readLocal(id: EntityId) {
    const slot = entitySlot(id);
    const p = this.local,
      columns = this.transforms;
    p.x = columns.x[slot]!;
    p.y = columns.y[slot]!;
    p.z = columns.z[slot]!;
    p.qx = columns.qx[slot]!;
    p.qy = columns.qy[slot]!;
    p.qz = columns.qz[slot]!;
    p.qw = columns.qw[slot]!;
    p.scaleX = columns.scaleX[slot]!;
    p.scaleY = columns.scaleY[slot]!;
    p.scaleZ = columns.scaleZ[slot]!;
    return p;
  }

  private matchesLocalPose(id: EntityId, pose: Pose3D) {
    const slot = entitySlot(id);
    const c = this.transforms;
    return (
      c.x[slot] === pose.x &&
      c.y[slot] === pose.y &&
      c.z[slot] === pose.z &&
      c.qx[slot] === pose.qx &&
      c.qy[slot] === pose.qy &&
      c.qz[slot] === pose.qz &&
      c.qw[slot] === pose.qw &&
      c.scaleX[slot] === pose.scaleX &&
      c.scaleY[slot] === pose.scaleY &&
      c.scaleZ[slot] === pose.scaleZ
    );
  }

  private readPose(id: EntityId, body: Body) {
    if (!this.world.has(id, Transform3D))
      throw new Error(`[physics3d] ${id} RigidBody3D needs Transform3D`);
    return bodyPose(this.world, id, body, this.readLocal(id));
  }

  // Compare the actual inputs to colliderFrame in child-to-body order, including
  // raw column writes and any edits still pending at the restored boundary.
  private matchesChildPoses(id: EntityId, body: EntityId, poses: readonly Pose3D[]) {
    let index = 0;
    for (let child = id; child !== body; child = this.world.getTarget(child, ChildOf)) {
      if (!this.world.has(child, Transform3D)) continue;
      const pose = poses[index++];
      if (!pose || !this.matchesLocalPose(child, pose)) return false;
    }
    return index === poses.length;
  }

  resolveCollider(
    id: EntityId,
    body: EntityId,
    previous: Definition<Collider> | undefined,
    colliders = this.tables.colliders,
    relativeTo = body,
  ) {
    const { world } = this;
    if (id === relativeTo) return colliders.resolve(id, body);
    if (
      previous?.a === body &&
      previous.childPoses &&
      this.matchesChildPoses(id, relativeTo, previous.childPoses) &&
      colliders.matches(previous)
    )
      return previous;
    const poses: Pose3D[] = [];
    const frame = colliderFrame(world, id, relativeTo, world.get(id, Collider3D), poses);
    const row = colliders.resolve(id, body, NULL_ENTITY, frame);
    row.childPoses = poses;
    return row;
  }

  reconcile(
    n: Native,
    queries: Queries,
    commands: Map<EntityId, Input>,
    previous: Map<EntityId, CharacterMotion3D>,
    dt: number,
    motors?: CharacterMotors3D,
  ) {
    const {
      world,
      catalog,
      tables: { bodies, colliders, joints },
      placements,
      motions,
      retired,
      removedBodies,
      massChanged,
    } = this;
    placements.clear();
    motions.clear();
    retired.clear();
    this.controllers.length = 0;
    this.rotationLocks.length = 0;
    removedBodies.clear();
    massChanged.clear();
    for (const id of bodies.collect()) {
      const row = bodies.resolve(id);
      if (row !== bodies.rows.get(id)) validateRigidBody3D(row.data, id);
      const pose = this.readPose(id, row.data);
      const command = commands.get(id);
      const handle = n.bodyHandles.get(id);
      const { type, lockRotations } = row.data;
      if (type === "dynamic" && lockRotations && lockRotations !== 7)
        this.rotationLocks.push({ id, mask: lockRotations, before: new Float32Array(4) });
      if (
        handle !== undefined &&
        type === "dynamic" &&
        !command?.teleport &&
        changedPose(n, handle, pose)
      ) {
        throw new Error(
          `[physics3d] ${id} Transform3D was changed on a dynamic body. Use teleport`,
        );
      }
      if (command?.teleport && type === "fixed" && world.getTarget(id, ChildOf) !== NULL_ENTITY)
        throw new Error(`[physics3d] ${id} move a nested fixed body through its local Transform3D`);
      if (
        handle === undefined ||
        command?.teleport ||
        (type === "fixed" && changedPose(n, handle, pose))
      )
        placements.set(id, command?.teleport?.pose ?? { ...pose });
      if (type === "kinematic") {
        const placement = placements.get(id);
        const from = placement ?? n.pose(handle!);
        motions.set(id, { from, to: command?.target ?? placement ?? { ...pose } });
      }
    }
    const nextBodies = bodies.next();
    // Rapier exposes canSleep only at rigid body creation.
    if (nextBodies !== bodies.rows) {
      for (const row of bodies.rows.values())
        if (nextBodies.get(row.id)?.data.canSleep !== row.data.canSleep) removedBodies.add(row.id);
    }
    this.unstableLayers = 0;
    let editedLayers = 0;
    const bodiesUnchanged = nextBodies === bodies.rows;
    const colliderRows = colliders.rows;
    // The hierarchy revision covers ownership. Scalar columns can change independently.
    const hierarchy = world.hierarchyRevision(ChildOf, colliderHierarchyComponents);
    const sameHierarchy = hierarchy === this.colliderHierarchy;
    for (const id of colliders.collect()) {
      const previous = colliderRows.get(id);
      const body = sameHierarchy && previous ? previous.a : colliderOwner(world, id);
      const row = this.resolveCollider(id, body, previous);
      const nextBody = nextBodies.get(body)!;
      const priorBody = bodiesUnchanged ? nextBody : bodies.rows.get(body);
      const type = nextBody.data.type;
      const changed = row !== previous || type !== priorBody?.data.type;
      if (changed) validateCollider3D(row.data, type, catalog, id);
      if (!row.data.sensor) {
        const edited = changed || placements.has(body);
        if (edited || type !== "fixed") this.unstableLayers |= row.data.membership;
        if (edited || nextBody !== priorBody) editedLayers |= row.data.membership;
      }
    }
    const nextColliders = colliders.next();
    // Removal, a new membership or conversion to a sensor also changes the old layer.
    if (nextColliders !== colliders.rows) {
      for (const [id, old] of colliders.rows) {
        if (!old.data.sensor && old !== nextColliders.get(id)) {
          this.unstableLayers |= old.data.membership;
          editedLayers |= old.data.membership;
        }
      }
    }
    for (const id of joints.collect()) {
      const a = world.getTarget(id, JointBodyA3D),
        b = world.getTarget(id, JointBodyB3D);
      if (a === b || !nextBodies.has(a) || !nextBodies.has(b))
        throw new Error(
          `[physics3d] ${id} Joint3D requires two distinct body endpoints (${a}, ${b})`,
        );
      const row = joints.resolve(id, a, b);
      if (row !== joints.rows.get(id)) validateJoint3D(row.data, id);
    }
    const nextJoints = joints.next();
    this.plan(n, queries, commands, previous, dt, nextColliders, motors);
    this.colliderHierarchy = hierarchy;
    if (nextBodies !== bodies.rows || nextColliders !== colliders.rows || placements.size)
      this.staticControllers.clear(editedLayers);
    if (
      nextBodies === bodies.rows &&
      nextColliders === colliders.rows &&
      nextJoints === joints.rows
    )
      return;

    if (nextJoints !== joints.rows) {
      for (const [id, old] of joints.rows)
        refreshJointContacts(n, old, nextJoints.get(id), retired);
      for (const [id, next] of nextJoints)
        refreshJointContacts(n, next, joints.rows.get(id), retired);
    }
    const syncColliders =
      nextColliders !== colliders.rows || removedBodies.size > 0 || retired.size > 0;
    const syncJoints = nextJoints !== joints.rows || removedBodies.size > 0;
    if (syncColliders) {
      for (const row of colliders.rows.values()) {
        const next = nextColliders.get(row.id);
        if (
          next?.a !== row.a ||
          removedBodies.has(row.a) ||
          (row !== next && needsFreshContact(n, row, next))
        )
          retired.add(row.id);
      }
    }
    if (syncJoints) {
      for (const [id, row] of joints.rows) {
        const next = nextJoints.get(id);
        if (
          next &&
          !removedBodies.has(row.a) &&
          !removedBodies.has(row.b) &&
          (row === next || !replaceJoint(row, next))
        )
          continue;
        n.joints.remove(n.jointHandles.get(id)!, true);
        n.jointHandles.delete(id);
      }
    }
    for (const id of retired) {
      const handle = n.colliderHandles.get(id)!;
      massChanged.add(n.owners.get(id)!);
      n.colliders.remove(handle, n.islands, n.bodies, n.softBodies, true);
      n.colliderHandles.delete(id);
      n.colliderIds.delete(handle);
      n.owners.delete(id);
    }
    for (const id of removedBodies) {
      const handle = n.bodyHandles.get(id)!;
      n.bodies.remove(handle, n.islands, n.colliders, n.softBodies, n.joints, n.articulations);
      n.bodyHandles.delete(id);
      n.bodyIds.delete(handle);
    }
    if (nextBodies !== bodies.rows) {
      for (const [id, row] of nextBodies) {
        const old = bodies.rows.get(id);
        if (old === row) continue;
        if (!old || removedBodies.has(id)) {
          createBody(n, id, row.data, placements.get(id) ?? this.readPose(id, row.data), world);
          massChanged.add(id);
        } else {
          updateBody(n, n.bodyHandles.get(id)!, old.data, row.data);
          if (old.data.type !== row.data.type) massChanged.add(id);
        }
      }
    }
    if (syncColliders) {
      for (const [id, row] of nextColliders) {
        const old = colliders.rows.get(id);
        if (!old || retired.has(id)) {
          createCollider(n, row, catalog);
          massChanged.add(row.a);
        } else if (old !== row) {
          updateCollider(n, n.colliderHandles.get(id)!, old, row, catalog, massChanged);
        }
      }
    }
    // Rapier's automatic recomputation during step would be too late for pending impulses.
    for (const id of massChanged) {
      const handle = n.bodyHandles.get(id);
      if (handle === undefined || !n.bodies.rbIsDynamic(handle)) continue;
      n.bodies.rbRecomputeMassPropertiesFromColliders(handle, n.colliders);
      const mass = n.bodies.rbMass(handle);
      if (!Number.isFinite(mass) || mass <= 0)
        throw new Error(`[physics3d] ${id} RigidBody3D requires positive finite solid mass`);
      n.bodies.rbWakeUp(handle);
    }
    if (syncJoints) {
      for (const [id, row] of nextJoints) {
        const handle = n.jointHandles.get(id);
        const old = joints.rows.get(id);
        if (handle === undefined) createJoint(n, row);
        else if (row !== old) updateJoint(n, handle, old!.data, row);
      }
    }
    bodies.rows = nextBodies;
    colliders.rows = nextColliders;
    joints.rows = nextJoints;
  }

  private plan(
    n: Native,
    queries: Queries,
    commands: Map<EntityId, Input>,
    previous: Map<EntityId, CharacterMotion3D>,
    dt: number,
    colliders: Map<EntityId, Definition<Collider>>,
    motors?: CharacterMotors3D,
  ) {
    const ids = this.characterIds;
    ids.length = 0;
    this.characters.each(this.collectCharacter);
    if (!ids.length) {
      if (this.indexedColliders) {
        this.indexedColliders = undefined;
        this.solids.clear();
      }
      return;
    }
    if (this.indexedColliders !== colliders) {
      this.solids.clear();
      for (const row of colliders.values()) {
        if (!row.data.sensor) this.solids.set(row.a, this.solids.has(row.a) ? null : row);
      }
      this.indexedColliders = colliders;
    }
    for (const entity of ids.sort((a, b) => a - b)) {
      const motion = this.motions.get(entity);
      const solid = this.solids.get(entity);
      if (!motion || solid?.data.shape !== "capsule")
        throw new Error(
          `[physics3d] ${entity} CharacterController3D needs a kinematic body and one solid capsule`,
        );
      const collider = solid.id;
      const settings = this.world.get(entity, CharacterController3D);
      validateCharacterController3D(settings, entity);
      const command = commands.get(entity);
      const last = previous.get(entity);
      const pending = last?.pending ?? zero;
      const delta = command?.displacement ?? zero;
      const prior = this.tables.colliders.rows.get(collider);
      const placed =
        this.placements.has(entity) ||
        !last ||
        !n.colliderHandles.has(collider) ||
        prior?.a !== entity ||
        prior.data.sensor ||
        prior.data.shape !== "capsule";
      const support = last?.grounded ? colliders.get(last.support) : undefined;
      const supported =
        support !== undefined &&
        support.a === last?.supportBody &&
        !this.placements.has(support.a) &&
        this.keepsContact(support, solid.data);
      const platformTarget = supported ? this.motions.get(support.a)?.to : undefined;
      const motor = placed ? undefined : motors?.resolve(entity, supported, dt);
      const maximum = solid.data.halfHeight;
      // A frozen or detached motor leaves its reduced stance on the controller.
      // A rebuilt collider starts at the authored maximum and needs that stance too.
      let halfHeight: number | undefined;
      if (motor) halfHeight = motor.halfHeight || maximum;
      else if (!placed && last.halfHeight < prior.data.halfHeight)
        halfHeight = Math.min(last.halfHeight, maximum);
      if (halfHeight !== undefined) checkHeight(collider, halfHeight, maximum);
      const input: CharacterInput = {
        halfHeight,
        previousCenter: motion.from,
        entity,
        collider,
        settings,
        dt,
        velocity: motor?.velocity ?? command?.velocity ?? zero,
        jump: motor?.jump ?? command?.jump ?? false,
        displacement: { x: pending.x + delta.x, y: pending.y + delta.y, z: pending.z + delta.z },
        ...(!placed ? { previous: last } : {}),
        ...(platformTarget ? { platform: { motion: last!, target: platformTarget } } : {}),
      };
      let plan: CharacterPlan | undefined;
      if (
        motor?.staticEligible &&
        !platformTarget &&
        !input.displacement.x &&
        !input.displacement.y &&
        !input.displacement.z
      ) {
        plan = this.predictions
          .get(entity)
          ?.scene.takePlan(input, motion.from, solid, motor.generation);
        if (plan) this.reusedSweeps++;
        else plan = this.staticControllers.plan(n, this.tables, input, motion.from);
      }
      plan ??= planCharacter(n, queries, input);
      if (plan.target) {
        const from = plan.heightDelta
          ? { ...motion.from, y: Math.fround(motion.from.y + plan.heightDelta) }
          : motion.from;
        this.motions.set(entity, { from, to: { ...motion.to, ...plan.target } });
      }
      // A refreshed native handle may still describe the same game collider.
      if (plan.pushes.length && colliders !== this.tables.colliders.rows) {
        plan.pushes = plan.pushes.filter((push) => {
          const next = colliders.get(push.collider);
          return next?.a === push.body && this.keepsContact(next, solid.data);
        });
      }
      this.controllers.push({ input, plan });
    }
  }

  private keepsContact(next: Definition<Collider>, capsule: Collider) {
    const old = this.tables.colliders.rows.get(next.id)!;
    const surface = next.data;
    if (
      surface.sensor ||
      !(surface.membership & capsule.filter) ||
      !(surface.filter & capsule.membership)
    )
      return false;
    return (
      old === next ||
      (!shapeChanged(old.data, surface) && sameFrame(old.local ?? old.data, next.local ?? surface))
    );
  }
}
