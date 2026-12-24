import {
  bool,
  defineBinaryResource,
  defineComponent,
  eid,
  enumField,
  f64,
  u16,
  u32,
  type EntityId,
  type World,
} from "@takten/ecs";
import { advanceJump, approachVelocity, detHypot, type Vec3 } from "@takten/math";
import { CharacterController3D, Physics3DSettings, RigidBody3D } from "./components";
import type { MotorState3D, Physics3DApi } from "./contract";
import {
  staticMotorDependency3D,
  validateCharacterMotor3D,
  validateMotorIntent3D,
} from "./validation";
import type { CharacterMotion3D } from "./queries";

const state = { authoring: { role: "state" } } as const;
const scalar = f64(0, state);

export const MotorClaims3D = defineBinaryResource("MotorClaims3D", { last: f64() });

/** Optional world-space locomotion for a kinematic capsule. Speeds are metres per second. */
export const CharacterMotor3D = defineComponent(
  "CharacterMotor3D",
  {
    /** Zero acceleration or braking selects immediate response. */
    acceleration: f64(),
    braking: f64(),
    gravityScale: f64(1),
    jumpSpeed: f64(),
    releaseSpeed: f64(),
    bufferSteps: u16(),
    graceSteps: u16(),
    verticalLaunch: bool(),
    heading: f64(),
    frozen: bool(false, state),
    owner: u32(1, state),
    generation: scalar,
    intentStep: u32(0, state),
    desiredX: scalar,
    desiredZ: scalar,
    intentAcceleration: scalar,
    facing: scalar,
    jumpHeld: bool(false, state),
    buffered: u32(0, state),
    grace: u16(0, state),
    cut: bool(false, state),
    teleport: enumField(["none", "keep", "clear"], "none", state),
    rootStep: u32(0, state),
    rootX: scalar,
    rootY: scalar,
    rootZ: scalar,
    rootYaw: scalar,
    replacePlanar: bool(false, state),
    vx: scalar,
    vy: scalar,
    vz: scalar,
    step: u32(0, state),
    phase: enumField(["placement", "supported", "rising", "falling"], "placement", state),
    takeoff: bool(false, state),
    landed: bool(false, state),
    support: eid(undefined, state),
    relativeVx: scalar,
    relativeVy: scalar,
    relativeVz: scalar,
    gait: scalar,
  },
  { storage: "sparse", capacity: 64 },
);

export interface MotorIntent3D {
  readonly x: number;
  readonly z: number;
  /** Override acceleration (m/s²) for this input only. Zero responds immediately. */
  readonly acceleration?: number;
  /** Absolute yaw about world Y in radians. */
  readonly heading?: number;
  /** Current button level. Only a rising edge queues a jump. */
  readonly jump?: boolean;
}

export function assignMotorGeneration(world: World, id: EntityId): number {
  const claims = world.resource(MotorClaims3D);
  const generation = claims.last + 1;
  if (!Number.isSafeInteger(generation))
    throw new Error(`[physics3d] ${id} CharacterMotor3D generations exhausted`);
  world.setField(id, CharacterMotor3D, "generation", generation);
  claims.last = generation;
  return generation;
}

/** Select one writer. Retain the returned generation with its action or route. */
export function claimMotor3D(world: World, id: EntityId, owner: number): number {
  if (!Number.isInteger(owner) || owner < 0 || owner > 0xffffffff)
    throw new Error(`[physics3d] ${id} invalid motor owner ${owner}`);
  const generation = assignMotorGeneration(world, id);
  world.set(id, CharacterMotor3D, {
    owner,
    intentStep: 0,
    buffered: 0,
    grace: 0,
    jumpHeld: false,
    cut: false,
    desiredX: 0,
    desiredZ: 0,
  });
  return generation;
}

export function releaseMotor3D(world: World, id: EntityId, generation: number): boolean {
  if (!generation || !world.has(id, CharacterMotor3D)) return false;
  if (world.getField(id, CharacterMotor3D, "generation") !== generation) return false;
  claimMotor3D(world, id, 0);
  return true;
}

/** A revoked writer has no effect. Two submissions for a current generation are an error. */
export function driveMotor3D(
  world: World,
  id: EntityId,
  generation: number,
  intent: MotorIntent3D,
): boolean {
  if (!generation || !world.has(id, CharacterMotor3D)) return false;
  const m = world.get(id, CharacterMotor3D);
  if (generation !== m.generation || !m.owner) return false;
  const intentStep = world.tick + 1;
  if (m.intentStep === intentStep)
    throw new Error(
      `[physics3d] ${id} duplicate CharacterMotor3D intent from owner ${m.owner} generation ${generation}`,
    );
  const facing = intent.heading ?? m.heading;
  const acceleration = intent.acceleration ?? m.acceleration;
  validateMotorIntent3D(id, intent.x, intent.z, acceleration);
  if (!Number.isFinite(facing))
    throw new Error(`[physics3d] ${id} invalid CharacterMotor3D intent from owner ${m.owner}`);
  const jumpHeld = intent.jump ?? false;
  world.set(id, CharacterMotor3D, {
    intentStep,
    desiredX: intent.x,
    desiredZ: intent.z,
    intentAcceleration: acceleration,
    facing,
    jumpHeld,
    buffered: jumpHeld && !m.jumpHeld ? m.bufferSteps + 1 : m.buffered,
    cut: !jumpHeld && (m.cut || m.jumpHeld),
  });
  return true;
}

