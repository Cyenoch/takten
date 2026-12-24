import type { EntityId, SlotIndex, World } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import { Collider2D, RigidBody2D, ShapeKind } from "../components";

import type { BodyShapes, Colliders } from "./colliders";
import { signedArea2, type ShapeSource } from "./hulls";

/** Result of the last `shapeMass` call. */
export const shapeProps = {
  area: 0,
  /** Centre of mass relative to the entity, unrotated. */
  cx: 0,
  cy: 0,
  /** Moment of inertia about the centre of mass, divided by the mass. */
  gyration: 0,
  /** Distance from the centre of mass to the nearest side: moving farther than this in a step can skip a thin wall. */
  inner: 0,
  /** At least the distance from the centre of mass to the farthest point. */
  outer: 0,
};

/** Area, centre of mass and inertia of a valid shape. */
export function shapeMass(s: Readonly<ShapeSource>, owner: EntityId): void {
  const out = shapeProps;
  out.cx = s.offsetX;
  out.cy = s.offsetY;
  const r = s.radius;
  switch (s.shape) {
    case ShapeKind.Circle:
      out.area = Math.PI * r * r;
      out.gyration = (r * r) / 2;
      out.inner = r;
      out.outer = r;
      return;
    case ShapeKind.Capsule:
      capsuleMass(s.halfHeight, r);
      return;
    case ShapeKind.Segment: {
      if (r === 0) {
        throw new Error(
          `[physics2d] entity ${owner}: a segment on a dynamic body needs a radius > 0, or it could not collide with other lines`,
        );
      }
      const { vertices: v, base: b } = s;
      const ex = v[b + 2]! - v[b]!;
      const ey = v[b + 3]! - v[b + 1]!;
      out.cx += (v[b]! + v[b + 2]!) / 2;
      out.cy += (v[b + 1]! + v[b + 3]!) / 2;
      capsuleMass(Math.sqrt(ex * ex + ey * ey) / 2, r);
      return;
    }
    case ShapeKind.Box: {
      const w = s.halfWidth;
      const h = s.halfHeight;
      out.area = 4 * w * h;
      out.gyration = (w * w + h * h) / 3;
      out.inner = w < h ? w : h;
      out.outer = Math.sqrt(w * w + h * h);
      return;
    }
    case ShapeKind.Polygon:
      polygonMass(s);
      return;
    default:
      throw new Error(
        `[physics2d] entity ${owner}: a chain has no inside, so it cannot be part of a dynamic body; use convexPieces or segment`,
      );
  }
}

function capsuleMass(h: number, r: number): void {
  const rr = r * r;
  const rect = 4 * r * h;
  const disc = Math.PI * rr;
  const area = rect + disc;
  // The two half discs, each about the capsule's centre (its own centroid is 4r / 3π from the flat side).
  const ends = disc * (rr / 2 + h * h + (8 * h * r) / (3 * Math.PI));
  shapeProps.area = area;
  shapeProps.gyration = ((rect * (rr + h * h)) / 3 + ends) / area;
  shapeProps.inner = r;
  shapeProps.outer = h + r;
}

function polygonMass(s: Readonly<ShapeSource>): void {
  const { vertices: v, base, vertexCount: n } = s;
  const area2 = signedArea2(v, base, n);
  let cx = 0;
  let cy = 0;
  let second = 0;
  for (let k = 0; k < n; k++) {
    const a = base + 2 * k;
    const b = base + 2 * (k + 1 === n ? 0 : k + 1);
    const ax = v[a]!;
    const ay = v[a + 1]!;
    const bx = v[b]!;
    const by = v[b + 1]!;
    const cross = ax * by - bx * ay;
    cx += (ax + bx) * cross;
    cy += (ay + by) * cross;
    second += cross * (ax * ax + ax * bx + bx * bx + ay * ay + ay * by + by * by);
  }
  cx /= 3 * area2;
  cy /= 3 * area2;
  const area = Math.abs(area2) / 2;
  let inner = Infinity;
  let outer = 0;
  for (let k = 0; k < n; k++) {
    const a = base + 2 * k;
    const b = base + 2 * (k + 1 === n ? 0 : k + 1);
    const ex = v[b]! - v[a]!;
    const ey = v[b + 1]! - v[a + 1]!;
    const d = Math.abs(ex * (cy - v[a + 1]!) - ey * (cx - v[a]!)) / Math.sqrt(ex * ex + ey * ey);
    if (d < inner) inner = d;
    outer = Math.max(outer, (v[a]! - cx) * (v[a]! - cx) + (v[a + 1]! - cy) * (v[a + 1]! - cy));
  }
  shapeProps.area = area;
  shapeProps.gyration = Math.abs(second) / (12 * area) - (cx * cx + cy * cy);
  shapeProps.inner = inner;
  shapeProps.outer = Math.sqrt(outer);
  shapeProps.cx = s.offsetX + cx;
  shapeProps.cy = s.offsetY + cy;
}

