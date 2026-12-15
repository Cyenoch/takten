import type { Steps } from "./steps";
import { DX, DY, type Model } from "./wfcModel";

/** Support counts lowered between two pauses. */
const PROPAGATION_SLICE = 4096;
/** Cells, patterns of cells, and counts set up or copied between two pauses. */
export const CELL_SLICE = 1024;
const PATTERN_SLICE = 2 ** 15;
const COPY_SLICE = 2 ** 20;
/** Most patterns for bit sets. */
const BIT_PATTERNS = 256;

/** Cells of the wave, the patterns they may still have, and their neighbours. */
export interface Space {
  readonly model: Model;
  readonly width: number;
  readonly height: number;
  readonly cells: number;
  /** Per cell and side, the cell there or -1. */
  readonly neighbours: Int32Array;
}

/**
 * Why patterns are gone. From 0 on: `cell * 4 + side`, the cell whose patterns allow it no more and the side it is on from
 * there.
 */
export const EDGE = -1;
export const CHOSEN = -2;
export const TRIED = -3;
/** And those before it for further constraints. */
export const CONSTRAINT = -4;
/** And those before it: `allow` of cell 0, 1, ... of the output, then `edges` of them. */
export const ALLOWED = -1_000_000;

/** Every removed pattern in order, without those that were taken back. Only for `explainWfc`. */
export class Removals {
  readonly cells: number[] = [];
  readonly patterns: number[] = [];
  readonly causes: number[] = [];

  add(cell: number, pattern: number, cause: number): void {
    this.cells.push(cell);
    this.patterns.push(pattern);
    this.causes.push(cause);
  }

  get length(): number {
    return this.cells.length;
  }

  shorten(length: number): void {
    this.cells.length = this.patterns.length = this.causes.length = length;
  }

  copy(): Removals {
    const copy = new Removals();
    for (let i = 0; i < this.length; i++) {
      copy.add(this.cells[i] as number, this.patterns[i] as number, this.causes[i] as number);
    }
    return copy;
  }
}

/** The patterns every cell can still have, with everything needed to take changes back. */
export interface Domains {
  readonly sizes: Int32Array;
  readonly changed: ChangedCells;
  /** A cell that had no pattern left, and the side and cell it was narrowed from. */
  readonly conflict: { readonly cell: number; readonly side: number; readonly from: number };
  readonly mark: number;
  /** Takes down every removal and, for those that do not follow from a neighbour, `cause`. */
  log: Removals | undefined;
  cause: number;
  /** Per cell, the sum of the weights of its patterns, and of `weight * log(weight)`, if kept. */
  readonly sums?: { readonly weight: Float64Array; readonly log: Float64Array };
  has(cell: number, p: number): boolean;
  /** False when the cell has nothing left. Follow with `propagate`. */
  remove(cell: number, p: number): boolean;
  /** Narrows a cell to a pattern. Follow with `propagate`. */
  keepOnly(cell: number, p: number): void;
  /** Takes back all changes after the mark, also those whose consequences were not looked at yet. */
  undo(mark: number): void;
  /** Narrows what follows from the last changes, a slice at a time. */
  propagate(): "done" | "more" | "conflict";
  /** Another one with the same patterns, which the changes of one do not reach. */
  copySteps(): Steps<Domains>;
}

/** The weight of a pattern in a cell, with `weightAt`. */
export interface CellWeights {
  weight(p: number, cell: number): number;
  /** `weight * log(weight)`. */
  weightLog(p: number, cell: number): number;
}

/** Cells whose patterns changed since they were last asked for, each once. */
class ChangedCells {
  private readonly seen: Uint8Array;
  private readonly list: number[] = [];

  constructor(cells: number) {
    this.seen = new Uint8Array(cells);
  }

  add(cell: number): void {
    if (this.seen[cell]) return;
    this.seen[cell] = 1;
    this.list.push(cell);
  }

  /** In the order in which they first changed. */
  take(): readonly number[] {
    const cells = this.list.slice();
    for (const cell of cells) this.seen[cell] = 0;
    this.list.length = 0;
    return cells;
  }
}

/** Per side, the patterns that may be next to each pattern, as bit sets of `words` integers. */
const bitFits = new WeakMap<Model, readonly Int32Array[]>();

function fitsOf(model: Model, words: number): readonly Int32Array[] {
  let fits = bitFits.get(model);
  if (fits) return fits;
  fits = model.lists.map((list, side) => {
    const starts = model.starts[side] as Int32Array;
    const bits = new Int32Array(model.count * words);
    for (let p = 0; p < model.count; p++) {
      for (let k = starts[p] as number; k < (starts[p + 1] as number); k++) {
        const q = list[k] as number;
        bits[p * words + (q >> 5)] = (bits[p * words + (q >> 5)] as number) | (1 << (q & 31));
      }
    }
    return bits;
  });
  bitFits.set(model, fits);
  return fits;
}

