import { COST_DIAGONAL, COST_STRAIGHT } from "./search";
import type { GridView } from "./view";

/** Cells along a side of a block. */
const SIDE = 16;
/** The same with the cells of the neighbours next to it. */
const WIDE = SIDE + 2;
/** Longer openings between two blocks have a gate at both ends, the others one in the middle. */
const LONG = 6;
/** Blocks of a short route. */
const SHORT = 8;
/** No way inside the block. */
const FAR = 0xffff;
const SIDES = [-1, 1, -WIDE, WIDE] as const;

/** Where one can leave a block: cells with an open one across its border, and ends of links. */
interface Block {
  /** Number of the map it was last compared with. */
  map: number;
  /** What it was computed from: open cells of it and next to it, and the ends of links in it. */
  readonly open: Uint8Array;
  readonly links: readonly number[];
  readonly gates: readonly number[];
  /** For each gate the cells across the border, or -1: left, right, above, below. */
  readonly across: Int32Array;
  /** Cost of the way inside the block from each gate to each, on ground of cost 1. */
  readonly cost: Uint16Array;
}

/**
 * The map in blocks, with gates between them, for whoever pays the same on all ground that is open to them. A block is
 * computed when a search first gets there, and again only after something in it or next to it has changed.
 */
export class GridGates {
  /** Blocks computed so far. */
  built = 0;
  private map = -1;
  private cols = 0;
  private rows = 0;
  private perRow = 0;
  private costs: Float64Array = new Float64Array();
  private blocks: (Block | undefined)[] = [];
  private readonly linkEnds = new Map<number, number[]>();
  private readonly open = new Uint8Array(WIDE * WIDE);
  private readonly dist = new Uint16Array(WIDE * WIDE);
  // Straight and diagonal steps in lists of their own: each gets its cells in the order of their costs.
  private readonly straight = new Int32Array(4 * SIDE * SIDE + 1);
  private readonly diagonal = new Int32Array(4 * SIDE * SIDE + 1);

  private readonly offset: number;

  constructor(
    private readonly view: GridView,
    readonly floor: number,
  ) {
    this.offset = floor * view.planeSize;
  }

  /** Takes in the map with this number. */
  follow(map: number, costs: Float64Array): void {
    if (this.map === map) return;
    const { view, linkEnds } = this;
    this.map = map;
    this.costs = costs;
    if (this.cols !== view.cols || this.rows !== view.rows) {
      this.cols = view.cols;
      this.rows = view.rows;
      this.perRow = Math.ceil(view.cols / SIDE);
      this.blocks = Array.from({ length: this.perRow * Math.ceil(view.rows / SIDE) });
    }
    linkEnds.clear();
    for (const cell of new Set(view.links.flatMap((l) => [l.from, l.to]))) {
      if (cell < this.offset || cell >= this.offset + view.planeSize) continue;
      const block = this.blockOf(cell);
      const ends = linkEnds.get(block);
      if (ends === undefined) linkEnds.set(block, [cell]);
      else ends.push(cell);
    }
  }

  blockOf(cell: number): number {
    const col = cell % this.cols;
    const row = (cell - this.offset - col) / this.cols;
    return Math.floor(row / SIDE) * this.perRow + Math.floor(col / SIDE);
  }

  /**
   * Writes `value` for all cells in the blocks of a route. Gates are too rough to tell on which side to walk around
   * something close, which matters most on a short way: there, everything around the route counts as well.
   */
  markRoute(route: ReadonlySet<number>, out: Uint32Array, value: number): void {
    if (route.size > SHORT) {
      for (const block of route) this.mark(block, out, value);
      return;
    }
    const cols = [...route].map((block) => block % this.perRow);
    const rows = [...route].map((block) => Math.floor(block / this.perRow));
    const lastRow = Math.min(Math.max(...rows) + 1, this.blocks.length / this.perRow - 1);
    const lastCol = Math.min(Math.max(...cols) + 1, this.perRow - 1);
    for (let row = Math.max(0, Math.min(...rows) - 1); row <= lastRow; row++) {
      for (let col = Math.max(0, Math.min(...cols) - 1); col <= lastCol; col++) {
        this.mark(row * this.perRow + col, out, value);
      }
    }
  }

  private mark(block: number, out: Uint32Array, value: number): void {
    const { cols, rows } = this;
    const left = this.leftOf(block);
    const top = this.topOf(block);
    const right = Math.min(left + SIDE, cols);
    for (let row = top; row < Math.min(top + SIDE, rows); row++) {
      out.fill(value, this.offset + row * cols + left, this.offset + row * cols + right);
    }
  }

  /** Visits the gates that a cell has a way to inside its block, with the cost. */
  eachGate(cell: number, visit: (gate: number, cost: number) => void): void {
    const index = this.blockOf(cell);
    const { gates, cost } = this.block(index);
    const from = gates.indexOf(cell);
    if (from >= 0) {
      gates.forEach((gate, i) => {
        const d = cost[from * gates.length + i] as number;
        if (d !== FAR) visit(gate, d);
      });
      return;
    }
    this.costsFrom(cell, index);
    for (const gate of gates) {
      const d = this.dist[this.placeOf(gate, index)] as number;
      if (d !== FAR) visit(gate, d);
    }
  }

  /** Visits the cells one step across the border from a gate. */
  eachAcross(gate: number, visit: (cell: number) => void): void {
    const { gates, across } = this.block(this.blockOf(gate));
    const i = gates.indexOf(gate);
    if (i < 0) return;
    for (let side = 0; side < SIDES.length; side++) {
      const cell = across[i * SIDES.length + side] as number;
      if (cell >= 0) visit(cell);
    }
  }

