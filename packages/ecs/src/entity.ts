import type { ArenaBuffer, ArenaLayout } from "./arena";
import {
  EcsError,
  GEN_MASK,
  MAX_CAPACITY,
  NULL_ENTITY,
  SLOT_MASK,
  entitySlot,
  makeEntityId,
  type EntityId,
} from "./types";

const HDR_TICK = 0;
const HDR_ALIVE_COUNT = 1;
const HDR_FREE_TOP = 2;
const HDR_NEXT_FRESH = 3;
const HDR_RNG_OFFSET = 4;
const HDR_LAYOUT_HASH = 8;
const HDR_RETIRED = 9;
const HDR_WORD_COUNT = 10;

/** Byte offsets from the header start. */
export const HDR_TICK_BYTE_OFFSET = HDR_TICK * 4;
export const HDR_LAYOUT_HASH_BYTE_OFFSET = HDR_LAYOUT_HASH * 4;
export const HDR_USED_SLOTS_BYTE_OFFSET = HDR_NEXT_FRESH * 4;

export interface EntityIndexOffsets {
  readonly headerOffset: number;
  readonly generationsOffset: number;
  readonly freeListOffset: number;
  readonly aliveBitsOffset: number;
  readonly pendingDestroyBitsOffset: number;
}

export function planEntityIndex(layout: ArenaLayout, maxEntities: number): EntityIndexOffsets {
  if (!Number.isInteger(maxEntities) || maxEntities < 1 || maxEntities > MAX_CAPACITY) {
    throw new EcsError(
      "INVALID_CONFIG",
      `maxEntities must be an integer in [1, ${MAX_CAPACITY}], got ${maxEntities}`,
    );
  }
  const slotCount = maxEntities + 1;
  const wordCount = (slotCount + 31) >>> 5;
  return {
    headerOffset: layout.reserve(HDR_WORD_COUNT * 4, 8),
    generationsOffset: layout.reserve(slotCount * 2, 4),
    freeListOffset: layout.reserve(maxEntities * 2, 4),
    aliveBitsOffset: layout.reserve(wordCount * 4, 4),
    pendingDestroyBitsOffset: layout.reserve(wordCount * 4, 4),
  };
}

/**
 * Arena-backed 30-bit Smi EntityIndex with generation tracking, LIFO slot recycling,
 * and separate `aliveBits` / `pendingDestroyBits` bitsets for step-stable two-phase destruction.
 *
 * A slot that has used its last generation is retired instead of recycled, so an id is never
 * issued twice and a stale id never compares alive again. A World therefore spawns at most
 * `maxEntities * GEN_MASK` entities in its lifetime.
 */
export class EntityIndex {
  readonly maxEntities: number;
  readonly slotCount: number;
  readonly wordCount: number;
  readonly header: Uint32Array;
  readonly rngState: Uint32Array;
  readonly generations: Uint16Array;
  readonly freeList: Uint16Array;
  readonly aliveBits: Uint32Array;
  readonly pendingDestroyBits: Uint32Array;

  /**
   * Non-Arena monotonic counters for O(1) query cache invalidation.
   * `aliveVersion` changes on spawn/release; `pendingVersion` changes whenever a live entity
   * becomes pending-destroy. Queries with at least one required component ignore `aliveVersion`
   * because component bits are always a subset of alive bits.
   */
  aliveVersion = 0;
  pendingVersion = 0;
  /**
   * Non-Arena release clock: `releasedAt[slot]` is the `releaseSeq` value of the slot's latest
   * release. A running query loop compares it with the clock at loop start to tell that a slot
   * was freed (and possibly reused by another entity) since the loop began.
   */
  releaseSeq = 0;
  readonly releasedAt: Float64Array;

  constructor(arena: ArenaBuffer, offsets: EntityIndexOffsets, maxEntities: number) {
    this.maxEntities = maxEntities;
    this.releasedAt = new Float64Array(maxEntities + 1);
    this.slotCount = maxEntities + 1;
    this.wordCount = (this.slotCount + 31) >>> 5;

    this.header = arena.u32(offsets.headerOffset, HDR_WORD_COUNT);
    this.rngState = arena.u32(offsets.headerOffset + HDR_RNG_OFFSET * 4, 4);
    this.generations = arena.u16(offsets.generationsOffset, this.slotCount);
    this.freeList = arena.u16(offsets.freeListOffset, maxEntities);
    this.aliveBits = arena.u32(offsets.aliveBitsOffset, this.wordCount);
    this.pendingDestroyBits = arena.u32(offsets.pendingDestroyBitsOffset, this.wordCount);

    this.header[HDR_TICK] = 0;
    this.header[HDR_ALIVE_COUNT] = 0;
    this.header[HDR_FREE_TOP] = 0;
    this.header[HDR_RETIRED] = 0;
    this.header[HDR_NEXT_FRESH] = 1;

    // Generations start at 1 for all valid slots so live entities never collide with NULL_ENTITY (0).
    this.generations.fill(1, 1);
  }

  /** Fingerprint of the World's Arena layout, stored in the header so `restore()` can verify it. */
  set layoutHash(value: number) {
    this.header[HDR_LAYOUT_HASH] = value;
  }

  get tick(): number {
    return this.header[HDR_TICK] as number;
  }

  advanceTick(): number {
    const next = ((this.header[HDR_TICK] as number) + 1) >>> 0;
    this.header[HDR_TICK] = next;
    return next;
  }

