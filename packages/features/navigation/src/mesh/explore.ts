import { detHypot } from "@takten/math";

import type { Trapezoid } from "./bake";
import type { Exit } from "./gates";
import type { MeshLink, MeshMap, Region } from "./map";
import { LOCAL_BITS, LOCAL_MASK } from "./region";
import {
  Costs,
  GOAL,
  NodeHeap,
  VIRTUAL,
  linkNode,
  placeOf,
  type RegionCosts,
  type Work,
} from "./scratch";

export interface ExploreOptions {
  readonly costs: Float64Array;
  readonly layers: number;
  readonly maxCost: number;
  /**
   * Goes only through these regions, by slot, and first towards where the route leaves them. The path may be a little
   * longer than the shortest one through them, but far fewer nodes are looked at.
   */
  readonly route?: ReadonlyMap<number, Exit>;
  /** Find the ways to the source instead of from it: links are followed against their direction. */
  readonly reverse: boolean;
  /** Leave out regions for which this is false. */
  readonly within?: (region: Region) => boolean;
  /** Collects the cells it walks in. */
  readonly walked?: Set<number>;
  readonly goal?: {
    readonly cell: number;
    readonly x: number;
    readonly y: number;
  };
}

/**
 * Cheapest ways from one point over a mesh: A* with a goal, Dijkstra without. Nodes are the points on portals, the two
 * ends of every link and the goal. Two nodes are neighbours when a cell has both on its border, which is always a
 * straight walk.
 */
export class Exploration {
  readonly known = new Costs();
  /** Nodes whose cost is final, since `begin`. */
  count = 0;
  private readonly open: NodeHeap;
  private options: ExploreOptions;
  private scale = 0;

  constructor(
    private readonly map: MeshMap,
    private readonly work: Work,
  ) {
    this.open = new NodeHeap(map);
    this.options = {
      costs: new Float64Array(0),
      layers: 0,
      maxCost: 0,
      reverse: false,
    };
  }

  nodeX(node: number): number {
    if (node >= VIRTUAL) return this.virtualEnd(node, true);
    return this.map.regionOf(node).portals.nodeX[node & LOCAL_MASK] as number;
  }

  nodeY(node: number): number {
    if (node >= VIRTUAL) return this.virtualEnd(node, false);
    return this.map.regionOf(node).portals.nodeY[node & LOCAL_MASK] as number;
  }

  private virtualEnd(node: number, x: boolean): number {
    if (node === GOAL) return (x ? this.options.goal?.x : this.options.goal?.y) as number;
    const i = node - VIRTUAL - 1;
    const l = this.map.links[i >> 1] as MeshLink;
    if (i % 2 === 0) return x ? l.fromX : l.fromY;
    return x ? l.toX : l.toY;
  }

  /** Link that starts at a node, or undefined. */
  linkAt(node: number): MeshLink | undefined {
    const i = node - VIRTUAL - 1;
    return i >= 0 && i % 2 === 0 ? this.map.links[i >> 1] : undefined;
  }

  /** Starts at a point that is in all of `cells`. */
  begin(x: number, y: number, cells: readonly number[], options: ExploreOptions): void {
    this.options = options;
    this.scale = options.goal === undefined ? 0 : this.map.estimateScale;
    this.known.begin(this.map.links.length);
    this.open.clear();
    this.count = 0;
    for (const cell of cells) this.walk(-1, 0, x, y, cell, -1);
  }

  /** Whether the costs of all nodes it can reach are final. */
  get done(): boolean {
    const { open, known } = this;
    while (open.size > 0 && known.closed(open.top) !== 0) open.pop();
    return open.size === 0;
  }

