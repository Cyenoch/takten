import type { motion, SurfacesRow, WeaponsRow } from "@project/tables";
import { NULL_ENTITY, type Cursor, type EntityId, type World } from "@takten/ecs";
import type { InputReader } from "@takten/input";
import { angleDelta, approachVelocity, detAtan2, detCos, detHypot, detSin, v2 } from "@takten/math";
import type { ViewTime } from "@takten/net";
import {
  driveMotor3D,
  type MotorIntent3D,
  type MotorState3D,
  type PhysicsQueries3D,
  type StaticMotor3D,
} from "@takten/physics3d";
import type { MainTableRef } from "@takten/tables";

import { Action, Aim, Intent, Motion, buttons } from "./control";
import { Touchdown } from "./contact";
import type { Weapon } from "./items";
import { Life, Member } from "./match";
import { skydiveStep, type FlightProfile, type Steering } from "./skydive";
import {
  CLIMB_MIN_WALL_HEIGHT,
  coverPose,
  predictVault,
  probeClimbWall,
  probeMantleClearance,
  type VaultLink,
} from "./vault";

export type MotionProfile = typeof motion extends MainTableRef<string, infer Row> ? Row : never;
const dt = 1 / 60;
const LURCH_WINDOW_STEPS = 28;
const LURCH_TURN_RAD = 0.56;
const LURCH_MIN_INPUT = 4096;

const CLIMB_STAMINA = 48;
const CLIMB_MAX_SPEED = 4.6;
const CLIMB_MIN_SPEED = 1.4;
const CLIMB_WALL_HUG = 0.35;
const MANTLE_MAX_STEPS = 30;
const MANTLE_TRIGGER_BELOW_TOP = 0.85;
const WALL_KICK_UP = 6.2;
const WALL_KICK_AWAY = 6.6;

export function operatorMotor(profile: MotionProfile) {
  return { jumpSpeed: profile.jump, bufferSteps: profile.buffer, graceSteps: profile.grace };
}

import { movementActions } from "./movementBindings";
export { movementActions };
/** Resolve quick taps and scroll-wheel lurch notches before prediction and recording. */
export function movementInput(input: InputReader<typeof movementActions.defs>) {
  const move = input.vector("move");
  let levels = 0;
  for (const name of ["sprint", "crouch", "jump", "ads", "fire", "detach"] as const) {
    if (input.pressed(name) || input.justPressed(name)) levels |= buttons[name];
  }
  const lurch = Math.min(255, input.presses("lurch") || (input.justPressed("lurch") ? 1 : 0));
  let mx = move.x;
  let my = move.y;
  if (lurch > 0) {
    my = Math.max(-1, my - 1);
    const mag = detHypot(mx, my);
    if (mag > 1) {
      mx /= mag;
      my /= mag;
    }
  }
  return {
    levels,
    moveX: Math.round(mx * 32767),
    moveZ: Math.round(my * 32767),
    lurch,
  };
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
  sightResolved?: boolean;
  input: Pick<Cursor<typeof Intent.schema>, "levels" | "moveX" | "moveZ" | "request"> & {
    readonly lurch?: number;
  };
  gun?: HeldGun;
  surface: SurfacesRow;
}

function clearClimbState(motion: Cursor<typeof Motion.schema>, preserveStamina = false) {
  motion.climbNormalX = 0;
  motion.climbNormalZ = 0;
  motion.climbTopY = 0;
  motion.climbTicks = 0;
  if (!preserveStamina) motion.climbStamina = 0;
  motion.climbHasTop = false;
  motion.climbMantle = false;
}

function mantleVelocity(
  state: MotorState3D,
  foot: number,
  topY: number,
  nx: number,
  nz: number,
  standingHalfHeight: number,
): MotorIntent3D {
  const dy = topY + 0.06 - foot;
  let vy = dy > 0.06 ? v2.clamp(dy * 13, 2.4, 5.8) : -0.55;
  if (state.grounded && foot >= topY - 0.03 && state.supportNormal.y >= Math.SQRT1_2) {
    vy = Math.min(vy, 0);
  }
  const fwd = dy > 0.06 ? 0.5 : 4.8;
  return {
    kind: "velocity",
    x: -nx * fwd,
    y: vy,
    z: -nz * fwd,
    halfHeight: standingHalfHeight,
  };
}

