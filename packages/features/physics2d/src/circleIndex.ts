import { MAX_CAPACITY, entitySlot, isNullEntity, type EntityId } from "@takten/ecs";

import { Grid, type Boxes } from "./queries/broadphase";

/** Past this many in-place updates, rebuilding the grid beats scanning the loose list. */
const MAX_LOOSE = 16;

/**
 * Deterministic spatial index of dynamic circles keyed by `EntityId`, backed by the uniform hash grid of `physics2d`.
 *
 * Every query visits or returns entities in ascending `entitySlot(entity)` order, regardless of insertion, update or
 * removal order. Pass a reusable `out` array to `overlap*` to run thousands of queries per step without allocations.
 */
export class CircleIndex2D implements Boxes {
  capacity = 0;
  minX = new Float64Array(0);
  minY = new Float64Array(0);
  maxX = new Float64Array(0);
  maxY = new Float64Array(0);

  private entities = new Uint32Array(0);
  private x = new Float64Array(0);
  private y = new Float64Array(0);
  private radius = new Float64Array(0);
  private movable = new Uint8Array(0);
  private hits = new Uint16Array(0);
  private order = new Uint16Array(0);
  private scratchEntities = new Uint32Array(0);
  private scratchX = new Float64Array(0);
  private scratchY = new Float64Array(0);
  private scratchRadius = new Float64Array(0);

  private slotToIndex = new Int32Array(1024).fill(-1);
  private readonly grid: Grid;
  private count = 0;
  private dirty = false;
  private builtPad = 0;

  constructor(initialCapacity = 64) {
    if (
      !Number.isInteger(initialCapacity) ||
      initialCapacity < 1 ||
      initialCapacity > MAX_CAPACITY
    ) {
      throw new Error(
        `[physics2d] CircleIndex2D initialCapacity must be an integer in [1, ${MAX_CAPACITY}], got ${initialCapacity}`,
      );
    }
    this.grow(initialCapacity);
    this.grid = new Grid(this);
  }

  get size(): number {
    return this.count;
  }

  has(entity: EntityId): boolean {
    if (isNullEntity(entity)) return false;
    const slot = entitySlot(entity);
    if (slot >= this.slotToIndex.length) return false;
    const i = this.slotToIndex[slot]!;
    return i >= 0 && this.entities[i] === entity;
  }

  clear(): void {
    const { entities, slotToIndex } = this;
    for (let i = 0; i < this.count; i++) {
      slotToIndex[entitySlot(entities[i]! as EntityId)] = -1;
    }
    this.count = 0;
    this.dirty = true;
  }

  /** Inserts `entity` or updates its circle in place; replaces an older generation in the same slot. */
  set(entity: EntityId, x: number, y: number, radius: number): void {
    if (isNullEntity(entity)) {
      throw new Error("[physics2d] CircleIndex2D.set: entity cannot be NULL_ENTITY");
    }
    if (!Number.isFinite(x + y + radius)) {
      throw new Error(
        `[physics2d] CircleIndex2D.set: coordinates and radius must be finite (x ${x}, y ${y}, radius ${radius})`,
      );
    }
    if (radius < 0) {
      throw new Error(`[physics2d] CircleIndex2D.set: radius must be >= 0, got ${radius}`);
    }
    const slot = entitySlot(entity);
    this.ensureSlotCapacity(slot);
    const existing = this.slotToIndex[slot]!;
    if (existing >= 0) {
      this.write(existing, entity, x, y, radius);
      if (!this.dirty && this.builtPad === 0) this.grid.markLoose(existing);
      else this.dirty = true;
      return;
    }
    if (this.count >= this.capacity) this.grow(Math.min(MAX_CAPACITY, this.capacity * 2));
    const i = this.count++;
    this.slotToIndex[slot] = i;
    this.write(i, entity, x, y, radius);
    this.dirty = true;
  }