  /** Cost of the way between two cells of a block inside of it, or Infinity. */
  inside(from: number, to: number): number {
    const index = this.blockOf(from);
    this.costsFrom(from, index);
    const d = this.dist[this.placeOf(to, index)] as number;
    return d === FAR ? Infinity : d;
  }

  private leftOf(block: number): number {
    return (block % this.perRow) * SIDE;
  }

  private topOf(block: number): number {
    return Math.floor(block / this.perRow) * SIDE;
  }

  /** Place of a cell in the arrays of a block. */
  private placeOf(cell: number, block: number): number {
    const col = cell % this.cols;
    const row = (cell - this.offset - col) / this.cols;
    return (row - this.topOf(block) + 1) * WIDE + col - this.leftOf(block) + 1;
  }

  private block(index: number): Block {
    const known = this.blocks[index];
    if (known?.map === this.map) return known;
    this.look(index);
    const links = this.linkEnds.get(index) ?? [];
    const same =
      known !== undefined &&
      known.links.length === links.length &&
      links.every((cell, i) => cell === known.links[i]) &&
      known.open.every((v, i) => v === this.open[i]);
    if (same) {
      known.map = this.map;
      return known;
    }
    const block = this.build(index, links);
    this.blocks[index] = block;
    this.built++;
    return block;
  }

  /** Writes which cells of a block, and of the ones next to it, are open. */
  private look(index: number): void {
    const { open, cols, rows, costs } = this;
    const { cells } = this.view;
    const left = this.leftOf(index) - 1;
    const top = this.topOf(index) - 1;
    open.fill(0);
    for (let r = 0; r < WIDE; r++) {
      const row = top + r;
      if (row < 0 || row >= rows) continue;
      for (let c = 0; c < WIDE; c++) {
        const col = left + c;
        if (col < 0 || col >= cols) continue;
        if ((costs[cells[this.offset + row * cols + col] as number] as number) > 0)
          open[r * WIDE + c] = 1;
      }
    }
    for (const corner of [0, WIDE - 1, WIDE * (WIDE - 1), WIDE * WIDE - 1]) open[corner] = 0;
  }

  private build(index: number, links: readonly number[]): Block {
    const { open, cols } = this;
    const first = this.offset + this.topOf(index) * cols + this.leftOf(index);
    const cellAt = (place: number) =>
      first + (Math.floor(place / WIDE) - 1) * cols + (place % WIDE) - 1;
    const places: number[] = [];
    const across: number[] = [];
    const add = (place: number): number => {
      const known = places.indexOf(place);
      if (known >= 0) return known;
      across.push(-1, -1, -1, -1);
      return places.push(place) - 1;
    };
    SIDES.forEach((step, side) => {
      const along = Math.abs(step) === 1 ? WIDE : 1;
      const start = WIDE + 1 + (step > 0 ? step * (SIDE - 1) : 0);
      const gate = (i: number) => {
        const place = start + i * along;
        across[add(place) * SIDES.length + side] = cellAt(place + step);
      };
      for (let i = 0; i < SIDE; i++) {
        const from = i;
        while (i < SIDE && open[start + i * along] && open[start + i * along + step]) i++;
        if (i === from) continue;
        if (i - from > LONG) {
          gate(from);
          gate(i - 1);
        } else gate((from + i - 1) >> 1);
      }
    });
    for (const cell of links) if (open[this.placeOf(cell, index)]) add(this.placeOf(cell, index));
    const count = places.length;
    const cost = new Uint16Array(count * count);
    places.forEach((from, i) => {
      this.flood(open, from);
      places.forEach((to, j) => (cost[i * count + j] = this.dist[to] as number));
    });
    return {
      map: this.map,
      open: open.slice(),
      links,
      gates: places.map(cellAt),
      across: Int32Array.from(across),
      cost,
    };
  }

  private costsFrom(cell: number, index: number): void {
    this.flood(this.block(index).open, this.placeOf(cell, index));
  }

  /** Writes to `dist` the cost of the way inside a block from one place to all others. */
  private flood(open: Uint8Array, from: number): void {
    const { dist, straight, diagonal } = this;
    // What is blocked or outside can never be reached for less.
    dist.fill(0);
    for (let row = 1; row <= SIDE; row++) {
      for (let i = row * WIDE + 1, end = i + SIDE; i < end; i++) if (open[i]) dist[i] = FAR;
    }
    dist[from] = 0;
    straight[0] = from;
    let [s, sEnd, d, dEnd] = [0, 1, 0, 0];
    while (s < sEnd || d < dEnd) {
      const next =
        d === dEnd || (s < sEnd && (straight[s] as number) <= (diagonal[d] as number))
          ? (straight[s++] as number)
          : (diagonal[d++] as number);
      const at = next % PACK;
      const cost = (next - at) / PACK;
      if (cost > (dist[at] as number)) continue;
      for (let side = 0; side < 4; side++) {
        const to = at + (SIDES[side] as number);
        if (cost + COST_STRAIGHT >= (dist[to] as number)) continue;
        dist[to] = cost + COST_STRAIGHT;
        straight[sEnd++] = (cost + COST_STRAIGHT) * PACK + to;
      }
      for (let dy = -WIDE; dy <= WIDE; dy += 2 * WIDE) {
        for (let dx = -1; dx <= 1; dx += 2) {
          const to = at + dy + dx;
          if (cost + COST_DIAGONAL >= (dist[to] as number)) continue;
          if (!open[at + dx] || !open[at + dy]) continue;
          dist[to] = cost + COST_DIAGONAL;
          diagonal[dEnd++] = (cost + COST_DIAGONAL) * PACK + to;
        }
      }
    }
  }
}

/** Cost and place in one number, ordered by cost. */
const PACK = 512;
