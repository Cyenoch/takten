import { OpenList } from "../openList";
import { COST_DIAGONAL, COST_STRAIGHT } from "./search";
import { GridSteps } from "./steps";
import type { GridLink } from "./view";

/** A repair gives up after looking at this part of the cells, as a new search is then faster. */
const MOST = 1 / 64;
/** Cells farther ahead than this many buckets wait in the last one. */
const BUCKETS = 1024;

/**
 * What the way to one cell costs from everywhere. Cells are settled from the goal outwards, as far as someone asks, and
 * in an order that only depends on the map. Costs are sorted into buckets no wider than the cheapest step, so everything
 * in a bucket is final when its turn comes.
 */
export class GridFlow {
  /** Final for settled cells, else Infinity or too high. */
  dist: Float64Array;
  /** Place in which a cell was settled, from 1; 0 for the others. */
  private order: Int32Array;
  private settled = 0;
  /** Cells with a cost, settled or not. */
  private reached = 0;
  /** The order is no longer that of a search on this map. */
  private repaired = false;
  private steps!: GridSteps;
  private width = 1;
  private bucket = 0;
  private place = 0;
  private buckets: number[][] = [];

  constructor(initialCells: number) {
    this.dist = new Float64Array(initialCells);
    this.order = new Int32Array(initialCells);
  }

  begin(goals: number | readonly number[], steps: GridSteps): void {
    const { view, costs, layers } = steps;
    const count = view.cellCount;
    if (count > this.dist.length) {
      this.dist = new Float64Array(count);
      this.order = new Int32Array(count);
    }
    this.dist.fill(Infinity, 0, count);
    this.order.fill(0, 0, count);
    this.settled = 0;
    this.reached = 0;
    this.repaired = false;
    this.steps = steps;
    let least = Infinity;
    let most = 0;
    for (const cost of costs) {
      if (!(cost > 0)) continue;
      least = Math.min(least, COST_STRAIGHT * cost);
      most = Math.max(most, COST_DIAGONAL * cost);
    }
    for (const { link, stepCost } of view.links) {
      if ((link.layers & layers) === 0) continue;
      least = Math.min(least, stepCost);
      most = Math.max(most, stepCost);
    }
    this.width = least;
    this.bucket = 0;
    this.place = 0;
    const length = Math.min(Math.floor(most / least) + 2, BUCKETS);
    this.buckets = Array.from({ length }, () => []);
    if (typeof goals === "number") {
      this.relax(goals, 0);
    } else {
      for (const goal of goals) this.relax(goal, 0);
    }
  }

  /** Whether a finished search on the map so far can be brought up to date. */
  get whole(): boolean {
    return this.settled === this.reached || this.repaired;
  }

  /** Whether one can ask for less than the whole. */
  get ordered(): boolean {
    return !this.repaired;
  }

  /** Settles cells until it is this many, or all. */
  grow(limit: number): void {
    const { steps, dist, order, buckets } = this;
    if (this.repaired) return;
    const { view, costs, layers } = steps;
    const { cols, rows, cells, links, linksTo } = view;
    const count = cols * rows;
    while (this.settled < limit && this.settled < this.reached) {
      const here = buckets[this.bucket % buckets.length] as number[];
      if (this.place === here.length) {
        here.length = 0;
        this.place = 0;
        this.bucket++;
        continue;
      }
      const cell = here[this.place++] as number;
      if (order[cell] !== 0) continue;
      const d = dist[cell] as number;
      if (Math.floor(d / this.width) > this.bucket) {
        this.put(cell, d);
        continue;
      }
      order[cell] = ++this.settled;
      const col = cell % cols;
      const local = cell % count;
      const cost = costs[cells[cell] as number] as number;
      // Cost of the neighbours, 0 for blocked ones. A step costs the average of both cells.
      const left = col > 0 ? (costs[cells[cell - 1] as number] as number) : 0;
      const right = col < cols - 1 ? (costs[cells[cell + 1] as number] as number) : 0;
      const up = local >= cols ? (costs[cells[cell - cols] as number] as number) : 0;
      const down = local + cols < count ? (costs[cells[cell + cols] as number] as number) : 0;
      const straight = COST_STRAIGHT / 2;
      if (left > 0) this.relax(cell - 1, d + straight * (cost + left));
      if (right > 0) this.relax(cell + 1, d + straight * (cost + right));
      if (up > 0) this.relax(cell - cols, d + straight * (cost + up));
      if (down > 0) this.relax(cell + cols, d + straight * (cost + down));
      if (up > 0 && left > 0) this.diagonal(cell - cols - 1, d, cost);
      if (up > 0 && right > 0) this.diagonal(cell - cols + 1, d, cost);
      if (down > 0 && left > 0) this.diagonal(cell + cols - 1, d, cost);
      if (down > 0 && right > 0) this.diagonal(cell + cols + 1, d, cost);
      if (links.length === 0) continue;
      for (const i of linksTo.get(cell) ?? []) {
        const l = links[i] as GridLink;
        if ((l.link.layers & layers) !== 0 && steps.costOf(l.from) > 0) {
          this.relax(l.from, d + l.stepCost);
        }
      }
    }
  }

