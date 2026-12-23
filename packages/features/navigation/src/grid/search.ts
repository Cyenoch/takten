import { OpenList } from "../openList";
import type { GridGates } from "./gates";
import type { GridView } from "./view";

/** Costs of a step on normal ground. Whole numbers, so sums are exact: 99 / 70 is within 0.01% of √2. */
export const COST_STRAIGHT = 70;
export const COST_DIAGONAL = 99;

/**
 * When a diagonal step is allowed, by the two cells beside it: never, both walkable, at least one walkable, or
 * always. Agents use "clear", because the others cut through walls.
 */
export type GridDiagonals = "never" | "clear" | "oneClear" | "always";

/** Cost of the best path on an empty grid. */
export function octile(cols: number, a: number, b: number, diagonals = true): number {
  const ac = a % cols;
  const bc = b % cols;
  const dx = Math.abs(ac - bc);
  const dy = Math.abs((a - ac) / cols - (b - bc) / cols);
  if (!diagonals) return COST_STRAIGHT * (dx + dy);
  return COST_STRAIGHT * Math.max(dx, dy) + (COST_DIAGONAL - COST_STRAIGHT) * Math.min(dx, dy);
}

export interface GridSearchOptions {
  readonly goal: number;
  /** Cost by area; 0 is not walkable. */
  readonly costs: Float64Array;
  /** Link layers that may be used; 0 for none. */
  readonly layers: number;
  readonly diagonals: GridDiagonals;
  readonly maxCost: number;
}

/**
 * A* over the 8 neighbours of a cell and over links. The result depends only on the view and the arguments. Holds scratch
 * memory only.
 */
export class GridSearch {
  private readonly open: OpenList;
  /** Cells looked at since `begin`. */
  nodes = 0;
  /** Identifies a sliced request across its internal restarts. */
  generation = 0;
  private view!: GridView;
  private options!: GridSearchOptions;
  private scale = 1;
  /** Cost from the source, cell before it or -1, and index of the link used to get there or -1. */
  private readonly dist: Float64Array;
  private readonly prev: Int32Array;
  private readonly via: Int32Array;
  /** The numbers of a cell belong to the search `run`. */
  private readonly seen: Uint32Array;
  private run = 0;
  /** Cells of the route that the search `run` keeps to. */
  private route: Uint32Array | undefined;
  private keepsToRoute = false;
  /** Cost from the cells of its block to the goal, on ground of cost 1. */
  private readonly toGoal = new Map<number, number>();

  constructor(maxCells: number) {
    this.open = new OpenList(maxCells);
    this.dist = new Float64Array(maxCells);
    this.prev = new Int32Array(maxCells);
    this.via = new Int32Array(maxCells);
    this.seen = new Uint32Array(maxCells);
  }

  begin(view: GridView, source: number, options: GridSearchOptions): void {
    this.nodes = 0;
    this.view = view;
    this.options = options;
    this.scale = options.layers === 0 ? 1 : view.estimateScale;
    this.restart(source);
  }

  /** Forgets what it has found, but not how many cells it has looked at. */
  restart(source: number): void {
    this.run = (this.run + 1) >>> 0;
    if (this.run === 0) {
      this.seen.fill(0);
      this.route?.fill(0);
      this.run = 1;
    }
    this.open.restart(this.dist);
    this.keepsToRoute = false;
    this.relax(-1, source, 0, -1);
  }

  /** Starts again, only in the blocks that belong to the way to the goal which it has found. */
  restartOnRoute(source: number, gates: GridGates): void {
    const blocks = new Set<number>();
    for (let cell = this.options.goal; cell !== -1; cell = this.before(cell)) {
      blocks.add(gates.blockOf(cell));
    }
    this.restart(source);
    this.route ??= new Uint32Array(this.seen.length);
    gates.markRoute(blocks, this.route, this.run);
    this.keepsToRoute = true;
  }

  /** Starts again, for `advanceByGates`. */
  restartByGates(source: number, gates: GridGates): void {
    this.restart(source);
    const { goal } = this.options;
    const { toGoal } = this;
    toGoal.clear();
    if (gates.blockOf(source) === gates.blockOf(goal))
      toGoal.set(source, gates.inside(source, goal));
    gates.eachGate(goal, (gate, cost) => void toGoal.set(gate, cost));
  }

