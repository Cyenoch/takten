import { detHypot, type Vec2 } from "@takten/math";

import { PathBuffer } from "../contract";
import { cutPath, type LineCost } from "../derive";
import { OpenList } from "../openList";
import type { GridGates } from "./gates";
import type { GridLink, GridView } from "./view";

/** Costs of a step on normal ground. Whole numbers, so sums are exact: 99 / 70 is within 0.01% of √2. */
export const COST_STRAIGHT = 70;
export const COST_DIAGONAL = 99;

/**
 * When a diagonal step is allowed, by the two cells beside it: never, both walkable, at least one walkable, or
 * always. Agents use "clear", because the others cut through walls.
 */
export type GridDiagonals = "never" | "clear" | "oneClear" | "always";

/** Cost of the best path on an empty grid. */
export function octile(view: GridView, a: number, b: number, diagonals = true): number {
  const { cols } = view;
  const ac = a % cols;
  const bc = b % cols;
  const dx = Math.abs(ac - bc);
  const dy = Math.abs((((a - ac) / cols) % view.rows) - (((b - bc) / cols) % view.rows));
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
  /** Cells that a bounded world-space walk can visit. */
  readonly within?: (cell: number) => boolean;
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
  /** Cost from the source, and the cell before it or -1. */
  private readonly dist: Float64Array;
  private readonly prev: Int32Array;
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
    this.relax(-1, source, 0);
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
    const { goal } = this.options;
    while (open.size > 0) {
      if (this.nodes >= most) return undefined;
      const cell = open.pop();
      this.nodes++;
      if (cell === goal) return true;
      const d = dist[cell] as number;
      const rest = toGoal.get(cell) ?? Infinity;
      if (rest < Infinity) this.relax(cell, goal, d + cost * rest);
      gates.eachGate(cell, (gate, way) => this.relax(cell, gate, d + cost * way));
      gates.eachAcross(cell, (to) => this.relax(cell, to, d + cost * COST_STRAIGHT));
    }
    return false;
  }

  /** Cost of getting to a cell; Infinity when the search has not got there. */
  cost(cell: number): number {
    return this.seen[cell] === this.run ? (this.dist[cell] as number) : Infinity;
  }

  before(cell: number): number {
    return this.prev[cell] as number;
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
      const local = cell % count;
      const d = dist[cell] as number;
      const here = costs[cells[cell] as number] as number;
      // Cost of the neighbours, 0 for blocked ones. A step costs the average of both cells.
      const left = col > 0 ? (costs[cells[cell - 1] as number] as number) : 0;
      const right = col < cols - 1 ? (costs[cells[cell + 1] as number] as number) : 0;
      const up = local >= cols ? (costs[cells[cell - cols] as number] as number) : 0;
      const down = local + cols < count ? (costs[cells[cell + cols] as number] as number) : 0;
      const straight = COST_STRAIGHT / 2;
      if (left > 0) this.relax(cell, cell - 1, d + straight * (here + left));
      if (right > 0) this.relax(cell, cell + 1, d + straight * (here + right));
      if (up > 0) this.relax(cell, cell - cols, d + straight * (here + up));
      if (down > 0) this.relax(cell, cell + cols, d + straight * (here + down));
      if (diagonals !== "never") {
        for (let dy = -1; dy <= 1; dy += 2) {
          const vertical = dy < 0 ? up : down;
          if (dy < 0 ? local < cols : local + cols >= count) continue;
          for (let dx = -1; dx <= 1; dx += 2) {
            const side = dx < 0 ? left : right;
            if (dx < 0 ? col === 0 : col === cols - 1) continue;
            const both = vertical > 0 && side > 0;
            if (!both && !always && !(one && (vertical > 0 || side > 0))) continue;
            const to = cell + dy * cols + dx;
            const there = costs[cells[to] as number] as number;
            if (there > 0) this.relax(cell, to, d + (COST_DIAGONAL / 2) * (here + there));
          }
        }
      }
      // Walking can escape a blocked start cell. A link needs two usable landings.
      if (!useLinks || here === 0) continue;
      for (const i of linksFrom.get(cell) ?? []) {
        const { link, to, stepCost } = links[i] as GridView["links"][number];
        if ((link.layers & layers) === 0 || !((costs[cells[to] as number] as number) > 0)) continue;
        this.relax(cell, to, d + stepCost);
      }
    }
    return false;
  }

  private relax(from: number, to: number, d: number): void {
    const { seen, run, dist, open } = this;
    const { goal, within, diagonals } = this.options;
    if (seen[to] !== run) {
      if (within && !within(to)) return;
      if (this.keepsToRoute && (this.route as Uint32Array)[to] !== run) return;
      seen[to] = run;
      open.forget(to);
    } else if (d >= (dist[to] as number)) return;
    dist[to] = d;
    this.prev[to] = from;
    open.push(to, d + this.scale * octile(this.view, to, goal, diagonals !== "never"));
  }
}

