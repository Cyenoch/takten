import type { App } from "@takten/core";
import {
  bool,
  defineBinaryResource,
  defineComponent,
  enumField,
  f64,
  u16,
  u32,
  type ComponentSnapshot,
  type Cursor,
  type EntityId,
  type World,
} from "@takten/ecs";
import { advanceJump, approachVelocity, type Vec2 } from "@takten/math";
import { gravityOn } from "./areas";
import { BodyType, CharacterController2D, RigidBody2D, Velocity2D } from "./components";

const state = { authoring: { role: "state" } } as const;
const scalar = f64(0, state);

export const MotorClaims2D = defineBinaryResource("MotorClaims2D", { last: f64() });

/** Fixed-step world-space steering and measured travel in project units. */
export const CharacterMotor2D = defineComponent(
  "CharacterMotor2D",
  {
    /** Zero acceleration or braking selects immediate response. */
    acceleration: f64(),
    braking: f64(),
    gravityScale: f64(1),
    jumpSpeed: f64(),
    releaseSpeed: f64(),
    bufferSteps: u16(),
    graceSteps: u16(),
    yRatio: f64(1),
    cornerLimit: f64(),
    cornerIncrement: f64(1),
    cornerAttempts: u16(8),
    frozen: bool(false, state),
    owner: u32(1, state),
    generation: scalar,
    intentStep: u32(0, state),
    desiredX: scalar,
    desiredY: scalar,
    jumpHeld: bool(false, state),
    buffered: u32(0, state),
    grace: u16(0, state),
    cut: bool(false, state),
    pendingX: scalar,
    pendingY: scalar,
    rootStep: u32(0, state),
    replacePlanar: bool(false, state),
    rootX: scalar,
    rootY: scalar,
    step: u32(0, state),
    phase: enumField(["placement", "supported", "rising", "falling", "planar"], "placement", state),
    takeoff: bool(false, state),
    landed: bool(false, state),
    requestedX: scalar,
    requestedY: scalar,
    achievedX: scalar,
    achievedY: scalar,
    requestedCarryX: scalar,
    requestedCarryY: scalar,
    carryX: scalar,
    carryY: scalar,
    beltX: scalar,
    beltY: scalar,
    correctionX: scalar,
    correctionY: scalar,
    externalX: scalar,
    externalY: scalar,
    relativeVx: scalar,
    relativeVy: scalar,
    normalX: scalar,
    normalY: scalar,
    gait: scalar,
  },
  { storage: "sparse", capacity: 64 },
);

export type PlanarMotor = Cursor<typeof CharacterMotor2D.schema>;

export function assignMotorGeneration(world: World, id: EntityId): number {
  const claims = world.resource(MotorClaims2D);
  const generation = claims.last + 1;
  if (!Number.isSafeInteger(generation))
    throw new Error(`[physics2d] ${id} CharacterMotor2D generations exhausted`);
  world.setField(id, CharacterMotor2D, "generation", generation);
  claims.last = generation;
  return generation;
}

export function claimMotor2D(world: World, id: EntityId, owner: number): number {
  if (!Number.isInteger(owner) || owner < 0 || owner > 0xffffffff)
    throw new Error(`[physics2d] ${id} invalid motor owner ${owner}`);
  const generation = assignMotorGeneration(world, id);
  world.set(id, CharacterMotor2D, {
    owner,
    intentStep: 0,
    buffered: 0,
    grace: 0,
    jumpHeld: false,
    cut: false,
    desiredX: 0,
    desiredY: 0,
  });
  return generation;
}

export function releaseMotor2D(world: World, id: EntityId, generation: number): boolean {
  if (!generation || !world.has(id, CharacterMotor2D)) return false;
  if (world.getField(id, CharacterMotor2D, "generation") !== generation) return false;
  claimMotor2D(world, id, 0);
  return true;
}

export function driveMotor2D(
  world: World,
  id: EntityId,
  generation: number,
  intent: Readonly<Vec2> & { readonly jump?: boolean },
): boolean {
  if (!generation || !world.has(id, CharacterMotor2D)) return false;
  const m = world.get(id, CharacterMotor2D);
  if (generation !== m.generation || !m.owner) return false;
  const intentStep = world.tick + 1;
  if (m.intentStep === intentStep)
    throw new Error(
      `[physics2d] ${id} duplicate CharacterMotor2D intent from owner ${m.owner} generation ${generation}`,
    );
  if (!Number.isFinite(intent.x) || !Number.isFinite(intent.y))
    throw new Error(`[physics2d] ${id} invalid CharacterMotor2D intent from owner ${m.owner}`);
  const jumpHeld = intent.jump ?? false;
  world.set(id, CharacterMotor2D, {
    intentStep,
    desiredX: intent.x,
    desiredY: intent.y,
    jumpHeld,
    buffered: jumpHeld && !m.jumpHeld ? m.bufferSteps + 1 : m.buffered,
    cut: !jumpHeld && (m.cut || m.jumpHeld),
  });
  return true;
}

