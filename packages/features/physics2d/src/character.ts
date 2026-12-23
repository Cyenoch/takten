import {
  NULL_ENTITY,
  defineComponent,
  enumField,
  u32,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App } from "@takten/core";
import { detCos, v2, type Vec2 } from "@takten/math";

import {
  BodyType,
  CharacterController2D,
  Collider2D,
  Physics2DSettings,
  PlatformLeave,
  RigidBody2D,
} from "./components";
import { Physics2D, type CastFilter2D, type CastHit2D, type Penetration2D } from "./contract";
import { Ground } from "./ground";
import { Frames, bodyOf, frame } from "./hierarchy";
import { CharacterMotor2D, prepareMotor, validateMotorBody, type PlanarMotor } from "./motor";
import { pushBody } from "./push";
import { SWEEP_TOLERANCE } from "./queries/separation";

const MAX_SLIDES = 5;
const MAX_PUSH_OUTS = 4;

// A completed slide belongs to the entity even if its controller is replaced before integration.
export const CharacterSlide2D = defineComponent("CharacterSlide2D", {
  step: u32(0),
  source: enumField(["moveAndSlide", "CharacterMotor2D"], "moveAndSlide"),
});

interface CharacterHelpers {
  readonly frames: Frames;
  readonly ground: Ground;
}
const helpersCache = new WeakMap<World, CharacterHelpers>();

function helpersOf(app: App): CharacterHelpers {
  const { world } = app;
  let cached = helpersCache.get(world);
  if (!cached) {
    const frames = new Frames(world);
    cached = {
      frames,
      ground: new Ground(app, frames),
    };
    helpersCache.set(world, cached);
  }
  return cached;
}

export interface MoveAndSlideOptions {
  /**
   * 2.5D top-down vertical squash factor (> 0, default 1) for a character with a circle `Collider2D`. Sweeps a
   * world-aligned foot ellipse `(radius, radius * yRatio)` at the rotated collider offset, keeping the circle's
   * bottom edge in place. Solid child colliders keep their shapes and filters.
   */
  readonly yRatio?: number;
}

/** Removes the part of `v` that goes into the surface. */
function slide(v: Readonly<Vec2>, n: Readonly<Vec2>): Vec2 {
  const into = v2.dot(v, n);
  return into < 0 ? { x: v.x - n.x * into, y: v.y - n.y * into } : { x: v.x, y: v.y };
}

/** Turns `horizontal` along a surface, keeping its length. */
function alongSurface(horizontal: Readonly<Vec2>, n: Readonly<Vec2>): Vec2 {
  const length = v2.length(horizontal);
  const side = horizontal.y * n.x - horizontal.x * n.y > 0 ? 1 : -1;
  return { x: -n.y * length * side, y: n.x * length * side };
}

/**
 * Moves a character by its controller velocity for one step, sliding along what it hits, and updates the controller's
 * velocity and contact state. Call it once per step and character, before the `physics` phase. It applies no gravity:
 * add that to the velocity first.
 *
 * With `up` set, floors no steeper than `maxSlope` are walked without sliding down, steeper ones act as walls, ledges up
 * to `stepHeight` are climbed, and one-way platforms carry the character from above. With `up` = (0, 0) every surface
 * is just slid along.
 *
 * A character moves along with the ground it stands on, however that is moved, and its velocity is relative to the
 * ground. Dynamic bodies in its way are pushed if `pushForce` is set.
 */
export function moveAndSlide(app: App, entity: EntityId, options?: MoveAndSlideOptions): void {
  if (app.components.has(CharacterMotor2D.name) && app.world.has(entity, CharacterMotor2D))
    throw new Error(
      `[physics2d] ${entity} moveAndSlide conflicts with CharacterMotor2D owner ${app.world.getField(entity, CharacterMotor2D, "owner")}`,
    );
  solveCharacter(app, entity, options?.yRatio ?? 1);
}

export function planarMotors(app: App) {
  const { world } = app;
  const query = world.query(CharacterMotor2D);
  const settings = world.resource(Physics2DSettings);
  return () => {
    if (settings.paused) return;
    query.each((entity, motor) => {
      if (motor.frozen) return;
      validateMotorBody(world, entity, motor.owner);
      solveCharacter(app, entity, motor.yRatio, motor);
    });
  };
}