  remove(entity: EntityId): boolean {
    if (isNullEntity(entity)) return false;
    const slot = entitySlot(entity);
    if (slot >= this.slotToIndex.length) return false;
    const i = this.slotToIndex[slot]!;
    if (i < 0 || this.entities[i] !== entity) return false;
    this.slotToIndex[slot] = -1;
    const last = --this.count;
    if (i !== last) {
      const moved = this.entities[last]! as EntityId;
      this.write(i, moved, this.x[last]!, this.y[last]!, this.radius[last]!);
      this.slotToIndex[entitySlot(moved)] = i;
    }
    this.dirty = true;
    return true;
  }

  /** Rebuilds the broadphase grid in slot order now instead of waiting for the next query. */
  rebuild(): void {
    this.ensureBuilt(0, true);
  }

  overlapCircle(x: number, y: number, radius: number, out: EntityId[] = []): EntityId[] {
    if (!Number.isFinite(x + y + radius)) {
      throw new Error(
        `[physics2d] CircleIndex2D.overlapCircle: arguments must be finite (x ${x}, y ${y}, radius ${radius})`,
      );
    }
    if (radius < 0) {
      throw new Error(
        `[physics2d] CircleIndex2D.overlapCircle: radius must be >= 0, got ${radius}`,
      );
    }
    out.length = 0;
    if (this.count === 0) return out;
    this.ensureBuilt(0, false);
    const { grid, hits, radius: cr, x: cx, y: cy } = this;
    grid.collect(x - radius, y - radius, x + radius, y + radius, 0, 0);
    let n = 0;
    for (let k = 0; k < grid.foundCount; k++) {
      const i = grid.found[k]!;
      const dx = cx[i]! - x;
      const dy = cy[i]! - y;
      const rr = radius + cr[i]!;
      if (dx * dx + dy * dy <= rr * rr) hits[n++] = i;
    }
    return this.emitSorted(n, out);
  }

  overlapAabb(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    out: EntityId[] = [],
  ): EntityId[] {
    if (!Number.isFinite(minX + minY + maxX + maxY)) {
      throw new Error("[physics2d] CircleIndex2D.overlapAabb: bounds must be finite");
    }
    if (minX > maxX || minY > maxY) {
      throw new Error(
        `[physics2d] CircleIndex2D.overlapAabb: invalid bounds [${minX}, ${minY}]..[${maxX}, ${maxY}]`,
      );
    }
    out.length = 0;
    if (this.count === 0) return out;
    this.ensureBuilt(0, false);
    const { grid, hits, radius: cr, x: cx, y: cy } = this;
    grid.collect(minX, minY, maxX, maxY, 0, 0);
    let n = 0;
    for (let k = 0; k < grid.foundCount; k++) {
      const i = grid.found[k]!;
      const px = cx[i]!;
      const py = cy[i]!;
      const nx = px < minX ? minX : px > maxX ? maxX : px;
      const ny = py < minY ? minY : py > maxY ? maxY : py;
      const dx = px - nx;
      const dy = py - ny;
      const r = cr[i]!;
      if (dx * dx + dy * dy <= r * r) hits[n++] = i;
    }
    return this.emitSorted(n, out);
  }

  /** Circles touched by a circle of `radius` swept along the segment `(x0, y0)` -> `(x1, y1)`. */
  overlapSegment(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    radius: number,
    out: EntityId[] = [],
  ): EntityId[] {
    if (!Number.isFinite(x0 + y0 + x1 + y1 + radius)) {
      throw new Error("[physics2d] CircleIndex2D.overlapSegment: arguments must be finite");
    }
    if (radius < 0) {
      throw new Error(
        `[physics2d] CircleIndex2D.overlapSegment: radius must be >= 0, got ${radius}`,
      );
    }
    out.length = 0;
    if (this.count === 0) return out;
    this.ensureBuilt(0, false);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const lenSq = dx * dx + dy * dy;
    const { grid, hits, radius: cr, x: cx, y: cy } = this;
    grid.collect(x0 - radius, y0 - radius, x0 + radius, y0 + radius, dx, dy);
    let n = 0;
    for (let k = 0; k < grid.foundCount; k++) {
      const i = grid.found[k]!;
      const px = cx[i]! - x0;
      const py = cy[i]! - y0;
      let t = lenSq > 0 ? (px * dx + py * dy) / lenSq : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = px - dx * t;
      const qy = py - dy * t;
      const rr = radius + cr[i]!;
      if (qx * qx + qy * qy <= rr * rr) hits[n++] = i;
    }
    return this.emitSorted(n, out);
  }

