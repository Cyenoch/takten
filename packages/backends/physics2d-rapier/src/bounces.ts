import { Collider2D, Physics2DSettings } from "@takten/physics2d";
import type { World } from "@takten/ecs";

import type { Simulated } from "./simulated";
import { POSE } from "./slots";

/** Metres per second below which nothing bounces. */
const THRESHOLD = 1;
/** With fewer, a box that lands flat bounces off with a spin. */
const ITERATIONS = 8;

interface Mover {
  readonly body: number;
  /** Centre of mass. */
  readonly x: number;
  readonly y: number;
  readonly invMassX: number;
  readonly invMassY: number;
  readonly invInertia: number;
  vx: number;
  vy: number;
  angular: number;
}

interface Bounce {
  readonly a: Mover;
  readonly b: Mover;
  readonly nx: number;
  readonly ny: number;
  /** From the centres of mass to the point. */
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
  /** Speed with which they have to part. */
  readonly speed: number;
  readonly mass: number;
  impulse: number;
}

/** Restitution. Rapier's own gives one corner of a box that lands flat more than the other. */
export class Bounces {
  private readonly settings;
  private readonly c;
  private readonly scratch = new Float32Array(2);

  constructor(
    world: World,
    private readonly simulated: Simulated,
  ) {
    this.settings = world.resource(Physics2DSettings);
    this.c = world.readColumns(Collider2D);
  }

  /** After a step in which nothing bounced. The slots still have the velocities from before it. */
  apply(dt: number): void {
    const { simulated } = this;
    const movers = new Map<number, Mover>();
    const bounces = this.find(dt, movers);
    if (bounces.length === 0) return;
    for (let i = 0; i < ITERATIONS; i++) for (const bounce of bounces) solve(bounce);
    for (const { angular, body, vx, vy } of movers.values()) {
      if (simulated.isDynamic(body))
        simulated.setVelocity(simulated.slots.body[body]!, vx, vy, angular);
    }
  }

  private find(dt: number, movers: Map<number, Mover>): Bounce[] {
    const { c, simulated } = this;
    const { slots } = simulated;
    const bounces: Bounce[] = [];
    const threshold = THRESHOLD * this.settings.unitsPerMeter;
    // One of two that meet with this speed has at least half of it.
    const fast = new Set<number>();
    for (let body = 1; body < slots.count; body++) {
      if (
        (simulated.isDynamic(body) || simulated.isKinematic(body)) &&
        this.speed(body) >= threshold / 2
      )
        fast.add(body);
    }
    for (const body of fast)
      simulated.eachPart(body, (slot) => {
        if (c.isSensor[slot] === 1) return;
        simulated.eachContactPoint(slots.collider[slot]!, (handle, { distance, nx, ny, x, y }) => {
          const other = simulated.slotOfCollider(handle);
          const otherBody = other < 0 ? 0 : simulated.ownerSlot(other);
          const restitution = Math.max(
            c.restitution[slot]!,
            other < 0
              ? simulated.groundAt(handle)!.part!.surface.restitution
              : c.restitution[other]!,
          );
          // Each pair once.
          if (restitution <= 0 || (fast.has(otherBody) && otherBody < body)) return;
          if (!simulated.isDynamic(body) && !simulated.isDynamic(otherBody)) return;
          const a = this.mover(body, movers);
          const b = this.mover(otherBody, movers);
          const [ax, ay, bx, by] = [x - a.x, y - a.y, x - b.x, y - b.y];
          const before = (mover: Mover, axis: number) => slots.pose[POSE * mover.body + 3 + axis]!;
          const approach =
            (before(b, 0) - before(b, 2) * by - before(a, 0) + before(a, 2) * ay) * nx +
            (before(b, 1) + before(b, 2) * bx - before(a, 1) - before(a, 2) * ax) * ny;
          // One that is only near was not hit in this step.
          if (approach > -threshold || distance + approach * dt > 0) return;
          const [crossA, crossB] = [ax * ny - ay * nx, bx * ny - by * nx];
          const inverse =
            (a.invMassX + b.invMassX) * nx * nx +
            (a.invMassY + b.invMassY) * ny * ny +
            a.invInertia * crossA * crossA +
            b.invInertia * crossB * crossB;
          if (inverse === 0) return;
          const speed = -restitution * approach;
          bounces.push({ a, b, nx, ny, ax, ay, bx, by, speed, mass: 1 / inverse, impulse: 0 });
        });
      });
    return bounces;
  }

  /** Of the fastest point of a body, before the step. */
  private speed(body: number): number {
    const { pose, radius } = this.simulated.slots;
    const at = POSE * body;
    const [vx, vy, angular] = [pose[at + 3]!, pose[at + 4]!, pose[at + 5]!];
    return Math.sqrt(vx * vx + vy * vy) + Math.abs(angular) * radius[body]!;
  }

  private mover(body: number, movers: Map<number, Mover>): Mover {
    const known = movers.get(body);
    if (known) return known;
    const { scratch, simulated } = this;
    const { engine, slots } = simulated;
    const at = POSE * body;
    let mover: Mover;
    if (simulated.isDynamic(body)) {
      const { bodies } = engine;
      const handle = slots.body[body]!;
      bodies.rbWorldCom(handle, scratch);
      const [x, y] = [scratch[0]!, scratch[1]!];
      bodies.rbEffectiveInvMass(handle, scratch);
      const [invMassX, invMassY] = [scratch[0]!, scratch[1]!];
      bodies.rbLinvel(handle, scratch);
      const [vx, vy] = [scratch[0]!, scratch[1]!];
      const invInertia = bodies.rbEffectiveWorldInvInertia(handle);
      mover = {
        body,
        x,
        y,
        invMassX,
        invMassY,
        invInertia,
        vx,
        vy,
        angular: bodies.rbAngvel(handle),
      };
    } else {
      const [x, y, , vx, vy, angular] = slots.pose.subarray(at, at + POSE) as unknown as number[];
      mover = {
        body,
        x: x!,
        y: y!,
        invMassX: 0,
        invMassY: 0,
        invInertia: 0,
        vx: vx!,
        vy: vy!,
        angular: angular!,
      };
    }
    movers.set(body, mover);
    return mover;
  }
}

function solve(bounce: Bounce): void {
  const { a, ax, ay, b, bx, by, mass, nx, ny, speed } = bounce;
  const parting =
    (b.vx - b.angular * by - a.vx + a.angular * ay) * nx +
    (b.vy + b.angular * bx - a.vy - a.angular * ax) * ny;
  const impulse = Math.max(0, bounce.impulse + mass * (speed - parting));
  const change = impulse - bounce.impulse;
  bounce.impulse = impulse;
  a.vx -= a.invMassX * change * nx;
  a.vy -= a.invMassY * change * ny;
  a.angular -= a.invInertia * change * (ax * ny - ay * nx);
  b.vx += b.invMassX * change * nx;
  b.vy += b.invMassY * change * ny;
  b.angular += b.invInertia * change * (bx * ny - by * nx);
}