const bitCount = (bits: number): number => {
  let count = 0;
  for (let left = bits; left !== 0; left &= left - 1) count++;
  return count;
};

/**
 * Patterns as bit sets: a cell narrows its neighbours to what its patterns allow. Fast for few patterns that allow
 * many neighbours.
 */
class BitDomains implements Domains {
  readonly sizes: Int32Array;
  private readonly bits: Int32Array;
  private readonly words: number;
  private readonly fits: readonly Int32Array[];
  /** Index into `bits` and its earlier value, newest last. */
  private readonly trail: number[] = [];
  private readonly queue: number[] = [];
  private head = 0;
  private readonly queued: Uint8Array;
  readonly changed: ChangedCells;
  private readonly possible: Int32Array;
  conflict = { cell: -1, side: -1, from: -1 };
  log: Removals | undefined;
  cause = EDGE;

  private constructor(private readonly space: Space) {
    const { model, cells } = space;
    this.words = Math.ceil(model.count / 32);
    this.fits = fitsOf(model, this.words);
    this.queued = new Uint8Array(cells);
    this.changed = new ChangedCells(cells);
    this.possible = new Int32Array(this.words);
    this.bits = new Int32Array(cells * this.words);
    this.sizes = new Int32Array(cells).fill(model.count);
  }

  static *createSteps(space: Space): Steps<BitDomains> {
    const domains = new BitDomains(space);
    const { bits, words } = domains;
    const all = new Int32Array(words);
    for (let p = 0; p < space.model.count; p++) {
      all[p >> 5] = (all[p >> 5] as number) | (1 << (p & 31));
    }
    for (let cell = 0; cell < space.cells; cell++) {
      bits.set(all, cell * words);
      if (cell % CELL_SLICE === CELL_SLICE - 1) yield;
    }
    return domains;
  }

  *copySteps(): Steps<Domains> {
    const copy = new BitDomains(this.space);
    copy.log = this.log;
    copy.sizes.set(this.sizes);
    copy.bits.set(this.bits);
    yield;
    return copy;
  }

  has(cell: number, p: number): boolean {
    return ((this.bits[cell * this.words + (p >> 5)] as number) & (1 << (p & 31))) !== 0;
  }

  get mark(): number {
    return this.trail.length;
  }

  remove(cell: number, p: number): boolean {
    const word = cell * this.words + (p >> 5);
    this.write(word, (this.bits[word] as number) & ~(1 << (p & 31)));
    this.enqueue(cell);
    return (this.sizes[cell] as number) > 0;
  }

  keepOnly(cell: number, p: number): void {
    for (let w = 0; w < this.words; w++) {
      this.write(cell * this.words + w, w === p >> 5 ? 1 << (p & 31) : 0);
    }
    this.enqueue(cell);
  }

  undo(mark: number): void {
    for (const waiting of this.queue) this.queued[waiting] = 0;
    this.head = this.queue.length = 0;
    while (this.trail.length > mark) {
      const bits = this.trail.pop() as number;
      const word = this.trail.pop() as number;
      this.log?.shorten(this.log.length - bitCount(bits & ~(this.bits[word] as number)));
      this.set(word, bits);
      this.changed.add(Math.floor(word / this.words));
    }
  }

  propagate(): "done" | "more" | "conflict" {
    const { queue } = this;
    for (let n = 0; n < 256; n++) {
      if (this.head === queue.length) {
        this.head = queue.length = 0;
        return "done";
      }
      const cell = queue[this.head++] as number;
      this.queued[cell] = 0;
      if (this.narrowNeighbours(cell)) continue;
      for (const waiting of queue) this.queued[waiting] = 0;
      this.head = queue.length = 0;
      return "conflict";
    }
    return "more";
  }

  private set(word: number, bits: number): void {
    const cell = Math.floor(word / this.words);
    this.sizes[cell] =
      (this.sizes[cell] as number) + bitCount(bits) - bitCount(this.bits[word] as number);
    this.bits[word] = bits;
  }

  private write(word: number, bits: number): void {
    const before = this.bits[word] as number;
    if (before === bits) return;
    this.trail.push(word, before);
    if (this.log) {
      const cell = Math.floor(word / this.words);
      const first = (word - cell * this.words) * 32 + 31;
      for (let gone = before & ~bits; gone !== 0; gone &= gone - 1) {
        this.log.add(cell, first - Math.clz32(gone & -gone), this.cause);
      }
    }
    this.set(word, bits);
  }

  private enqueue(cell: number): void {
    this.changed.add(cell);
    if (this.queued[cell]) return;
    this.queued[cell] = 1;
    this.queue.push(cell);
  }

