import { detHypot, type Vec2 } from "@takten/math";

import type { PathBuffer } from "../contract";
import { PathWriter } from "../derive";
import { RIGHT, TOP } from "./bake";
import { Exploration } from "./explore";
import { GateSearch, type ClosedGround, type Exit } from "./gates";
import type { MeshLink, MeshMap, Region } from "./map";
import { GOAL, placeOf, type Work } from "./scratch";

export interface MeshSearchOptions {
  readonly costs: Float64Array;
  readonly layers: number;
  readonly maxCost: number;
}

/** Finds paths from point to point. */
export class MeshSearch {
  private readonly fine: Exploration;
  /** By layers: what an agent may use decides which gates there are. */
  private readonly gates = new Map<number, GateSearch>();
  private readonly corridor: number[] = [];
  /** Counts the same for the same search, whatever is kept from before. */
  readonly work: Work = { nodes: 0, most: Infinity };
  /** Which search the memory belongs to. */
  run = 0;

  constructor(private readonly map: MeshMap) {
    this.fine = new Exploration(map, this.work);
  }

  /** Call it before the first `path` of a search. */
  begin(): void {
    this.run++;
    this.work.nodes = 0;
  }

  /** Regions prepared since the object exists. */
  get built(): number {
    let sum = 0;
    for (const g of this.gates.values()) sum += g.built;
    return sum;
  }

  linksChanged(): void {
    for (const g of this.gates.values()) g.linksChanged();
  }

  /** Computes what is kept for a region, so that no search has to. */
  prepare(region: Region, costs: Float64Array, layers: number): void {
    this.gatesFor(costs, layers).prepare(region, costs);
  }

  private gatesFor(costs: Float64Array, layers: number): GateSearch {
    let gates = this.gates.get(layers);
    if (gates === undefined) {
      this.gates.set(layers, (gates = new GateSearch(this.map, costs, layers, this.work)));
    }
    return gates;
  }

  /**
   * Writes the path between two points of the map. First a search over the gates between regions tells which regions to
   * go through, then an exact one looks only there. With a `maxCost` the exact one looks everywhere, so that it finds
   * every path that is cheap enough. Pauses when the work for now is done.
   */
  *path(
    x0: number,
    y0: number,
    from: readonly number[],
    x1: number,
    y1: number,
    toCell: number,
    options: MeshSearchOptions,
    out: PathBuffer,
  ): Generator<undefined, boolean> {
    const { costs, layers, maxCost } = options;
    const { fine, work } = this;
    let route: Map<number, Exit> | undefined;
    if (maxCost === Infinity) {
      const gates = this.gatesFor(costs, layers);
      const found = yield* gates.route(x0, y0, from, x1, y1, toCell, costs);
      if (found === null) return false;
      route = found;
    }
    const goal = { cell: toCell, x: x1, y: y1 };
    fine.begin(x0, y0, from, { costs, layers, maxCost, reverse: false, route, goal });
    let node: number;
    do {
      if (work.nodes >= work.most) yield;
      node = fine.next();
    } while (node >= 0 && node !== GOAL);
    if (node !== GOAL) return false;
    this.writePath(x0, y0, x1, y1, costs, out);
    return true;
  }

  /**
   * After `path` has failed: the closest cell that there may be a way to, with the closest point in it. When there is
   * none, call it again with the same `closed`, which starts empty.
   */
  closestOther(
    x0: number,
    y0: number,
    from: readonly number[],
    x: number,
    y: number,
    goalCell: number,
    { costs, layers, maxCost }: MeshSearchOptions,
    closed: ClosedGround,
    out: Vec2,
  ): number {
    const { map, fine } = this;
    const walk = (cells: readonly number[], reverse: boolean, within?: (r: Region) => boolean) => {
      const walked = new Set<number>();
      fine.begin(x0, y0, cells, { costs, layers, maxCost, reverse, within, walked });
      while (fine.next() >= 0);
      return walked;
    };
    if (maxCost < Infinity) {
      const walked = walk(from, false);
      return map.closest(x, y, Infinity, (cell) => walked.has(cell), out);
    }
    const around = (goalClosed: boolean) => {
      const cells = goalClosed ? [goalCell] : from;
      const regions = new Set(cells.map((cell) => map.regionOf(cell)));
      return walk(cells, goalClosed, (r) => regions.has(r));
    };
    return this.gatesFor(costs, layers).closest(x, y, around, closed, out);
  }

