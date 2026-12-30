import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";

import { CHUNK_CELLS, CHUNK_SIZE } from "./map";

/** Layer, position, cell. */
const WORDS = 3;

const positionWord = (x: number, y: number): number => ((y & 0xffff) << 16) | (x & 0xffff);

/** How many slots `maxEdits` changed cells need; a quarter stays free so that probing ends soon. */
export const slotsFor = (maxEdits: number): number => {
  let slots = 16;
  while (slots * 0.75 < maxEdits) slots *= 2;
  return slots;
};

export const overrideBytes = (maxEdits: number): number => (slotsFor(maxEdits) * WORDS + 2) * 4;

/**
 * Cells that differ from the authored map, as a hash table in the Arena. An erased cell is an entry that holds
 * `EMPTY`; a cell set back to what the map says has none.
 */
export class Overrides {
  private readonly words: Uint32Array;
  private readonly mask: number;

  /** The first two words are the count and padding. */
  constructor(
    private readonly world: World,
    bytes: Uint8Array,
    private readonly maxEdits: number,
  ) {
    this.words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    this.mask = slotsFor(maxEdits) - 1;
  }

  get count(): number {
    return this.words[0] as number;
  }

  set(layer: EntityId, x: number, y: number, cell: number): void {
    const { words } = this;
    const position = positionWord(x, y) >>> 0;
    let at = this.find(layer, position);
    if (words[at] === NULL_ENTITY) {
      if (this.count >= this.maxEdits) {
        throw new Error(
          `[tilemap] more than ${this.maxEdits} cells differ from their maps; raise maxEdits of tilemapPlugin`,
        );
      }
      this.world.markMutated();
      words[0] = this.count + 1;
      // Snapshot bytes must be independent of edit order. Keep each probe run ordered
      // by home slot (relative to the gap across wraparound), then by layer and cell.
      const home = this.home(layer, position);
      let gap = (at - 2) / WORDS;
      while (gap !== home) {
        const previous = (gap - 1) & this.mask;
        const from = 2 + previous * WORDS;
        const otherLayer = words[from]!;
        const otherPosition = words[from + 1]!;
        const otherHome = this.home(otherLayer, otherPosition);
        if (((gap - otherHome) & this.mask) > ((gap - home) & this.mask)) break;
        if (
          otherHome === home &&
          (otherLayer < layer || (otherLayer === layer && otherPosition < position))
        )
          break;
        words.copyWithin(at, from, from + WORDS);
        gap = previous;
        at = from;
      }
      words[at] = layer;
      words[at + 1] = position;
    } else {
      if (words[at + 2] === cell) return;
      this.world.markMutated();
    }
    words[at + 2] = cell;
  }

  delete(layer: EntityId, x: number, y: number): void {
    const at = this.find(layer, positionWord(x, y));
    if (this.words[at] !== NULL_ENTITY) this.remove(at);
  }

  deleteLayer(layer: EntityId): void {
    if (this.count === 0) return;
    const { words } = this;
    for (let at = 2; at < words.length;) {
      // Removing pulls a later entry into this place, so look at it again.
      if (words[at] === layer) this.remove(at);
      else at += WORDS;
    }
  }

  each(visit: (layer: EntityId, x: number, y: number, cell: number) => void): void {
    if (this.count === 0) return;
    const { words } = this;
    for (let at = 2; at < words.length; at += WORDS) {
      if (words[at] === NULL_ENTITY) continue;
      const position = words[at + 1] as number;
      visit(words[at] as EntityId, (position << 16) >> 16, position >> 16, words[at + 2] as number);
    }
  }

  /** The cells of a chunk with the changes of a layer; the same array if there are none. */
  applyTo(layer: EntityId, cx: number, cy: number, cells: Uint32Array): Uint32Array {
    if (this.count === 0) return cells;
    const { words } = this;
    let changed: Uint32Array | undefined;
    for (let i = 0; i < CHUNK_CELLS; i++) {
      const at = this.find(
        layer,
        positionWord(cx * CHUNK_SIZE + (i & 31), cy * CHUNK_SIZE + (i >> 5)),
      );
      if (words[at] === NULL_ENTITY) continue;
      changed ??= cells.slice();
      changed[i] = words[at + 2] as number;
    }
    return changed ?? cells;
  }

  private home(layer: number, position: number): number {
    let h = Math.imul(layer, 0x9e3779b1) ^ Math.imul(position, 0x85ebca77);
    h = Math.imul(h ^ (h >>> 15), 0xc2b2ae3d);
    return (h ^ (h >>> 13)) & this.mask;
  }

  /** Where the entry is, or the free place for it. */
  private find(layer: number, position: number): number {
    const { words, mask } = this;
    const wanted = position >>> 0;
    for (let i = this.home(layer, position); ; i = (i + 1) & mask) {
      const at = 2 + i * WORDS;
      if (words[at] === NULL_ENTITY) return at;
      if (words[at] === layer && words[at + 1] === wanted) return at;
    }
  }

  /** Closes the gap instead of leaving a marker, so the table never fills up with them. */
  private remove(removed: number): void {
    this.world.markMutated();
    const { words, mask } = this;
    let gap = (removed - 2) / WORDS;
    for (let i = (gap + 1) & mask; ; i = (i + 1) & mask) {
      const at = 2 + i * WORDS;
      if (words[at] === NULL_ENTITY) break;
      const home = this.home(words[at] as number, words[at + 1] as number);
      // It may move back only as far as its home.
      if (((i - home) & mask) < ((i - gap) & mask)) continue;
      words.copyWithin(2 + gap * WORDS, at, at + WORDS);
      gap = i;
    }
    words.fill(0, 2 + gap * WORDS, 2 + (gap + 1) * WORDS);
    words[0] = this.count - 1;
  }
}
