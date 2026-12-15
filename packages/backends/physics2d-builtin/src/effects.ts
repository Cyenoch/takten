import { With, entitySlot, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import { detCos, detSin, xxHash32Words } from "@takten/math";
import { Area2D, SurfaceVelocity2D, areaEffect, frame } from "@takten/physics2d";
import type { Colliders } from "@takten/physics2d/queries";

import type { Bodies } from "./bodies";
import { AREA, SENSOR_A } from "./contactCache";
import type { Contacts } from "./contacts";

/** A moving surface in the world. */
interface Belt {
  vx: number;
  vy: number;
  angular: number;
  x: number;
  y: number;
}

const floats = new Float64Array(13);
const words = new Uint32Array(floats.buffer);

/** What colliders do besides blocking: areas and moving surfaces. */
export class Effects {
  private readonly world: World;
  private readonly colliders: Colliders;
  private readonly areas;
  private readonly surfaces;
  private readonly belts = new Map<number, Belt>();
  private readonly place = frame();
  /** Per slot: 1 for an area. */
  readonly isArea: Uint8Array;
  /** Per slot: fingerprint of its area and surface, 0 without any. Part of what can disturb a sleeping body. */
  readonly prints: Uint32Array;
  private any = false;

  constructor(world: World, colliders: Colliders) {
    this.world = world;
    this.colliders = colliders;
    this.areas = world.query(With(Area2D));
    this.surfaces = world.query(With(SurfaceVelocity2D));
    this.isArea = new Uint8Array(world.maxEntities + 1);
    this.prints = new Uint32Array(world.maxEntities + 1);
  }

  gather(): void {
    const { belts, isArea, place, prints, world } = this;
    if (this.any) {
      isArea.fill(0);
      prints.fill(0);
      belts.clear();
    }
    const areas = this.areas.slots();
    const surfaces = this.surfaces.slots();
    this.any = areas.length + surfaces.length > 0;
    for (let k = 0; k < areas.length; k++) {
      const slot = areas[k]!;
      const a = world.get(world.entityAtSlot(slot as SlotIndex), Area2D);
      isArea[slot] = 1;
      floats[0] = a.priority;
      floats[1] = a.gravityMode;
      floats[2] = a.gravityX;
      floats[3] = a.gravityY;
      floats[4] = a.toPoint ? 1 : 0;
      floats[5] = a.pointX;
      floats[6] = a.pointY;
      floats[7] = a.pull;
      floats[8] = a.unitDistance;
      floats[9] = a.linearMode;
      floats[10] = a.linearDamping;
      floats[11] = a.angularMode;
      floats[12] = a.angularDamping;
      prints[slot] = xxHash32Words(words);
    }
    for (let k = 0; k < surfaces.length; k++) {
      const slot = surfaces[k]!;
      const entity = world.entityAtSlot(slot as SlotIndex);
      const { angular, vx, vy } = world.get(entity, SurfaceVelocity2D);
      if (vx === 0 && vy === 0 && angular === 0) continue;
      this.colliders.frames.of(entity, place);
      const c = detCos(place.rotation);
      const s = detSin(place.rotation);
      belts.set(slot, {
        vx: c * vx - s * vy,
        vy: s * vx + c * vy,
        angular,
        x: place.x,
        y: place.y,
      });
      floats.fill(0);
      floats[0] = vx;
      floats[1] = vy;
      floats[2] = angular;
      prints[slot] = prints[slot]! ^ xxHash32Words(words, 1);
    }
  }

  hasBelt(a: number, b: number): boolean {
    return this.belts.size > 0 && (this.belts.has(a) || this.belts.has(b));
  }

  /** Speed along (tx, ty) of the surface of the collider in slot `b` relative to that of `a`, at (x, y). */
  drag(a: number, b: number, x: number, y: number, tx: number, ty: number): number {
    return this.along(b, x, y, tx, ty) - this.along(a, x, y, tx, ty);
  }

  private along(slot: number, x: number, y: number, tx: number, ty: number): number {
    const belt = this.belts.get(slot);
    if (!belt) return 0;
    return (
      (belt.vx - belt.angular * (y - belt.y)) * tx + (belt.vy + belt.angular * (x - belt.x)) * ty
    );
  }

  /** Gives the bodies inside of areas their gravity and damping for this step. */
  applyAreas(bodies: Bodies, contacts: Contacts, h: number): void {
    if (!this.any) return;
    const inside = new Map<number, Set<EntityId>>();
    for (let row = 0; row < contacts.count; row++) {
      const flags = contacts.flags[row]!;
      if ((flags & AREA) === 0) continue;
      const sensorIsA = (flags & SENSOR_A) !== 0;
      const other = (sensorIsA ? contacts.bodyB[row]! : contacts.bodyA[row]!) as EntityId;
      const body = bodies.ofSlot[entitySlot(other)]!;
      if (bodies.dynamic[body] === 0) continue;
      const area = (sensorIsA ? contacts.a[row]! : contacts.b[row]!) as EntityId;
      const areas = inside.get(body);
      if (areas) areas.add(area);
      else inside.set(body, new Set([area]));
    }
    for (const [body, areas] of inside) {
      const { frames } = this.colliders;
      const effect = areaEffect(this.world, frames, [...areas], bodies.x[body]!, bodies.y[body]!);
      bodies.setField(body, effect, h);
    }
  }
}
