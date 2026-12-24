import type { EntityId } from "@takten/ecs";
import { hashString, xxHash32Words, type Vec3 } from "@takten/math";
import {
  createMotorScratch3D,
  finishMotor3D,
  integrateMotor3D,
  Physics3DValidationError,
  validateMotorIntent3D,
  validateMotorState3D,
  type GeometryCatalog3D,
  type MotorProfile3D,
  type MotorState3D,
} from "@takten/physics3d";
import type { Assembly } from "./assembly";
import { CharacterPlan, finishCharacter } from "./character";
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
  const x = a.settings,
    y = b.settings;
  return (
    a.generation === b.generation &&
    a.dt === b.dt &&
    a.gravity === b.gravity &&
    a.acceleration === b.acceleration &&
    a.braking === b.braking &&
    x.skin === y.skin &&
    x.mass === y.mass &&
    x.maxSlope === y.maxSlope &&
    x.minSlide === y.minSlide &&
    x.stepHeight === y.stepHeight &&
    x.stepWidth === y.stepWidth &&
    x.snap === y.snap
  );
}

export function checkpoint(
  geometryRevision: number,
  center: Vec3,
  velocity: Vec3,
  phase: MotorState3D["phase"],
  grounded: boolean,
): MotorState3D {
  return Object.freeze({
    geometryRevision,
    center: Object.freeze(center),
    velocity: Object.freeze(velocity),
    phase,
    grounded,
  });
}

export class StaticScene {
  readonly geometryRevision: number;
  private readonly index: StaticIndex;
  private readonly scratch = createMotorScratch3D();
  private readonly plan = new CharacterPlan();
  private readonly input;
  private bodies: Tables["bodies"]["rows"];
  private colliders: Tables["colliders"]["rows"];

  constructor(
    source: Native,
    tables: Tables,
    catalog: GeometryCatalog3D,
    readonly capsule: Definition<Collider>,
    readonly profile: MotorProfile3D,
    scratchCapacity: number,
  ) {
    this.bodies = tables.bodies.rows;
    this.colliders = tables.colliders.rows;
    const entity = capsule.a;
    this.input = {
      entity,
      collider: capsule.id,
      settings: profile.settings,
      dt: profile.dt,
      velocity: this.scratch.movement.velocity,
      displacement: zero,
      jump: false,
      previous: { grounded: false },
    };
    const pose = source.pose(source.bodyHandles.get(entity)!, new Float32Array(4));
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
    const index = (this.index = new StaticIndex(source, tables, catalog, capsule, scratchCapacity));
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
          c.skin,
          c.maxSlope,
          c.minSlide,
          c.stepHeight,
          c.stepWidth,
          c.snap,
          pose.qy,
          pose.qw,
        ]),
        index.fingerprint(),
      );
      this.geometryRevision = xxHash32Words(new Uint32Array(capsule.values.buffer), revision);
    } catch (error) {
      index.native.free();
      throw error;
    }
  }

  get native() {
    return this.index.native;
  }

  get entity() {
    return this.capsule.a;
  }

  matches(source: Native, assembly: Assembly, profile: MotorProfile3D | undefined) {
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
    for (const id of placements.keys()) if (this.native.bodyHandles.has(id)) return false;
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

  advance(state: MotorState3D, x: number, z: number, acceleration: number, dt: number) {
    const { entity, profile, geometryRevision, native, index, input, scratch } = this;
    if (dt !== profile.dt)
      throw new Physics3DValidationError(
        "StaticMotor3D",
        "dt",
        `expected ${profile.dt} seconds`,
        entity,
      );
    validateMotorState3D(entity, state, geometryRevision);
    validateMotorIntent3D(entity, x, z, acceleration);
    const { velocity } = integrateMotor3D(
      state.velocity,
      state.grounded,
      x,
      z,
      acceleration,
      profile.braking,
      profile.gravity,
      dt,
      undefined,
      scratch,
    );
    input.previous.grounded = state.grounded;
    const plan = index.plan(input, state.center, this.plan);
    index.position(entity, plan.target!);
    const motion = finishCharacter(native, index.queries, input, plan);
    const result = finishMotor3D(velocity.y, motion, false, false, scratch.response);
    native.bodies.rbTranslation(native.bodyHandles.get(entity)!, native.scratch);
    return checkpoint(
      geometryRevision,
      vector(native.scratch),
      { x: velocity.x, y: result.vy, z: velocity.z },
      result.phase,
      motion.grounded,
    );
  }
}
