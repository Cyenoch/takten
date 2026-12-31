import type { EntityId } from "@takten/ecs";
import { hashString, xxHash32Words, type Vec3, type Pose3D } from "@takten/math";
import {
  createMotorScratch3D,
  finishMotor3D,
  integrateMotor3D,
  setJumpLevel3D,
  type CharacterMotion3D,
  type MotorIntent3D,
  Physics3DValidationError,
  validateMotorIntent3D,
  validateMotorState3D,
  type GeometryCatalog3D,
  type MotorProfile3D,
  type MotorState3D,
} from "@takten/physics3d";
import type { Assembly } from "./assembly";
import { groups } from "./create";
import { CharacterPlan, checkHeight, finishCharacter, type CharacterInput } from "./character";
import { StaticIndex, interacts, movingDependency, upright } from "./staticIndex";
import type { Collider, Definition, Tables } from "./definitions";
import { rapier3dIdentity } from "./identity";
import { type Native, zero } from "./native";
import { vector } from "./queries";

export function capsuleFor(tables: Tables, entity: EntityId) {
  let capsule: Definition<Collider> | undefined;
  for (const row of tables.colliders.rows.values()) {
    if (row.a !== entity || row.data.sensor) continue;
    if (capsule || row.data.shape !== "capsule")
      throw new Physics3DValidationError(
        "Collider3D",
        "shape",
        "expected one solid capsule",
        entity,
      );
    capsule = row;
  }
  if (!capsule)
    throw new Physics3DValidationError("Collider3D", "shape", "missing solid capsule", entity);
  return capsule;
}

function sameProfile(a: MotorProfile3D, b: MotorProfile3D) {
  return (
    a.generation === b.generation &&
    a.dt === b.dt &&
    a.gravity === b.gravity &&
    a.acceleration === b.acceleration &&
    a.braking === b.braking &&
    a.jumpSpeed === b.jumpSpeed &&
    a.releaseSpeed === b.releaseSpeed &&
    a.graceSteps === b.graceSteps &&
    a.bufferSteps === b.bufferSteps &&
    a.verticalLaunch === b.verticalLaunch &&
    sameSettings(a.settings, b.settings)
  );
}

function sameSettings(x: MotorProfile3D["settings"], y: MotorProfile3D["settings"]) {
  return (
    x.skin === y.skin &&
    x.mass === y.mass &&
    x.maxSlope === y.maxSlope &&
    x.minSlide === y.minSlide &&
    x.stepHeight === y.stepHeight &&
    x.stepWidth === y.stepWidth &&
    x.snap === y.snap
  );
}

type MotorResult = Pick<MotorState3D, "phase" | "source" | "takeoff" | "landed" | "grace"> & {
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
};
type JumpLevels = Pick<MotorState3D, "jumpHeld" | "buffered"> & { readonly cut: boolean };

const noNormals: readonly Vec3[] = Object.freeze([]);

function rounded(v: Vec3) {
  return Object.freeze({ x: Math.fround(v.x), y: Math.fround(v.y), z: Math.fround(v.z) });
}

function sameVector(a: Vec3, b: Vec3) {
  return Object.is(a.x, b.x) && Object.is(a.y, b.y) && Object.is(a.z, b.z);
}

function matchesVector(a: Vec3, b: Vec3) {
  return (
    Object.is(a.x, Math.fround(b.x)) &&
    Object.is(a.y, Math.fround(b.y)) &&
    Object.is(a.z, Math.fround(b.z))
  );
}

// Only share immutable output vectors. Every replay still performs the full solve.
function sharedMotion(samples: readonly MotorState3D[], motion: CharacterMotion3D) {
  next: for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    if (
      !matchesVector(sample.achieved, motion.achieved) ||
      !matchesVector(sample.supportNormal, motion.supportNormal) ||
      sample.normals.length !== motion.normals.length
    )
      continue;
    for (let j = 0; j < sample.normals.length; j++) {
      if (!matchesVector(sample.normals[j]!, motion.normals[j]!)) continue next;
    }
    return sample;
  }
  return undefined;
}

export function checkpoint(
  geometryRevision: number,
  center: Float32Array,
  motor: MotorResult,
  motion: CharacterMotion3D,
  levels: JumpLevels,
  dt: number,
  shared?: MotorState3D,
): MotorState3D {
  const achieved = shared?.achieved ?? rounded(motion.achieved);
  return Object.freeze({
    geometryRevision,
    center:
      shared &&
      Object.is(shared.center.x, center[0]) &&
      Object.is(shared.center.y, center[1]) &&
      Object.is(shared.center.z, center[2])
        ? shared.center
        : Object.freeze(vector(center)),
    velocity:
      shared &&
      Object.is(shared.velocity.x, motor.vx) &&
      Object.is(shared.velocity.y, motor.vy) &&
      Object.is(shared.velocity.z, motor.vz)
        ? shared.velocity
        : Object.freeze({ x: motor.vx, y: motor.vy, z: motor.vz }),
    phase: motor.phase,
    grounded: motion.grounded,
    groundSurface: motion.groundSurface,
    source: motor.source,
    jumpHeld: levels.jumpHeld,
    buffered: levels.buffered,
    releaseCut: levels.cut,
    grace: motor.grace,
    takeoff: motor.takeoff,
    landed: motor.landed,
    support: motion.support,
    supportNormal: shared?.supportNormal ?? rounded(motion.supportNormal),
    firstContact: motion.firstContact,
    normals:
      shared?.normals ??
      (motion.normals.length ? Object.freeze(motion.normals.map(rounded)) : noNormals),
    halfHeight: motion.halfHeight,
    achieved,
    achievedVelocity:
      shared?.achievedVelocity ??
      Object.freeze({ x: achieved.x / dt, y: achieved.y / dt, z: achieved.z / dt }),
  });
}

