import {
  plainExternalBytes,
  type ArenaBuffer,
  type SnapshotReport,
  type SnapshotTableReport,
} from "./arena";
import { EcsError } from "./types";
import {
  captureSnapshotSlot,
  inspectWorldSnapshot,
  restoreWorld,
  snapshotArena,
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

export interface SnapshotRingOptions {
  readonly storage: "full" | "pages";
  readonly maxBytes: number;
}

export interface SnapshotRingStats {
  readonly count: number;
  readonly logicalBytes: number;
  readonly residentBytes: number;
  readonly scratchBytes: number;
  readonly sharedPages: number;
  readonly peakBytes: number;
}

const PAGE_BYTES = 4096;
const REFERENCE_BYTES = 8;
const COUNT_BYTES = Uint32Array.BYTES_PER_ELEMENT;

// The first word counts owners. The remaining words are immutable, including NaN payloads.
interface Page {
  readonly words: Uint32Array;
  readonly bytes: Uint8Array;
}

interface PagedImage {
  readonly pages: Page[];
  readonly length: number;
}

type Image = SnapshotSlot | PagedImage;

function samePage(page: Page, source: Uint32Array, offset: number, length: number): boolean {
  if (page.bytes.length !== length) return false;
  const words = page.words;
  for (let i = 1; i < words.length; i++) {
    if (words[i] !== source[offset + i - 1]) return false;
  }
  return true;
}

function copyImage(image: Image, target: Uint8Array): number {
  if (target.byteLength < image.length) {
    throw new EcsError(
      "SNAPSHOT_MISMATCH",
      `Snapshot needs ${image.length} bytes, target has ${target.byteLength}`,
    );
  }
  if ("pages" in image) {
    let at = 0;
    for (const page of image.pages) {
      target.set(page.bytes, at);
      at += page.bytes.length;
    }
  } else target.set(image.snapshot);
  return image.length;
}

/**
 * Local history keeps raw NaN bits. Export portable checkpoints with world.snapshot().
 * A paged image owns a flat list of immutable pages, never a chain of deltas.
 */
export class SnapshotRing {
  private readonly arenaByteLength: number;
  private readonly layoutHash: number;
  private readonly slots: (Image | undefined)[];
  private readonly ticks: Uint32Array;
  private head = 0;
  private storedCount = 0;
  private scratch: Uint8Array = EMPTY_BYTES;
  private pageBytes = 0;
  private sharedPages = 0;
  private peak = 0;
  private readonly storage: "full" | "pages";
  private readonly maxBytes: number;

  constructor(
    world: World,
    readonly capacity: number,
    options?: SnapshotRingOptions,
  ) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new EcsError(
        "INVALID_CONFIG",
        `SnapshotRing capacity must be a positive integer, got ${capacity}`,
      );
    }
    this.storage = options?.storage ?? "full";
    this.maxBytes = options?.maxBytes ?? Number.MAX_SAFE_INTEGER;
    if (
      !Number.isSafeInteger(this.maxBytes) ||
      this.maxBytes < 0 ||
      (this.storage !== "full" && this.storage !== "pages")
    ) {
      throw new EcsError(
        "INVALID_CONFIG",
        "SnapshotRing requires full or pages storage and a nonnegative integer maxBytes",
      );
    }
    this.arenaByteLength = world.arenaByteLength;
    this.layoutHash = world.layoutHash;
    this.assertBudget(this.indexBytes);
    this.peak = this.indexBytes;
    this.slots = Array.from({ length: capacity });
    this.ticks = new Uint32Array(capacity);
  }

  private get indexBytes(): number {
    // Per slot: tick, length and reference to the backing image.
    return this.capacity * (2 * COUNT_BYTES + REFERENCE_BYTES);
  }

  private assertBudget(required: number): void {
    if (required > this.maxBytes) {
      throw new EcsError(
        "CAPACITY_EXCEEDED",
        `SnapshotRing requires ${required} bytes, available ${this.maxBytes}`,
        {
          capacity: {
            name: "SnapshotRing",
            kind: "resource",
            unit: "bytes",
            required,
            capacity: this.maxBytes,
            available: this.maxBytes,
          },
        },
      );
    }
  }

  get count(): number {
    return this.storedCount;
  }

  /** Image storage, excluding the ring index and reusable scratch. */
  get byteLength(): number {
    if (this.storage === "pages") return this.pageBytes;
    let total = 0;
    for (const slot of this.slots) if (slot && "room" in slot) total += slot.room.byteLength;
    return total;
  }

  stats(): SnapshotRingStats {
    let logicalBytes = 0;
    for (let age = 1; age <= this.count; age++)
      logicalBytes += this.slots[this.indexAtAge(age)]!.length;
    return {
      count: this.count,
      logicalBytes,
      residentBytes: this.indexBytes + this.byteLength + this.scratch.byteLength,
      scratchBytes: this.scratch.byteLength,
      sharedPages: this.sharedPages,
      peakBytes: this.peak,
    };
  }

  get latestTick(): number {
    return this.count === 0 ? -1 : this.ticks[this.indexAtAge(1)]!;
  }

  private stagePages(arena: ArenaBuffer, length: number): PagedImage {
    const prior = this.count ? this.slots[this.indexAtAge(1)] : undefined;
    const previous = prior && "pages" in prior ? prior.pages : undefined;
    const count = Math.ceil(length / PAGE_BYTES);
    const tableBytes = count * REFERENCE_BYTES;
    const resident = this.indexBytes + this.pageBytes + this.scratch.byteLength;
    const grow = length > this.scratch.byteLength;
    const staged = resident + tableBytes + (grow ? length : 0);
    this.assertBudget(staged);
    const scratch = grow ? new Uint8Array(length) : this.scratch;
    arena.copyPrepared(scratch, length);
    const source = new Uint32Array(scratch.buffer, 0, length / 4);
    const pages: Page[] = [];
    pages.length = count;
    let added = 0;
    for (let i = 0; i < count; i++) {
      const at = i * PAGE_BYTES;
      const size = Math.min(PAGE_BYTES, length - at);
      const page = previous?.[i];
      if (page && samePage(page, source, at / 4, size)) pages[i] = page;
      else added += size + COUNT_BYTES;
    }
    this.assertBudget(staged + added);
    // No live reference changes until all allocations have succeeded.
    for (let i = 0; i < count; i++) {
      if (pages[i]) continue;
      const at = i * PAGE_BYTES;
      const size = Math.min(PAGE_BYTES, length - at);
      const words = new Uint32Array(1 + size / 4);
      const data = new Uint8Array(words.buffer, COUNT_BYTES);
      data.set(scratch.subarray(at, at + size));
      pages[i] = { words, bytes: data };
    }
    for (const page of pages) {
      if (++page.words[0]! === 2) this.sharedPages++;
    }
    this.pageBytes += tableBytes + added;
    this.peak = Math.max(this.peak, staged + added);
    this.scratch = scratch;
    return { pages, length };
  }

  private release(index: number): void {
    const image = this.slots[index];
    if (!image || !("pages" in image)) return;
    this.pageBytes -= image.pages.length * REFERENCE_BYTES;
    for (const page of image.pages) {
      const refs = --page.words[0]!;
      if (refs === 1) this.sharedPages--;
      if (refs === 0) this.pageBytes -= page.words.byteLength;
    }
    this.slots[index] = undefined;
  }

  capture(world: World): SnapshotEntry {
    if (world.arenaByteLength !== this.arenaByteLength) {
      throw new EcsError(
        "SNAPSHOT_MISMATCH",
        `SnapshotRing was made for an Arena of ${this.arenaByteLength} bytes, this World has one of ${world.arenaByteLength}`,
      );
    }
    if (world.layoutHash !== this.layoutHash) {
      throw new EcsError(
        "SNAPSHOT_MISMATCH",
        `SnapshotRing requires layout ${this.layoutHash}, received ${world.layoutHash}. Regenerate history with this build.`,
      );
    }
    const slotIndex = this.head;
    const arena = snapshotArena(world);
    const byteLength = arena.measure();
    if (this.storage === "pages") {
      const image = this.stagePages(arena, byteLength);
      this.release(slotIndex);
      this.slots[slotIndex] = image;
    } else {
      const old = this.slots[slotIndex];
      let room = old && "room" in old ? old.room : EMPTY_BYTES;
      let peak = this.peak;
      if (room.byteLength < byteLength) {
        const required = this.indexBytes + this.byteLength + byteLength;
        this.assertBudget(required);
        peak = Math.max(peak, required);
        room = new Uint8Array(byteLength);
      }
      arena.copyPrepared(room, byteLength);
      const snapshot = room.byteLength === byteLength ? room : room.subarray(0, byteLength);
      this.slots[slotIndex] = { room, snapshot, length: byteLength };
      this.peak = peak;
    }
    const tick = world.tick;
    this.ticks[slotIndex] = tick;
    this.head = (slotIndex + 1) % this.capacity;
    if (this.storedCount < this.capacity) this.storedCount++;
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

  copyInto(tick: number, target: Uint8Array): number | undefined {
    const age = this.findAgeByTick(tick);
    if (!age) return undefined;
    return copyImage(
      this.slots[this.indexAtAge(age)]!,
      plainExternalBytes(target, undefined, "snapshot"),
    );
  }

  getBuffer(tick: number): Uint8Array | undefined {
    const age = this.findAgeByTick(tick);
    if (!age) return undefined;
    const image = this.slots[this.indexAtAge(age)]!;
    if ("room" in image) return slotView(image);
    const result = new Uint8Array(image.length);
    copyImage(image, result);
    return result;
  }

  restore(world: World, tick: number): boolean {
    const age = this.findAgeByTick(tick);
    if (!age) return false;
    const idx = this.indexAtAge(age);
    const image = this.slots[idx]!;
    const bytes =
      "pages" in image ? this.scratch.subarray(0, copyImage(image, this.scratch)) : image.snapshot;
    const head = this.head;
    const storedCount = this.storedCount;
    const before = world.restoreCount;
    this.head = (idx + 1) % this.capacity;
    this.storedCount -= age - 1;
    try {
      restoreWorld(world, bytes);
    } finally {
      if (world.restoreCount === before) {
        this.head = head;
        this.storedCount = storedCount;
      } else if (this.storage === "pages") {
        // Observers may already have cleared or recaptured the new branch.
        for (let i = this.count; i < this.capacity; i++) this.release(this.indexAtAge(i + 1));
      }
    }
    return true;
  }

  restoreLatest(world: World): boolean {
    return this.count > 0 && this.restore(world, this.latestTick);
  }

  clear(): void {
    this.slots.fill(undefined);
    this.pageBytes = this.sharedPages = 0;
    this.scratch = EMPTY_BYTES;
    this.head = 0;
    this.storedCount = 0;
  }
}
