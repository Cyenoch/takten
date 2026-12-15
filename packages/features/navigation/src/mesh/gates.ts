import { detHypot, type Vec2 } from "@takten/math";

import type { Trapezoid } from "./bake";
import { Exploration } from "./explore";
import type { MeshLink, MeshMap, Region } from "./map";
import { LOCAL_BITS, LOCAL_MASK, opposite, type Portals } from "./region";
import { Costs, GOAL, NodeHeap, VIRTUAL, linkNode, placeOf, type Work } from "./scratch";

/** The longest stretch of a region's border with a single gate, as a part of its side. */
const GATE_LENGTH = 1 / 3;
/**
 * A search over this many regions or more may return a route longer than the best one by the part `HASTE`, and looks at
 * far fewer gates for it. Shorter ones may by less. Paths on caves, rooms and pillars were less than 3 % longer.
 */
const FAR = 16;
const HASTE = 0.08;
/** After so many gates, and whenever it has been twice as many, see whether the goal is closed off. */
const FIRST_LOOK = 128;
/** Openings closer together than this are one. */
const THIN = 1e-5;

/**
 * Where one can leave a region: gates to its neighbours by side, then the ends of links in it. With the costs of walking
 * from each of them to everywhere inside the region.
 */
interface RegionGates {
  /** What it was computed from. */
  readonly portals: Portals;
  /** Areas that count, and what they cost then. */
  readonly areas: readonly number[];
  readonly areaCosts: readonly number[];
  /** The costs it was last compared with. */
  costs: Float64Array;
  /** Nodes of the region, then nodes of links. */
  readonly nodes: Int32Array;
  readonly x: Float64Array;
  readonly y: Float64Array;
  /** How many are gates. */
  readonly count: number;
  readonly sideStart: readonly number[];
  /** From each to each. */
  readonly cost: Float64Array;
  /** From each to the points of the region. Rounded, but the same everywhere. */
  readonly toPoints: Float32Array;
  /** What the search `run` knows about the gates. */
  run: number;
  readonly dist: Float64Array;
  /** Estimated cost of a route through it; infinite when its cost is final. */
  readonly estimate: Float64Array;
  /** Gate in the open list, or -1, and with which estimate. */
  top: number;
  topEstimate: number;
  /** Gate before this one, -1 at the start. */
  readonly prev: Int32Array;
  /** Region it was reached through. */
  readonly via: Int32Array;
  /** By gate and link end: the last `pocket` search that got there. */
  readonly pocket: Int32Array;
}

/** Ground that a query has found to be closed off: cells, and numbers of searches that stayed inside. */
export interface ClosedGround {
  readonly cells: Set<number>;
  readonly runs: Set<number>;
}

/** Where a route leaves a region, and what it costs from there to the goal. */
export interface Exit {
  readonly x: number;
  readonly y: number;
  readonly rest: number;
}

/**
 * A search over gates only, to find out which regions a path goes through. It is fast because the costs inside of
 * regions are kept, for one kind of agent. Gates are numbered by region and place there, like nodes; ends of links as
 * everywhere.
 */
export class GateSearch {
  private readonly gates: (RegionGates | undefined)[] = [];
  private readonly local: Exploration;
  /** What the search knows about the goal and the ends of links. */
  private readonly known = new Costs();
  private run = 0;
  private pocketRun = 0;
  private readonly pocketNodes: number[] = [];
  /** Regions that `route` has got to. */
  private readonly seen: Region[] = [];
  /** Why `route` found none: the goal is in ground that is closed off, or the start is. */
  private goalClosed = false;
  private readonly open: NodeHeap;
  /** The links with an end in a region, by slot. */
  private readonly links = new Map<number, string>();
  /** Regions computed since the object exists. */
  built = 0;

  constructor(
    private readonly map: MeshMap,
    private costs: Float64Array,
    private readonly layers: number,
    private readonly work: Work,
  ) {
    this.local = new Exploration(map, work);
    this.open = new NodeHeap(map);
    this.linksChanged();
  }

  linksChanged(): void {
    const { map } = this;
    const before = new Map(this.links);
    this.links.clear();
    map.links.forEach((l, i) => {
      for (const slot of new Set([l.from >> LOCAL_BITS, l.to >> LOCAL_BITS])) {
        const values = [i, l.from, l.to, l.fromX, l.fromY, l.toX, l.toY, l.link.layers];
        this.links.set(slot, `${this.links.get(slot) ?? ""}${values.join()};`);
      }
    });
    for (const slot of new Set([...before.keys(), ...this.links.keys()])) {
      if (before.get(slot) !== this.links.get(slot)) this.gates[slot] = undefined;
    }
  }