export class StaticScene {
  readonly geometryRevision: number;
  private readonly pool: { index: StaticIndex; users: number; revision?: number };
  private readonly scratch = createMotorScratch3D();
  private readonly plan = new CharacterPlan();
  private readonly origin: Pose3D;
  private planned = false;
  private readonly input;
  private readonly motor;
  private readonly samples: MotorState3D[] = [];
  private sampleIndex = 0;
  private readonly planar = { x: 0, z: 0, acceleration: 0 };
  private bodies: Tables["bodies"]["rows"];
  private colliders: Tables["colliders"]["rows"];

  constructor(
    source: Native,
    tables: Tables,
    catalog: GeometryCatalog3D,
    readonly capsule: Definition<Collider>,
    readonly profile: MotorProfile3D,
    scratchCapacity: number,
    peers: Iterable<{ scene: StaticScene }>,
  ) {
    this.bodies = tables.bodies.rows;
    this.colliders = tables.colliders.rows;
    const entity = capsule.a;
    this.motor = {
      ...profile,
      source: "motor" as MotorState3D["source"],
      phase: "placement" as MotorState3D["phase"],
      vx: 0,
      vy: 0,
      vz: 0,
      jumpHeld: false,
      buffered: 0,
      grace: 0,
      cut: false,
      takeoff: false,
      landed: false,
    };
    this.input = {
      entity,
      collider: capsule.id,
      settings: profile.settings,
      dt: profile.dt,
      velocity: this.scratch.movement.velocity,
      displacement: zero,
      jump: false,
      halfHeight: capsule.data.halfHeight,
      previous: { grounded: false, halfHeight: capsule.data.halfHeight },
    };
    const pose = source.pose(source.bodyHandles.get(entity)!, new Float32Array(4));
    this.origin = pose;
    if (!upright(capsule, pose))
      throw new Physics3DValidationError(
        "Collider3D",
        "rotation",
        "expected an upright capsule",
        capsule.id,
      );

    const moving = movingDependency(tables, capsule);
    if (moving) {
      const type = this.bodies.get(moving.a)!.data.type;
      throw new Physics3DValidationError(
        "RigidBody3D",
        "type",
        `${type} collider ${moving.id} interacts with static motor ${entity}`,
        moving.a,
      );
    }
    // Peers on the same layers query exactly the same fixed solids. Each owns
    // an unindexed capsule, a plan and a committed binding of its own.
    let pool: StaticScene["pool"] | undefined;
    for (const { scene } of peers) {
      if (groups(scene.capsule.data) === groups(capsule.data)) {
        pool = scene.pool;
        break;
      }
    }
    this.pool = pool ?? {
      index: new StaticIndex(source, tables, catalog, capsule, scratchCapacity),
      users: 0,
    };
    this.pool.users++;
    const { index } = this.pool;
    try {
      index.attach(tables, capsule, pose);
      const { settings: c, dt, gravity, acceleration, braking } = profile;
      const revision = hashString(
        JSON.stringify([
          rapier3dIdentity.sha256,
          dt,
          gravity,
          acceleration,
          braking,
          profile.jumpSpeed,
          profile.releaseSpeed,
          profile.bufferSteps,
          profile.graceSteps,
          profile.verticalLaunch,
          c.skin,
          c.maxSlope,
          c.minSlide,
          c.stepHeight,
          c.stepWidth,
          c.snap,
          pose.qy,
          pose.qw,
        ]),
        (this.pool.revision ??= index.fingerprint()),
      );
      this.geometryRevision = xxHash32Words(new Uint32Array(capsule.values.buffer), revision);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private get index() {
    return this.pool.index;
  }

  dispose() {
    if (--this.pool.users === 0) this.native.free();
    else this.index.detach(this.capsule);
  }

  get native() {
    return this.index.native;
  }

  get entity() {
    return this.capsule.a;
  }

  matches(source: Native, assembly: Assembly, profile: MotorProfile3D | undefined) {
    this.planned = false;
    const { tables, placements } = assembly;
    if (!profile || !sameProfile(this.profile, profile) || placements.has(this.entity))
      return false;
    const rotation = this.native.scratch;
    source.bodies.rbRotation(source.bodyHandles.get(this.entity)!, rotation);
    const { from } = assembly.motions.get(this.entity)!;
    if (
      from.qx !== rotation[0] ||
      from.qy !== rotation[1] ||
      from.qz !== rotation[2] ||
      from.qw !== rotation[3]
    )
      return false;
    // Shared handles include peers. Classify the previous index using the body
    // definitions it was built with, before checking the newly committed solids.
    for (const id of placements.keys())
      if (this.native.bodyHandles.has(id) && this.bodies.get(id)?.data.type === "fixed")
        return false;
    if (this.bodies === tables.bodies.rows && this.colliders === tables.colliders.rows) return true;
    if (
      tables.colliders.rows.get(this.capsule.id) !== this.capsule ||
      tables.bodies.rows.get(this.entity) !== this.bodies.get(this.entity)
    )
      return false;
    let count = 0;
    for (const row of tables.colliders.rows.values()) {
      if (!interacts(row, this.capsule)) continue;
      if (
        row !== this.index.surfaces.get(row.id) ||
        tables.bodies.rows.get(row.a)?.data.type !== "fixed"
      )
        return false;
      count++;
    }
    if (count !== this.index.surfaces.size) return false;
    this.bodies = tables.bodies.rows;
    this.colliders = tables.colliders.rows;
    return true;
  }

  // Reuse only the fixed-world sweep. The live solver still resolves support,
  // contacts and the authoritative image after moving all bodies.
  takePlan(input: CharacterInput, from: Pose3D, solid: Definition<Collider>, generation: number) {
    const predicted = this.input;
    const origin = this.origin;
    if (
      !this.planned ||
      this.profile.generation !== generation ||
      this.capsule !== solid ||
      input.dt !== predicted.dt ||
      input.jump !== predicted.jump ||
      input.halfHeight !== predicted.halfHeight ||
      input.previous?.grounded !== predicted.previous.grounded ||
      input.previous.halfHeight !== predicted.previous.halfHeight ||
      !sameSettings(input.settings, predicted.settings) ||
      !sameVector(from, origin) ||
      !Object.is(from.qx, origin.qx) ||
      !Object.is(from.qy, origin.qy) ||
      !Object.is(from.qz, origin.qz) ||
      !Object.is(from.qw, origin.qw) ||
      !sameVector(input.velocity, predicted.velocity) ||
      !sameVector(input.displacement, predicted.displacement)
    )
      return;
    this.planned = false;
    // The device excludes prediction while stepping. Publication copies the
    // solved motion before the next advance can reuse this scratch.
    return this.plan;
  }

  advance(
    state: MotorState3D,
    command: number | MotorIntent3D,
    zOrDt: number,
    acceleration?: number,
    stepDt?: number,
  ) {
    this.planned = false;
    const { entity, profile, geometryRevision, native, index, input, scratch, motor } = this;
    const dt = typeof command === "number" ? stepDt : zOrDt;
    if (dt !== profile.dt)
      throw new Physics3DValidationError(
        "StaticMotor3D",
        "dt",
        `expected ${profile.dt} seconds`,
        entity,
      );
    validateMotorState3D(entity, state, geometryRevision);
    let intent: MotorIntent3D;
    if (typeof command === "number") {
      this.planar.x = command;
      this.planar.z = zOrDt;
      this.planar.acceleration = acceleration!;
      intent = this.planar;
    } else {
      intent = command;
    }
    validateMotorIntent3D(entity, intent);
    const maximum = this.capsule.data.halfHeight;
    input.halfHeight = Math.fround(intent.halfHeight ?? maximum);
    checkHeight(entity, input.halfHeight, maximum);
    checkHeight(entity, state.halfHeight, maximum);
    input.previous.halfHeight = state.halfHeight;
    motor.vx = state.velocity.x;
    motor.vy = state.velocity.y;
    motor.vz = state.velocity.z;
    motor.source = state.source;
    motor.phase = state.phase;
    motor.jumpHeld = state.jumpHeld;
    motor.buffered = state.buffered;
    motor.cut = state.releaseCut;
    motor.grace = state.grace;
    setJumpLevel3D(motor, intent.jump ?? false);
    const movement = integrateMotor3D(
      motor,
      state.grounded,
      intent.x,
      intent.z,
      intent.acceleration ?? profile.acceleration,
      profile.gravity,
      dt,
      intent.kind === "velocity" ? intent.y : undefined,
      scratch,
    );
    input.jump = movement.jump;
    input.previous.grounded = state.grounded;
    this.origin.x = state.center.x;
    this.origin.y = state.center.y;
    this.origin.z = state.center.z;
    const plan = index.plan(input, this.origin, this.plan);
    index.position(entity, plan.target!);
    const motion = finishCharacter(native, index.queries, input, plan);
    finishMotor3D(motor, motion);
    native.bodies.rbTranslation(native.bodyHandles.get(entity)!, native.scratch);
    const shared = sharedMotion(this.samples, motion);
    const result = checkpoint(geometryRevision, native.scratch, motor, motion, motor, dt, shared);
    if (!shared) {
      this.samples[this.sampleIndex] = result;
      this.sampleIndex = (this.sampleIndex + 1) % 16;
    }
    this.planned = true;
    return result;
  }
}
