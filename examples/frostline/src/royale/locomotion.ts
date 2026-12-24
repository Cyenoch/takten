import type { motion, SurfacesRow, WeaponsRow } from "@project/tables";
import { NULL_ENTITY, type Cursor, type EntityId, type World } from "@takten/ecs";
import { button, defineActions, vector, virtualButton, type InputReader } from "@takten/input";
import { angleDelta, approachVelocity, detAtan2, detCos, detHypot, detSin, v2 } from "@takten/math";
import type { ViewTime } from "@takten/net";
import {
  driveMotor3D,
  type MotorState3D,
  type PhysicsQueries3D,
  type StaticMotor3D,
} from "@takten/physics3d";
import type { MainTableRef } from "@takten/tables";
import { moveStick } from "../input";
import { Action, Aim, Intent, Motion, bindings, buttons } from "./control";
import type { Weapon } from "./items";
import { predictVault, type VaultLink } from "./vault";
import { Life, Member } from "./match";
import { Touchdown } from "./contact";
import { skydiveStep, type FlightProfile, type Steering } from "./skydive";

export type MotionProfile = typeof motion extends MainTableRef<string, infer Row> ? Row : never;
const dt = 1 / 60;
export function operatorMotor(profile: MotionProfile) {
  return { jumpSpeed: profile.jump, bufferSteps: profile.buffer, graceSteps: profile.grace };
}

function control(binding: keyof typeof bindings, pad: number, x: number, y: number) {
  return button({
    ...bindings[binding],
    gamepadButtons: [pad],
    touch: virtualButton({ anchor: { x: 1, y: 1 }, offset: { x, y }, radius: 30 }),
  });
}
export const movementActions = defineActions({
  move: vector({
    left: ["KeyA"],
    right: ["KeyD"],
    up: ["KeyW"],
    down: ["KeyS"],
    gamepadStick: "left",
    joystick: moveStick,
  }),
  sprint: control("sprint", 10, -250, -56),
  crouch: control("crouch", 1, -180, -56),
  jump: control("jump", 0, -110, -56),
  ads: control("ads", 6, -180, -128),
  fire: control("fire", 7, -110, -128),
  detach: control("detach", 11, -250, -128),
});

/** Resolve quick taps as a one-step level before prediction and recording. */
export function movementInput(input: InputReader<typeof movementActions.defs>) {
  const move = input.vector("move");
  let levels = 0;
  for (const name of ["sprint", "crouch", "jump", "ads", "fire", "detach"] as const) {
    if (input.pressed(name) || input.justPressed(name)) levels |= buttons[name];
  }
  return { levels, moveX: Math.round(move.x * 32767), moveZ: Math.round(move.y * 32767) };
}

export interface HeldGun {
  id: EntityId;
  stats: Pick<WeaponsRow, "automatic" | "interval" | "strafe">;
  weapon: Pick<Cursor<typeof Weapon.schema>, "loaded" | "nextShot">;
}

export interface Operator {
  motion: Cursor<typeof Motion.schema>;
  action: Cursor<typeof Action.schema>;
  life: Cursor<typeof Life.schema>;
  aim: Cursor<typeof Aim.schema>;
}

export interface MovementFrame {
  step: number;
  sequence: number;
  view: ViewTime;
  generation: number;
  controlled: boolean;
  /** Current aim and muzzle eligibility, resolved against the committed pose. */
  canFire: boolean;
  input: Pick<Cursor<typeof Intent.schema>, "levels" | "moveX" | "moveZ" | "request">;
  gun?: HeldGun;
  surface: SurfacesRow;
}