  /**
   * Nearest circle whose surface is within `maxDistance` of `(x, y)` (minimising `distance(center, point) - radius`,
   * ties broken by smallest `entitySlot`).
   */
  nearest(
    x: number,
    y: number,
    maxDistance: number,
    filter?: (entity: EntityId) => boolean,
  ): EntityId | null {
    if (!Number.isFinite(x + y + maxDistance)) {
      throw new Error("[physics2d] CircleIndex2D.nearest: arguments must be finite");
    }
    if (maxDistance < 0) {
      throw new Error(
        `[physics2d] CircleIndex2D.nearest: maxDistance must be >= 0, got ${maxDistance}`,
      );
    }
    if (this.count === 0) return null;
    this.ensureBuilt(0, false);
    const { entities, grid, radius: cr, x: cx, y: cy } = this;
    grid.collect(x - maxDistance, y - maxDistance, x + maxDistance, y + maxDistance, 0, 0);
    let bestIndex = -1;
    let bestDist = maxDistance;
    for (let k = 0; k < grid.foundCount; k++) {
      const i = grid.found[k]!;
      const dx = cx[i]! - x;
      const dy = cy[i]! - y;
      const r = cr[i]!;
      const limit = maxDistance + r;
      const d2 = dx * dx + dy * dy;
      if (d2 > limit * limit) continue;
      const d = Math.sqrt(d2) - r;
      if (d > bestDist || (d === bestDist && bestIndex >= 0 && i >= bestIndex)) continue;
      const entity = entities[i]! as EntityId;
      if (filter && !filter(entity)) continue;
      bestDist = d;
      bestIndex = i;
    }
    return bestIndex < 0 ? null : (entities[bestIndex]! as EntityId);
  }

  /**
   * Visits every pair of circles within `margin` of each other once, with `entitySlot(a) < entitySlot(b)` in ascending
   * `(slotA, slotB)` order.
   */
  forEachPair(visit: (a: EntityId, b: EntityId) => void, margin = 0): void {
    if (!Number.isFinite(margin) || margin < 0) {
      throw new Error(`[physics2d] CircleIndex2D.forEachPair: margin must be >= 0, got ${margin}`);
    }
    if (this.count < 2) return;
    this.ensureBuilt(margin, true);
    const { entities, grid, movable, radius: cr, x: cx, y: cy } = this;
    grid.findPairs(movable);
    for (let k = 0; k < grid.pairCount; k++) {
      const packed = grid.pairs[k]!;
      const i = packed >>> 16;
      const j = packed & 0xffff;
      const dx = cx[j]! - cx[i]!;
      const dy = cy[j]! - cy[i]!;
      const rr = cr[i]! + cr[j]! + margin;
      if (dx * dx + dy * dy <= rr * rr) {
        visit(entities[i]! as EntityId, entities[j]! as EntityId);
      }
    }
  }

  private write(i: number, entity: EntityId, x: number, y: number, r: number): void {
    this.entities[i] = entity;
    this.x[i] = x;
    this.y[i] = y;
    this.radius[i] = r;
    this.minX[i] = x - r;
    this.minY[i] = y - r;
    this.maxX[i] = x + r;
    this.maxY[i] = y + r;
  }