function trigger(
  { action, life, motion }: Operator,
  frame: MovementFrame,
  levels: number,
  pressed: number,
) {
  const { gun, step, sequence, view, generation, controlled, input } = frame;
  const interrupted =
    !controlled ||
    life.phase !== "alive" ||
    action.kind !== "idle" ||
    motion.phase === "climbing" ||
    motion.climbMantle ||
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

function finishVelocityStep(
  operator: Operator,
  frame: MovementFrame,
  motor: StaticMotor3D,
  state: MotorState3D,
  profile: MotionProfile,
  intent: MotorIntent3D,
  levels: number,
  pressed: number,
  nextPhase: (next: MotorState3D) => Cursor<typeof Motion.schema>["phase"],
) {
  const { motion, action, life } = operator;
  const { step, gun } = frame;
  const previous = motion.phase;
  const next = motor.advance(state, intent, dt);
  if (next.halfHeight !== state.halfHeight) life.segment++;
  const achieved = next.achievedVelocity;
  motion.travelX = achieved.x;
  motion.travelZ = achieved.z;
  const horizontal = detHypot(achieved.x, achieved.z);
  motion.tangentSpeed = next.grounded
    ? Math.min(profile.cap, detHypot(horizontal, achieved.y))
    : horizontal;
  motion.vault = NULL_ENTITY;
  motion.phase = nextPhase(next);
  if (motion.phase !== previous) motion.since = step;
  if (motion.phase !== "climbing" && !motion.climbMantle) {
    action.suppressedLevels |= frame.input.levels & buttons.jump;
  }
  const shot = trigger(operator, frame, levels, pressed);
  const weaponPhase = !gun
    ? ("holstered" as const)
    : motion.phase === "climbing" || motion.climbMantle || motion.phase === "sprinting"
      ? ("lowered" as const)
      : step < action.weaponReadyAt
        ? ("raising" as const)
        : ("ready" as const);
  return { intent, next, shot, weaponPhase, vault: undefined };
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
  const prevMoveX = action.prevMoveX;
  const prevMoveZ = action.prevMoveZ;
  action.prevMoveX = active ? input.moveX : 0;
  action.prevMoveZ = active ? input.moveZ : 0;
  const low = !!(levels & buttons.crouch) || !alive;
  const jump = alive && !!(levels & buttons.jump);
  const jumping =
    alive &&
    (state.grounded || state.grace > 0) &&
    ((jump && !state.jumpHeld) || state.buffered > 0);
  const { x, z } = state.achievedVelocity;
  const speed = detHypot(x, z);
  const magnitude = active ? detHypot(input.moveX, input.moveZ) : 0;
  if (state.grounded && previous !== "climbing" && !motion.climbMantle) {
    motion.climbStamina = CLIMB_STAMINA;
  }
  const canRun =
    active && alive && action.kind === "idle" && !(levels & (buttons.reload | buttons.cancel));
  const foot = coverPose(state, profile).foot;

  // Phase 2 Mantle: smooth velocity-swept arc onto ledge top until grounded.
  if (previous === "vaulting" && motion.climbMantle) {
    aim.ads = false;
    action.bufferedGun = NULL_ENTITY;
    if (!alive || !canRun || low || motion.climbTicks >= MANTLE_MAX_STEPS) {
      clearClimbState(motion);
      const cancelIntent: MotorIntent3D = {
        kind: "velocity",
        x: 0,
        y: -1.0,
        z: 0,
        halfHeight: low ? profile.crouchedHalfHeight : profile.standingHalfHeight,
      };
      return finishVelocityStep(
        operator,
        frame,
        motor,
        state,
        profile,
        cancelIntent,
        levels,
        pressed,
        (next) => (next.grounded ? (low ? "crouching" : "walking") : "falling"),
      );
    }
    motion.climbTicks = Math.min(255, motion.climbTicks + 1);
    const mantleIntent = mantleVelocity(
      state,
      foot,
      motion.climbTopY,
      motion.climbNormalX,
      motion.climbNormalZ,
      profile.standingHalfHeight,
    );
    return finishVelocityStep(
      operator,
      frame,
      motor,
      state,
      profile,
      mantleIntent,
      levels,
      pressed,
      (next) => {
        const nextFoot = coverPose(next, profile).foot;
        if (
          next.grounded &&
          nextFoot >= motion.climbTopY - 0.03 &&
          next.supportNormal.y >= Math.SQRT1_2
        ) {
          clearClimbState(motion);
          if (gun) action.weaponReadyAt = step + profile.raise;
          return "walking";
        }
        return "vaulting";
      },
    );
  }

  // Helper to run one active climbing step or transition into Phase 2 Mantle / release.
  const stepClimbing = (initialEntry: boolean) => {
    aim.ads = false;
    action.bufferedGun = NULL_ENTITY;
    const nx = motion.climbNormalX;
    const nz = motion.climbNormalZ;
    if (!alive || !canRun || low) {
      clearClimbState(motion);
      const releaseIntent: MotorIntent3D = {
        kind: "velocity",
        x: nx * 1.1,
        y: -0.6,
        z: nz * 1.1,
        halfHeight: low ? profile.crouchedHalfHeight : profile.standingHalfHeight,
      };
      return finishVelocityStep(
        operator,
        frame,
        motor,
        state,
        profile,
        releaseIntent,
        levels,
        pressed,
        (next) => (next.grounded ? (low ? "crouching" : "walking") : "falling"),
      );
    }
    if (!initialEntry && pressed & buttons.jump) {
      const tx = -nz;
      const tz = nx;
      const strafe = magnitude
        ? ((input.moveX * tx + input.moveZ * tz) / Math.max(32767, magnitude)) * 2.4
        : 0;
      clearClimbState(motion, true);
      const kickIntent: MotorIntent3D = {
        kind: "velocity",
        x: nx * WALL_KICK_AWAY + tx * strafe,
        y: WALL_KICK_UP,
        z: nz * WALL_KICK_AWAY + tz * strafe,
        halfHeight: profile.standingHalfHeight,
      };
      return finishVelocityStep(
        operator,
        frame,
        motor,
        state,
        profile,
        kickIntent,
        levels,
        pressed,
        () => "jumping",
      );
    }
    if (
      !initialEntry &&
      magnitude > 0 &&
      (input.moveX * nx + input.moveZ * nz) / magnitude > 0.35
    ) {
      clearClimbState(motion);
      const backIntent: MotorIntent3D = {
        kind: "velocity",
        x: nx * 1.6,
        y: -0.5,
        z: nz * 1.6,
        halfHeight: profile.standingHalfHeight,
      };
      return finishVelocityStep(
        operator,
        frame,
        motor,
        state,
        profile,
        backIntent,
        levels,
        pressed,
        (next) => (next.grounded ? "walking" : "falling"),
      );
    }

    const reprobe = initialEntry ? undefined : probeClimbWall(physics, state, profile, -nx, -nz);
    if (reprobe) {
      motion.climbNormalX = Math.fround(reprobe.normalX);
      motion.climbNormalZ = Math.fround(reprobe.normalZ);
      if (reprobe.hasTop) {
        motion.climbHasTop = true;
        motion.climbTopY = Math.fround(reprobe.topY);
      }
    }

    const curNx = motion.climbNormalX;
    const curNz = motion.climbNormalZ;
    if (motion.climbHasTop && foot >= motion.climbTopY - MANTLE_TRIGGER_BELOW_TOP) {
      if (probeMantleClearance(physics, state, profile, curNx, curNz, motion.climbTopY)) {
        motion.climbMantle = true;
        motion.climbTicks = 1;
        const mantleIntent = mantleVelocity(
          state,
          foot,
          motion.climbTopY,
          curNx,
          curNz,
          profile.standingHalfHeight,
        );
        return finishVelocityStep(
          operator,
          frame,
          motor,
          state,
          profile,
          mantleIntent,
          levels,
          pressed,
          (next) => {
            const nextFoot = coverPose(next, profile).foot;
            if (
              next.grounded &&
              nextFoot >= motion.climbTopY - 0.03 &&
              next.supportNormal.y >= Math.SQRT1_2
            ) {
              clearClimbState(motion);
              if (gun) action.weaponReadyAt = step + profile.raise;
              return "walking";
            }
            return "vaulting";
          },
        );
      }
      clearClimbState(motion);
      const blockedIntent: MotorIntent3D = {
        kind: "velocity",
        x: curNx * 0.8,
        y: -0.6,
        z: curNz * 0.8,
        halfHeight: profile.standingHalfHeight,
      };
      return finishVelocityStep(
        operator,
        frame,
        motor,
        state,
        profile,
        blockedIntent,
        levels,
        pressed,
        (next) => (next.grounded ? "walking" : "falling"),
      );
    }

    if ((!initialEntry && !reprobe) || motion.climbStamina === 0) {
      clearClimbState(motion);
      const dropIntent: MotorIntent3D = {
        kind: "velocity",
        x: 0,
        y: -0.8,
        z: 0,
        halfHeight: profile.standingHalfHeight,
      };
      return finishVelocityStep(
        operator,
        frame,
        motor,
        state,
        profile,
        dropIntent,
        levels,
        pressed,
        (next) => (next.grounded ? "walking" : "falling"),
      );
    }

    motion.climbStamina = Math.max(0, motion.climbStamina - 1);
    motion.climbTicks = Math.min(255, motion.climbTicks + 1);
    const u = 1 - motion.climbStamina / CLIMB_STAMINA;
    const climbVy = v2.lerpScalar(CLIMB_MAX_SPEED, CLIMB_MIN_SPEED, u);
    const tx = -curNz;
    const tz = curNx;
    const strafe = magnitude
      ? ((input.moveX * tx + input.moveZ * tz) / Math.max(32767, magnitude)) * 1.4
      : 0;
    const climbIntent: MotorIntent3D = {
      kind: "velocity",
      x: -curNx * CLIMB_WALL_HUG + tx * strafe,
      y: climbVy,
      z: -curNz * CLIMB_WALL_HUG + tz * strafe,
      halfHeight: profile.standingHalfHeight,
    };
    return finishVelocityStep(
      operator,
      frame,
      motor,
      state,
      profile,
      climbIntent,
      levels,
      pressed,
      (next) => {
        if (next.normals.some((n) => n.y < -0.5)) {
          clearClimbState(motion);
          return "falling";
        }
        return next.grounded && climbVy <= 0 ? "walking" : "climbing";
      },
    );
  };

  if (previous === "climbing") {
    return stepClimbing(false);
  }

  // Climb Entry: active jump / slide-jump or true airborne fall pressing toward a climbable wall.
  if (
    alive &&
    canRun &&
    !low &&
    !state.grounded &&
    motion.climbStamina > 0 &&
    (previous === "jumping" ||
      previous === "slide_jump" ||
      (previous === "falling" && (state.velocity.y < -0.15 || step - motion.since >= 3))) &&
    state.velocity.y > -12 &&
    magnitude > 0
  ) {
    const probe = probeClimbWall(
      physics,
      state,
      profile,
      input.moveX / magnitude,
      input.moveZ / magnitude,
    );
    if (
      probe &&
      x * probe.normalX + z * probe.normalZ <= 1.5 &&
      (!probe.hasTop || probe.topY - foot >= CLIMB_MIN_WALL_HEIGHT)
    ) {
      motion.vault = NULL_ENTITY;
      motion.climbNormalX = Math.fround(probe.normalX);
      motion.climbNormalZ = Math.fround(probe.normalZ);
      motion.climbHasTop = probe.hasTop;
      motion.climbTopY = Math.fround(probe.topY);
      motion.climbTicks = 0;
      motion.climbMantle = false;
      return stepClimbing(true);
    }
  }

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
  const adsHeld = !!(levels & buttons.ads);
  if (
    !canRun ||
    !gun ||
    sliding ||
    (sprintRequest && pressed & buttons.sprint && state.grounded && !adsHeld && !aim.ads)
  )
    aim.ads = false;
  else if (!frame.sightResolved) aim.ads = adsHeld && (aim.ads || !!(pressed & buttons.ads));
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
    const inLurchWindow =
      alive &&
      ((jumping && speed > 0) ||
        (!state.grounded &&
          (previous === "jumping" || previous === "slide_jump") &&
          step - motion.since <= LURCH_WINDOW_STEPS));
    const prevMag = detHypot(prevMoveX, prevMoveZ);
    const scrollLurch = input.lurch ?? 0;
    let tapLurch = 0;
    if (inLurchWindow && !state.grounded && scrollLurch === 0 && magnitude >= LURCH_MIN_INPUT) {
      if (prevMag < LURCH_MIN_INPUT) {
        tapLurch = 1;
      } else {
        const dot = (prevMoveX * input.moveX + prevMoveZ * input.moveZ) / (prevMag * magnitude);
        if (dot < 0.25) tapLurch = 1;
      }
    }
    const lurchImpulses =
      inLurchWindow && magnitude > 0 && speed > 0
        ? scrollLurch > 0
          ? Math.min(4, scrollLurch)
          : tapLurch
        : 0;

    let heading = detAtan2(z, x);
    if (lurchImpulses > 0) {
      const maxTurn = LURCH_TURN_RAD * lurchImpulses;
      heading += v2.clamp(
        angleDelta(heading, detAtan2(input.moveZ, input.moveX)),
        -maxTurn,
        maxTurn,
      );
      const retained = Math.min(profile.cap, speed * (1 - 0.006 * Math.min(3, lurchImpulses)));
      planar = { x: detCos(heading) * retained, z: detSin(heading) * retained };
    } else {
      const turn = ((profile.turn * Math.PI) / 180) * dt;
      if (magnitude)
        heading += v2.clamp(angleDelta(heading, detAtan2(input.moveZ, input.moveX)), -turn, turn);
      const retained = Math.min(profile.cap, speed);
      planar = { x: detCos(heading) * retained, z: detSin(heading) * retained };
    }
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