  private narrowNeighbours(cell: number): boolean {
    const { words, bits, possible } = this;
    for (let side = 0; side < 4; side++) {
      const other = this.space.neighbours[cell * 4 + side] as number;
      if (other < 0) continue;
      const fits = this.fits[side] as Int32Array;
      possible.fill(0);
      for (let w = 0; w < words; w++) {
        for (let left = bits[cell * words + w] as number; left !== 0; left &= left - 1) {
          const p = 32 * w + 31 - Math.clz32(left & -left);
          for (let k = 0; k < words; k++) {
            possible[k] = (possible[k] as number) | (fits[p * words + k] as number);
          }
        }
      }
      let any = 0;
      let narrowed = false;
      this.cause = cell * 4 + side;
      for (let w = 0; w < words; w++) {
        const before = bits[other * words + w] as number;
        const after = before & (possible[w] as number);
        any |= after;
        if (after === before) continue;
        narrowed = true;
        this.write(other * words + w, after);
      }
      if (any === 0) {
        this.conflict = { cell: other, side, from: cell };
        return false;
      }
      if (narrowed) this.enqueue(other);
    }
    return true;
  }
}

/**
 * Patterns with how many patterns on each side still allow each of them (AC-4): a removal only visits the patterns it
 * allowed. Fast for many patterns that allow few neighbours each, as those of the overlapping model.
 */
class CountDomains implements Domains {
  readonly wave: Uint8Array;
  readonly sizes: Int32Array;
  private readonly counts: Uint8Array | Uint16Array;
  /** Removed `cell * count + pattern`, newest last; `-1 - index` once its neighbours were told. */
  private readonly trail: number[] = [];
  /** Positions in `trail` whose neighbours are still to be told. */
  private readonly queue: number[] = [];
  private head = 0;
  readonly changed: ChangedCells;
  conflict = { cell: -1, side: -1, from: -1 };
  log: Removals | undefined;
  cause = EDGE;
  /** Kept as patterns go and come, so that the entropy of a cell costs the same with many patterns. */
  readonly sums: { readonly weight: Float64Array; readonly log: Float64Array };

  private constructor(
    private readonly space: Space,
    private readonly weights: CellWeights,
  ) {
    const { model, cells } = space;
    this.changed = new ChangedCells(cells);
    this.sums = { weight: new Float64Array(cells), log: new Float64Array(cells) };
    this.wave = new Uint8Array(cells * model.count);
    this.sizes = new Int32Array(cells).fill(model.count);
    this.counts = new (model.most < 256 ? Uint8Array : Uint16Array)(cells * model.count * 4);
  }

  static *createSteps(space: Space, weights: CellWeights): Steps<CountDomains> {
    const domains = new CountDomains(space, weights);
    const { model, cells } = space;
    const { count } = model;
    const { sums, wave, counts } = domains;
    const template = new Uint16Array(count * 4);
    for (let p = 0; p < count; p++) {
      for (let side = 0; side < 4; side++) {
        const starts = model.starts[side] as Int32Array;
        template[p * 4 + side] = (starts[p + 1] as number) - (starts[p] as number);
      }
    }
    let work = 0;
    for (let cell = 0; cell < cells; cell++) {
      let [weight, log] = [0, 0];
      for (let p = 0; p < count; p++) {
        weight += weights.weight(p, cell);
        log += weights.weightLog(p, cell);
      }
      sums.weight[cell] = weight;
      sums.log[cell] = log;
      wave.fill(1, cell * count, (cell + 1) * count);
      counts.set(template, cell * template.length);
      work += count;
      if (work < PATTERN_SLICE) continue;
      work = 0;
      yield;
    }
    return domains;
  }

  *copySteps(): Steps<Domains> {
    const copy = new CountDomains(this.space, this.weights);
    copy.log = this.log;
    copy.sizes.set(this.sizes);
    copy.sums.weight.set(this.sums.weight);
    copy.sums.log.set(this.sums.log);
    copy.wave.set(this.wave);
    yield;
    for (let from = 0; from < this.counts.length; from += COPY_SLICE) {
      copy.counts.set(this.counts.subarray(from, from + COPY_SLICE), from);
      yield;
    }
    return copy;
  }

  has(cell: number, p: number): boolean {
    return this.wave[cell * this.space.model.count + p] === 1;
  }

  get mark(): number {
    return this.trail.length;
  }

  remove(cell: number, p: number): boolean {
    const index = cell * this.space.model.count + p;
    if (this.wave[index] === 0) return true;
    this.wave[index] = 0;
    this.trail.push(index);
    this.log?.add(cell, p, this.cause);
    this.queue.push(this.trail.length - 1);
    this.changed.add(cell);
    const { weight, log } = this.sums;
    weight[cell] = (weight[cell] as number) - this.weights.weight(p, cell);
    log[cell] = (log[cell] as number) - this.weights.weightLog(p, cell);
    const left = (this.sizes[cell] as number) - 1;
    this.sizes[cell] = left;
    return left > 0;
  }