function trigger(
  { action, life }: Operator,
  frame: MovementFrame,
  levels: number,
  pressed: number,
) {
  const { gun, step, sequence, view, generation, controlled, input } = frame;
  const interrupted =
    !controlled ||
    life.phase !== "alive" ||
    action.kind !== "idle" ||
    !!(input.levels & (buttons.cancel | buttons.reload)) ||
    input.request === "draw" ||
    input.request === "holster" ||
    !!(action.suppressedLevels & buttons.fire) ||
    !gun ||
    !gun.weapon.loaded ||
    (action.bufferedGun && (action.bufferedGun !== gun.id || action.generation !== generation));
  if (interrupted) {
    action.bufferedGun = NULL_ENTITY;
    action.bufferedSequence = 0;
    action.suppressedLevels |= input.levels & buttons.fire;
    return;
  }
  if (step < action.weaponReadyAt) {
    if (pressed & buttons.fire && !action.bufferedGun && gun.weapon.nextShot <= step) {
      action.bufferedGun = gun.id;
      action.bufferedSequence = sequence;
      action.generation = generation;
    }
    return;
  }
  const buffered = action.bufferedGun !== NULL_ENTITY;
  const origin = buffered ? action.bufferedSequence : sequence;
  action.bufferedGun = NULL_ENTITY;
  action.bufferedSequence = 0;
  if (!buffered && !(pressed & buttons.fire) && !(gun.stats.automatic && levels & buttons.fire))
    return;
  if (!frame.canFire || gun.weapon.nextShot > step) return;
  gun.weapon.loaded--;
  gun.weapon.nextShot = step + gun.stats.interval;
  return { step, sequence: origin, generation, gun: gun.id, view: { ...view } };
}

function slideVelocity(
  state: MotorState3D,
  frame: MovementFrame,
  profile: MotionProfile,
  boost: boolean,
) {
  const { x, z } = state.achievedVelocity;
  const { input, surface } = frame;
  let heading = detAtan2(z, x);
  if (input.moveX || input.moveZ) {
    const limit = ((profile.turn * Math.PI) / 180) * dt;
    heading += v2.clamp(angleDelta(heading, detAtan2(input.moveZ, input.moveX)), -limit, limit);
  }
  const dx = detCos(heading);
  const dz = detSin(heading);
  const normal = state.supportNormal;
  const grade = -(normal.x * dx + normal.z * dz) / normal.y;
  const planar = 1 / Math.sqrt(1 + grade * grade);
  const acceleration = profile.gravity * grade * planar - surface.friction;
  // Reserve the controller's 1 mm grounding tolerance for vertical snap on slopes.
  const limit = normal.y < 1 ? profile.cap - 0.001 / dt : profile.cap;
  const speed = Math.min(
    limit,
    detHypot(x, z) / planar + (boost ? profile.boost : 0) + acceleration * dt,
  );
  return { x: dx * speed * planar, z: dz * speed * planar, speed };
}

