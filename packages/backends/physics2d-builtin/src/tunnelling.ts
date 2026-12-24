import type { World } from "@takten/ecs";
import { BodyType, Collider2D } from "@takten/physics2d";
import {
  type Colliders,
  STRIDE,
  landsOnPlatform,
  sep,
  separateSurfaces,
  sweepSurface,
  swept,
} from "@takten/physics2d/queries";

import type { Activity } from "./activity";
import type { Bodies } from "./bodies";
import type { GroundPlanes } from "./groundPlanes";

/** How near the centre of a shape may come to a static surface, as a fraction of `Bodies.inner`. */
const CORE = 0.25;

/** Moves bodies that jumped through something back to where they touched it; the next step resolves the hit. */
export class Tunnelling {
  private readonly colliders: Colliders;
  private readonly bodies: Bodies;
  private readonly activity: Activity;
  private readonly planes: GroundPlanes;
  private readonly c;
  private reach = 0;
  private tolerance = 0;
  private readonly centre = { dx: 0, dy: 0 };

  constructor(
    world: World,
    colliders: Colliders,
    bodies: Bodies,
    activity: Activity,
    planes: GroundPlanes,
  ) {
    this.colliders = colliders;
    this.bodies = bodies;
    this.activity = activity;
    this.planes = planes;
    this.c = world.readColumns(Collider2D);
  }

  run(reach: number, unitsPerMeter: number): void {
    const { bodies } = this;
    this.reach = reach;
    this.tolerance = 1e-5 * unitsPerMeter;
    const furthest = bodies.furthestMove();
    this.eachSolid((i, body) => {
      if (bodies.bullet[body] === 1) this.stopAtFirst(i, body, true, reach + furthest);
    });
    // Static colliders last: staying ahead of a moving body must not push a bullet through a wall.
    this.eachSolid((i, body) => {
      this.placeCentre(i, body);
      const { dx, dy } = this.centre;
      const safe = 0.5 * bodies.inner[body]!;
      if (dx * dx + dy * dy > safe * safe) this.stopAtFirst(i, body, false, reach);
    });
  }

  /** Every hull of a dynamic body that is not a sensor. */
  private eachSolid(visit: (i: number, body: number) => void): void {
    const { activity, bodies, c, colliders } = this;
    for (let i = 0; i < colliders.count; i++) {
      const body = bodies.ofSlot[activity.ownerSlot[i]!]!;
      if (bodies.dynamic[body] === 1 && c.isSensor[colliders.slots[i]!] === 0) visit(i, body);
    }
  }

  /** Stops hull `i` at the first moving (or static) collider it met this step but was not in contact with before. */
  private stopAtFirst(i: number, body: number, moving: boolean, spread: number): void {
    const { activity, bodies, c, colliders } = this;
    const { grid, hulls, slots } = colliders;
    const dx = bodies.dx[body]!;
    const dy = bodies.dy[body]!;
    grid.collect(
      hulls.minX[i]! - spread,
      hulls.minY[i]! - spread,
      hulls.maxX[i]! + spread,
      hulls.maxY[i]! + spread,
      dx,
      dy,
    );
    let best = 1;
    let met = 0;
    if (!moving) this.placeCentre(i, body);
    for (const j of grid.found.subarray(0, grid.foundCount).sort()) {
      const isStatic = activity.kind[j] === BodyType.Static;
      if (j === i || isStatic === moving || c.isSensor[slots[j]!] === 1) continue;
      if (!activity.interact(i, j)) continue;
      const other = bodies.ofSlot[activity.ownerSlot[j]!]!;
      const fraction = Math.min(
        this.sweepShape(i, body, j, other),
        moving || c.oneWay[slots[j]!] === 1 ? 1 : this.sweepCentre(body, j),
      );
      if (fraction >= best) continue;
      best = fraction;
      met = other;
    }
    if (best === 1) return;
    // From the touch on it goes along with what it met (a static collider does not move), so it stays on its side.
    bodies.dx[body] = dx * best + bodies.dx[met]! * (1 - best);
    bodies.dy[body] = dy * best + bodies.dy[met]! * (1 - best);
    bodies.da[body] = bodies.da[body]! * best;
  }

  /** When hull `i`, without turning, meets a hull that it was not in contact with before; 1 if it does not. */
  private sweepShape(i: number, body: number, j: number, other: number): number {
    const { activity, bodies, c, colliders, reach, tolerance } = this;
    const { hulls } = colliders;
    const dx = bodies.dx[body]!;
    const dy = bodies.dy[body]!;
    const rx = dx - bodies.dx[other]!;
    const ry = dy - bodies.dy[other]!;
    if (!sweepSurface(hulls, i, rx, ry, j, 0, tolerance, false)) return 1;
    const { fraction } = swept;
    const slot = colliders.slots[j]!;
    if (c.oneWay[slot] === 1 && !landsOnPlatform(hulls, i, j, tolerance + c.oneWayMargin[slot]!)) {
      return 1;
    }
    // Close enough at the start to have been in the solver already.
    if (separateSurfaces(hulls, i, j) && sep.distance <= reach) return 1;
    return activity.kind[j] === BodyType.Static && this.planes.hides(body, j, dx, dy, 0)
      ? 1
      : fraction;
  }

  /** Puts the centre of hull `i` into the spare hull, and where it moves to into `centre`. */
  private placeCentre(i: number, body: number): void {
    const { bodies, centre, colliders } = this;
    const { hulls, spare } = colliders;
    const n = hulls.count[i]!;
    let x = 0;
    let y = 0;
    for (let k = i * STRIDE; k < i * STRIDE + n; k++) {
      x += hulls.x[k]! / n;
      y += hulls.y[k]! / n;
    }
    hulls.setPoint(spare, x, y);
    const rx = x - bodies.x[body]!;
    const ry = y - bodies.y[body]!;
    const c = bodies.dc[body]! - 1;
    const s = bodies.ds[body]!;
    centre.dx = bodies.dx[body]! + c * rx - s * ry;
    centre.dy = bodies.dy[body]! + s * rx + c * ry;
  }

  /**
   * When that centre comes too close to static hull `j`; 1 if it does not. This also holds for hulls in contact: a hard
   * hit can throw a body around a corner within one step, and nothing brings it back from behind a chain.
   */
  private sweepCentre(body: number, j: number): number {
    const { bodies, centre, colliders, tolerance } = this;
    const { hulls, spare } = colliders;
    const margin = CORE * bodies.inner[body]!;
    const hit = sweepSurface(hulls, spare, centre.dx, centre.dy, j, margin, tolerance, true);
    return hit ? swept.fraction : 1;
  }
}