export interface GridWork {
  nodes: number;
  most: number;
  /** A flood proved there is no exit. Closest possible gap, or Infinity for complete routes only. */
  minimumGap?: number;
}

export type GridPoint = Vec2 & { readonly floor: number };

type Walk = (
  from: GridPoint,
  to: GridPoint,
  limit: number,
  spent: number,
  partial: boolean,
  path: PathBuffer,
) => () => boolean | undefined;

interface Crossing {
  readonly entrance: GridPoint;
  readonly exit: number;
  readonly link?: GridLink;
}

const START = 0;
const GOAL = 1;
const pointKey = (x: number, y: number, floor: number) => `${floor}:${x},${y}`;

/**
 * Price the remaining distance on empty ground, following cheap links backwards.
 * A link which costs at least its length cannot reduce this lower bound. Stop at
 * the price of a known route or the spending limit. All expansions share the quota.
 */
function* remainingCosts(
  points: readonly Vec2[],
  targets: readonly Crossing[],
  open: OpenList,
  work: GridWork,
  limit: number,
  upper: number,
): Generator<undefined, Float64Array> {
  const end = points[GOAL]!;
  const distance = Float64Array.from(points, (p) => detHypot(p.x - end.x, p.y - end.y));
  const incoming: GridLink[][] = [];
  let farthest = 0;
  for (let i = GOAL; i < points.length; i++) farthest = Math.max(farthest, distance[i]!);
  open.reset(points.length, distance);
  for (const { link, exit } of targets) {
    if (!link || exit === START || link.cost >= link.length) continue;
    (incoming[exit] ??= []).push(link);
    // An exit already as far away as all others cannot improve any of them yet.
    const d = distance[exit]!;
    if (d < farthest && d < upper && d <= limit) open.push(exit, d);
  }
  while (open.size) {
    if (work.nodes >= work.most) yield;
    const exit = open.pop();
    work.nodes++;
    for (const link of incoming[exit]!) {
      const via = distance[exit]! + link.cost;
      for (let i = GOAL + 1; i < points.length; i++) {
        if (via >= distance[i]!) continue;
        const at = points[i]!;
        const d = via + detHypot(at.x - link.fromX, at.y - link.fromY);
        if (d >= distance[i]! || d >= upper || d > limit) continue;
        distance[i] = d;
        if (incoming[i]) open.push(i, d);
      }
    }
  }
  return distance;
}

interface Arrival {
  readonly paid: number;
  /** Walking stops that are also possible link exits. Landing on one would close a loop. */
  readonly blocked: readonly number[];
  readonly previous?: Arrival;
  readonly walk?: PathBuffer;
}

interface Job {
  readonly estimate: number;
  readonly arrival: Arrival;
  readonly index: number;
}

function dominates(a: Arrival, paid: number, blocked: readonly number[]) {
  return a.paid <= paid && a.blocked.every((point) => blocked.includes(point));
}

/**
 * A* over exact landing points. A crossing ends one walk and starts another.
 * The queue compares their smoothed world costs, including the approach and toll.
 * Try equally promising continuations together and queue the rest at their next
 * lower bound. All walks reuse one grid workspace and one expansion quota.
 */
