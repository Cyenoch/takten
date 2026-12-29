import { detHypot, type Vec2 } from "@takten/math";

import type { FlowAnswer, FlowTarget } from "../contract";
import { Exploration } from "./explore";
import type { MeshMap } from "./map";
import { VIRTUAL, linkNode } from "./scratch";

/** Flow fields lead to the centre of a square of this many units: a moving goal rarely needs a new one. */
const STEP = 32;
/** Points of a field an agent looks ahead to walk straight. */
const LOOKAHEAD = 16;

/** Where the flow field of a goal leads: inside the goal's cell, so the goal is always in sight from there. */
export function flowSource(map: MeshMap, cell: number, goalX: number, goalY: number, out: Vec2) {
  const step = (v: number) => (Math.floor(v / STEP) + 0.5) * STEP;
  map.clampToCell(cell, step(goalX), step(goalY), out);
}

/** The ways of one kind of agent to one spot, from as far away as anyone has asked. */
export class FlowField {
  lastUsed = 0;
  private readonly run: Exploration;
  /** Final costs in the order in which the nodes got them. */
  private readonly costAt: number[] = [];

  constructor(
    readonly key: string,
    private readonly map: MeshMap,
    private readonly costs: Float64Array,
    layers: number,
    private readonly goalCell: number,
    private readonly x: number,
    private readonly y: number,
  ) {
    this.run = new Exploration(map, { nodes: 0, most: Infinity });
    this.run.begin(x, y, [goalCell], { costs, layers, maxCost: Infinity, reverse: true });
  }

  /** Whether it depends on what is in a region. */
  sees(slot: number): boolean {
    return this.run.known.has(slot);
  }

  /** Looks at the next node unless there were `limit` already, or all. */
  private grow(limit: number): boolean {
    const { run, costAt } = this;
    if (costAt.length >= limit) return false;
    const node = run.next();
    if (node < 0) return false;
    costAt.push(run.known.dist(node));
    return true;
  }

  /**
   * How many nodes one has to look at to know the cost from a node: 0 when they are more than `limit`. With that many, it is
   * final, or Infinity because there are no others.
   */
  private settle(node: number, limit: number): number {
    const { run, costAt } = this;
    while (run.known.closed(node) === 0 && this.grow(limit));
    const at = run.known.closed(node);
    if (at > 0) return at <= limit ? at : 0;
    return run.done && costAt.length <= limit ? Math.max(costAt.length, 1) : 0;
  }

  /** How many nodes one has to look at until the others cost at least `cost`: 0 when they are more than `limit`. */
  private settleUpTo(cost: number, limit: number): number {
    const { run, costAt } = this;
    while ((costAt.at(-1) ?? 0) < cost && this.grow(limit));
    if ((costAt.at(-1) ?? 0) < cost) {
      return run.done && costAt.length <= limit ? Math.max(costAt.length, 1) : 0;
    }
    let low = 0;
    for (let high = costAt.length - 1; low < high;) {
      const middle = (low + high) >> 1;
      if ((costAt[middle] as number) < cost) low = middle + 1;
      else high = middle;
    }
    return low < limit ? low + 1 : 0;
  }

  /** See `NavigationDevice.flowTarget`; `cells` are those at (x, y). */
  next(
    x: number,
    y: number,
    cells: readonly number[],
    goalX: number,
    goalY: number,
    limit: number,
    out: FlowTarget,
  ): FlowAnswer {
    const { map, costs, run, goalCell, x: sourceX, y: sourceY } = this;
    const { known } = run;
    const last = this.nodeOf(out.node);
    out.nodes = 0;
    out.whole = false;
    if (cells.includes(goalCell)) return this.lead(goalX, goalY, -1, out);

    let node = -1;
    let best = Infinity;
    /** Nodes that the answer needs; 0 when they are too many. */
    let needed = 1;
    const consider = (n: number, cost: number) => {
      if (needed === 0) return;
      const at = this.settle(n, limit);
      needed = at === 0 ? 0 : Math.max(needed, at);
      const d = cost * detHypot(run.nodeX(n) - x, run.nodeY(n) - y) + known.dist(n);
      if (needed === 0 || d >= best) return;
      best = d;
      node = n;
    };
    for (const cell of cells) map.eachNode(cell, (n) => consider(n, map.cost(cell, costs)));
    for (const cell of cells) {
      for (const i of map.linksFrom.get(cell) ?? []) {
        // One that nobody gets to the goal by must not make it look at everything.
        const at = this.settleUpTo(best, limit);
        needed = at === 0 || needed === 0 ? 0 : Math.max(needed, at);
        const link = linkNode(i, 0);
        if (known.closed(link) > 0 && known.closed(link) <= needed) {
          consider(link, map.cost(cell, costs));
        }
      }
    }
    if (needed === 0) return undefined;
    out.nodes = needed;
    out.whole = needed >= this.costAt.length && run.done;
    if (last >= 0 && last !== node && known.closed(last) > 0 && known.closed(last) <= needed) {
      const way = map.trace(costs, x, y, run.nodeX(last), run.nodeY(last));
      const d = way < Infinity ? way + known.dist(last) : Infinity;
      if (d <= best * (1 + 1e-9)) {
        best = d;
        node = last;
      }
    }
    const toSource = map.trace(costs, x, y, sourceX, sourceY);
    if (best === Infinity && toSource === Infinity) return null;
    const bySource = toSource <= best * (1 + 1e-9);
    if (bySource) best = toSource;

    const toGoal = map.cost(goalCell, costs) * detHypot(sourceX - goalX, sourceY - goalY);
    if (map.trace(costs, x, y, goalX, goalY) <= (best + toGoal) * (1 + 1e-9)) {
      return this.lead(goalX, goalY, -1, out);
    }
    if (bySource) return this.lead(sourceX, sourceY, -1, out);
    // Walk straight to the farthest point ahead that this does not make longer.
    for (let i = 0; i < LOOKAHEAD && run.linkAt(node) === undefined; i++) {
      const nodeX = run.nodeX(node);
      const nodeY = run.nodeY(node);
      const there = x === nodeX && y === nodeY;
      const next = known.prev(node);
      if (next < 0) break;
      const direct = map.trace(costs, x, y, run.nodeX(next), run.nodeY(next));
      const past = map.trace(costs, x, y, nodeX, nodeY) + known.dist(node) - known.dist(next);
      if (!there && !(direct < Infinity && direct <= past * (1 + 1e-9) + 1e-9)) break;
      node = next;
    }
    return this.lead(run.nodeX(node), run.nodeY(node), node, out);
  }

  private lead(x: number, y: number, node: number, out: FlowTarget): true {
    const link = node < 0 ? undefined : this.run.linkAt(node);
    out.x = x;
    out.y = y;
    out.node = node < 0 ? -1 : this.rankOf(node);
    out.link = link?.link.entity ?? 0;
    if (link !== undefined) {
      out.exitX = link.toX;
      out.exitY = link.toY;
      out.exitFloor = 0;
    }
    return true;
  }

  /** A number for a node that is the same on every machine; below -1 for ends of links. */
  private rankOf(node: number): number {
    return node < VIRTUAL ? this.map.rank(node) : VIRTUAL - 1 - node;
  }

  private nodeOf(rank: number): number {
    if (rank >= -1) return this.map.nodeOfRank(rank);
    const node = VIRTUAL - 1 - rank;
    return node <= linkNode(this.map.links.length - 1, 1) ? node : -1;
  }
}