  /**
   * One past the highest slot ever handed out. Slots at or above it have never held an entity,
   * so their rows in every dense column are still all-zero.
   */
  get usedSlotCount(): number {
    return this.header[HDR_NEXT_FRESH] as number;
  }

  get aliveCount(): number {
    return this.header[HDR_ALIVE_COUNT] as number;
  }

  assertSpawnCapacity(count: number): void {
    const required = this.aliveCount + (this.header[HDR_RETIRED] as number) + count;
    if (required > this.maxEntities) throw this.capacityError(required);
  }

  private capacityError(required: number): EcsError {
    const retired = this.header[HDR_RETIRED] as number;
    return new EcsError(
      "CAPACITY_EXCEEDED",
      retired === 0
        ? `Entity capacity (${this.maxEntities}) exceeded while spawning`
        : `Entity capacity (${this.maxEntities}) exceeded while spawning: ${retired} slot(s) are retired after ${GEN_MASK} entities each`,
      {
        capacity: {
          kind: "entities",
          name: "entities",
          required,
          available: this.maxEntities,
          capacity: this.maxEntities,
          unit: "count",
        },
      },
    );
  }

  spawn(): EntityId {
    let slot: number;
    const freeTop = this.header[HDR_FREE_TOP] as number;
    if (freeTop > 0) {
      const nextTop = freeTop - 1;
      slot = this.freeList[nextTop] as number;
      this.freeList[nextTop] = 0;
      this.header[HDR_FREE_TOP] = nextTop;
    } else {
      slot = this.header[HDR_NEXT_FRESH] as number;
      if (slot > this.maxEntities) throw this.capacityError(this.maxEntities + 1);
      this.header[HDR_NEXT_FRESH] = slot + 1;
    }

    const wordIdx = slot >>> 5;
    const bit = 1 << (slot & 31);
    this.aliveBits[wordIdx] = ((this.aliveBits[wordIdx] as number) | bit) >>> 0;
    this.pendingDestroyBits[wordIdx] = ((this.pendingDestroyBits[wordIdx] as number) & ~bit) >>> 0;
    this.header[HDR_ALIVE_COUNT] = (this.header[HDR_ALIVE_COUNT] as number) + 1;
    this.aliveVersion++;

    return makeEntityId(slot, this.generations[slot] as number);
  }

  isSlotAlive(slot: number): boolean {
    if (slot <= 0 || slot > this.maxEntities) return false;
    return (((this.aliveBits[slot >>> 5] as number) >>> (slot & 31)) & 1) !== 0;
  }

  isSlotPendingDestroy(slot: number): boolean {
    if (slot <= 0 || slot > this.maxEntities) return false;
    return (((this.pendingDestroyBits[slot >>> 5] as number) >>> (slot & 31)) & 1) !== 0;
  }

  /**
   * Exact handle check: the slot is alive and `eid` is bit-identical to the handle currently
   * issued for it, so stale generations and garbage values (high bits, floats) are all rejected.
   */
  isAlive(eid: EntityId): boolean {
    const slot = eid & SLOT_MASK;
    if (slot === 0 || slot > this.maxEntities) return false;
    if ((((this.aliveBits[slot >>> 5] as number) >>> (slot & 31)) & 1) === 0) return false;
    return makeEntityId(slot, this.generations[slot] as number) === eid;
  }

  isPendingDestroy(eid: EntityId): boolean {
    if (!this.isAlive(eid)) return false;
    return this.isSlotPendingDestroy(entitySlot(eid));
  }

  isActive(eid: EntityId): boolean {
    if (!this.isAlive(eid)) return false;
    return !this.isSlotPendingDestroy(entitySlot(eid));
  }

  markPendingDestroy(eid: EntityId): boolean {
    return this.isAlive(eid) && this.markSlotPendingDestroy(entitySlot(eid));
  }

  markSlotPendingDestroy(slot: number): boolean {
    const wordIdx = slot >>> 5;
    const bit = 1 << (slot & 31);
    const prev = this.pendingDestroyBits[wordIdx] as number;
    if ((prev & bit) !== 0) return false;
    this.pendingDestroyBits[wordIdx] = (prev | bit) >>> 0;
    this.pendingVersion++;
    return true;
  }

  releaseSlot(slot: number): void {
    const wordIdx = slot >>> 5;
    const bit = 1 << (slot & 31);
    this.aliveBits[wordIdx] = ((this.aliveBits[wordIdx] as number) & ~bit) >>> 0;
    this.pendingDestroyBits[wordIdx] = ((this.pendingDestroyBits[wordIdx] as number) & ~bit) >>> 0;

    const currentGen = this.generations[slot] as number;
    if (currentGen >= GEN_MASK) {
      // Out of generations: recycling it would hand out an id this slot has issued before.
      this.header[HDR_RETIRED] = (this.header[HDR_RETIRED] as number) + 1;
    } else {
      this.generations[slot] = currentGen + 1;
      const freeTop = this.header[HDR_FREE_TOP] as number;
      this.freeList[freeTop] = slot;
      this.header[HDR_FREE_TOP] = freeTop + 1;
    }
    this.header[HDR_ALIVE_COUNT] = (this.header[HDR_ALIVE_COUNT] as number) - 1;
    this.aliveVersion++;
    this.releasedAt[slot] = ++this.releaseSeq;
  }

  entityAtSlot(slot: number): EntityId {
    if (!this.isSlotAlive(slot)) return NULL_ENTITY;
    return makeEntityId(slot, this.generations[slot] as number);
  }
}
