import type { SnapshotReport, SnapshotTableReport } from "./arena";
import { EcsError } from "./types";
import {
  captureSnapshotSlot,
  inspectWorldSnapshot,
  restoreWorld,
  type SnapshotSlot,
  type World,
} from "./world";

export type { SnapshotReport, SnapshotTableReport };

/**
 * Measures the exact byte breakdown of `world.snapshot()` without mutating the Arena or RNG.
 * `report.fixedBytes + sum(report.tables[i].bytes)` equals `report.totalBytes` and `world.snapshotByteLength`.
 */
export function inspectSnapshot(world: World): SnapshotReport {
  return inspectWorldSnapshot(world);
}

const EMPTY_BYTES = new Uint8Array(0);

/**
 * A separate view of the slot's snapshot. When `room.byteLength === 0` (either never captured, or
 * its memory was transferred away — valid snapshots always include a fixed header so their length
 * is > 0), returns a fresh empty view instead of sharing `EMPTY_BYTES`; `world.restore()` rejects
 * it as `SNAPSHOT_MISMATCH`.
 */
function slotView(slot: SnapshotSlot): Uint8Array {
  return slot.room.byteLength === 0 ? new Uint8Array(0) : slot.room.subarray(0, slot.length);
}

export interface SnapshotEntry {
  readonly tick: number;
  readonly byteLength: number;
  readonly slotIndex: number;
}

/** Memory for one snapshot after another. It is replaced only when the state has outgrown it. */
export class SnapshotBuffer {
  private readonly slot: SnapshotSlot = {
    room: EMPTY_BYTES,
    snapshot: EMPTY_BYTES,
    length: 0,
  };

  /** The last snapshot, until the next `capture`. Returns a separate view over the private backing. */
  get bytes(): Uint8Array {
    return slotView(this.slot);
  }

  /** The memory it takes: the longest snapshot so far, with some room to grow. */
  get byteLength(): number {
    return this.slot.room.byteLength;
  }

  /** `world.snapshot()` into this memory. If that throws, the last snapshot is still there. */
  capture(world: World, options?: { readonly canonicalNaN?: boolean }): Uint8Array {
    captureSnapshotSlot(world, this.slot, options?.canonicalNaN !== false);
    return this.slot.room.subarray(0, this.slot.length);
  }
}

/**
 * Circular buffer of snapshots for rollback. Each slot gets its memory on its first capture and keeps it: once every
 * slot has had a state of the usual size, captures reuse it.
 *
 * The buffers are raw copies for rollback on this machine: NaN bit patterns are not unified, so
 * compare states across machines with `world.stateHash()` or `world.snapshot()`, not with
 * `getBuffer()` bytes.
 *
 * Restoring to tick `T` discards every snapshot captured after the restored one: they belong to
 * the timeline that the rollback just abandoned and must not be restorable afterwards. A restore
 * checks the slot like `world.restore()` does, since `getBuffer()` views can be written to.
 */
export class SnapshotRing {
  readonly capacity: number;
  private readonly arenaByteLength: number;
  private readonly slots: SnapshotSlot[];
  private readonly ticks: Uint32Array;
  private head = 0;
  private storedCount = 0;

  constructor(world: World, capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new EcsError(
        "INVALID_CONFIG",
        `SnapshotRing capacity must be a positive integer, got ${capacity}`,
      );
    }
    this.capacity = capacity;
    this.arenaByteLength = world.arenaByteLength;
    this.slots = Array.from({ length: capacity }, (): SnapshotSlot => ({
      room: EMPTY_BYTES,
      snapshot: EMPTY_BYTES,
      length: 0,
    }));
    this.ticks = new Uint32Array(capacity);
  }

  get count(): number {
    return this.storedCount;
  }

  /** The memory that all slots take. */
  get byteLength(): number {
    return this.slots.reduce((sum, slot) => sum + slot.room.byteLength, 0);
  }

  /** Tick of the newest stored snapshot, or `-1` when the ring is empty. */
  get latestTick(): number {
    if (this.storedCount === 0) return -1;
    return this.ticks[(this.head - 1 + this.capacity) % this.capacity] as number;
  }

  capture(world: World): SnapshotEntry {
    if (world.arenaByteLength !== this.arenaByteLength) {
      throw new EcsError(
        "SNAPSHOT_MISMATCH",
        `SnapshotRing was made for an Arena of ${this.arenaByteLength} bytes, this World has one of ${world.arenaByteLength}`,
      );
    }
    const slotIndex = this.head;
    const byteLength = captureSnapshotSlot(world, this.slots[slotIndex] as SnapshotSlot, false);

    const tick = world.tick;
    this.ticks[slotIndex] = tick;
    this.head = (slotIndex + 1) % this.capacity;
    if (this.storedCount < this.capacity) {
      this.storedCount++;
    }
    return { tick, byteLength, slotIndex };
  }

  /** Age of the newest snapshot captured at `tick` (`1` = newest), or `0` when absent. */
  private findAgeByTick(tick: number): number {
    for (let age = 1; age <= this.storedCount; age++) {
      if ((this.ticks[this.indexAtAge(age)] as number) === tick) return age;
    }
    return 0;
  }

  private indexAtAge(age: number): number {
    return (this.head - age + this.capacity) % this.capacity;
  }

  has(tick: number): boolean {
    return this.findAgeByTick(tick) !== 0;
  }

  getBuffer(tick: number): Uint8Array | undefined {
    const age = this.findAgeByTick(tick);
    if (age === 0) return undefined;
    return slotView(this.slots[this.indexAtAge(age)] as SnapshotSlot);
  }

  /**
   * Restores the newest snapshot captured at `tick` and discards all snapshots captured after it.
   * Returns false (world untouched) when no snapshot of that tick is stored.
   */
  restore(world: World, tick: number): boolean {
    const age = this.findAgeByTick(tick);
    if (age === 0) return false;
    const idx = this.indexAtAge(age);
    // Dropped before the World calls any `onRestore`, which may use this ring; put back only if
    // the World rejected the restore and so called nothing.
    const head = this.head;
    const storedCount = this.storedCount;
    const restoresBefore = world.restoreCount;
    this.head = (idx + 1) % this.capacity;
    this.storedCount -= age - 1;
    try {
      restoreWorld(world, (this.slots[idx] as SnapshotSlot).snapshot);
    } catch (error) {
      if (world.restoreCount === restoresBefore) {
        this.head = head;
        this.storedCount = storedCount;
      }
      throw error;
    }
    return true;
  }

  restoreLatest(world: World): boolean {
    if (this.storedCount === 0) return false;
    restoreWorld(world, (this.slots[this.indexAtAge(1)] as SnapshotSlot).snapshot);
    return true;
  }

  clear(): void {
    this.head = 0;
    this.storedCount = 0;
  }
}