function solveCharacter(app: App, entity: EntityId, yRatio: number, motor?: PlanarMotor): void {
  const world = app.world;
  const physics = app.get(Physics2D);
  const c = world.get(entity, CharacterController2D);
  const step = world.tick + 1;
  const source = motor ? "CharacterMotor2D" : "moveAndSlide";
  const lastStep = world.has(entity, CharacterSlide2D)
    ? world.getField(entity, CharacterSlide2D, "step")
    : undefined;
  if (lastStep === step) {
    const previous = world.getField(entity, CharacterSlide2D, "source");
    const writer = motor ? `CharacterMotor2D owner ${motor.owner}` : source;
    throw new Error(
      `[physics2d] ${entity} already solved by ${previous} on step ${step}, conflicting ${writer}`,
    );
  }
  const dt = app.stepDt;
  const { frames, ground } = helpersOf(app);
  const start = frame();
  frames.of(entity, start);
  const pos: Vec2 = { x: start.x, y: start.y };

  if (!Number.isFinite(yRatio) || !(yRatio > 0)) {
    throw new Error(`[physics2d] moveAndSlide: yRatio must be finite and > 0, got ${yRatio}`);
  }
  const queryShape = yRatio === 1 ? entity : { entity, yRatio };

  const up: Vec2 = { x: c.upX, y: c.upY };
  const platformer = up.x !== 0 || up.y !== 0;
  const minFloor = detCos(c.maxSlope) - 1e-6;
  const isFloor = (n: Readonly<Vec2>) => platformer && v2.dot(n, up) >= minFloor;
  const flatten = (v: Readonly<Vec2>): Vec2 => {
    const rise = v2.dot(v, up);
    return { x: v.x - up.x * rise, y: v.y - up.y * rise };
  };
  const filter: CastFilter2D = {
    margin: c.skin,
    oneWay: !c.dropThrough,
  };
  const cast = (dx: number, dy: number, from: Readonly<Vec2> = pos) =>
    physics.castShape(queryShape, from.x, from.y, start.rotation, dx, dy, filter);
  /** Moves as far as nothing is in the way, except for the body of `on`. Returns the way left along what is. */
  const carry = (way: Readonly<Vec2>, on: EntityId | null): Vec2 => {
    if (way.x === 0 && way.y === 0) return { x: 0, y: 0 };
    const hit = physics.castShape(
      queryShape,
      pos.x,
      pos.y,
      start.rotation,
      way.x,
      way.y,
      on === null ? filter : { ...filter, exclude: bodyOf(world, on) },
    );
    const travelled = hit?.fraction ?? 1;
    pos.x += way.x * travelled;
    pos.y += way.y * travelled;
    if (!hit) return { x: 0, y: 0 };
    const left = { x: way.x * (1 - travelled), y: way.y * (1 - travelled) };
    return slide(left, { x: hit.nx, y: hit.ny });
  };

  let velocity: Vec2 = { x: c.vx, y: c.vy };
  const before = c.ground;
  let transformVelocity: Vec2 = { x: 0, y: 0 };
  c.onWall = false;
  c.onCeiling = false;

  let floor: CastHit2D | undefined;
  const land = (hit: CastHit2D) => {
    floor = hit;
    c.grounded = true;
    c.ground = hit.entity;
    c.groundTag = hit.part?.tag ?? 0;
    c.groundNormalX = hit.nx;
    c.groundNormalY = hit.ny;
    velocity = flatten(velocity);
  };

  /** Takes the velocity of the ground along into the air. */
  const leave = (support: CastHit2D, point: Vec2, rising: boolean) => {
    const driven = ground.velocityAt(support.entity, point);
    const belt = ground.beltAt(support, point);
    if (!rising) {
      ride({ x: belt.x * dt, y: belt.y * dt }, null);
      ride({ x: driven.x * dt, y: driven.y * dt }, support.entity);
    }
    if (c.platformLeave === PlatformLeave.Nothing) return;
    const platform = {
      x: driven.x + belt.x + transformVelocity.x,
      y: driven.y + belt.y + transformVelocity.y,
    };
    const sinking = v2.dot(platform, up) < 0;
    const add =
      sinking && c.platformLeave === PlatformLeave.AddUpward ? flatten(platform) : platform;
    if (motor) {
      motor.externalX = add.x;
      motor.externalY = add.y;
      if (rising) {
        motor.requestedX += add.x * dt;
        motor.requestedY += add.y * dt;
      }
    }
    velocity = { x: velocity.x + add.x, y: velocity.y + add.y };
  };

  let pushLeft = c.pushForce * dt;
  /** Pushes a dynamic body along; returns the speed against the surface that the character can keep. */
  const push = (hit: CastHit2D): number => {
    const { impulse, speed } = pushBody(world, physics, hit, velocity, pushLeft);
    pushLeft -= impulse;
    return speed;
  };

  const isStatic = (body: EntityId) =>
    !world.has(body, RigidBody2D) || world.getField(body, RigidBody2D, "type") === BodyType.Static;

  /** Out of static colliders first; then out of bodies, but never into something else. */
  const pushOut = () => {
    const stuckIn: EntityId[] = [];
    for (let i = 0; i < MAX_PUSH_OUTS; i++) {
      let deepest: Penetration2D | undefined;
      let ofBody = true;
      for (const p of physics.penetrations(queryShape, pos.x, pos.y, start.rotation, {
        ...filter,
        oneWay: false,
      })) {
        const isBody = !isStatic(p.body);
        if (deepest && (isBody === ofBody ? p.depth <= deepest.depth : isBody)) continue;
        if (stuckIn.includes(p.body)) continue;
        deepest = p;
        ofBody = isBody;
      }
      if (!deepest || deepest.depth === 0) return;
      const distance = deepest.depth + c.skin;
      const way = { x: deepest.nx * distance, y: deepest.ny * distance };
      if (!ofBody) {
        pos.x += way.x;
        pos.y += way.y;
        continue;
      }
      const from = { x: pos.x, y: pos.y };
      carry(carry(way, deepest.body), deepest.body);
      const got = v2.length({ x: pos.x - from.x, y: pos.y - from.y });
      if (got < 1e-3 * distance) stuckIn.push(deepest.body);
    }
  };

  /** Out of a one-way platform that caught the character below its surface. */
  const liftOnto = ({ entity: ground, part }: CastHit2D) => {
    const { oneWay, oneWayMargin } = part?.shape ?? world.get(ground, Collider2D);
    if (!oneWay || !oneWayMargin) return;
    for (const p of physics.penetrations(queryShape, pos.x, pos.y, start.rotation, filter)) {
      if (p.entity !== ground || p.part?.shape !== part?.shape) continue;
      if (!isFloor({ x: p.nx, y: p.ny })) continue;
      pos.x += p.nx * (p.depth + c.skin);
      pos.y += p.ny * (p.depth + c.skin);
      return;
    }
  };

  /** Up, over and down onto the ledge that blocks `motion`; false (nothing moved) if there is no floor there. */
  const climb = (motion: Readonly<Vec2>): boolean => {
    const forward = flatten(motion);
    const length = v2.length(forward);
    if (length < 1e-9) return false;
    // Far enough for the shape to be above the ledge, not only beside it.
    const stretch = Math.max(1, (2 * c.skin) / length);
    const p: Vec2 = { x: pos.x, y: pos.y };
    const rise = c.stepHeight * (cast(up.x * c.stepHeight, up.y * c.stepHeight)?.fraction ?? 1);
    p.x += up.x * rise;
    p.y += up.y * rise;
    const ahead = cast(forward.x * stretch, forward.y * stretch, p)?.fraction ?? 1;
    if (ahead * stretch * length <= c.skin) return false;
    p.x += forward.x * stretch * ahead;
    p.y += forward.y * stretch * ahead;
    const top = cast(-up.x * rise, -up.y * rise, p);
    if (!top || !isFloor({ x: top.nx, y: top.ny })) return false;
    pos.x = p.x - up.x * rise * top.fraction;
    pos.y = p.y - up.y * rise * top.fraction;
    land(top);
    return true;
  };

  /** Slides a falling or jumping character along a wall; pushing against a steep slope must not lift it. */
  const slideWall = (v: Readonly<Vec2>, n: Readonly<Vec2>): Vec2 => {
    const along = slide(v, n);
    if (!platformer) return along;
    const rise = v2.dot(v, up);
    if (v2.dot(along, up) <= Math.max(rise, 0) + 1e-9) return along;
    return slide({ x: up.x * rise, y: up.y * rise }, n);
  };

  const ride = (way: Vec2, on: EntityId | null) => {
    const { x, y } = pos;
    const remaining = carry(way, on);
    if (on === null && floor) carry(remaining, null);
    if (!motor) return;
    motor.requestedCarryX += way.x;
    motor.requestedCarryY += way.y;
    motor.carryX += pos.x - x;
    motor.carryY += pos.y - y;
    if (on === null) {
      motor.beltX += pos.x - x;
      motor.beltY += pos.y - y;
    }
  };

  // Sweep both legs with the same compound footprint and filter as normal travel.
  const correctCorner = (left: Vec2) => {
    if (!motor || motor.cornerLimit === 0 || v2.dot(left, up) <= 0) return false;
    const sideX = -up.y,
      sideY = up.x;
    const preferred = motor.requestedX * sideX + motor.requestedY * sideY < 0 ? -1 : 1;
    for (let i = 1; i <= motor.cornerAttempts; i++) {
      const distance = Math.min(i * motor.cornerIncrement, motor.cornerLimit);
      for (const sign of [preferred, -preferred]) {
        const dx = sideX * sign * distance,
          dy = sideY * sign * distance;
        const shifted = { x: pos.x + dx, y: pos.y + dy };
        if (cast(dx, dy) || cast(left.x, left.y, shifted)) continue;
        pos.x = shifted.x + left.x;
        pos.y = shifted.y + left.y;
        motor.correctionX += dx;
        motor.correctionY += dy;
        return true;
      }
      if (distance === motor.cornerLimit) break;
    }
    return false;
  };

  physics.batch(() => {
    // Probe where the previous support would put the rider, before committing any carry.
    const way = platformer ? ground.correction(c, pos) : null;
    const probe = way ? { x: pos.x + way.x, y: pos.y + way.y } : pos;
    // Cross the sweep tolerance even when both skin and ground snapping are disabled.
    const snap = Math.max(
      c.snapDistance,
      c.stepHeight,
      2 * SWEEP_TOLERANCE * world.resource(Physics2DSettings).unitsPerMeter,
    );
    const support = way && cast(-up.x * snap, -up.y * snap, probe);
    const stood =
      support !== null &&
      support.entity === before &&
      (support.part?.tag ?? 0) === c.groundTag &&
      isFloor({ x: support.nx, y: support.ny });
    let deltaX = 0;
    let deltaY = 0;
    if (motor) {
      velocity = prepareMotor(app, entity, motor, c, stood);
      deltaX = motor.pendingX + motor.rootX;
      deltaY = motor.pendingY + motor.rootY;
      motor.requestedX = velocity.x * dt + deltaX;
      motor.requestedY = velocity.y * dt + deltaY;
      motor.pendingX = motor.pendingY = 0;
      motor.requestedCarryX = motor.requestedCarryY = 0;
      motor.carryX = motor.carryY = motor.beltX = motor.beltY = 0;
      motor.correctionX = motor.correctionY = motor.normalX = motor.normalY = 0;
    }
    const rising =
      (velocity.x * dt + deltaX) * up.x + (velocity.y * dt + deltaY) * up.y > 1e-9 * dt;
    const wasGrounded = stood && !rising;
    c.grounded = false;
    if (stood && way) {
      // Only consecutive solves measure one step of transform-driven velocity.
      if (lastStep === world.tick) transformVelocity = { x: way.x / dt, y: way.y / dt };
      ride(way, before);
    }
    const beforeRecovery = { ...pos };
    pushOut();
    if (motor) {
      motor.correctionX = pos.x - beforeRecovery.x;
      motor.correctionY = pos.y - beforeRecovery.y;
    }
    if (stood && rising) leave(support, probe, true);

    let motion: Vec2 = { x: velocity.x * dt + deltaX, y: velocity.y * dt + deltaY };
    if (wasGrounded) {
      velocity = flatten(velocity);
      motion = alongSurface(flatten(motion), { x: support.nx, y: support.ny });
    }

    for (let i = 0; i < MAX_SLIDES && v2.lengthSq(motion) > 1e-18; i++) {
      const hit = cast(motion.x, motion.y);
      const travelled = hit?.fraction ?? 1;
      pos.x += motion.x * travelled;
      pos.y += motion.y * travelled;
      if (!hit) break;

      const n: Vec2 = { x: hit.nx, y: hit.ny };
      if (motor) {
        motor.normalX = hit.nx;
        motor.normalY = hit.ny;
      }
      const left: Vec2 = { x: motion.x * (1 - travelled), y: motion.y * (1 - travelled) };
      if (isFloor(n) && !rising) {
        land(hit);
        motion = alongSurface(flatten(left), n);
      } else if (platformer && v2.dot(n, up) <= -minFloor) {
        if (correctCorner(left)) break;
        c.onCeiling = true;
        if (v2.dot(velocity, up) > 0) velocity = flatten(velocity);
        motion = slide(left, n);
      } else if (wasGrounded || c.grounded) {
        if (c.stepHeight > 0 && climb(left)) break;
        c.onWall = true;
        const wall = v2.normalize({ x: 0, y: 0 }, flatten(n));
        const kept = push(hit);
        velocity = slide(velocity, wall);
        velocity = { x: velocity.x - wall.x * kept, y: velocity.y - wall.y * kept };
        break;
      } else {
        c.onWall = !isFloor(n);
        if (motor && c.onWall) {
          motor.externalX = motor.externalY = 0;
        }
        const kept = push(hit);
        velocity = slideWall(velocity, n);
        velocity = { x: velocity.x - n.x * kept, y: velocity.y - n.y * kept };
        motion = slideWall(left, n);
      }
    }

    if (platformer && !c.grounded && !rising) {
      const reach = wasGrounded ? snap : c.skin * 0.1;
      const below =
        wasGrounded && probe.x === pos.x && probe.y === pos.y
          ? support
          : cast(-up.x * reach, -up.y * reach);
      if (below && isFloor({ x: below.nx, y: below.ny })) {
        pos.x -= up.x * reach * below.fraction;
        pos.y -= up.y * reach * below.fraction;
        land(below);
      }
    }

    if (floor) {
      const beforeLift = { ...pos };
      liftOnto(floor);
      if (motor) {
        motor.correctionX += pos.x - beforeLift.x;
        motor.correctionY += pos.y - beforeLift.y;
        motor.externalX = motor.externalY = 0;
        if (!c.dropThrough) motor.grace = motor.graceSteps;
      }
      const belt = ground.beltAt(floor, pos);
      const under = ground.velocityAt(c.ground, pos);
      const same = c.ground === before;
      c.beltVx = belt.x;
      c.beltVy = belt.y;
      c.platformVx = under.x + belt.x + (same ? transformVelocity.x : 0);
      c.platformVy = under.y + belt.y + (same ? transformVelocity.y : 0);
      // A belt can end at a wall of the same body.
      ride({ x: belt.x * dt, y: belt.y * dt }, null);
      ride(ground.advance(c, pos, dt), c.ground);
      return;
    }
    if (wasGrounded) leave(support, probe, false);
    c.ground = NULL_ENTITY;
    c.groundTag = 0;
    c.platformVx = 0;
    c.platformVy = 0;
    c.beltVx = 0;
    c.beltVy = 0;
  });

  if (motor) {
    motor.achievedX = pos.x - start.x;
    motor.achievedY = pos.y - start.y;
    motor.relativeVx = (motor.achievedX - motor.carryX - motor.correctionX) / dt;
    motor.relativeVy = (motor.achievedY - motor.carryY - motor.correctionY) / dt;
    motor.gait = v2.length(flatten({ x: motor.relativeVx, y: motor.relativeVy }));
    motor.landed = c.grounded && (motor.phase === "falling" || motor.phase === "rising");
    motor.phase = !platformer
      ? "planar"
      : c.grounded
        ? "supported"
        : v2.dot(velocity, up) > 0
          ? "rising"
          : "falling";
    motor.step = step;
  }
  c.expectedX = pos.x;
  c.expectedY = pos.y;
  c.vx = velocity.x;
  c.vy = velocity.y;
  world.set(entity, CharacterController2D, c);
  frames.moveTo(entity, pos.x, pos.y, start.rotation);
  world.add(entity, CharacterSlide2D, { step, source });
}
