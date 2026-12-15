import type { StaticGround } from "@takten/physics2d/queries";

import { Outlines } from "./outlines";
import type { PlacedGround, Simulated } from "./simulated";
import { Has, POSE, type Slots } from "./slots";
import { BLOCK, blockKey } from "./blocks";
import { Terrain, type GroundPart } from "./terrain";

/** How far from the way of a body in a step static colliders have to be in the simulated world. */
export const MARGIN = 8;
/** How much farther they may stay, so that they do not come and go with every small movement. */
const KEEP = 8;
/** More blocks than this in the way of one body in one step is a mistake in the game. */
const MAX_BLOCKS = 1 << 18;

export interface Placement {
  /** What the static collider has to be in the simulated world; changes when that does. Never 0. */
  formOf(slot: number): number;
  add(slot: number, form: number): void;
  remove(slot: number): void;
  /** `isNew`: it was not there before, and not only with other sides hidden. */
  addGround(part: GroundPart, isNew: boolean): void;
  /** `isGone`: it is not only too far away, or there with other sides hidden. */
  removeGround(placed: PlacedGround, isGone: boolean): void;
}

/**
 * Keeps the static colliders and static ground near bodies in the simulated world, and the others out of it. What happens depends
 * only on the poses, the components and what is there already. The counts are made from that again after a restore.
 */
export class Surroundings {
  readonly outlines = new Outlines();
  /** Per slot the first and last block in x and y: which have to be there, then which may stay. */
  private readonly ranges: Int32Array;
  /** How many bodies need a block, and how many keep it if it is there. */
  private readonly near = new Map<number, number>();
  private readonly far = new Map<number, number>();
  /** Blocks that may have to come or go. */
  private readonly touched = new Set<number>();
  private readonly terrain: Terrain;
  private terrainChanges = -1;
  private everything = true;
  private readonly now = new Int32Array(8);

  constructor(
    private readonly simulated: Simulated,
    ground: StaticGround,
  ) {
    this.terrain = new Terrain(ground, this.outlines);
    this.ranges = new Int32Array(8 * simulated.slots.count);
    this.forget();
  }

  /** After a restore. */
  forget(): void {
    // First after last: no blocks.
    for (let i = 0; i < this.ranges.length; i++) this.ranges[i] = i % 2 === 0 ? 1 : 0;
    this.near.clear();
    this.far.clear();
    this.touched.clear();
    this.terrainChanges = -1;
    this.everything = true;
  }

  place(dt: number, reach: number, placement: Placement): void {
    // First: it can change which sides of static colliders are hidden.
    this.terrain.update();
    this.followBodies(dt, MARGIN * reach);
    this.placeColliders(placement);
    this.placeGround(placement);
    this.touched.clear();
  }

  private followBodies(dt: number, margin: number): void {
    const { now, simulated } = this;
    const { has, pose, radius } = simulated.slots;
    for (let slot = 1; slot < simulated.slots.count; slot++) {
      if ((has[slot]! & Has.Body) === 0 || radius[slot] === 0) {
        for (let i = 0; i < 8; i++) now[i] = i % 2 === 0 ? 1 : 0;
      } else {
        const at = POSE * slot;
        for (let part = 0; part < 2; part++) {
          const distance = radius[slot]! + margin + part * KEEP;
          for (let axis = 0; axis < 2; axis++) {
            const from = pose[at + axis]!;
            const way = pose[at + 3 + axis]! * dt;
            now[4 * part + 2 * axis] = Math.floor((from + Math.min(0, way) - distance) / BLOCK);
            now[4 * part + 2 * axis + 1] = Math.floor((from + Math.max(0, way) + distance) / BLOCK);
          }
        }
      }
      this.count(slot);
    }
  }