  /** Computes what is kept for a region, or returns it. */
  of(region: Region): RegionGates {
    let gates = this.gates[region.slot];
    if (gates !== undefined && gates.costs !== this.costs) {
      const same = gates.areas.every((area, i) => this.costs[area] === gates?.areaCosts[i]);
      if (same) gates.costs = this.costs;
      else gates = undefined;
    }
    if (gates === undefined || gates.portals !== region.portals) {
      this.gates[region.slot] = gates = this.compute(region);
    }
    if (gates.run !== this.run) {
      gates.run = this.run;
      this.seen.push(region);
      gates.dist.fill(Infinity);
      gates.estimate.fill(Infinity);
      gates.top = -1;
    }
    return gates;
  }

  private compute(region: Region): RegionGates {
    const { map, costs, local } = this;
    const { portals } = region;
    this.built++;
    const sideStart = [0];
    const found: number[] = [];
    for (let side = 0; side < 4; side++) {
      this.addGates(region, side, found);
      sideStart.push(found.length);
    }
    const count = found.length;
    map.links.forEach((l, i) => {
      if ((l.link.layers & this.layers) === 0) return;
      if (l.from >> LOCAL_BITS === region.slot) found.push(linkNode(i, 0));
      if (l.to >> LOCAL_BITS === region.slot) found.push(linkNode(i, 1));
    });

    const nodes = Int32Array.from(found);
    const x = Float64Array.from(found, (node) => local.nodeX(node));
    const y = Float64Array.from(found, (node) => local.nodeY(node));
    const n = nodes.length;
    const size = portals.pointCount;
    const cost = new Float64Array(n * n);
    const toPoints = new Float32Array(n * size);
    const ways = waysInside(region, costs);
    nodes.forEach((node, i) => {
      const row = toPoints.subarray(i * size, (i + 1) * size);
      if (node < VIRTUAL) {
        ways(row, portals.pointOfNode[node & LOCAL_MASK] as number, 0, 0, -1);
      } else {
        ways(row, -1, x[i] as number, y[i] as number, this.cellOf(node) & LOCAL_MASK);
      }
    });
    const used = new Set(region.baked.sizes.keys());
    for (let p = portals.sideStart[0] as number; p < portals.count; p++) {
      used.add(map.cellOf(portals.b[p] as number).area);
    }
    const areas = [...used];
    const gates = {
      portals,
      areas,
      areaCosts: areas.map((area) => costs[area] as number),
      costs,
      nodes,
      x,
      y,
      count,
      sideStart,
      cost,
      toPoints,
      run: -1,
      dist: new Float64Array(count),
      prev: new Int32Array(count),
      via: new Int32Array(count),
      pocket: new Int32Array(n),
      estimate: new Float64Array(count),
      top: -1,
      topEstimate: 0,
    };
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < i; j++) {
        const to = nodes[j] as number;
        const there = this.cellOf(to);
        let d: number;
        if (to < VIRTUAL) {
          d = toPoints[i * size + (portals.pointOfNode[to & LOCAL_MASK] as number)] as number;
        } else {
          const from = nodes[i] as number;
          const tx = x[j] as number;
          const ty = y[j] as number;
          d = this.into(region, gates, i, there, tx, ty);
          if (this.cellOf(from) === there) {
            const way = detHypot((x[i] as number) - tx, (y[i] as number) - ty);
            d = Math.min(d, map.cost(there, costs) * way);
          }
        }
        cost[i * n + j] = d;
        cost[j * n + i] = d;
      }
    }
    return gates;
  }

  /** Adds the gates at a side. The neighbour finds the same ones, in the same order. */
  private addGates(region: Region, side: number, nodes: number[]): void {
    const { map, costs } = this;
    const { a, b, ends, sideStart, nodeStart, nodeX, nodeY } = region.portals;
    const first = region.slot << LOCAL_BITS;
    const along = side % 2;
    const at = along === 0 ? nodeX : nodeY;
    const end = sideStart[side + 1] as number;
    const passable = (p: number) =>
      map.cost(first + (a[p] as number), costs) > 0 && map.cost(b[p] as number, costs) > 0;
    for (let p = sideStart[side] as number; p < end; p++) {
      if (!passable(p)) continue;
      const start = p;
      const from = ends[4 * p + along] as number;
      const endOf = (q: number) => ends[4 * q + 2 + along] as number;
      while (p + 1 < end && (ends[4 * p + 4 + along] as number) - endOf(p) <= THIN) {
        if (!passable(p + 1)) break;
        p++;
      }
      const length = endOf(p) - from;
      const parts = Math.ceil(length / (GATE_LENGTH * map.regionSize) - THIN);
      for (let k = 0; k < parts; k++) {
        const middle = from + (length * (k + 0.5)) / parts;
        let best = -1;
        let bestD = Infinity;
        for (let n = nodeStart[start] as number; n < (nodeStart[p + 1] as number); n++) {
          const d = Math.abs((at[n] as number) - middle);
          if (d >= bestD) continue;
          best = n;
          bestD = d;
        }
        if (nodes.at(-1) !== first + best) nodes.push(first + best);
      }
    }
  }

  /** The cell of a gate in its own region, or of a link's end. */
  private cellOf(node: number): number {
    const { map } = this;
    if (node >= VIRTUAL) {
      const i = node - VIRTUAL - 1;
      const l = map.links[i >> 1] as MeshLink;
      return i % 2 === 0 ? l.from : l.to;
    }
    const { portals, slot } = map.regionOf(node);
    const portal = portals.nodePortal[node & LOCAL_MASK] as number;
    return (slot << LOCAL_BITS) + (portals.a[portal] as number);
  }

  /** Cost of walking from gate or link end `i` of a region to a point in one of its cells, or back. */
  private into(
    region: Region,
    { toPoints }: Pick<RegionGates, "toPoints">,
    i: number,
    cell: number,
    x: number,
    y: number,
  ): number {
    const { nodesOfCell, nodeX, nodeY, pointOfNode, pointCount } = region.portals;
    const { start, items } = nodesOfCell;
    const local = cell & LOCAL_MASK;
    const cost = this.map.cost(cell, this.costs);
    const row = i * pointCount;
    let best = Infinity;
    for (let k = start[local] as number; k < (start[local + 1] as number); k++) {
      const n = items[k] as number;
      const way = detHypot((nodeX[n] as number) - x, (nodeY[n] as number) - y);
      best = Math.min(best, (toPoints[row + (pointOfNode[n] as number)] as number) + cost * way);
    }
    return best;
  }

  /**
   * The route of a cheap path: the regions it leads through, by slot, with where it leaves each. Null when there is no
   * path. Pauses when the work for now is done.
   */
  *route(
    x0: number,
    y0: number,
    from: readonly number[],
    x1: number,
    y1: number,
    toCell: number,
    costs: Float64Array,
  ): Generator<undefined, Map<number, Exit> | null> {
    const { map, open, known, local, work } = this;
    this.costs = costs;
    this.run++;
    this.seen.length = 0;
    this.goalClosed = false;
    let looked = 0;
    let nextLook = FIRST_LOOK;
    known.begin(map.links.length);
    open.clear();
    const goalRegion = map.regionOf(toCell);
    const far = Math.min(detHypot(x1 - x0, y1 - y0) / (FAR * map.regionSize), 1);
    const scale = map.estimateScale * (1 + HASTE * far);
    /** Reaches the goal or an end of a link. */
    const relax = (prev: number, node: number, d: number, slot: number) => {
      const c = known.at(node);
      const place = placeOf(node);
      if (d >= (c.dist[place] as number)) return;
      c.dist[place] = d;
      c.prev[place] = prev;
      c.via[place] = slot;
      const ahead = node === GOAL ? 0 : detHypot(local.nodeX(node) - x1, local.nodeY(node) - y1);
      open.push(node, d + scale * ahead, d);
    };
    /** Reaches gate `i` of a region through it. */
    const reach = (prev: number, region: Region, gates: RegionGates, i: number, d: number) => {
      const known = gates.dist[i] as number;
      // A gate whose cost is final stays so, even if the hasty estimate has missed a slightly better way to it.
      if (d >= known || (known < Infinity && gates.estimate[i] === Infinity)) return;
      gates.dist[i] = d;
      gates.prev[i] = prev;
      gates.via[i] = region.slot;
      const ahead = detHypot((gates.x[i] as number) - x1, (gates.y[i] as number) - y1);
      gates.estimate[i] = d + scale * ahead;
    };
    /** Only the best gate of a region is in the open list. */
    const offer = (region: Region, gates: RegionGates) => {
      const { estimate, dist, count } = gates;
      let best = -1;
      let least = Infinity;
      for (let i = 0; i < count; i++) {
        const e = estimate[i] as number;
        if (e > least || e === Infinity) continue;
        if (e === least && (dist[i] as number) <= (dist[best] as number)) continue;
        best = i;
        least = e;
      }
      if (best === gates.top && least === gates.topEstimate) return;
      gates.top = best;
      gates.topEstimate = least;
      if (best >= 0) open.push((region.slot << LOCAL_BITS) + best, least, dist[best] as number);
    };

    for (const cell of from) {
      const region = map.regionOf(cell);
      const gates = this.of(region);
      gates.nodes.forEach((node, i) => {
        let d = this.into(region, gates, i, cell, x0, y0);
        if (node < VIRTUAL) return reach(-1, region, gates, i, d);
        if (this.cellOf(node) === cell) {
          const way = detHypot(local.nodeX(node) - x0, local.nodeY(node) - y0);
          d = Math.min(d, map.cost(cell, costs) * way);
        }
        if (d < Infinity) relax(-1, node, d, region.slot);
      });
      offer(region, gates);
      if (region !== goalRegion) continue;
      const d = this.inside(region, x0, y0, cell, x1, y1, toCell);
      if (d < Infinity) relax(-1, GOAL, d, region.slot);
    }

    const toGoal = Float64Array.from(this.of(goalRegion).nodes, (node, i) => {
      const d = this.into(goalRegion, this.of(goalRegion), i, toCell, x1, y1);
      if (node < VIRTUAL || this.cellOf(node) !== toCell) return d;
      const way = detHypot(local.nodeX(node) - x1, local.nodeY(node) - y1);
      return Math.min(d, map.cost(toCell, costs) * way);
    });
    /** Goes on from gate or link end `i` of a region. */
    const cross = (node: number, d: number, region: Region, gates: RegionGates, i: number) => {
      const { nodes, cost, count } = gates;
      const n = nodes.length;
      for (let j = 0; j < count; j++) {
        if (j !== i) reach(node, region, gates, j, d + (cost[i * n + j] as number));
      }
      for (let j = count; j < n; j++) {
        if (j !== i) relax(node, nodes[j] as number, d + (cost[i * n + j] as number), region.slot);
      }
      offer(region, gates);
      if (region !== goalRegion) return;
      const last = toGoal[i] as number;
      if (last < Infinity) relax(node, GOAL, d + last, region.slot);
    };

    while (open.size > 0) {
      if (work.nodes >= work.most) yield;
      // Far fewer gates than it has seen itself: if the start were in there as well, it would have got to the goal.
      if (looked++ >= nextLook) {
        nextLook *= 2;
        if (this.isClosed(toCell, nextLook >> 4)) {
          this.goalClosed = true;
          return null;
        }
      }
      const estimate = open.next;
      const node = open.pop();
      if (node >= VIRTUAL) {
        const c = known.at(node);
        const place = placeOf(node);
        if (c.closed[place] !== 0) continue;
        c.closed[place] = 1;
        work.nodes++;
        if (node === GOAL) return this.exits(x1, y1);
        const d = c.dist[place] as number;
        const end = node - VIRTUAL - 1;
        const link = map.links[end >> 1] as MeshLink;
        if (end % 2 === 0) {
          relax(node, node + 1, d + link.cost, link.from >> LOCAL_BITS);
        } else {
          const region = map.regionOf(link.to);
          const gates = this.of(region);
          cross(node, d, region, gates, gates.nodes.indexOf(node));
        }
        continue;
      }
      const region = map.regionOf(node);
      const i = node & LOCAL_MASK;
      const gates = this.of(region);
      if (gates.top !== i || gates.topEstimate !== estimate) continue;
      gates.estimate[i] = Infinity;
      offer(region, gates);
      work.nodes++;
      const { sideStart } = gates;
      let side = 0;
      while ((sideStart[side + 1] as number) <= i) side++;
      const next = region.neighbors[side] as Region;
      const behind = this.of(next);
      const twin = (behind.sideStart[opposite(side)] as number) + i - (sideStart[side] as number);
      // Coming back through it is never shorter.
      behind.dist[twin] = -Infinity;
      behind.estimate[twin] = Infinity;
      cross(node, gates.dist[i] as number, next, behind, twin);
    }
    return null;
  }

  /**
   * Whether fewer than `most` gates lead to a cell. Goes backwards from it, so it only looks at the ground around it, and
   * remembers where it was.
   */
  isClosed(cell: number, most: number): boolean {
    const { map, pocketNodes: open } = this;
    const run = ++this.pocketRun;
    open.length = 0;
    let found = 0;
    const visit = (region: Region, gates: RegionGates, i: number) => {
      if (gates.pocket[i] === run) return;
      gates.pocket[i] = run;
      found++;
      open.push(region.slot, i);
    };
    const first = map.regionOf(cell);
    const start = this.of(first);
    start.nodes.forEach((_, i) => {
      if (this.isNextTo(first, start, i, cell)) visit(first, start, i);
    });
    while (open.length > 0 && found <= most) {
      const i = open.pop() as number;
      const region = map.regions[open.pop() as number] as Region;
      const gates = this.of(region);
      const node = gates.nodes[i] as number;
      let from: Region;
      let at: number;
      if (node < VIRTUAL) {
        let side = 0;
        while ((gates.sideStart[side + 1] as number) <= i) side++;
        from = region.neighbors[side] as Region;
        const behind = this.of(from).sideStart[opposite(side)] as number;
        at = behind + i - (gates.sideStart[side] as number);
      } else {
        const end = node - VIRTUAL - 1;
        if (end % 2 === 0) continue;
        from = map.regionOf((map.links[end >> 1] as MeshLink).from);
        at = this.of(from).nodes.indexOf(node - 1);
      }
      const there = this.of(from);
      const n = there.nodes.length;
      visit(from, there, at);
      for (let j = 0; j < n; j++) {
        if ((there.cost[at * n + j] as number) < Infinity) visit(from, there, j);
      }
    }
    this.work.nodes += found;
    return open.length === 0;
  }

  /** Whether one can walk between gate or link end `i` and a cell inside their region. */
  private isNextTo(region: Region, gates: RegionGates, i: number, cell: number): boolean {
    const node = gates.nodes[i] as number;
    if (node >= VIRTUAL && this.cellOf(node) === cell) return true;
    const { start, items } = region.portals.pointsOfCell;
    const local = cell & LOCAL_MASK;
    if (start[local] === start[local + 1]) return false;
    const point = items[start[local] as number] as number;
    return (gates.toPoints[i * region.portals.pointCount + point] as number) < Infinity;
  }

  /**
   * After `route` has found no way: the closest cell to a point that it may find one to. `around` tells the cells one can
   * walk to inside the region of the start, or of the goal when that is closed off; that goal is added to `closed`.
   */
  closest(
    x: number,
    y: number,
    around: (goalClosed: boolean) => ReadonlySet<number>,
    closed: ClosedGround,
    out: Vec2,
  ): number {
    const { map, known } = this;
    const near = around(this.goalClosed);
    const walkable = (cell: number) => map.cost(cell, this.costs) > 0;
    /** Whether one can walk from a cell to a gate or link end of its region for which `is` holds. */
    const leadsTo = (cell: number, is: (gates: RegionGates, i: number) => boolean) => {
      const region = map.regionOf(cell);
      const gates = this.of(region);
      return gates.nodes.some((_, i) => is(gates, i) && this.isNextTo(region, gates, i, cell));
    };
    if (this.goalClosed) {
      closed.runs.add(this.pocketRun);
      for (const cell of near) closed.cells.add(cell);
      const inClosed = (g: RegionGates, i: number) => closed.runs.has(g.pocket[i] as number);
      const other = (c: number) => walkable(c) && !closed.cells.has(c) && !leadsTo(c, inClosed);
      return map.closest(x, y, Infinity, other, out);
    }
    const isReached = (g: RegionGates, i: number) =>
      (i < g.count ? (g.dist[i] as number) : known.dist(g.nodes[i] as number)) < Infinity;
    const reached = (c: number) => walkable(c) && (near.has(c) || leadsTo(c, isReached));
    return map.closestIn(this.seen, x, y, reached, out);
  }

  /** Computes what is kept for a region if it is not there. */
  prepare(region: Region, costs: Float64Array): void {
    this.costs = costs;
    this.of(region);
  }

  /** Cost between two points of a region without leaving it. */
  private inside(
    region: Region,
    x0: number,
    y0: number,
    from: number,
    x1: number,
    y1: number,
    to: number,
  ): number {
    const { local, costs } = this;
    local.begin(x0, y0, [from], {
      costs,
      layers: 0,
      maxCost: Infinity,
      reverse: false,
      within: (r) => r === region,
      goal: { cell: to, x: x1, y: y1 },
    });
    let node: number;
    do node = local.next();
    while (node >= 0 && node !== GOAL);
    return local.known.dist(GOAL);
  }

  private exits(x1: number, y1: number): Map<number, Exit> {
    const { known, local, map } = this;
    const out = new Map<number, Exit>();
    const total = known.dist(GOAL);
    let node = GOAL;
    while (node !== -1) {
      const place = placeOf(node);
      const c = node >= VIRTUAL ? known.at(node) : this.of(map.regionOf(node));
      const slot = c.via[place] as number;
      // From the goal backwards: the last exit of a region counts.
      if (!out.has(slot)) {
        const at = node < VIRTUAL ? (c as RegionGates) : undefined;
        const x =
          node === GOAL ? x1 : at !== undefined ? (at.x[place] as number) : local.nodeX(node);
        const y =
          node === GOAL ? y1 : at !== undefined ? (at.y[place] as number) : local.nodeY(node);
        out.set(slot, { x, y, rest: total - (c.dist[place] as number) });
      }
      node = c.prev[place] as number;
    }
    return out;
  }
}

