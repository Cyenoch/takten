import { type Hulls, STRIDE } from "@takten/physics2d/queries";

/** Metres within which contacts are prepared before the surfaces meet, and kept after they part. */
export const CONTACT_REACH = 0.02;
/** Metres a static collider may stick out above a floor and still count as part of it. */
const FLUSH = 0.001;
/** Cosine above which two surfaces count as parallel (within 0.8 degrees). */
const PARALLEL = 0.9999;

/**
 * Faces of static colliders that bodies are on, as `n · p = offset` with n pointing out of the collider. A static
 * collider entirely below such a face cannot be in the way of the body: without this, one that slides over a row of
 * tiles, sunk in by a hair, would run into the side of the next tile.
 */
export class GroundPlanes {
  private readonly hulls: Hulls;
  private unitsPerMeter = 1;
  private count = 1;
  /** Planes of one body are chained; plane 0 ends a chain. */
  private readonly next: Uint32Array;
  private readonly x: Float64Array;
  private readonly y: Float64Array;
  private readonly offset: Float64Array;
  private readonly ofBody: Uint32Array;

  constructor(hulls: Hulls, maxContacts: number, maxEntities: number) {
    this.hulls = hulls;
    this.next = new Uint32Array(maxContacts + 1);
    this.x = new Float64Array(maxContacts + 1);
    this.y = new Float64Array(maxContacts + 1);
    this.offset = new Float64Array(maxContacts + 1);
    this.ofBody = new Uint32Array(maxEntities + 1);
  }

  begin(unitsPerMeter: number): void {
    this.unitsPerMeter = unitsPerMeter;
    this.count = 1;
    this.ofBody.fill(0);
  }

  /** If (nx, ny) is the normal of a face of static `hull`, remembers that `body` is on it. Returns the plane or 0. */
  add(body: number, hull: number, nx: number, ny: number): number {
    const { hulls } = this;
    const first = hull * STRIDE;
    for (let k = first, end = first + hulls.count[hull]!; k < end; k++) {
      const px = hulls.nx[k]!;
      const py = hulls.ny[k]!;
      // Also when the normal comes from the body's own face: a resting box is never perfectly level.
      if (px * nx + py * ny < PARALLEL) continue;
      const plane = this.count++;
      this.x[plane] = px;
      this.y[plane] = py;
      this.offset[plane] = px * hulls.x[k]! + py * hulls.y[k]! + hulls.radius[hull]!;
      this.next[plane] = this.ofBody[body]!;
      this.ofBody[body] = plane;
      return plane;
    }
    return 0;
  }

  /** Whether static `hull` is below a face that `body` is on and, moving by (dx, dy), stays on. `own`: the hull's plane. */
  hides(body: number, hull: number, dx: number, dy: number, own: number): boolean {
    const { hulls, unitsPerMeter } = this;
    const slack = FLUSH * unitsPerMeter;
    for (let plane = this.ofBody[body]!; plane !== 0; plane = this.next[plane]!) {
      const px = this.x[plane]!;
      const py = this.y[plane]!;
      if (dx * px + dy * py < -CONTACT_REACH * unitsPerMeter) continue;
      // Two tiles carrying the same box both do.
      if (own !== 0 && px * this.x[own]! + py * this.y[own]! > PARALLEL) continue;
      const limit = this.offset[plane]! + slack - hulls.radius[hull]!;
      let below = true;
      for (let k = hull * STRIDE, end = k + hulls.count[hull]!; k < end && below; k++) {
        below = hulls.x[k]! * px + hulls.y[k]! * py <= limit;
      }
      if (below) return true;
    }
    return false;
  }
}
