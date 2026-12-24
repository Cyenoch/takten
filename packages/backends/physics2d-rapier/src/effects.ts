import { With, entitySlot, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import { xxHash32Words } from "@takten/math";
import {
  Area2D,
  Collider2D,
  SurfaceVelocity2D,
  areaEffect,
  bodyOf,
  frame,
  type AreaEffect,
} from "@takten/physics2d";
import { sep, separateSurfaces, type Colliders } from "@takten/physics2d/queries";

/** How a surface moves, in the coordinates of its collider. */
export interface Belt {
  readonly vx: number;
  readonly vy: number;
  readonly angular: number;
}

const floats = new Float64Array(16);
const words = new Uint32Array(floats.buffer);
const center = new Float32Array(2);

/** Areas, and surfaces that move without their collider. */
export class Effects {
  private readonly areas;
  private readonly surfaces;
  private readonly place = frame();
  private readonly c;

  constructor(
    private readonly world: World,
    private readonly colliders: Colliders,
  ) {
    this.areas = world.query(With(Area2D), With(Collider2D));
    this.surfaces = world.query(With(SurfaceVelocity2D), With(Collider2D));
    this.c = world.readColumns(Collider2D);
  }

  belts(): Map<number, Belt> {
    const belts = new Map<number, Belt>();
    for (const slot of this.surfaces.slots()) {
      const { angular, vx, vy } = this.world.get(
        this.world.entityAtSlot(slot as SlotIndex),
        SurfaceVelocity2D,
      );
      if (vx !== 0 || vy !== 0 || angular !== 0) belts.set(slot, { vx, vy, angular });
    }
    return belts;
  }

  /** Visits the dynamic bodies that are in an area, with a print of all areas they are in. */
  eachInside(
    isDynamic: (body: number) => boolean,
    /** Writes the world position of the centre of mass of a body. */
    centerOf: (body: number, out: Float32Array) => void,
    visit: (body: number, effect: AreaEffect, print: number, areas: readonly EntityId[]) => void,
  ): void {
    const { c, colliders, world } = this;
    const areas = this.areas.slots();
    if (areas.length === 0) return;
    colliders.refresh();
    const { grid, hulls } = colliders;
    const inside = new Map<number, Set<EntityId>>();
    for (let e = 0; e < colliders.entities; e++) {
      const slot = colliders.entitySlots[e]!;
      const area = world.entityAtSlot(slot as SlotIndex);
      if (c.isSensor[slot] === 0 || !world.has(area, Area2D)) continue;
      const owner = entitySlot(bodyOf(world, area));
      for (let i = colliders.firstHull[e]!; i < colliders.firstHull[e + 1]!; i++) {
        grid.collect(hulls.minX[i]!, hulls.minY[i]!, hulls.maxX[i]!, hulls.maxY[i]!, 0, 0);
        for (let k = 0; k < grid.foundCount; k++) {
          const j = grid.found[k]!;
          const other = colliders.slots[j]!;
          if (c.isSensor[other] === 1) continue;
          if ((c.layer[slot]! & c.mask[other]!) === 0 || (c.layer[other]! & c.mask[slot]!) === 0)
            continue;
          const body = entitySlot(bodyOf(world, colliders.entityOf(j)));
          if (body === owner || !isDynamic(body)) continue;
          if (inside.get(body)?.has(area) || !separateSurfaces(hulls, i, j) || sep.distance > 0)
            continue;
          const found = inside.get(body);
          if (found) found.add(area);
          else inside.set(body, new Set([area]));
        }
      }
    }
    for (const body of [...inside.keys()].sort((a, b) => a - b)) {
      const found = [...inside.get(body)!];
      let print = 0;
      for (const area of found) print = (print + this.areaPrint(area)) >>> 0;
      centerOf(body, center);
      visit(
        body,
        areaEffect(world, colliders.frames, found, center[0]!, center[1]!),
        print || 1,
        found,
      );
    }
  }

  private areaPrint(entity: EntityId): number {
    const { place, world } = this;
    const a = world.get(entity, Area2D);
    this.colliders.frames.of(entity, place);
    floats.set([
      place.x,
      place.y,
      place.rotation,
      a.priority,
      a.gravityMode,
      a.gravityX,
      a.gravityY,
      a.toPoint ? 1 : 0,
      a.pointX,
      a.pointY,
      a.pull,
      a.unitDistance,
      a.linearMode,
      a.linearDamping,
      a.angularMode,
      a.angularDamping,
    ]);
    return xxHash32Words(words, entity);
  }
}