/** Predict on a private checkpoint or pass Arena cursors and submit the returned intent once. */
export function groundStep(
  operator: Operator,
  frame: MovementFrame,
  motor: StaticMotor3D,
  state: MotorState3D,
  profile: MotionProfile,
  physics: PhysicsQueries3D,
  link?: VaultLink,
) {
  const { motion, action, life, aim } = operator;
  const { step, input, gun } = frame;
  const previous = motion.phase;
  if (
    previous === "aboard" ||
    previous === "descending" ||
    previous === "braking" ||
    (previous === "touchdown" && step <= motion.landedAt)
  )
    throw new Error("Ground movement before handoff at step " + step);
  motion.surface = frame.surface.id;
  const alive = life.phase === "alive";
  const active = frame.controlled && (alive || life.phase === "downed");
  action.suppressedLevels &= input.levels;
  if (!active) action.suppressedLevels |= input.levels;
  const levels = input.levels & ~action.suppressedLevels;
  const pressed = levels & ~action.previousLevels;
  action.previousLevels = input.levels;
  const low = !!(levels & buttons.crouch) || !alive;
  const jump = alive && !!(levels & buttons.jump);
  const jumping =
    alive &&
    (state.grounded || state.grace > 0) &&
    ((jump && !state.jumpHeld) || state.buffered > 0);
  const { x, z } = state.achievedVelocity;
  const speed = detHypot(x, z);
  const magnitude = active ? detHypot(input.moveX, input.moveZ) : 0;
  const canRun =
    active && alive && action.kind === "idle" && !(levels & (buttons.reload | buttons.cancel));
  const boost =
    state.grounded &&
    canRun &&
    !jumping &&
    !!(pressed & buttons.crouch) &&
    speed > profile.slideThreshold &&
    step >= motion.boostReadyAt;
  const carry = previous === "sliding" && state.grounded && alive;
  const slide =
    boost || (carry && low && canRun && !jumping)
      ? slideVelocity(state, frame, profile, boost)
      : undefined;
  const sliding = slide && slide.speed >= profile.slideExit;
  if (boost) motion.boostReadyAt = step + profile.lockout;
  const sprintRequest = !!(levels & buttons.sprint) && magnitude > 0;
  if (!canRun || !gun || sliding || (sprintRequest && pressed & buttons.sprint && state.grounded))
    aim.ads = false;
  else aim.ads = !!(levels & buttons.ads) && (aim.ads || !!(pressed & buttons.ads));
  let sprinting =
    canRun &&
    state.grounded &&
    !low &&
    !jumping &&
    !aim.ads &&
    sprintRequest &&
    !(gun && levels & buttons.fire) &&
    !action.bufferedGun;
  const pace = gun ? profile.armed : profile.holstered;
  const acceleration = gun ? profile.armedAcceleration : profile.holsteredAcceleration;
  const factor = life.slowedUntil > step ? 0.65 : 1;
  const walk =
    profile.pace *
    Math.min(
      low ? profile.crouch : 1,
      action.kind === "using" ? profile.healing : 1,
      aim.ads && gun ? gun.stats.strafe : 1,
    );
  const scale = magnitude ? factor / Math.max(32767, magnitude) : 0;
  function travel(target: number) {
    const desired = target * scale;
    const change = desired * magnitude < speed ? 0 : acceleration;
    const velocity = approachVelocity(
      x,
      z,
      input.moveX * desired,
      input.moveZ * desired,
      { acceleration: change, braking: 0 },
      dt,
    );
    return { x: velocity.x, z: velocity.y };
  }
  let planar = travel(!alive ? profile.crawl : sprinting ? pace : walk);
  if (slide && sliding) planar = { x: slide.x, z: slide.z };
  else if (!state.grounded || (jumping && speed > 0)) {
    const turn = ((profile.turn * Math.PI) / 180) * dt;
    let heading = detAtan2(z, x);
    if (magnitude)
      heading += v2.clamp(angleDelta(heading, detAtan2(input.moveZ, input.moveX)), -turn, turn);
    const retained = Math.min(profile.cap, speed);
    planar = { x: detCos(heading) * retained, z: detSin(heading) * retained };
  }
  const halfHeight = low ? profile.crouchedHalfHeight : profile.standingHalfHeight;
  let intent = { ...planar, jump, halfHeight, acceleration: 0 };
  let next = motor.advance(state, intent, dt);
  if (
    !low &&
    state.grounded &&
    next.halfHeight < Math.fround(profile.standingHalfHeight) &&
    !jumping
  ) {
    sprinting = false;
    intent = { ...intent, ...travel(profile.pace * profile.crouch) };
    next = motor.advance(state, intent, dt);
  }
  if (next.halfHeight !== state.halfHeight) life.segment++;
  const achieved = next.achievedVelocity;
  motion.travelX = achieved.x;
  motion.travelZ = achieved.z;
  const horizontal = detHypot(achieved.x, achieved.z);
  motion.tangentSpeed = next.grounded
    ? Math.min(profile.cap, detHypot(horizontal, achieved.y))
    : horizontal;
  const vault =
    next.takeoff && !low && !carry
      ? predictVault(physics, motor, profile, state, next, step, link)
      : undefined;
  if (vault) motion.vault = vault.obstacle;
  if (
    next.grounded ||
    !alive ||
    next.normals.some((n) => n.y < Math.SQRT1_2) ||
    motion.tangentSpeed < profile.slideExit
  )
    motion.vault = NULL_ENTITY;
  if (!next.grounded) {
    if (motion.vault) motion.phase = "vaulting";
    else if (next.takeoff) motion.phase = carry || sliding ? "slide_jump" : "jumping";
    else if (previous !== "slide_jump" && previous !== "jumping") motion.phase = "falling";
  } else if (!alive) motion.phase = "crawling";
  else if (sliding && motion.tangentSpeed >= profile.slideExit) motion.phase = "sliding";
  else if (next.halfHeight < Math.fround(profile.standingHalfHeight)) motion.phase = "crouching";
  else motion.phase = sprinting ? "sprinting" : "walking";
  if (motion.phase === "walking" || motion.phase === "sprinting" || motion.phase === "crouching")
    motion.stride = (motion.stride + Math.min(motion.tangentSpeed, 6) / 162) % 1;
  if (motion.phase !== previous) motion.since = step;
  if (previous === "sprinting" && motion.phase !== "sprinting" && gun)
    action.weaponReadyAt = step + profile.raise;
  const shot = trigger(operator, frame, levels, pressed);
  const weaponPhase = !gun
    ? "holstered"
    : motion.phase === "sprinting"
      ? "lowered"
      : step < action.weaponReadyAt
        ? "raising"
        : "ready";
  return { intent, next, shot, weaponPhase, vault };
}