  /**
   * Writes the path that `fine` found as straight legs. Between links and changes of ground cost, the nodes only
   * tell which cells to go through; the legs are the shortest line through those cells.
   */
  private writePath(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    costs: Float64Array,
    out: PathBuffer,
  ): void {
    const { map, corridor, fine } = this;
    const { known } = fine;
    const nodes: number[] = [];
    for (let n = GOAL; n !== -1; n = known.at(n).prev[placeOf(n)] as number) nodes.push(n);
    nodes.reverse();
    const viaOf = (node: number) => known.at(node).via[placeOf(node)] as number;

    // Searches only cross between cells at nodes, so over a short way a straight line may still be cheaper.
    const straight = map.trace(costs, x0, y0, x1, y1);
    if (straight <= known.dist(GOAL)) {
      out.push(x1, y1, straight);
      return;
    }
    const path = new PathWriter(out, (ax, ay, bx, by) => map.trace(costs, ax, ay, bx, by));
    let ax = x0;
    let ay = y0;
    path.start(x0, y0);
    corridor.length = 0;
    nodes.forEach((node, i) => {
      const x = fine.nodeX(node);
      const y = fine.nodeY(node);
      const through = viaOf(node);
      if (through < 0) {
        corridor.length = 0;
        const { link, cost } = map.links[-1 - through] as MeshLink;
        path.cross(x, y, cost, link.entity);
        ax = x;
        ay = y;
        return;
      }
      this.enter(through);
      const after = nodes[i + 1];
      const next = after === undefined ? -1 : viaOf(after);
      const sameGround = next >= 0 && map.cost(next, costs) === map.cost(through, costs);
      if (sameGround) return;
      this.funnel(ax, ay, x, y, costs, path);
      corridor.length = 0;
      ax = x;
      ay = y;
    });
    path.end();
  }

  /** Appends a cell to the corridor; coming back to a cell cuts the detour out. */
  private enter(cell: number): void {
    const { corridor } = this;
    const seen = corridor.indexOf(cell);
    if (seen >= 0) corridor.length = seen;
    corridor.push(cell);
  }

  /** Pulls a string from (x0, y0) to (x1, y1) tight through the cells of the corridor, which all cost the same. */
  private funnel(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    costs: Float64Array,
    path: PathWriter,
  ): void {
    const { corridor, map } = this;
    // Left and right end of every portal, as seen when walking through; the goal is a portal of no width.
    const lx: number[] = [];
    const ly: number[] = [];
    const rx: number[] = [];
    const ry: number[] = [];
    for (let i = 0; i + 1 < corridor.length; i++) {
      const a = corridor[i] as number;
      const b = corridor[i + 1] as number;
      const { region, portal } = map.portalBetween(a, b);
      const { side, ends, b: behind } = region.portals;
      // y points down. Leaving `a` through its right or top, the first end is on the left; entering it there, not.
      const first = side[portal] === RIGHT || side[portal] === TOP;
      const leftFirst = first === (behind[portal] === b);
      const left = leftFirst ? 4 * portal : 4 * portal + 2;
      const right = leftFirst ? 4 * portal + 2 : 4 * portal;
      lx.push(ends[left] as number);
      ly.push(ends[left + 1] as number);
      rx.push(ends[right] as number);
      ry.push(ends[right + 1] as number);
    }
    lx.push(x1);
    ly.push(y1);
    rx.push(x1);
    ry.push(y1);

    const cost = map.cost(corridor[0] as number, costs);
    let ax = x0;
    let ay = y0;
    const walkTo = (x: number, y: number) => path.walkTo(x, y, cost * detHypot(x - ax, y - ay));
    let left = 0;
    let right = 0;
    let llx = ax;
    let lly = ay;
    let rrx = ax;
    let rry = ay;
    /** > 0 when c is to the right of the line from the apex to b. */
    const turn = (bx: number, by: number, cx: number, cy: number) =>
      (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    for (let i = 0; i < lx.length; i++) {
      const nlx = lx[i] as number;
      const nly = ly[i] as number;
      const nrx = rx[i] as number;
      const nry = ry[i] as number;
      if (turn(rrx, rry, nrx, nry) <= 0) {
        const open = (rrx === ax && rry === ay) || turn(llx, lly, nrx, nry) > 0;
        if (open) {
          rrx = nrx;
          rry = nry;
          right = i;
        } else {
          walkTo(llx, lly);
          ax = rrx = llx;
          ay = rry = lly;
          i = right = left;
          continue;
        }
      }
      if (turn(llx, lly, nlx, nly) >= 0) {
        const open = (llx === ax && lly === ay) || turn(rrx, rry, nlx, nly) < 0;
        if (open) {
          llx = nlx;
          lly = nly;
          left = i;
        } else {
          walkTo(rrx, rry);
          ax = llx = rrx;
          ay = lly = rry;
          i = left = right;
          continue;
        }
      }
    }
    walkTo(x1, y1);
  }
}
