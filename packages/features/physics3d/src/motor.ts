import {
  bool,
  defineBinaryResource,
  defineComponent,
  eid,
  enumField,
  f64,
  u16,
  u32,
  type Cursor,
  type EntityId,
  type World,
} from "@takten/ecs";
import { advanceJump, approachVelocity, detHypot, type Vec3 } from "@takten/math";
import { CharacterController3D, Physics3DSettings, RigidBody3D } from "./components";
import type { Physics3DApi } from "./contract";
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
    intentMode: enumField(["motor", "velocity"], "motor", state),
    desiredHalfHeight: scalar,
    desiredX: scalar,
    desiredY: scalar,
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
    source: enumField(["motor", "velocity"], "motor", state),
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

interface Movement3D {
  readonly x: number;
  readonly z: number;
  /** Capsule segment half-height in metres. Omit to request the authored height. */
  readonly halfHeight?: number;
  /** Absolute yaw about world Y in radians. */
  readonly heading?: number;
}

export type MotorIntent3D = Movement3D &
  (
    | {
        readonly kind?: "motor";
        /** Override acceleration (m/s²) for this input only. Zero responds immediately. */
        readonly acceleration?: number;
        /** Current button level. Only a rising edge queues a jump. */
        readonly jump?: boolean;
      }
    | {
        /** A one-step world velocity, including vertical speed, in m/s. */
        readonly kind: "velocity";
        readonly y: number;
        readonly acceleration?: never;
        readonly jump?: never;
      }
  );

type Motor = Cursor<typeof CharacterMotor3D.schema>;
type JumpInput = Pick<Motor, "jumpHeld" | "buffered" | "cut" | "bufferSteps">;

export function setJumpLevel3D(m: JumpInput, held: boolean) {
  if (held && !m.jumpHeld) m.buffered = m.bufferSteps + 1;
  m.cut = !held && (m.cut || m.jumpHeld);
  m.jumpHeld = held;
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
    desiredY: 0,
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
  validateMotorIntent3D(id, intent);
  world.mutate(id, CharacterMotor3D, (m) => {
    m.intentStep = intentStep;
    m.intentMode = intent.kind ?? "motor";
    m.desiredX = intent.x;
    m.desiredY = intent.kind === "velocity" ? intent.y : 0;
    m.desiredZ = intent.z;
    m.desiredHalfHeight = Math.fround(intent.halfHeight ?? 0);
    m.intentAcceleration = intent.acceleration ?? m.acceleration;
    m.facing = intent.heading ?? m.heading;
    setJumpLevel3D(m, intent.jump ?? false);
  });
  return true;
}

/** Integration borrows the output until the next movement decision. */
export function createMotorScratch3D() {
  return {
    limits: { acceleration: 0, braking: 0 },
    planar: { x: 0, y: 0 },
    movement: { velocity: { x: 0, y: 0, z: 0 }, jump: false },
  };
}

type Integration = JumpInput &
  Pick<
    Motor,
    | "vx"
    | "vy"
    | "vz"
    | "source"
    | "takeoff"
    | "grace"
    | "graceSteps"
    | "jumpSpeed"
    | "releaseSpeed"
    | "verticalLaunch"
    | "braking"
  >;

export function integrateMotor3D(
  m: Integration,
  supported: boolean,
  desiredX: number,
  desiredZ: number,
  acceleration: number,
  gravity: number,
  dt: number,
  desiredY: number | undefined,
  scratch: ReturnType<typeof createMotorScratch3D>,
) {
  const { limits, planar, movement } = scratch;
  if (desiredY !== undefined) {
    m.source = "velocity";
    m.buffered = m.grace = 0;
    m.cut = m.takeoff = false;
    m.vx = desiredX;
    m.vy = desiredY;
    m.vz = desiredZ;
  } else {
    // Direct vertical input expires even when control changes in midair.
    const jump = advanceJump(m, supported, m.source === "velocity" ? 0 : m.vy, gravity * dt);
    m.source = "motor";
    limits.acceleration = acceleration;
    limits.braking = m.braking;
    approachVelocity(m.vx, m.vz, desiredX, desiredZ, limits, dt, planar);
    m.takeoff = jump.takeoff;
    const stop = jump.takeoff && m.verticalLaunch;
    m.vx = stop ? 0 : planar.x;
    m.vy = jump.speed;
    m.vz = stop ? 0 : planar.y;
  }
  movement.velocity.x = m.vx;
  movement.velocity.y = m.vy;
  movement.velocity.z = m.vz;
  movement.jump = m.takeoff;
  return movement;
}

function isCeiling(normal: Vec3) {
  return normal.y < -0.5;
}

export function finishMotor3D(
  m: Integration & Pick<Motor, "phase" | "landed">,
  motion: CharacterMotion3D,
  placed = false,
  frozen = false,
) {
  m.landed = !placed && motion.grounded && (m.phase === "falling" || m.phase === "rising");
  if (!placed && !frozen) {
    if (motion.grounded && !m.takeoff) m.grace = m.graceSteps;
    if ((motion.grounded && m.vy < 0) || (m.vy > 0 && motion.normals.some(isCeiling))) m.vy = 0;
  }
  m.phase = placed ? "placement" : motion.grounded ? "supported" : m.vy > 0 ? "rising" : "falling";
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
      if (!active) setJumpLevel3D(m, false);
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
        m,
        supported,
        active ? m.desiredX : 0,
        active ? m.desiredZ : 0,
        active ? m.intentAcceleration : m.acceleration,
        gravity * m.gravityScale,
        dt,
        active && m.intentMode === "velocity" ? m.desiredY : undefined,
        scratch,
      );
      if (m.replacePlanar) m.vx = m.vz = movement.velocity.x = movement.velocity.z = 0;
      return {
        velocity: { ...movement.velocity },
        jump: movement.jump,
        halfHeight: active ? m.desiredHalfHeight : 0,
        staticEligible: !staticMotorDependency3D(m, world.tick + 1),
        generation: m.generation,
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
      finishMotor3D(m, motion, placed, m.frozen);
    });
  }

  return { prepare, resolve, commit };
}
