import { entitySlot, type EntityId, type World } from "@takten/ecs";
import { Collider2D, ShapeKind, frame } from "@takten/physics2d";
import {
  Corner,
  Hulls,
  STRIDE,
  partCount,
  sep,
  separate,
  separateSurfaces,
  type Colliders,
} from "@takten/physics2d/queries";

import { detCos, detSin } from "@takten/math";

import type { HullAt } from "./covers";
import type { Contact, ContactPoint } from "./simulated";
import { Has, POSE, type Slots } from "./slots";
import type { GroundPart } from "./terrain";

/** The normal of a surface of a one-way collider has to be at most about 45 degrees from its up side. */
export const OPEN_SIDE_COS = 0.7;
/** Within about 45 degrees. */
const AHEAD_COS = 0.7;
const SLACK = 1e-3;
/** Where the second collider starts in the scratch hulls. A collider has at most 8 parts. */
const OTHER = 8;

/** Shapes of colliders where they were at the start of the step, for the questions that Rapier cannot answer. */
export class Geometry {
  private readonly hulls = new Hulls(17);
  private readonly place = frame();
  private readonly c;

  constructor(
    private readonly world: World,
    private readonly colliders: Colliders,
    private readonly slots: Slots,
  ) {
    this.c = world.readColumns(Collider2D);
  }

  /** World place of the collider in `slot`, in `this.place`. */
  private placeOf(slot: number): void {
    const { colliders, place, slots, world } = this;
    const entity = slots.colliderEntity[slot]! as EntityId;
    const body = entitySlot(slots.owner[slot]! as EntityId);
    colliders.frames.of(entity, place);
    // The components may be more exact than what is simulated, but for this they are the same.
    if (body !== slot || (slots.has[body]! & Has.Body) === 0 || !world.isAlive(entity)) return;
    place.x = slots.pose[POSE * body]!;
    place.y = slots.pose[POSE * body + 1]!;
    place.rotation = slots.pose[POSE * body + 2]!;
  }

  /** Writes the parts of a collider from hull `at` on, and returns how many there are. */
  private build(slot: number, at: number): number {
    const { c, colliders, hulls, place, slots } = this;
    this.placeOf(slot);
    const parts = partCount(c.shape[slot]!, c.vertexCount[slot]!);
    for (let part = 0; part < parts; part++) {
      const entity = slots.colliderEntity[slot]! as EntityId;
      hulls.set(at + part, colliders.shapeAt(slot), place.x, place.y, place.rotation, entity, part);
    }
    return parts;
  }

  /** Where two colliders are nearest, the normal from `a` to `b`. */
  nearest(a: number, b: number): Contact {
    const parts = this.build(a, 0);
    return this.nearestTo(b, parts, (part) => part);
  }

  /** Where static ground and a collider are nearest, the normal from the ground. */
  nearestToGround(ground: readonly HullAt[], slot: number): ContactPoint {
    return this.nearestTo(slot, ground.length, (part) => {
      const { hulls, index } = ground[part]!;
      this.hulls.copy(0, hulls, index);
      return 0;
    });
  }

  /** `hullOf` tells which of the scratch hulls a part of the other side is. */
  private nearestTo(slot: number, parts: number, hullOf: (part: number) => number): ContactPoint {
    const { hulls } = this;
    const partsB = this.build(slot, OTHER);
    let best = Infinity;
    let found: ContactPoint = { nx: 0, ny: 0, x: 0, y: 0, distance: Infinity };
    for (const surfaces of [true, false]) {
      for (let part = 0; part < parts; part++) {
        const i = hullOf(part);
        for (let j = OTHER; j < OTHER + partsB; j++) {
          if (!surfaces) separate(hulls, i, 0, 0, j);
          else if (!separateSurfaces(hulls, i, j)) continue;
          if (sep.distance >= best) continue;
          best = sep.distance;
          const { ax, ay, bx, by, nx, ny } = sep;
          const between = (hulls.radius[i]! - hulls.radius[j]!) / 2;
          const [x, y] = [(ax + bx) / 2 + nx * between, (ay + by) / 2 + ny * between];
          found = { nx, ny, x, y, distance: best };
        }
      }
      if (best < Infinity) break;
    }
    return found;
  }

  /** Whether the shortest way from a collider to another one goes about along a direction, or against it. */
  isAhead(slot: number, other: number, localX: number, localY: number): boolean {
    const { nx, ny } = this.nearest(slot, other);
    this.placeOf(slot);
    const [c, s] = [detCos(this.place.rotation), detSin(this.place.rotation)];
    return isAlong(nx, ny, c * localX - s * localY, s * localX + c * localY);
  }

  /** The same for static ground, with a direction in the world. Not if the collider touches another side of it as well. */
  isBesideGround(
    { hulls }: GroundPart,
    slot: number,
    [x, y]: readonly [number, number],
    touching: number,
  ): boolean {
    let nearest = Infinity;
    let isBeside = false;
    for (const hull of hulls) {
      const { distance, nx, ny } = this.nearestToGround([hull], slot);
      const along = isAlong(nx, ny, x, y);
      if (distance <= touching && !along) return false;
      if (distance >= nearest) continue;
      nearest = distance;
      isBeside = along;
    }
    return isBeside;
  }

  /** The distance of two colliders, infinite if they cannot touch from where they are. */
  gap(a: number, b: number): number {
    const { hulls } = this;
    const partsA = this.build(a, 0);
    const partsB = this.build(b, OTHER);
    let gap = Infinity;
    for (let i = 0; i < partsA; i++) {
      for (let j = OTHER; j < OTHER + partsB; j++) {
        if (separateSurfaces(hulls, i, j)) gap = Math.min(gap, sep.distance);
      }
    }
    return gap;
  }