/** Add one sweep contribution without changing the next step's steering velocity. */
export function displaceMotor2D(world: World, id: EntityId, delta: Readonly<Vec2>) {
  const pendingX = world.getField(id, CharacterMotor2D, "pendingX") + delta.x;
  const pendingY = world.getField(id, CharacterMotor2D, "pendingY") + delta.y;
  if (!Number.isFinite(pendingX) || !Number.isFinite(pendingY))
    throw new Error(`[physics2d] ${id} non-finite CharacterMotor2D displacement`);
  world.set(id, CharacterMotor2D, { pendingX, pendingY });
}

export function validateMotorBody(world: World, id: EntityId, owner: number) {
  if (
    !world.has(id, CharacterController2D) ||
    !world.has(id, RigidBody2D) ||
    world.getField(id, RigidBody2D, "type") !== BodyType.Kinematic ||
    !world.has(id, Velocity2D)
  )
    throw new Error(
      `[physics2d] ${id} CharacterMotor2D requires a kinematic CharacterController2D with Velocity2D (owner ${owner})`,
    );
  const bodyVelocity = world.get(id, Velocity2D);
  if (bodyVelocity.vx !== 0 || bodyVelocity.vy !== 0)
    throw new Error(`[physics2d] ${id} Velocity2D conflicts with CharacterMotor2D owner ${owner}`);
}

export function prepareMotor(
  app: App,
  id: EntityId,
  m: PlanarMotor,
  c: Readonly<ComponentSnapshot<typeof CharacterController2D.schema>>,
  supported: boolean,
): Vec2 {
  const { world, stepDt: dt } = app;
  for (const key of [
    "acceleration",
    "braking",
    "gravityScale",
    "jumpSpeed",
    "releaseSpeed",
    "cornerLimit",
  ] as const)
    if (!(m[key] >= 0 && Number.isFinite(m[key])))
      throw new Error(`[physics2d] ${id} CharacterMotor2D.${key} must be finite and nonnegative`);
  if (!(m.cornerIncrement > 0 && Number.isFinite(m.cornerIncrement)) || m.cornerAttempts > 64)
    throw new Error(
      `[physics2d] ${id} CharacterMotor2D requires a positive cornerIncrement and at most 64 cornerAttempts`,
    );
  const { upX, upY } = c;
  const platformer = upX !== 0 || upY !== 0;
  if (platformer && !(Math.abs(upX * upX + upY * upY - 1) < 1e-6))
    throw new Error(`[physics2d] ${id} CharacterController2D requires a unit up vector or zero`);
  const step = world.tick + 1;
  const active = m.intentStep === step;
  if (!active) {
    m.cut ||= m.jumpHeld;
    m.jumpHeld = false;
  }
  if (m.rootStep !== step) {
    m.rootX = m.rootY = 0;
    m.replacePlanar = false;
  }
  if (c.dropThrough || !platformer) {
    m.buffered = m.grace = 0;
    m.cut = false;
  }
  const speed = c.vx * upX + c.vy * upY;
  const x = active ? m.desiredX : 0,
    y = active ? m.desiredY : 0;
  const rise = x * upX + y * upY;
  // Tangential platform momentum survives braking. The vertical part is already in speed.
  const externalRise = m.externalX * upX + m.externalY * upY;
  const driftX = m.externalX - externalRise * upX,
    driftY = m.externalY - externalRise * upY;
  const planar = approachVelocity(
    c.vx - speed * upX - driftX,
    c.vy - speed * upY - driftY,
    x - rise * upX,
    y - rise * upY,
    m,
    dt,
  );
  const field = platformer ? gravityOn(app, id) : { x: 0, y: 0 };
  const gravity = (field.x * upX + field.y * upY) * m.gravityScale;
  const jump = advanceJump(m, supported && !c.dropThrough, speed, gravity * dt);
  m.takeoff = jump.takeoff;
  return {
    x: (m.replacePlanar ? 0 : planar.x) + driftX + upX * jump.speed,
    y: (m.replacePlanar ? 0 : planar.y) + driftY + upY * jump.speed,
  };
}