/** Submit one live command under the captured motor claim. Sample squad courses before this pass. */
export function driveOperator(
  world: World,
  actor: EntityId,
  generation: number,
  physics: PhysicsQueries3D,
  motor: StaticMotor3D,
  profile: MotionProfile,
  control: { course: Steering; flight: FlightProfile } | { frame: MovementFrame; link?: VaultLink },
) {
  const motion = world.get(actor, Motion);
  const state = motor.checkpoint();
  const step = world.tick + 1;
  if ("course" in control) {
    const result = skydiveStep(
      physics,
      motor,
      state,
      motion,
      control.course,
      step,
      profile,
      control.flight,
    );
    if (!driveMotor3D(world, actor, generation, result.intent)) return;
    if (motion.phase === "touchdown") {
      const { center, halfHeight, supportNormal } = result.next;
      world.events.emit(Touchdown, (event) =>
        Object.assign(event, {
          actor: world.getField(actor, Member, "actor"),
          life: world.getField(actor, Life, "life"),
          launch: motion.launchedAt,
          x: center.x,
          y: center.y - halfHeight - profile.radius,
          z: center.z,
          nx: supportNormal.x,
          ny: supportNormal.y,
          nz: supportNormal.z,
        }),
      );
    }
    world.set(actor, Motion, motion);
    return { ...result, shot: undefined, weaponPhase: "holstered" as const, vault: undefined };
  }
  const { frame, link } = control;
  if (frame.step !== step) throw new Error("Operator " + actor + " expected movement step " + step);
  const operator = {
    motion,
    action: world.get(actor, Action),
    aim: world.get(actor, Aim),
    life: world.get(actor, Life),
  };
  const gun = frame.gun;
  const staged = gun
    ? { ...gun, weapon: { loaded: gun.weapon.loaded, nextShot: gun.weapon.nextShot } }
    : undefined;
  const result = groundStep(
    operator,
    { ...frame, gun: staged },
    motor,
    state,
    profile,
    physics,
    link,
  );
  if (!driveMotor3D(world, actor, generation, result.intent)) return;
  world.set(actor, Motion, motion);
  world.set(actor, Action, operator.action);
  world.setField(actor, Aim, "ads", operator.aim.ads);
  world.setField(actor, Life, "segment", operator.life.segment);
  if (gun && staged && result.shot) {
    gun.weapon.loaded = staged.weapon.loaded;
    gun.weapon.nextShot = staged.weapon.nextShot;
  }
  return result;
}