/**
 * Costs of walking inside a region, from a point of it or from a spot in a cell, to all of its points. Writes them to
 * `row`. There are so few points that looking for the closest one is as fast as keeping them in order.
 */
function waysInside(
  region: Region,
  costs: Float64Array,
): (row: Float32Array, point: number, x: number, y: number, cell: number) => void {
  const { baked, portals } = region;
  const { pointCount, pointsOfCell, pointOfNode, nodeX, nodeY } = portals;
  const { start, items } = pointsOfCell;
  const px = new Float64Array(pointCount);
  const py = new Float64Array(pointCount);
  pointOfNode.forEach((p, n) => {
    px[p] = nodeX[n] as number;
    py[p] = nodeY[n] as number;
  });
  // Straight ways inside a cell, in both directions.
  const from: number[] = [];
  const to: number[] = [];
  const length: number[] = [];
  const degree = new Int32Array(pointCount + 1);
  baked.cells.forEach(({ area }, cell) => {
    const cost = costs[area] as number;
    if (!(cost > 0)) return;
    const end = start[cell + 1] as number;
    for (let i = start[cell] as number; i < end; i++) {
      for (let j = i + 1; j < end; j++) {
        const a = items[i] as number;
        const b = items[j] as number;
        const d =
          cost *
          detHypot((px[a] as number) - (px[b] as number), (py[a] as number) - (py[b] as number));
        from.push(a, b);
        to.push(b, a);
        length.push(d, d);
        (degree[a + 1] as number)++;
        (degree[b + 1] as number)++;
      }
    }
  });
  for (let p = 0; p < pointCount; p++) (degree[p + 1] as number) += degree[p] as number;
  const at = degree.slice();
  const way = new Int32Array(from.length);
  const wayLength = new Float64Array(from.length);
  from.forEach((p, i) => {
    const k = (at[p] as number)++;
    way[k] = to[i] as number;
    wayLength[k] = length[i] as number;
  });
  const dist = new Float64Array(pointCount);
  const open = new Int32Array(pointCount);
  return (row, point, x, y, cell) => {
    dist.fill(Infinity);
    if (point >= 0) dist[point] = 0;
    else {
      const cost = costs[(baked.cells[cell] as Trapezoid).area] as number;
      for (let i = start[cell] as number; i < (start[cell + 1] as number); i++) {
        const p = items[i] as number;
        dist[p] = cost * detHypot((px[p] as number) - x, (py[p] as number) - y);
      }
    }
    for (let p = 0; p < pointCount; p++) open[p] = p;
    for (let left = pointCount; left > 0; left--) {
      let best = 0;
      let d = dist[open[0] as number] as number;
      for (let i = 1; i < left; i++) {
        const other = dist[open[i] as number] as number;
        if (other < d) {
          d = other;
          best = i;
        }
      }
      if (d === Infinity) break;
      const p = open[best] as number;
      open[best] = open[left - 1] as number;
      for (let k = degree[p] as number, end = degree[p + 1] as number; k < end; k++) {
        const q = way[k] as number;
        const next = d + (wayLength[k] as number);
        if (next < (dist[q] as number)) dist[q] = next;
      }
    }
    row.set(dist);
  };
}
