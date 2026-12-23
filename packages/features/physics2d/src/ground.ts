import { type ComponentSnapshot, type EntityId, type World } from "@takten/ecs";
import { Time, type App } from "@takten/core";
import { detCos, detSin, type Vec2 } from "@takten/math";

import {
  BodyType,
  Physics2DSettings,
  RigidBody2D,
  SurfaceVelocity2D,
  Velocity2D,
  type CharacterController2D,
} from "./components";
import type { CastHit2D } from "./contract";
import { KinematicDrive2D } from "./drive";
import { bodyOf, frame, type Frame2D, type Frames } from "./hierarchy";

type Controller = ComponentSnapshot<(typeof CharacterController2D)["schema"]>;

/** Rounding of two ways that should be the same. */
const SAME_WAY = 1e-6;

/** The way from `p` to where it is when it moves along with something that goes from one frame to the other. */
function shift(from: Readonly<Frame2D>, to: Readonly<Frame2D>, p: Readonly<Vec2>): Vec2 {
  const turn = to.rotation - from.rotation;
  const c = turn === 0 ? 1 : detCos(turn);
  const s = turn === 0 ? 0 : detSin(turn);
  const x = p.x - from.x;
  const y = p.y - from.y;
  return { x: to.x - from.x + (c - 1) * x - s * y, y: to.y - from.y + s * x + (c - 1) * y };
}

/**
 * Moves a character along with what it stands on. Physics moves bodies after the character, so each step it goes ahead
 * to where the ground will be, and makes up for the difference in the next step. This also covers ground that is moved
 * by its transform.
 */
export class Ground {
  private readonly world: World;
  private readonly drivesEnabled: boolean;
  private readonly frames: Frames;
  private readonly now = frame();
  private readonly next = frame();

  constructor(app: App, frames: Frames) {
    this.world = app.world;
    this.drivesEnabled = app.components.has(KinematicDrive2D.name);
    this.frames = frames;
  }

  /** How far the ground of the previous call is from where it was expected, at `p`. */
  correction(c: Readonly<Controller>, p: Readonly<Vec2>): Vec2 | null {
    const { next, now, world } = this;
    if (!c.grounded || !world.isAlive(c.ground)) return null;
    next.x = c.groundX;
    next.y = c.groundY;
    next.rotation = c.groundRotation;
    this.frames.of(bodyOf(world, c.ground), now);
    const way = shift(next, now, { x: c.expectedX, y: c.expectedY });
    // Already moved the same way, for example by a common parent.
    const dx = p.x - c.expectedX - way.x;
    const dy = p.y - c.expectedY - way.y;
    return dx * dx + dy * dy < SAME_WAY * SAME_WAY ? { x: 0, y: 0 } : shift(next, now, p);
  }

  /** Velocity of the body of `collider` at `p`. */
  velocityAt(collider: EntityId, p: Readonly<Vec2>): Vec2 {
    const { frames, now, world } = this;
    if (!world.isAlive(collider)) return { x: 0, y: 0 };
    const body = bodyOf(world, collider);
    if (!this.isMoving(body)) return { x: 0, y: 0 };
    const { vx, vy, angular } = world.get(body, Velocity2D);
    frames.of(body, now);
    return { x: vx - angular * (p.y - now.y), y: vy + angular * (p.x - now.x) };
  }

  /** The way that the ground will carry `p` during the coming physics step. Also remembers where the ground will be. */
  advance(c: Controller, p: Readonly<Vec2>, dt: number): Vec2 {
    const { next, now, world } = this;
    const body = bodyOf(world, c.ground);
    this.frames.of(body, now);
    Object.assign(next, now);
    if (this.isMoving(body)) {
      const { vx, vy, angular } = world.get(body, Velocity2D);
      next.x += vx * dt;
      next.y += vy * dt;
      next.rotation += angular * dt;
    }
    c.groundX = next.x;
    c.groundY = next.y;
    c.groundRotation = next.rotation;
    return shift(now, next, p);
  }

  /** How fast the surface that was hit drags along what is at `p`, beside the motion of its body. */
  beltAt({ entity, part }: CastHit2D, p: Readonly<Vec2>): Vec2 {
    const { frames, world } = this;
    const at = frame();
    const belt = { vx: 0, vy: 0, angular: 0 };
    if (part) {
      belt.vx = part.shape.velocityX ?? 0;
      belt.vy = part.shape.velocityY ?? 0;
    } else if (world.has(entity, SurfaceVelocity2D)) {
      Object.assign(belt, world.get(entity, SurfaceVelocity2D));
    }
    const { vx, vy, angular } = belt;
    if (vx === 0 && vy === 0 && angular === 0) return { x: 0, y: 0 };
    frames.of(entity, at);
    const c = detCos(at.rotation);
    const s = detSin(at.rotation);
    return {
      x: c * vx - s * vy - angular * (p.y - at.y),
      y: s * vx + c * vy + angular * (p.x - at.x),
    };
  }

  private isMoving(body: EntityId): boolean {
    const { world } = this;
    if (this.drivesEnabled && world.has(body, KinematicDrive2D)) {
      if (world.resource(Physics2DSettings).paused) return false;
      const drive = world.get(body, KinematicDrive2D);
      const { step } = world.resource(Time);
      if (drive.sampleStep !== step || drive.solvedStep === step) {
        throw new Error(
          `[physics2d] moveAndSlide on platform ${body} must run in characterMotion after kinematicDrive and before physics`,
        );
      }
    }
    return (
      world.has(body, RigidBody2D) && world.getField(body, RigidBody2D, "type") !== BodyType.Static
    );
  }
}