/** Integration and contact results are borrowed until this scratch is reused. */
export function createMotorScratch3D() {
  return {
    limits: { acceleration: 0, braking: 0 },
    planar: { x: 0, y: 0 },
    movement: { velocity: { x: 0, y: 0, z: 0 }, jump: false },
    response: { vy: 0, phase: "placement" as MotorState3D["phase"] },
  };
}

/** Only jumping mutates the optional jump windows. Static playback has no jump inputs. */
export function integrateMotor3D(
  velocity: Readonly<Vec3>,
  supported: boolean,
  desiredX: number,
  desiredZ: number,
  acceleration: number,
  braking: number,
  gravity: number,
  dt: number,
  windows?: Parameters<typeof advanceJump>[0],
  scratch = createMotorScratch3D(),
) {
  const jump = windows ? advanceJump(windows, supported, velocity.y, gravity * dt) : undefined;
  const { limits, planar, movement } = scratch;
  limits.acceleration = acceleration;
  limits.braking = braking;
  approachVelocity(velocity.x, velocity.z, desiredX, desiredZ, limits, dt, planar);
  movement.velocity.x = planar.x;
  movement.velocity.y = jump?.speed ?? (supported ? 0 : velocity.y + gravity * dt);
  movement.velocity.z = planar.y;
  movement.jump = jump?.takeoff ?? false;
  return movement;
}

function isCeiling(normal: Vec3) {
  return normal.y < -0.5;
}

export function finishMotor3D(
  vy: number,
  motion: CharacterMotion3D,
  placed = false,
  frozen = false,
  out: { phase: MotorState3D["phase"]; vy: number } = { phase: "placement", vy },
) {
  if (
    !placed &&
    !frozen &&
    ((motion.grounded && vy < 0) || (vy > 0 && motion.normals.some(isCeiling)))
  )
    vy = 0;
  out.vy = vy;
  out.phase = placed ? "placement" : motion.grounded ? "supported" : vy > 0 ? "rising" : "falling";
  return out;
}

export function characterMotors3D(world: World, physics: Physics3DApi) {
  const motors = world.query(CharacterMotor3D);
  const scratch = createMotorScratch3D();
  function prepare(dt: number) {
    const step = world.tick + 1;
    motors.each((id, m) => {
      if (
        !world.has(id, CharacterController3D) ||
        !world.has(id, RigidBody3D) ||
        world.getField(id, RigidBody3D, "type") !== "kinematic"
      )
        throw new Error(
          `[physics3d] ${id} CharacterMotor3D requires a kinematic CharacterController3D`,
        );
      validateCharacterMotor3D(m, id);
      const active = m.intentStep === step;
      if (!active) {
        m.cut ||= m.jumpHeld;
        m.jumpHeld = false;
      }
      if (m.rootStep !== step) {
        m.rootX = m.rootY = m.rootZ = m.rootYaw = 0;
        m.replacePlanar = false;
      }
      m.takeoff = m.landed = false;
      if (m.frozen) return;
      m.heading = (active ? m.facing : m.heading) + m.rootYaw;
      if (m.rootStep === step) physics.displace(id, { x: m.rootX, y: m.rootY, z: m.rootZ });
      // Spawn starts gravity even though the first movement waits for a committed capsule.
      if (m.teleport === "none" && !physics.character(id))
        m.vy += world.resource(Physics3DSettings).gravityY * m.gravityScale * dt;
    });
  }

  function resolve(id: EntityId, supported: boolean, dt: number) {
    if (!world.has(id, CharacterMotor3D)) return;
    return world.mutate(id, CharacterMotor3D, (m) => {
      if (m.frozen) return;
      const active = m.intentStep === world.tick + 1;
      const gravity = world.resource(Physics3DSettings).gravityY;
      const movement = integrateMotor3D(
        { x: m.vx, y: m.vy, z: m.vz },
        supported,
        active ? m.desiredX : 0,
        active ? m.desiredZ : 0,
        active ? m.intentAcceleration : m.acceleration,
        m.braking,
        gravity * m.gravityScale,
        dt,
        m,
        scratch,
      );
      m.takeoff = movement.jump;
      const stop = m.replacePlanar || (m.takeoff && m.verticalLaunch);
      if (stop) movement.velocity.x = movement.velocity.z = 0;
      m.vx = movement.velocity.x;
      m.vy = movement.velocity.y;
      m.vz = movement.velocity.z;
      return {
        velocity: { ...movement.velocity },
        jump: movement.jump,
        staticEligible: !staticMotorDependency3D(m, world.tick + 1),
      };
    });
  }

  function commit(id: EntityId, motion: CharacterMotion3D, placed: boolean, dt: number) {
    if (!world.has(id, CharacterMotor3D)) return;
    world.mutate(id, CharacterMotor3D, (m) => {
      m.step = world.tick + 1;
      m.teleport = "none";
      m.support = motion.support;
      m.relativeVx = (motion.achieved.x - motion.carry.x) / dt;
      m.relativeVy = (motion.achieved.y - motion.carry.y) / dt;
      m.relativeVz = (motion.achieved.z - motion.carry.z) / dt;
      m.gait = detHypot(m.relativeVx, m.relativeVz);
      m.landed = !placed && motion.grounded && (m.phase === "falling" || m.phase === "rising");
      if (!placed && !m.frozen && motion.grounded && !m.takeoff) m.grace = m.graceSteps;
      const next = finishMotor3D(m.vy, motion, placed, m.frozen, scratch.response);
      m.vy = next.vy;
      m.phase = next.phase;
    });
  }

  return { prepare, resolve, commit };
}
