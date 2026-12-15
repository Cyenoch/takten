import { LOCAL_BITS, LOCAL_MASK } from "./region";
import type { MeshMap, Region } from "./map";

/** Nodes that a search has looked at, and after how many it has to pause. */
export interface Work {
  nodes: number;
  most: number;
}

/** Costs from (or, reversed, to) one point, for the nodes of one region. */
export interface RegionCosts {
  /** Search that the numbers belong to. */
  run: number;
  readonly dist: Float64Array;
  /** Node before this one, -1 at the source. */
  readonly prev: Int32Array;
  /** Cell walked through to get here, or -1 - link. */
  readonly via: Int32Array;
  /** Place in which its cost became final, from 1; 0 when it is not. */
  readonly closed: Int32Array;
}

/** Numbers of nodes that belong to no region: the goal, then both ends of every link. */
export const VIRTUAL = 2 ** 30;
export const GOAL = VIRTUAL;
export const linkNode = (link: number, end: number): number => VIRTUAL + 1 + 2 * link + end;

function createCosts(nodes: number): RegionCosts {
  return {
    run: 0,
    dist: new Float64Array(nodes),
    prev: new Int32Array(nodes),
    via: new Int32Array(nodes),
    closed: new Int32Array(nodes),
  };
}

/** What a search knows about the nodes it has seen. Starting one costs nothing for the rest of the map. */
export class Costs {
  private readonly regions: (RegionCosts | undefined)[] = [];
  private virtual = createCosts(0);
  private run = 0;

  /** Forgets everything. */
  begin(links: number): void {
    this.run++;
    const nodes = 1 + 2 * links;
    if (this.virtual.dist.length < nodes) this.virtual = createCosts(nodes);
    this.clear(this.virtual, nodes);
  }

  private clear(costs: RegionCosts, nodes: number): RegionCosts {
    costs.run = this.run;
    costs.dist.fill(Infinity, 0, nodes);
    costs.closed.fill(0, 0, nodes);
    return costs;
  }

  of(region: Region): RegionCosts {
    let costs = this.regions[region.slot];
    if (costs?.run === this.run) return costs;
    const nodes = region.portals.nodeX.length;
    if (costs === undefined || costs.dist.length < nodes) {
      this.regions[region.slot] = costs = createCosts(nodes);
    }
    return this.clear(costs, nodes);
  }

  /** The costs a node is in; its place there is `placeOf`. The search must have seen its region. */
  at(node: number): RegionCosts {
    return node >= VIRTUAL ? this.virtual : (this.regions[node >> LOCAL_BITS] as RegionCosts);
  }

  /** Whether the search has got to a region. */
  has(slot: number): boolean {
    return this.regions[slot]?.run === this.run;
  }

  /** Node before one that the search has reached. */
  prev(node: number): number {
    return this.at(node).prev[placeOf(node)] as number;
  }

  dist(node: number): number {
    const costs = node >= VIRTUAL ? this.virtual : this.regions[node >> LOCAL_BITS];
    if (costs === undefined || costs.run !== this.run) return Infinity;
    return costs.dist[placeOf(node)] as number;
  }

  /** Place in which the cost of a node became final, or 0. */
  closed(node: number): number {
    const costs = node >= VIRTUAL ? this.virtual : this.regions[node >> LOCAL_BITS];
    return costs?.run === this.run ? (costs.closed[placeOf(node)] as number) : 0;
  }
}

export const placeOf = (node: number): number =>
  node >= VIRTUAL ? node - VIRTUAL : node & LOCAL_MASK;

/**
 * The open list of A* and Dijkstra: a binary heap. Nodes are added again when their cost goes down, so skip those that
 * are closed. Ordered by estimate, then by the larger cost so far, then by the place of the node on the map. That is a
 * total order, so searches depend neither on insertion order nor on where regions are stored.
 */
export class NodeHeap {
  size = 0;
  private node = new Int32Array(256);
  private estimate = new Float64Array(256);
  private cost = new Float64Array(256);

  constructor(private readonly map: MeshMap) {}

  clear(): void {
    this.size = 0;
  }

  /** Estimate of the next node. */
  get next(): number {
    return this.estimate[0] as number;
  }

  get top(): number {
    return this.node[0] as number;
  }

  push(node: number, estimate: number, cost: number): void {
    if (this.size === this.node.length) this.grow();
    const { node: nodes, estimate: estimates, cost: costs } = this;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      const e = estimates[p] as number;
      if (estimate > e || (estimate === e && !this.wins(node, cost, p))) break;
      nodes[i] = nodes[p] as number;
      estimates[i] = e;
      costs[i] = costs[p] as number;
      i = p;
    }
    nodes[i] = node;
    estimates[i] = estimate;
    costs[i] = cost;
  }

  pop(): number {
    const { node: nodes, estimate: estimates, cost: costs } = this;
    const top = nodes[0] as number;
    const size = --this.size;
    if (size === 0) return top;
    const node = nodes[size] as number;
    const estimate = estimates[size] as number;
    const cost = costs[size] as number;
    let i = 0;
    for (let c = 1; c < size; c = 2 * i + 1) {
      let e = estimates[c] as number;
      if (c + 1 < size) {
        const other = estimates[c + 1] as number;
        const right = nodes[c + 1] as number;
        if (other < e || (other === e && this.wins(right, costs[c + 1] as number, c))) {
          c++;
          e = other;
        }
      }
      if (estimate < e || (estimate === e && this.wins(node, cost, c))) break;
      nodes[i] = nodes[c] as number;
      estimates[i] = e;
      costs[i] = costs[c] as number;
      i = c;
    }
    nodes[i] = node;
    estimates[i] = estimate;
    costs[i] = cost;
    return top;
  }

  /** Whether a node comes before the one at `j`, which has the same estimate. */
  private wins(node: number, cost: number, j: number): boolean {
    const c = this.cost[j] as number;
    return cost !== c ? cost > c : this.rank(node) < this.rank(this.node[j] as number);
  }

  private rank(node: number): number {
    return node >= VIRTUAL ? VIRTUAL - 1 - node : this.map.rank(node);
  }

  private grow(): void {
    const size = 2 * this.node.length;
    const node = new Int32Array(size);
    const estimate = new Float64Array(size);
    const cost = new Float64Array(size);
    node.set(this.node);
    estimate.set(this.estimate);
    cost.set(this.cost);
    this.node = node;
    this.estimate = estimate;
    this.cost = cost;
  }
}