  keepOnly(cell: number, p: number): void {
    for (let other = 0; other < this.space.model.count; other++) {
      if (other !== p) this.remove(cell, other);
    }
  }

  undo(mark: number): void {
    const { model, neighbours } = this.space;
    const { count, starts, lists } = model;
    this.head = this.queue.length = 0;
    while (this.trail.length > mark) {
      const entry = this.trail.pop() as number;
      this.log?.shorten(this.log.length - 1);
      const index = entry < 0 ? -1 - entry : entry;
      const cell = Math.floor(index / count);
      const p = index - cell * count;
      this.wave[index] = 1;
      this.sizes[cell] = (this.sizes[cell] as number) + 1;
      this.changed.add(cell);
      const { weight, log } = this.sums;
      weight[cell] = (weight[cell] as number) + this.weights.weight(p, cell);
      log[cell] = (log[cell] as number) + this.weights.weightLog(p, cell);
      if (entry >= 0) continue;
      for (let side = 0; side < 4; side++) {
        const other = neighbours[cell * 4 + side] as number;
        if (other < 0) continue;
        const back = (side + 2) & 3;
        const list = lists[side] as Int32Array;
        const end = (starts[side] as Int32Array)[p + 1] as number;
        for (let k = (starts[side] as Int32Array)[p] as number; k < end; k++) {
          const at = ((other * count + (list[k] as number)) << 2) | back;
          this.counts[at] = (this.counts[at] as number) + 1;
        }
      }
    }
  }

  propagate(): "done" | "more" | "conflict" {
    const { model, neighbours } = this.space;
    const { count, starts, lists } = model;
    const { queue, counts, wave } = this;
    let work = 0;
    while (this.head < queue.length) {
      if (work >= PROPAGATION_SLICE) return "more";
      const position = queue[this.head++] as number;
      const index = this.trail[position] as number;
      const cell = Math.floor(index / count);
      const p = index - cell * count;
      let failed = false;
      for (let side = 0; side < 4; side++) {
        const other = neighbours[cell * 4 + side] as number;
        if (other < 0) continue;
        this.cause = cell * 4 + side;
        const back = (side + 2) & 3;
        const list = lists[side] as Int32Array;
        const end = (starts[side] as Int32Array)[p + 1] as number;
        for (let k = (starts[side] as Int32Array)[p] as number; k < end; k++) {
          const q = list[k] as number;
          const at = ((other * count + q) << 2) | back;
          const left = (counts[at] as number) - 1;
          counts[at] = left;
          // All counts of a removal are lowered, also after a conflict, so that `undo` can raise them again.
          if (left !== 0 || failed || wave[other * count + q] === 0) continue;
          if (!this.remove(other, q)) {
            failed = true;
            this.conflict = { cell: other, side, from: cell };
          }
        }
        work += end - ((starts[side] as Int32Array)[p] as number);
      }
      this.trail[position] = -1 - index;
      if (failed) {
        this.head = queue.length = 0;
        return "conflict";
      }
    }
    this.head = queue.length = 0;
    return "done";
  }
}

/**
 * Bit sets cost per cell and pattern left, counts per pattern that a removed one allowed. Measured: bit sets are 2.5
 * times as fast where a tile allows a third of the tiles beside it, counts 1.2 to 5 times where a pattern allows 1 to 3 %.
 */
export const usesBits = ({ count, lists }: Model) =>
  count <= BIT_PATTERNS && lists.reduce((sum, list) => sum + list.length, 0) >= 0.4 * count * count;

export function spaceOf(model: Model, width: number, height: number, periodic: boolean): Space {
  const cells = width * height;
  const neighbours = new Int32Array(cells * 4);
  for (let cell = 0; cell < cells; cell++) {
    const x = cell % width;
    const y = (cell - x) / width;
    for (let side = 0; side < 4; side++) {
      let nx = x + (DX[side] as number);
      let ny = y + (DY[side] as number);
      if (periodic) [nx, ny] = [(nx + width) % width, (ny + height) % height];
      const inside = nx >= 0 && ny >= 0 && nx < width && ny < height;
      neighbours[cell * 4 + side] = inside ? ny * width + nx : -1;
    }
  }
  return { model, width, height, cells, neighbours };
}

export const createDomainsSteps = (space: Space, weights: CellWeights): Steps<Domains> =>
  usesBits(space.model) ? BitDomains.createSteps(space) : CountDomains.createSteps(space, weights);