export function* routeLinks(
  start: GridPoint,
  end: GridPoint,
  links: readonly GridLink[],
  maxCost: number,
  partial: boolean,
  work: GridWork,
  direct: (from: GridPoint, to: GridPoint) => number,
  legCost: LineCost,
  walk: Walk,
  out: PathBuffer,
): Generator<undefined, boolean> {
  const points = [start, end];
  const initialCost = out.totalCost;
  const lineToGoal = direct(start, end);
  const ids = new Map(points.map(({ x, y, floor }, i) => [pointKey(x, y, floor), i]));
  const targets: Crossing[] = [{ entrance: end, exit: GOAL }];
  for (const link of links) {
    const { fromX, fromY, fromFloor, toX, toY, toFloor } = link;
    if (fromFloor === toFloor && fromX === toX && fromY === toY) continue;
    const key = pointKey(toX, toY, toFloor);
    const exit = ids.get(key) ?? points.length;
    if (exit === points.length) {
      ids.set(key, exit);
      points.push({ x: toX, y: toY, floor: toFloor });
    }
    targets.push({ entrance: { x: fromX, y: fromY, floor: fromFloor }, exit, link });
  }
  const initial: Arrival = { paid: initialCost, blocked: [] };
  let best: Arrival | undefined;
  let bound = Infinity;
  // Price visible walks before starting a flood for a potentially cheaper detour.
  for (const { entrance, exit, link } of targets) {
    const point = points[exit]!;
    if (start.floor !== entrance.floor || point.floor !== end.floor) continue;
    if (link) {
      const floor = initialCost + detHypot(start.x - entrance.x, start.y - entrance.y) + link.cost;
      if (
        floor > maxCost * (1 + 1e-9) ||
        floor + detHypot(end.x - point.x, end.y - point.y) >= bound
      )
        continue;
    }
    const approach = link ? direct(start, entrance) : lineToGoal;
    const paid = initialCost + approach + (link?.cost ?? 0);
    if (paid >= bound || paid > maxCost) continue;
    const last = link ? direct(point, end) : 0;
    const total = paid + last;
    if (total >= bound || total > maxCost) continue;
    const path = new PathBuffer();
    path.push(entrance.x, entrance.y, approach, 0, entrance.floor);
    if (link) {
      path.push(point.x, point.y, link.cost, link.link.entity, point.floor);
      path.push(end.x, end.y, last, 0, end.floor);
    }
    best = { previous: initial, walk: path, blocked: [], paid: total };
    bound = total;
  }
  const count = points.length;
  const open = new OpenList(count);
  const limit = maxCost * (1 + 1e-9);
  const estimates = yield* remainingCosts(
    points,
    targets,
    open,
    work,
    partial ? Infinity : limit,
    bound - initialCost,
  );
  const known: Arrival[][] = Array.from({ length: count }, () => []);
  // A cheaper arrival may have used an entrance that the other route can still
  // land on. Drop the other route only when we can also reach those points as
  // exits for no more. Follow the same rule for the earlier entrances of each
  // such route. The set visits each point at most once, even in a free cycle.
  const covered = (by: Arrival, paid: number, blocked: readonly number[]) => {
    if (by.paid > paid) return false;
    if (dominates(by, paid, blocked)) return true;
    const needed = new Set(by.blocked);
    for (const point of needed) {
      if (blocked.includes(point)) continue;
      const other = known[point]!.find((candidate) => candidate.paid <= paid);
      if (!other) return false;
      for (const earlier of other.blocked) needed.add(earlier);
    }
    return true;
  };
  // Only the cheapest pending operation at each point needs a place in the heap.
  const waiting: Job[][] = Array.from({ length: count }, () => []);
  const priority = new Float64Array(count).fill(Infinity);
  open.reset(count, priority);
  const schedule = (node: number, job: Job) => {
    waiting[node]!.push(job);
    if (job.estimate >= priority[node]!) return;
    priority[node] = job.estimate;
    open.push(node, job.estimate);
  };
  // Sort onward choices in a shared buffer. Only the cursor belongs to the queued arrival.
  const order = new Uint32Array(targets.length);
  let ranked = -1;
  const ranks = new Float64Array(targets.length);
  const options = (node: number) => {
    if (ranked === node) return order;
    const from = points[node]!;
    for (let i = 0; i < targets.length; i++) {
      const { entrance, link, exit } = targets[i]!;
      order[i] = i;
      ranks[i] =
        detHypot(from.x - entrance.x, from.y - entrance.y) + (link?.cost ?? 0) + estimates[exit]!;
    }
    order.sort((a, b) => ranks[a]! - ranks[b]! || a - b);
    ranked = node;
    return order;
  };
  known[START]!.push(initial);
  schedule(START, { estimate: initial.paid, arrival: initial, index: 0 });
  let closest = best ? 0 : Infinity;
  if (best) {
    priority[GOAL] = bound;
    open.push(GOAL, bound);
  }
  while (open.size) {
    if (work.nodes >= work.most) yield;
    const node = open.pop();
    work.nodes++;
    if (node === GOAL) break;
    const queue = waiting[node]!;
    queue.sort((a, b) => b.estimate - a.estimate);
    const { arrival, index } = queue.pop()!;
    const next = queue.at(-1);
    priority[node] = next?.estimate ?? Infinity;
    if (next) open.push(node, next.estimate);
    if (!known[node]!.includes(arrival)) continue;
    const { paid, blocked } = arrival;
    if (known[node]!.some((other) => other.paid < paid && covered(other, paid, blocked))) continue;
    const from = points[node]!;
    const list = options(node);
    let active = Infinity;
    for (let i = index; i < list.length; i++) {
      const choice = list[i]!;
      const { entrance, exit, link } = targets[choice]!;
      const estimate = paid + ranks[choice]!;
      if (estimate >= bound || (!partial && estimate > limit)) break;
      if (entrance.floor !== from.floor || blocked.includes(exit) || exit === node) continue;
      const distance = detHypot(from.x - entrance.x, from.y - entrance.y);
      const floor = paid + distance + (link?.cost ?? 0);
      const mayStop = !link && partial && closest > 0;
      if (!mayStop && floor > limit) continue;
      if (estimate > active) {
        schedule(node, { arrival, index: i, estimate });
        break;
      }
      let exclusions = blocked;
      if (link) {
        const entry = ids.get(pointKey(entrance.x, entrance.y, entrance.floor));
        if (entry !== undefined && entry !== node) {
          if (entry === START || entry === GOAL || blocked.includes(entry)) continue;
          exclusions = [...blocked, entry];
        }
      }
      const labels = known[exit]!;
      if (labels.some((label) => covered(label, floor, exclusions))) continue;
      active = estimate;
      const path = new PathBuffer();
      const line = node === START && !link ? lineToGoal : direct(from, entrance);
      if (line > distance * (1 + 1e-9)) {
        const advance = walk(from, entrance, Math.min(maxCost, bound), paid, mayStop, path);
        let found;
        while ((found = advance()) === undefined) yield;
        if (work.minimumGap !== undefined && !partial) return false;
        if (!found) continue;
      } else {
        path.push(entrance.x, entrance.y, line, 0, entrance.floor);
        if (mayStop && paid + line > maxCost) cutPath(path, from.x, from.y, maxCost, legCost, paid);
      }
      if (link) {
        for (let j = 0; j < path.length - 1; j++) {
          const at = ids.get(pointKey(path.x[j]!, path.y[j]!, path.floor[j]!));
          if (at !== undefined && at !== node && at !== START && !exclusions.includes(at))
            exclusions = [...exclusions, at];
        }
        if (exclusions.includes(exit)) continue;
        const point = points[exit]!;
        path.push(point.x, point.y, link.cost, link.link.entity, point.floor);
        if (exit === GOAL) path.push(end.x, end.y, 0, 0, end.floor);
      }
      // Compare walks at the point they can actually reach after all earlier tolls.
      const total = path.cost.reduce((sum, part) => sum + part, paid);
      if (total >= bound || total > maxCost) continue;
      const route: Arrival = { previous: arrival, walk: path, blocked: exclusions, paid: total };
      if (exit === GOAL) {
        const gap = path.partial
          ? detHypot((path.x.at(-1) ?? from.x) - end.x, (path.y.at(-1) ?? from.y) - end.y)
          : 0;
        if (gap > closest || (gap === closest && best && total >= best.paid)) continue;
        closest = gap;
        // Until the gap is minimal a better route can spend the entire budget.
        bound = gap + (gap === 0 || gap === work.minimumGap ? total : maxCost);
        if (bound < Infinity) {
          priority[GOAL] = bound;
          open.push(GOAL, bound);
        }
        best = route;
        continue;
      }
      if (labels.some((label) => covered(label, total, exclusions))) continue;
      known[exit] = labels.filter((label) => !dominates(route, label.paid, label.blocked));
      known[exit]!.push(route);
      schedule(exit, { arrival: route, estimate: total + estimates[exit]!, index: 0 });
    }
  }
  if (!best) return false;
  const legs: PathBuffer[] = [];
  for (let leg: Arrival | undefined = best; leg?.walk; leg = leg.previous) legs.push(leg.walk);
  for (const leg of legs.reverse()) {
    for (let j = 0; j < leg.length; j++)
      out.push(leg.x[j]!, leg.y[j]!, leg.cost[j]!, leg.link[j]!, leg.floor[j]!);
  }
  out.partial ||= best.walk!.partial;
  return true;
}