/** Mass data of the body last passed to `of`. */
export class BodyMass {
  mass = 0;
  invMass = 0;
  invInertia = 0;
  /** Centre of mass relative to the entity, unrotated. */
  cx = 0;
  cy = 0;
  /** Smallest `inner` of the shapes, and how far the farthest point is from the centre of mass, at most. */
  inner = 0;
  outer = 0;

  private readonly world: World;
  private readonly colliders: Colliders;
  private readonly shapes: BodyShapes;
  private readonly body;
  private readonly density;
  private weight = 0;
  private weightX = 0;
  private weightY = 0;
  /** Moment of inertia about the entity. */
  private second = 0;
  private reach = 0;
  private unweighted = false;

  constructor(world: World, colliders: Colliders, shapes: BodyShapes) {
    this.world = world;
    this.colliders = colliders;
    this.shapes = shapes;
    this.body = world.readColumns(RigidBody2D);
    this.density = world.readColumns(Collider2D).density;
  }

  /** The dynamic body in `slot`. Sensors weigh nothing. */
  of(slot: number): void {
    const entity = this.world.entityAtSlot(slot as SlotIndex);
    const given = this.body.mass[slot]!;
    if (!(given >= 0 && given < Infinity)) {
      throw new Error(
        `[physics2d] entity ${entity}: RigidBody2D.mass must be finite and not negative, got ${given}`,
      );
    }
    this.sum(entity, false);
    // Shapes without density still have an area: spread a given mass over them.
    if (this.weight === 0 && given > 0) this.sum(entity, true);
    if (this.inner === Infinity) {
      this.mass = given > 0 ? given : 1;
      this.invMass = 1 / this.mass;
      this.invInertia = 0;
      this.cx = 0;
      this.cy = 0;
      this.inner = 0;
      this.outer = 0;
      return;
    }
    const { weight } = this;
    this.mass = given > 0 ? given : weight;
    if (!(this.mass > 0)) {
      throw new Error(
        `[physics2d] entity ${entity}: a dynamic body needs RigidBody2D.mass or a Collider2D with area and density > 0`,
      );
    }
    this.cx = this.weightX / weight;
    this.cy = this.weightY / weight;
    const gyration = this.second / weight - (this.cx * this.cx + this.cy * this.cy);
    this.invMass = 1 / this.mass;
    this.invInertia = this.body.fixedRotation[slot] === 1 ? 0 : 1 / (this.mass * gyration);
    this.outer = this.reach + Math.sqrt(this.cx * this.cx + this.cy * this.cy);
  }

  private sum(entity: EntityId, unweighted: boolean): void {
    this.unweighted = unweighted;
    this.weight = 0;
    this.weightX = 0;
    this.weightY = 0;
    this.second = 0;
    this.reach = 0;
    this.inner = Infinity;
    this.shapes.each(entity, false, this.add);
  }

  private readonly add = (slot: number, x: number, y: number, rotation: number): void => {
    shapeMass(this.colliders.shapeAt(slot), this.world.entityAtSlot(slot as SlotIndex));
    const c = rotation === 0 ? 1 : detCos(rotation);
    const s = rotation === 0 ? 0 : detSin(rotation);
    const { area, gyration, inner, outer } = shapeProps;
    const cx = x + c * shapeProps.cx - s * shapeProps.cy;
    const cy = y + s * shapeProps.cx + c * shapeProps.cy;
    const w = this.unweighted ? area : this.density[slot]! * area;
    const distanceSq = cx * cx + cy * cy;
    this.weight += w;
    this.weightX += w * cx;
    this.weightY += w * cy;
    this.second += w * (gyration + distanceSq);
    this.inner = Math.min(this.inner, inner);
    this.reach = Math.max(this.reach, Math.sqrt(distanceSq) + outer);
  };
}
