import { defineRawResource, entitySlot, type EntityId, type World } from "@takten/ecs";

/** The number of rows. */
const HEADER_WORDS = 1;
/** Owner, cx, cy, source << 1 | whether it is marked, hash of the shapes. */
const ROW_WORDS = 5;

export interface ChunkKey {
  readonly owner: EntityId;
  readonly cx: number;
  readonly cy: number;
}

/** The order of everything about chunks. */
export function compareChunks(a: ChunkKey, b: ChunkKey): number {
  return (
    entitySlot(a.owner) - entitySlot(b.owner) || a.owner - b.owner || a.cy - b.cy || a.cx - b.cx
  );
}

/** In a sorted list of `count`. */
export function firstNotBefore(count: number, isBefore: (i: number) => boolean): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const i = (low + high) >> 1;
    if (isBefore(i)) low = i + 1;
    else high = i;
  }
  return low;
}

/** Which chunks of static ground are loaded, in order: all of it that is state. */
export class GroundTable {
  static define(maxChunks: number) {
    return defineRawResource("StaticGround2D", 4 * (HEADER_WORDS + maxChunks * ROW_WORDS));
  }

  private readonly words: Uint32Array;
  private readonly ints: Int32Array;
  private readonly capacity: number;

  constructor(
    private readonly world: World,
    def: ReturnType<typeof GroundTable.define>,
  ) {
    const { buffer, byteOffset, byteLength } = world.rawResource(def);
    this.words = new Uint32Array(buffer, byteOffset, byteLength / 4);
    this.ints = new Int32Array(buffer, byteOffset, byteLength / 4);
    this.capacity = (this.words.length - HEADER_WORDS) / ROW_WORDS;
  }

  get count(): number {
    return this.words[0]!;
  }

  get isFull(): boolean {
    return this.count === this.capacity;
  }

  owner(row: number): EntityId {
    return this.words[HEADER_WORDS + row * ROW_WORDS] as EntityId;
  }

  cx(row: number): number {
    return this.ints[HEADER_WORDS + row * ROW_WORDS + 1]!;
  }

  cy(row: number): number {
    return this.ints[HEADER_WORDS + row * ROW_WORDS + 2]!;
  }

  source(row: number): number {
    return this.words[HEADER_WORDS + row * ROW_WORDS + 3]! >>> 1;
  }

  /** Its shapes may be others than at the last commit. */
  isMarked(row: number): boolean {
    return (this.words[HEADER_WORDS + row * ROW_WORDS + 3]! & 1) !== 0;
  }

  /** At the last commit, 0 if it was not there yet. */
  hash(row: number): number {
    return this.words[HEADER_WORDS + row * ROW_WORDS + 4]!;
  }

  keyOf(row: number): ChunkKey {
    return { owner: this.owner(row), cx: this.cx(row), cy: this.cy(row) };
  }

  /** The first row that does not come before this chunk. */
  find(key: ChunkKey): number {
    return firstNotBefore(this.count, (row) => compareChunks(this.keyOf(row), key) < 0);
  }

  has(row: number, key: ChunkKey): boolean {
    return row < this.count && compareChunks(this.keyOf(row), key) === 0;
  }

  insert(row: number, { owner, cx, cy }: ChunkKey): void {
    const { count, words } = this;
    if (this.isFull) {
      throw new Error(
        `[physics2d] more than ${count} chunks of static ground; remove others first, or raise maxGroundChunks of physics2dPlugin`,
      );
    }
    const at = HEADER_WORDS + row * ROW_WORDS;
    this.world.markMutated();
    words.copyWithin(at + ROW_WORDS, at, HEADER_WORDS + count * ROW_WORDS);
    words.fill(0, at, at + ROW_WORDS);
    words[at] = owner;
    this.ints[at + 1] = cx;
    this.ints[at + 2] = cy;
    words[0] = count + 1;
  }

  remove(row: number): void {
    const { count, words } = this;
    const at = HEADER_WORDS + row * ROW_WORDS;
    const end = HEADER_WORDS + count * ROW_WORDS;
    this.world.markMutated();
    words.copyWithin(at, at + ROW_WORDS, end);
    words.fill(0, end - ROW_WORDS, end);
    words[0] = count - 1;
  }

  mark(row: number, source: number): void {
    this.world.markMutated();
    this.words[HEADER_WORDS + row * ROW_WORDS + 3] = (source << 1) | 1;
  }

  commit(row: number, hash: number): void {
    if (!this.isMarked(row) && this.hash(row) === hash) return;
    const at = HEADER_WORDS + row * ROW_WORDS;
    this.world.markMutated();
    this.words[at + 3] = this.source(row) << 1;
    this.words[at + 4] = hash;
  }

  /** Keeps the rows for which `keep` is true. */
  filter(keep: (row: number) => boolean): void {
    const { count, words } = this;
    let kept = 0;
    for (let row = 0; row < count; row++) {
      if (!keep(row)) continue;
      const from = HEADER_WORDS + row * ROW_WORDS;
      if (kept !== row) {
        this.world.markMutated();
        words.copyWithin(HEADER_WORDS + kept * ROW_WORDS, from, from + ROW_WORDS);
      }
      kept++;
    }
    if (kept === count) return;
    this.world.markMutated();
    words.fill(0, HEADER_WORDS + kept * ROW_WORDS, HEADER_WORDS + count * ROW_WORDS);
    words[0] = kept;
  }
}