  /** Takes over `now` for a body. */
  private count(slot: number): void {
    const { now, ranges } = this;
    for (let part = 0; part < 8; part += 4) {
      const at = 8 * slot + part;
      if (
        ranges[at] === now[part] &&
        ranges[at + 1] === now[part + 1] &&
        ranges[at + 2] === now[part + 2] &&
        ranges[at + 3] === now[part + 3]
      ) {
        continue;
      }
      const blocks = (now[part + 1]! - now[part]! + 1) * (now[part + 3]! - now[part + 2]! + 1);
      if (blocks > MAX_BLOCKS) {
        const entity = this.simulated.slots.bodyEntity[slot];
        throw new Error(
          `[physics2d-rapier] entity ${entity} is too large or too fast: ${blocks} blocks of ${BLOCK} units in one step`,
        );
      }
      const counts = part === 0 ? this.near : this.far;
      this.countRange(counts, at, -1);
      for (let k = 0; k < 4; k++) ranges[at + k] = now[part + k]!;
      this.countRange(counts, at, 1);
    }
  }

  private countRange(counts: Map<number, number>, at: number, by: 1 | -1): void {
    const { ranges, touched } = this;
    for (let y = ranges[at + 2]!; y <= ranges[at + 3]!; y++) {
      for (let x = ranges[at]!; x <= ranges[at + 1]!; x++) {
        const key = blockKey(x, y);
        const count = (counts.get(key) ?? 0) + by;
        if (count === 0) counts.delete(key);
        else counts.set(key, count);
        if (count === 0 || (count === 1 && by === 1)) touched.add(key);
      }
    }
  }

  private placeColliders(placement: Placement): void {
    const { outlines, touched } = this;
    const { form } = this.simulated.slots;
    const open = new Set(outlines.changed);
    outlines.changed.clear();
    if (this.everything) for (const slot of outlines.slots()) open.add(slot);
    else for (const key of touched) for (const slot of outlines.inBlock(key)) open.add(slot);
    this.everything = false;
    const slots = [...open].filter((slot) => outlines.get(slot)).sort((a, b) => a - b);
    const within = (counts: Map<number, number>, slot: number) => {
      const blocks = outlines.blocksOf(outlines.get(slot)!);
      return blocks === undefined || blocks.some((key) => counts.has(key));
    };
    for (const slot of slots) {
      if (form[slot] === 0 || (within(this.far, slot) && placement.formOf(slot) === form[slot]))
        continue;
      placement.remove(slot);
    }
    for (const slot of slots) {
      if (form[slot] === 0 && within(this.near, slot)) placement.add(slot, placement.formOf(slot));
    }
  }

  private placeGround(placement: Placement): void {
    const { far, near, simulated, terrain, touched } = this;
    const isChanged = terrain.changes !== this.terrainChanges;
    this.terrainChanges = terrain.changes;
    if (isChanged) for (const key of near.keys()) touched.add(key);
    if (touched.size === 0 && !isChanged) return;
    const old: PlacedGround[] = [];
    simulated.eachGround((placed) => {
      if (isChanged) placed.part = terrain.find(placed.block, placed.id);
      const { part } = placed;
      if (!part || (part.blocks && !part.blocks.some((key) => far.has(key)))) old.push(placed);
    });
    const sources = new Set(old.map(({ block, source }) => `${block},${source}`));
    for (const placed of old) {
      const isThere = ({ block, source }: GroundPart) =>
        block === placed.block && source === placed.source;
      placement.removeGround(placed, !placed.part && !terrain.at(placed.block).some(isThere));
    }
    for (const key of [...touched].sort((a, b) => a - b)) {
      if (!near.has(key)) continue;
      for (const part of terrain.at(key)) {
        const isThere = simulated.ground.get(part.block)?.some(({ id }) => id === part.id);
        if (!isThere) placement.addGround(part, !sources.has(`${part.block},${part.source}`));
      }
    }
  }
}

/** Whether a body is farther from its way than the static colliders around it reach. */
export function isOutside(
  slots: Slots,
  slot: number,
  x: number,
  y: number,
  dt: number,
  reach: number,
): boolean {
  const at = POSE * slot;
  const margin = MARGIN * reach;
  const out = (from: number, way: number, to: number) =>
    to < from + Math.min(0, way) - margin || to > from + Math.max(0, way) + margin;
  return (
    out(slots.pose[at]!, slots.pose[at + 3]! * dt, x) ||
    out(slots.pose[at + 1]!, slots.pose[at + 4]! * dt, y)
  );
}