  private ensureBuilt(pad: number, requireFresh: boolean): void {
    const stale =
      this.dirty ||
      this.builtPad !== pad ||
      (requireFresh ? this.grid.looseCount > 0 : this.grid.looseCount > MAX_LOOSE);
    if (!stale) return;
    this.sortBySlot();
    this.grid.build(this.count, pad);
    this.builtPad = pad;
    this.dirty = false;
  }

  /** Ensures dense indices `0..count - 1` run in ascending `entitySlot` order. */
  private sortBySlot(): void {
    const n = this.count;
    if (n <= 1) return;
    const { entities } = this;
    let sorted = true;
    let prev = entitySlot(entities[0]! as EntityId);
    for (let i = 1; i < n; i++) {
      const slot = entitySlot(entities[i]! as EntityId);
      if (slot < prev) {
        sorted = false;
        break;
      }
      prev = slot;
    }
    if (sorted) return;

    const { order, radius, scratchEntities, scratchRadius, scratchX, scratchY, slotToIndex, x, y } =
      this;
    for (let i = 0; i < n; i++) order[i] = i;
    order
      .subarray(0, n)
      .sort((a, b) => entitySlot(entities[a]! as EntityId) - entitySlot(entities[b]! as EntityId));
    for (let i = 0; i < n; i++) {
      const from = order[i]!;
      scratchEntities[i] = entities[from]!;
      scratchX[i] = x[from]!;
      scratchY[i] = y[from]!;
      scratchRadius[i] = radius[from]!;
    }
    for (let i = 0; i < n; i++) {
      const e = scratchEntities[i]! as EntityId;
      this.write(i, e, scratchX[i]!, scratchY[i]!, scratchRadius[i]!);
      slotToIndex[entitySlot(e)] = i;
    }
  }

  private emitSorted(n: number, out: EntityId[]): EntityId[] {
    const { entities, hits } = this;
    if (n > 1) {
      if (n <= 16) {
        for (let i = 1; i < n; i++) {
          const v = hits[i]!;
          let j = i - 1;
          while (j >= 0 && hits[j]! > v) {
            hits[j + 1] = hits[j]!;
            j--;
          }
          hits[j + 1] = v;
        }
      } else {
        hits.subarray(0, n).sort();
      }
    }
    for (let i = 0; i < n; i++) out.push(entities[hits[i]!]! as EntityId);
    return out;
  }

  private ensureSlotCapacity(slot: number): void {
    if (slot < this.slotToIndex.length) return;
    let size = this.slotToIndex.length;
    while (size <= slot) size *= 2;
    const grown = new Int32Array(Math.min(MAX_CAPACITY + 1, size)).fill(-1);
    grown.set(this.slotToIndex);
    this.slotToIndex = grown;
  }

  private grow(nextCapacity: number): void {
    const copyFloat = (old: Float64Array) => {
      const next = new Float64Array(nextCapacity);
      next.set(old);
      return next;
    };
    const nextEntities = new Uint32Array(nextCapacity);
    nextEntities.set(this.entities);
    this.entities = nextEntities;
    this.x = copyFloat(this.x);
    this.y = copyFloat(this.y);
    this.radius = copyFloat(this.radius);
    this.minX = copyFloat(this.minX);
    this.minY = copyFloat(this.minY);
    this.maxX = copyFloat(this.maxX);
    this.maxY = copyFloat(this.maxY);
    this.movable = new Uint8Array(nextCapacity).fill(1);
    this.hits = new Uint16Array(nextCapacity);
    this.order = new Uint16Array(nextCapacity);
    this.scratchEntities = new Uint32Array(nextCapacity);
    this.scratchX = new Float64Array(nextCapacity);
    this.scratchY = new Float64Array(nextCapacity);
    this.scratchRadius = new Float64Array(nextCapacity);
    this.capacity = nextCapacity;
  }
}