  /** Makes the cost of the next node final and goes on from there. Returns the node, or -1 at the end. */
  next(): number {
    const { map, open, known, options } = this;
    let node: number;
    let costs: RegionCosts;
    do {
      if (open.size === 0) return -1;
      node = open.pop();
      costs = known.at(node);
    } while (costs.closed[placeOf(node)] !== 0);
    const place = placeOf(node);
    costs.closed[place] = ++this.count;
    this.work.nodes++;
    if (node === GOAL) return node;
    const d = costs.dist[place] as number;
    if (node < VIRTUAL) {
      // Going on in the cell it came through is never shorter than going straight.
      const region = map.regionOf(node);
      const { nodePortal, nodeStart, a, b, nodeX, nodeY, sideStart, side } = region.portals;
      const portal = nodePortal[place] as number;
      const own = (region.slot << LOCAL_BITS) + (a[portal] as number);
      const inside = portal < (sideStart[0] as number);
      const next = costs.via[place] === own ? (b[portal] as number) : own;
      const x = nodeX[place] as number;
      const y = nodeY[place] as number;
      if (inside) {
        this.walk(node, d, x, y, next, portal);
        return node;
      }
      // The same portal as the neighbour has it.
      const s = side[portal] as number;
      const behind = (region.neighbors[s] as Region).portals.sideStart;
      const twin = (behind[(s + 2) % 4] as number) + portal - (sideStart[s] as number);
      // Coming back through it is never shorter.
      const there = region.neighbors[s] as Region;
      const copy =
        (there.portals.nodeStart[twin] as number) + place - (nodeStart[portal] as number);
      const other = known.of(there);
      if (d < (other.dist[copy] as number)) {
        other.dist[copy] = d;
        other.prev[copy] = node;
        other.via[copy] = next;
      }
      other.closed[copy] = this.count;
      this.walk(node, d, x, y, next, twin);
      return node;
    }
    const end = node - VIRTUAL - 1;
    const link = map.links[end >> 1] as MeshLink;
    const entering = (end % 2 === 0) !== options.reverse;
    if (entering) {
      this.relaxVirtual(node, VIRTUAL + 1 + (end ^ 1), d + link.cost, -1 - (end >> 1));
    } else {
      const cell = options.reverse ? link.from : link.to;
      this.walk(node, d, this.nodeX(node), this.nodeY(node), cell, -1);
    }
    return node;
  }

  /** Reaches everything on the border of and in a cell from a point in it, or on the portal `through`. */
  private walk(from: number, d: number, x: number, y: number, cell: number, through: number): void {
    const { map, options, open, scale } = this;
    const { costs, maxCost, goal } = options;
    const region = map.regionOf(cell);
    if (options.within !== undefined && !options.within(region)) return;
    const local = cell & LOCAL_MASK;
    const cost = costs[(region.baked.cells[local] as Trapezoid).area] as number;
    if (!(cost > 0)) return;
    options.walked?.add(cell);
    const { nodeX, nodeY, nodePortal, nodesOfCell } = region.portals;
    const { dist, prev, via } = this.known.of(region);
    const first = region.slot << LOCAL_BITS;
    const exit = options.route?.get(region.slot);
    if (options.route !== undefined && exit === undefined) return;
    const { items, start } = nodesOfCell;
    for (let i = start[local] as number, end = start[local + 1] as number; i < end; i++) {
      const n = items[i] as number;
      if (nodePortal[n] === through) continue;
      const nx = nodeX[n] as number;
      const ny = nodeY[n] as number;
      const to = d + cost * detHypot(nx - x, ny - y);
      if (to >= (dist[n] as number) || to > maxCost) continue;
      dist[n] = to;
      prev[n] = from;
      via[n] = cell;
      let ahead = goal === undefined ? 0 : scale * detHypot(nx - goal.x, ny - goal.y);
      if (exit !== undefined) {
        ahead = Math.max(ahead, detHypot(nx - exit.x, ny - exit.y) + exit.rest);
      }
      open.push(first + n, to + ahead, to);
    }
    if (map.links.length > 0) {
      for (const i of (options.reverse ? map.linksTo : map.linksFrom).get(cell) ?? []) {
        const l = map.links[i] as MeshLink;
        if ((l.link.layers & options.layers) === 0) continue;
        const node = linkNode(i, options.reverse ? 1 : 0);
        const way = detHypot(this.nodeX(node) - x, this.nodeY(node) - y);
        this.relaxVirtual(from, node, d + cost * way, cell);
      }
    }
    if (cell === goal?.cell) {
      this.relaxVirtual(from, GOAL, d + cost * detHypot(goal.x - x, goal.y - y), cell);
    }
  }

  private relaxVirtual(from: number, to: number, d: number, via: number): void {
    const costs = this.known.at(to);
    const place = placeOf(to);
    if (d >= (costs.dist[place] as number) || d > this.options.maxCost) return;
    costs.dist[place] = d;
    costs.prev[place] = from;
    costs.via[place] = via;
    const { goal } = this.options;
    const ahead =
      goal === undefined
        ? 0
        : this.scale * detHypot(this.nodeX(to) - goal.x, this.nodeY(to) - goal.y);
    this.open.push(to, d + ahead, d);
  }
}