  private diagonal(to: number, d: number, cost: number): void {
    const { costs, view } = this.steps;
    const there = costs[view.cells[to] as number] as number;
    if (there > 0) this.relax(to, d + (COST_DIAGONAL / 2) * (cost + there));
  }

  private relax(to: number, d: number): void {
    const before = this.dist[to] as number;
    if (d >= before) return;
    if (before === Infinity) this.reached++;
    this.dist[to] = d;
    this.put(to, d);
  }

  private put(cell: number, d: number): void {
    const { buckets, bucket, width } = this;
    const at = Math.min(Math.floor(d / width), bucket + buckets.length - 1);
    (buckets[at % buckets.length] as number[]).push(cell);
  }

  /**
   * How many cells have to be settled to know the way from a cell: 0 when they are more than `limit`. With that many, the
   * cost is final, or Infinity because all of them are settled.
   */
  settle(cell: number, limit: number): number {
    const { order } = this;
    if (this.repaired) return 1;
    if (order[cell] === 0) this.growTo(cell, limit);
    const at = order[cell] as number;
    if (at > 0) return at <= limit ? at : 0;
    return this.whole && this.settled <= limit ? this.settled : 0;
  }

  private growTo(cell: number, limit: number): void {
    // In pieces, as it only stops between them.
    while (this.order[cell] === 0 && this.settled < limit && !this.whole) {
      this.grow(Math.min(limit, this.settled + 64));
    }
  }

  /** The first `limit` cells, or all if there are fewer. */
  countUpTo(limit: number): number {
    return Math.min(this.settled, limit);
  }

  /** Whether there are no more than this many cells. */
  isWhole(cells: number): boolean {
    return this.repaired || (cells === this.settled && this.settled === this.reached);
  }

  /**
   * Where the cheapest way leads next from a settled cell, and the link to take there, or -1; of equals, to the cheapest
   * and then to the first cell. False at the goal and where no way is.
   */
  next(cell: number, out: { cell: number; link: number }): boolean {
    const { dist } = this;
    const d = dist[cell] as number;
    if (d === 0 || d === Infinity) return false;
    out.cell = -1;
    this.steps.eachWay(cell, (to, cost, link) => {
      const there = dist[to] as number;
      if (there + cost !== d) return;
      if (out.cell >= 0) {
        const least = dist[out.cell] as number;
        // Of one cell, the step comes before its links.
        if (there > least || (there === least && to >= out.cell)) return;
      }
      out.cell = to;
      out.link = link;
    });
    return true;
  }

  /**
   * Brings the costs up to date after a few cells of the map have changed, when it is whole. False, with the costs in
   * disorder, when it would take as long as a new search.
   */
  repair(steps: GridSteps, changed: readonly number[], open: OpenList): boolean {
    this.steps = steps;
    this.repaired = true;
    const { dist } = this;
    const { view } = steps;
    const count = view.cellCount;
    let left = Math.ceil(MOST * this.reached);

    // A cell also decides about the diagonal steps beside it.
    const around = new Set<number>();
    for (const cell of changed) {
      around.add(cell);
      steps.eachBeside(cell, (n) => around.add(n));
    }
    // From the cheapest on: a cell keeps its cost while a way with that cost still leads to a cell that does.
    const lost = new Set<number>();
    open.reset(count, dist);
    const doubt = (cell: number) => {
      const d = dist[cell] as number;
      if (d > 0 && d < Infinity && !lost.has(cell)) open.push(cell, d);
    };
    around.forEach(doubt);
    while (open.size > 0) {
      if (left-- === 0) return false;
      const cell = open.pop();
      const d = dist[cell] as number;
      let kept = false;
      steps.eachWay(cell, (to, cost) => {
        kept ||= (dist[to] as number) + cost === d && !lost.has(to);
      });
      if (kept) continue;
      lost.add(cell);
      const ask = (from: number) => {
        if ((dist[from] as number) > d) doubt(from);
      };
      steps.eachBeside(cell, ask);
      for (const i of view.linksTo.get(cell) ?? []) ask((view.links[i] as GridLink).from);
    }
    for (const cell of lost) dist[cell] = Infinity;

    open.reset(count, dist);
    for (const cell of new Set([...around, ...lost])) {
      let best = dist[cell] as number;
      steps.eachWay(cell, (to, cost) => {
        best = Math.min(best, (dist[to] as number) + cost);
      });
      if (best >= (dist[cell] as number)) continue;
      dist[cell] = best;
      open.push(cell, best);
    }
    while (open.size > 0) {
      if (left-- === 0) return false;
      const cell = open.pop();
      const d = dist[cell] as number;
      const relax = (from: number, cost: number) => {
        if (d + cost >= (dist[from] as number)) return;
        dist[from] = d + cost;
        open.push(from, d + cost);
      };
      steps.eachStep(cell, relax);
      for (const i of view.linksTo.get(cell) ?? []) {
        const l = view.links[i] as GridLink;
        if (steps.isOpen(l)) relax(l.from, l.stepCost);
      }
    }
    return true;
  }
}