  /** Like `advance`, but from gate to gate. `cost` is that of all ground. */
  advanceByGates(gates: GridGates, cost: number, most: number): boolean | undefined {
    const { open, dist, toGoal } = this;
    const { links, linksFrom } = this.view;
    const { goal, layers } = this.options;
    while (open.size > 0) {
      if (this.nodes >= most) return undefined;
      const cell = open.pop();
      this.nodes++;
      if (cell === goal) return true;
      const d = dist[cell] as number;
      const rest = toGoal.get(cell) ?? Infinity;
      if (rest < Infinity) this.relax(cell, goal, d + cost * rest, -1);
      gates.eachGate(cell, (gate, way) => this.relax(cell, gate, d + cost * way, -1));
      gates.eachAcross(cell, (to) => this.relax(cell, to, d + cost * COST_STRAIGHT, -1));
      if (layers === 0) continue;
      for (const i of linksFrom.get(cell) ?? []) {
        const { link, to, cost: linkCost } = links[i] as GridView["links"][number];
        if ((link.layers & layers) === 0 || !this.isOpen(to)) continue;
        this.relax(cell, to, d + linkCost, i);
      }
    }
    return false;
  }

  private isOpen(cell: number): boolean {
    return (this.options.costs[this.view.cells[cell] as number] as number) > 0;
  }

  /** Cost of getting to a cell; Infinity when the search has not got there. */
  cost(cell: number): number {
    return this.seen[cell] === this.run ? (this.dist[cell] as number) : Infinity;
  }

  before(cell: number): number {
    return this.prev[cell] as number;
  }

  linkTo(cell: number): number {
    return this.via[cell] as number;
  }

  /** Goes on until it has looked at `most` cells since `begin`. True at the goal, false without a way to it. */
  advance(most: number): boolean | undefined {
    const { open, dist } = this;
    const { cols, rows, cells, links, linksFrom } = this.view;
    const { goal, costs, layers, diagonals } = this.options;
    const count = cols * rows;
    const useLinks = layers !== 0 && links.length > 0;
    const always = diagonals === "always";
    const one = always || diagonals === "oneClear";
    while (open.size > 0) {
      if (this.nodes >= most) return undefined;
      const cell = open.pop();
      this.nodes++;
      if (cell === goal) return true;
      const col = cell % cols;
      const d = dist[cell] as number;
      const here = costs[cells[cell] as number] as number;
      // Cost of the neighbours, 0 for blocked ones. A step costs the average of both cells.
      const left = col > 0 ? (costs[cells[cell - 1] as number] as number) : 0;
      const right = col < cols - 1 ? (costs[cells[cell + 1] as number] as number) : 0;
      const up = cell >= cols ? (costs[cells[cell - cols] as number] as number) : 0;
      const down = cell + cols < count ? (costs[cells[cell + cols] as number] as number) : 0;
      const straight = COST_STRAIGHT / 2;
      if (left > 0) this.relax(cell, cell - 1, d + straight * (here + left), -1);
      if (right > 0) this.relax(cell, cell + 1, d + straight * (here + right), -1);
      if (up > 0) this.relax(cell, cell - cols, d + straight * (here + up), -1);
      if (down > 0) this.relax(cell, cell + cols, d + straight * (here + down), -1);
      if (diagonals !== "never") {
        for (let dy = -1; dy <= 1; dy += 2) {
          const vertical = dy < 0 ? up : down;
          if (dy < 0 ? cell < cols : cell + cols >= count) continue;
          for (let dx = -1; dx <= 1; dx += 2) {
            const side = dx < 0 ? left : right;
            if (dx < 0 ? col === 0 : col === cols - 1) continue;
            const both = vertical > 0 && side > 0;
            if (!both && !always && !(one && (vertical > 0 || side > 0))) continue;
            const to = cell + dy * cols + dx;
            const there = costs[cells[to] as number] as number;
            if (there > 0) this.relax(cell, to, d + (COST_DIAGONAL / 2) * (here + there), -1);
          }
        }
      }
      if (!useLinks) continue;
      for (const i of linksFrom.get(cell) ?? []) {
        const { link, to, cost } = links[i] as GridView["links"][number];
        if ((link.layers & layers) === 0 || !((costs[cells[to] as number] as number) > 0)) continue;
        this.relax(cell, to, d + cost, i);
      }
    }
    return false;
  }

  private relax(from: number, to: number, d: number, link: number): void {
    const { seen, run, dist, open } = this;
    const { goal, maxCost, diagonals } = this.options;
    if (d > maxCost) return;
    if (seen[to] !== run) {
      if (this.keepsToRoute && (this.route as Uint32Array)[to] !== run) return;
      seen[to] = run;
      open.forget(to);
    } else if (d >= (dist[to] as number)) return;
    dist[to] = d;
    this.prev[to] = from;
    this.via[to] = link;
    open.push(to, d + this.scale * octile(this.view.cols, to, goal, diagonals !== "never"));
  }
}