  gapToGround({ hulls: ground }: GroundPart, slot: number): number {
    const { hulls } = this;
    const parts = this.build(slot, OTHER);
    let gap = Infinity;
    for (const { hulls: from, index } of ground) {
      hulls.copy(0, from, index);
      for (let j = OTHER; j < OTHER + parts; j++)
        if (separateSurfaces(hulls, 0, j)) gap = Math.min(gap, sep.distance);
    }
    return gap;
  }

  /** Whether this is a line that is solid from one side, or a one-way collider. */
  isSided(slot: number): boolean {
    return this.c.shape[slot]! >= ShapeKind.Chain || this.c.oneWay[slot] === 1;
  }

  /** Whether `mover` is on the solid side of the sided collider `slot`. `sunk` is how deep it may be in a one-way one. */
  isOnSolidSide(slot: number, mover: number, sunk: number): boolean {
    const { c } = this;
    const parts = this.build(slot, 0);
    const margin = c.oneWayMargin[slot]!;
    return this.isInFront(parts, c.oneWay[slot] === 1, margin, mover, sunk);
  }

  isOnSolidSideOfGround(part: GroundPart, mover: number, sunk: number): boolean {
    const { hulls, surface } = part;
    hulls.forEach((hull, i) => this.hulls.copy(i, hull.hulls, hull.index));
    return this.isInFront(hulls.length, surface.oneWay, surface.oneWayMargin, mover, sunk);
  }

  /** For the sided shape in the first `parts` scratch hulls. */
  private isInFront(
    parts: number,
    oneWay: boolean,
    margin: number,
    mover: number,
    sunk: number,
  ): boolean {
    const { hulls } = this;
    this.build(mover, OTHER);
    const first = OTHER * STRIDE;
    const count = hulls.count[OTHER]!;
    let [cx, cy] = [0, 0];
    for (let k = first; k < first + count; k++) {
      cx += hulls.x[k]! / count;
      cy += hulls.y[k]! / count;
    }
    const [upX, upY] = [hulls.upX[0]!, hulls.upY[0]!];
    let nearest = Infinity;
    // The surface nearest to the middle of the mover, and its normal there.
    let [px, py, nx, ny] = [0, 0, 0, 0];
    const consider = (hull: number, k: number) => {
      const next = hull * STRIDE + ((k + 1) % hulls.count[hull]!);
      const at = hull * STRIDE + k;
      const [ex, ey] = [hulls.x[next]! - hulls.x[at]!, hulls.y[next]! - hulls.y[at]!];
      let [mx, my] = [hulls.nx[at]!, hulls.ny[at]!];
      if (oneWay && mx * upX + my * upY < OPEN_SIDE_COS) return;
      const along = ((cx - hulls.x[at]!) * ex + (cy - hulls.y[at]!) * ey) / (ex * ex + ey * ey);
      const t = Math.min(1, Math.max(0, along));
      const [x, y] = [hulls.x[at]! + t * ex, hulls.y[at]! + t * ey];
      const distance = (cx - x) * (cx - x) + (cy - y) * (cy - y);
      if (distance >= nearest) return;
      nearest = distance;
      const corner = 2 * hull + (t === 1 ? 1 : 0);
      if (
        hulls.isEdge[hull] === 1 &&
        (t === 0 || t === 1) &&
        hulls.corner[corner] !== Corner.Free
      ) {
        mx += hulls.cornerX[corner]!;
        my += hulls.cornerY[corner]!;
        const length = Math.sqrt(mx * mx + my * my);
        mx /= length;
        my /= length;
      }
      [px, py, nx, ny] = [x, y, mx, my];
    };
    const radius = hulls.radius[0]!;
    if (hulls.isEdge[0] === 1) for (let i = 0; i < parts; i++) consider(i, 0);
    else if (hulls.count[0]! > 1) for (let k = 0; k < hulls.count[0]!; k++) consider(0, k);
    if (nearest === Infinity) {
      if (radius === 0) return false;
      // A circle, or the upper end of a capsule that stands.
      const upOf = (k: number) => hulls.x[k]! * upX + hulls.y[k]! * upY;
      const end = hulls.count[0] === 2 && upOf(1) > upOf(0) ? 1 : 0;
      const [dx, dy] = [cx - hulls.x[end]!, cy - hulls.y[end]!];
      const length = Math.sqrt(dx * dx + dy * dy);
      if (length === 0 || (dx * upX + dy * upY) / length < OPEN_SIDE_COS) return false;
      [px, py, nx, ny] = [hulls.x[end]!, hulls.y[end]!, dx / length, dy / length];
    }
    if (!oneWay) return (cx - px) * nx + (cy - py) * ny >= -SLACK;
    const isAbove = (nx: number, ny: number) => {
      let lowest = Infinity;
      for (let k = first; k < first + count; k++) {
        lowest = Math.min(lowest, (hulls.x[k]! - px) * nx + (hulls.y[k]! - py) * ny);
      }
      return lowest - hulls.radius[OTHER]! - radius >= -(sunk + margin);
    };
    if (isAbove(nx, ny)) return true;
    // On a corner it is below the surfaces on both sides.
    const [dx, dy] = [cx - px, cy - py];
    const length = Math.sqrt(dx * dx + dy * dy);
    return dx * upX + dy * upY >= OPEN_SIDE_COS * length && isAbove(dx / length, dy / length);
  }
}

const isAlong = (nx: number, ny: number, x: number, y: number): boolean =>
  Math.abs(nx * x + ny * y) > AHEAD_COS * Math.sqrt(x * x + y * y);
