import { closestOnSegment, detHypot, v2, type Vec2 } from "@takten/math";

import { MapBlocks, type ConnectedLink } from "../blocks";
import type { TraceHit } from "../contract";
import type { Box, Trapezoid } from "./bake";
import {
  LOCAL_BITS,
  LOCAL_MASK,
  MAX_LOCAL,
  PLANES,
  TOLERANCE,
  linkRegion,
  type BakedRegion,
  type Portals,
} from "./region";

/** A link with the cells at its ends. */
export interface MeshLink extends ConnectedLink {
  readonly from: number;
  readonly to: number;
}

/** How far ahead a line is looked at to tell which cell it goes into. */
const AHEAD = 1e-3;
/** A line leaves a cell when it ends more than this outside. */
const LEAVE = 1e-6;

/** Regions are numbered by their place in the world, so that nothing depends on the order they were built in. */
const PLACES = 1 << 16;
const HALF = PLACES / 2;
export const regionKey = (col: number, row: number): number => (row + HALF) * PLACES + col + HALF;
export const colOf = (key: number): number => (key % PLACES) - HALF;
export const rowOf = (key: number): number => Math.floor(key / PLACES) - HALF;

export function boxOf(key: number, size: number): Box {
  const col = colOf(key);
  const row = rowOf(key);
  return { x0: col * size, y0: row * size, x1: (col + 1) * size, y1: (row + 1) * size };
}

/** A square of the map. Its slot is where it is stored and may differ between machines; `key` is the same. */
export interface Region {
  readonly slot: number;
  readonly key: number;
  baked: BakedRegion;
  portals: Portals;
  /** By side. */
  readonly neighbors: (Region | undefined)[];
}

const SIDE_COL = [0, 1, 0, -1];
const SIDE_ROW = [-1, 0, 1, 0];

/**
 * The walkable ground for one body radius: convex cells and the portals between them, in square regions that are baked
 * one by one and joined at their borders. A cell or node of the whole map is its region's slot with its own number
 * behind it. Such numbers must not get into the Arena or decide anything: use `rank` for that.
 */
export class MeshMap {
  /** By slot; undefined where one is free. */
  readonly regions: (Region | undefined)[] = [];
  private readonly byKey = new Map<number, Region>();
  private readonly free: number[] = [];
  private inOrder: readonly Region[] | undefined;
  /** Box of regions with ground, or a larger one. */
  private minCol = Infinity;
  private minRow = Infinity;
  private maxCol = -Infinity;
  private maxRow = -Infinity;
  links: MeshLink[] = [];
  /** Links by the cell they leave from and by the cell they lead to. */
  readonly linksFrom = new Map<number, number[]>();
  readonly linksTo = new Map<number, number[]>();
  /** Keeps the A* estimate a lower bound when a link is cheaper than walking its distance. */
  estimateScale = 1;
  private readonly near: number[] = [];

  constructor(
    readonly regionSize: number,
    private readonly spacing: number,
  ) {}

  /** Replaces regions, by key; undefined for one without ground. Returns all whose portals have changed. */
  update(baked: ReadonlyMap<number, BakedRegion | undefined>): Set<number> {
    const stale = new Set<number>();
    for (const [key, next] of baked) {
      const region = this.byKey.get(key);
      if (region?.baked.hash === next?.hash && region?.baked.cells.length === next?.cells.length) {
        continue;
      }
      stale.add(key);
      for (let side = 0; side < 4; side++) {
        const neighbor = this.neighborOf(key, side);
        if (neighbor && !sameSide(region?.baked, next, side)) stale.add(neighbor.key);
      }
      if (next === undefined) this.remove(region as Region);
      else if (region === undefined) this.add(key, next);
      else region.baked = next;
    }
    for (const key of stale) {
      const region = this.byKey.get(key);
      if (region === undefined) continue;
      for (let side = 0; side < 4; side++) region.neighbors[side] = this.neighborOf(key, side);
      const joined = region.neighbors.map(
        (r) => r && { baked: r.baked, firstCell: r.slot << LOCAL_BITS },
      );
      const first = region.slot << LOCAL_BITS;
      region.portals = linkRegion(region.baked, first, joined, this.spacing);
    }
    return stale;
  }

  private add(key: number, baked: BakedRegion): void {
    const slot = this.free.pop() ?? this.regions.length;
    if (slot >= 1 << (30 - LOCAL_BITS)) {
      throw new Error(
        `[navigation] the mesh has too many regions; set a larger regionSize in meshNavigation() than ${this.regionSize}`,
      );
    }
    const portals = linkRegion(baked, slot << LOCAL_BITS, [], this.spacing);
    const region: Region = { slot, key, baked, portals, neighbors: [] };
    this.regions[slot] = region;
    this.byKey.set(key, region);
    this.inOrder = undefined;
    this.minCol = Math.min(this.minCol, colOf(key));
    this.maxCol = Math.max(this.maxCol, colOf(key));
    this.minRow = Math.min(this.minRow, rowOf(key));
    this.maxRow = Math.max(this.maxRow, rowOf(key));
  }

  private remove(region: Region): void {
    this.regions[region.slot] = undefined;
    this.byKey.delete(region.key);
    this.inOrder = undefined;
    this.free.push(region.slot);
  }

  private neighborOf(key: number, side: number): Region | undefined {
    return this.byKey.get(
      regionKey(colOf(key) + (SIDE_COL[side] as number), rowOf(key) + (SIDE_ROW[side] as number)),
    );
  }

  regionOf(id: number): Region {
    return this.regions[id >> LOCAL_BITS] as Region;
  }

  regionWith(key: number): Region | undefined {
    return this.byKey.get(key);
  }

  get regionCount(): number {
    return this.byKey.size;
  }

  /** Regions with ground, in an order that depends on the map alone. */
  sorted(): readonly Region[] {
    return (this.inOrder ??= [...this.byKey.values()].sort((a, b) => a.key - b.key));
  }

  /** Regions that share a block; see `MapBlocks`. */
  regionsIn(block: number): Region[] {
    return this.sorted().filter(({ key }) => MapBlocks.at(colOf(key), rowOf(key)) === block);
  }

  /** The number of a cell or node that is the same on every machine. */
  rank(id: number): number {
    return id < 0 ? -1 : this.regionOf(id).key * MAX_LOCAL + (id & LOCAL_MASK);
  }

  /** The node with a rank, or -1 when the map has none any more. */
  nodeOfRank(rank: number): number {
    if (rank < 0) return -1;
    const region = this.byKey.get(Math.floor(rank / MAX_LOCAL));
    const local = rank % MAX_LOCAL;
    if (region === undefined || local >= region.portals.nodeX.length) return -1;
    return (region.slot << LOCAL_BITS) + local;
  }

  setLinks(links: readonly MeshLink[]): void {
    this.links = [...links];
    this.linksFrom.clear();
    this.linksTo.clear();
    this.estimateScale = 1;
    links.forEach((l, i) => {
      this.linksFrom.set(l.from, [...(this.linksFrom.get(l.from) ?? []), i]);
      this.linksTo.set(l.to, [...(this.linksTo.get(l.to) ?? []), i]);
      const walk = detHypot(l.toX - l.fromX, l.toY - l.fromY);
      if (walk > 0) this.estimateScale = Math.min(this.estimateScale, l.cost / walk);
    });
  }

  /** The number across the map of a portal between two neighbouring cells, seen from `a` or from `b`. */
  portalBetween(a: number, b: number): { readonly region: Region; readonly portal: number } {
    const region = this.regionOf(a);
    const { ofCell, a: own, b: behind } = region.portals;
    const first = region.slot << LOCAL_BITS;
    const local = a & LOCAL_MASK;
    for (let i = ofCell.start[local] as number; i < (ofCell.start[local + 1] as number); i++) {
      const portal = ofCell.items[i] as number;
      if (behind[portal] === b || (behind[portal] === a && first + (own[portal] as number) === b)) {
        return { region, portal };
      }
    }
    throw new Error("[navigation] two mesh cells of a path are not neighbours");
  }

  cost(cell: number, costs: Float64Array): number {
    return costs[(this.cellOf(cell) as Trapezoid).area] as number;
  }

  cellOf(cell: number): Trapezoid {
    return this.regionOf(cell).baked.cells[cell & LOCAL_MASK] as Trapezoid;
  }

  /** Fills `near` with the cells a position may be in: those of one region, or of up to four at a border. */
  private lookUp(x: number, y: number): readonly number[] {
    const { near, regionSize: size } = this;
    near.length = 0;
    const row1 = Math.floor((y + TOLERANCE) / size);
    const col1 = Math.floor((x + TOLERANCE) / size);
    for (let row = Math.floor((y - TOLERANCE) / size); row <= row1; row++) {
      for (let col = Math.floor((x - TOLERANCE) / size); col <= col1; col++) {
        const region = this.byKey.get(regionKey(col, row));
        if (region === undefined) continue;
        const first = region.slot << LOCAL_BITS;
        for (const cell of region.baked.bucketAt(x, y)) near.push(first + cell);
      }
    }
    return near;
  }

  /** Calls `visit` for the nodes on the border of a cell. */
  eachNode(cell: number, visit: (node: number) => void): void {
    const { slot, portals } = this.regionOf(cell);
    const { start, items } = portals.nodesOfCell;
    const local = cell & LOCAL_MASK;
    for (let i = start[local] as number; i < (start[local + 1] as number); i++) {
      visit((slot << LOCAL_BITS) + (items[i] as number));
    }
  }

  private outside(cell: number, x: number, y: number): number {
    return this.regionOf(cell).baked.outside(cell & LOCAL_MASK, x, y);
  }

  /** Walkable cell at a position, or -1. On a border, the cell it is deepest in. */
  cellAt(x: number, y: number, costs: Float64Array): number {
    let best = -1;
    let bestOutside = TOLERANCE;
    for (const cell of this.lookUp(x, y)) {
      if (!(this.cost(cell, costs) > 0)) continue;
      const d = this.outside(cell, x, y);
      if (d < bestOutside) {
        best = cell;
        bestOutside = d;
      }
    }
    return best;
  }

  /** All walkable cells at a position: more than one on a border, where one may walk on in any of them. */
  cellsAt(x: number, y: number, costs: Float64Array): number[] {
    return this.lookUp(x, y).filter(
      (cell) => this.cost(cell, costs) > 0 && this.outside(cell, x, y) < TOLERANCE,
    );
  }

  /** Closest point of a cell to a position. */
  clampToCell(cell: number, x: number, y: number, out: Vec2): void {
    if (this.outside(cell, x, y) <= 0) {
      out.x = x;
      out.y = y;
      return;
    }
    const c = this.cellOf(cell);
    let best = Infinity;
    const p = { x: 0, y: 0 };
    const side = (ax: number, ay: number, bx: number, by: number) => {
      const d = closestOnSegment(p, x, y, ax, ay, bx, by);
      if (d >= best) return;
      best = d;
      out.x = p.x;
      out.y = p.y;
    };
    side(c.left0, c.y0, c.right0, c.y0);
    side(c.right0, c.y0, c.right1, c.y1);
    side(c.left1, c.y1, c.right1, c.y1);
    side(c.left0, c.y0, c.left1, c.y1);
  }

  /**
   * Closest walkable cell for which `allowed` holds; writes the closest point. Returns -1 when there is none. Looks at
   * rings of regions around the position until the next ring cannot be closer.
   */
  closest(
    x: number,
    y: number,
    within: number,
    allowed: (cell: number) => boolean,
    out: Vec2,
  ): number {
    const { regionSize: size } = this;
    const col = Math.floor(x / size);
    const row = Math.floor(y / size);
    const nearest = new Nearest(this, x, y, within, allowed, out);
    // The first ring that may have a region, and the last one.
    const { minCol, minRow, maxCol, maxRow } = this;
    const start = Math.max(0, minCol - col, col - maxCol, minRow - row, row - maxRow);
    const end = Math.max(col - minCol, maxCol - col, row - minRow, maxRow - row);
    for (let ring = start; ring <= end; ring++) {
      const gap = Math.min(x - (col - ring + 1) * size, (col + ring) * size - x);
      const gapY = Math.min(y - (row - ring + 1) * size, (row + ring) * size - y);
      if (ring > 0 && Math.min(gap, gapY) > nearest.distance) break;
      const r0 = Math.max(row - ring, minRow);
      const r1 = Math.min(row + ring, maxRow);
      for (let r = r0; r <= r1; r++) {
        const whole = Math.abs(r - row) === ring;
        const c1 = Math.min(col + ring, maxCol);
        for (let c = Math.max(col - ring, minCol); c <= c1; c++) {
          if (whole || Math.abs(c - col) === ring) nearest.look(this.byKey.get(regionKey(c, r)));
        }
      }
    }
    return nearest.cell;
  }

  /** Like `closest`, but looks only in some regions. */
  closestIn(
    regions: readonly Region[],
    x: number,
    y: number,
    allowed: (cell: number) => boolean,
    out: Vec2,
  ): number {
    const nearest = new Nearest(this, x, y, Infinity, allowed, out);
    for (const region of regions) nearest.look(region);
    return nearest.cell;
  }

  /** Cost of a straight line: its length, weighted by the cost of the cells; Infinity when it leaves the map. */
  trace(
    costs: Float64Array,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    hit?: TraceHit,
  ): number {
    if (hit !== undefined) {
      hit.fraction = 0;
      hit.nx = 0;
      hit.ny = 0;
    }
    const dx = x1 - x0;
    const dy = y1 - y0;
    const length = detHypot(dx, dy);
    const stepX = length > 0 ? (dx / length) * AHEAD : 0;
    const stepY = length > 0 ? (dy / length) * AHEAD : 0;
    let cell = -1;
    let cellOutside = Infinity;
    for (const c of this.lookUp(x0, y0)) {
      if (!(this.cost(c, costs) > 0) || this.outside(c, x0, y0) > TOLERANCE) continue;
      const d = this.outside(c, x0 + stepX, y0 + stepY);
      if (cell >= 0 && !this.isBetter(c, d, cell, cellOutside, costs)) continue;
      cell = c;
      cellOutside = d;
    }
    if (cell < 0) return Infinity;
    let from = -1;
    let at = 0;
    let sum = 0;
    // Around a corner it may pass cells without getting further: it has to come out again.
    for (let stuck = 0; stuck < 64; stuck++) {
      const { planes, cells } = this.regionOf(cell).baked;
      let side = -1;
      let t = 1;
      const base = (cell & LOCAL_MASK) * PLANES;
      for (let i = 0; i < 4; i++) {
        const nx = planes[base + 3 * i] as number;
        const ny = planes[base + 3 * i + 1] as number;
        const d = planes[base + 3 * i + 2] as number;
        if (nx * x1 + ny * y1 - d <= LEAVE) continue;
        const cross = (d - nx * x0 - ny * y0) / (nx * dx + ny * dy);
        if (side >= 0 && cross >= t) continue;
        side = i;
        t = cross;
      }
      const cost = costs[(cells[cell & LOCAL_MASK] as Trapezoid).area] as number;
      if (side < 0) return sum + (1 - at) * length * cost;
      t = v2.clamp(t, at, 1);
      if (t > at) stuck = 0;
      sum += (t - at) * length * cost;
      at = t;
      const next = this.crossPortal(cell, from, x0 + dx * t, y0 + dy * t, stepX, stepY, costs);
      if (next < 0) {
        if (hit !== undefined) {
          hit.fraction = t;
          hit.nx = -(planes[base + 3 * side] as number);
          hit.ny = -(planes[base + 3 * side + 1] as number);
        }
        return Infinity;
      }
      from = cell;
      cell = next;
    }
    return Infinity;
  }

  /** Neighbour that a line at (x, y) on the border of `cell` goes on into, or -1. */
  private crossPortal(
    cell: number,
    from: number,
    x: number,
    y: number,
    stepX: number,
    stepY: number,
    costs: Float64Array,
  ): number {
    let best = -1;
    let bestOutside = Infinity;
    const region = this.regionOf(cell);
    const { ofCell, a, b, ends } = region.portals;
    const first = region.slot << LOCAL_BITS;
    const local = cell & LOCAL_MASK;
    for (let i = ofCell.start[local] as number; i < (ofCell.start[local + 1] as number); i++) {
      const p = ofCell.items[i] as number;
      const other = b[p] === cell ? first + (a[p] as number) : (b[p] as number);
      if (other === from) continue;
      const x0 = ends[4 * p] as number;
      const y0 = ends[4 * p + 1] as number;
      const x1 = ends[4 * p + 2] as number;
      const y1 = ends[4 * p + 3] as number;
      if (x < Math.min(x0, x1) - TOLERANCE || x > Math.max(x0, x1) + TOLERANCE) continue;
      if (y < y0 - TOLERANCE || y > y1 + TOLERANCE) continue;
      if (!(this.cost(other, costs) > 0) || this.outside(other, x, y) > TOLERANCE) continue;
      const d = this.outside(other, x + stepX, y + stepY);
      if (best >= 0 && !this.isBetter(other, d, best, bestOutside, costs)) continue;
      best = other;
      bestOutside = d;
    }
    return best;
  }

  /**
   * Which of two cells a line goes on in, from how far it is outside each a little ahead. Along a border it is in
   * both: the cheaper one counts.
   */
  private isBetter(a: number, outA: number, b: number, outB: number, costs: Float64Array): boolean {
    if (outA <= LEAVE && outB <= LEAVE) return this.cost(a, costs) < this.cost(b, costs);
    return outA < outB;
  }
}

/** Looks for the cell closest to a point. Which one it is does not depend on the order of the regions. */
class Nearest {
  cell = -1;
  private readonly point: Vec2 = { x: 0, y: 0 };

  constructor(
    private readonly map: MeshMap,
    private readonly x: number,
    private readonly y: number,
    public distance: number,
    private readonly allowed: (cell: number) => boolean,
    private readonly out: Vec2,
  ) {}

  look(region: Region | undefined): void {
    if (region === undefined) return;
    const { map, x, y, point, out } = this;
    const { box, cells } = region.baked;
    const dx = Math.max(box.x0 - x, 0, x - box.x1);
    const dy = Math.max(box.y0 - y, 0, y - box.y1);
    if (detHypot(dx, dy) > this.distance) return;
    for (let i = 0; i < cells.length; i++) {
      const cell = (region.slot << LOCAL_BITS) + i;
      map.clampToCell(cell, x, y, point);
      const d = detHypot(point.x - x, point.y - y);
      if (d > this.distance) continue;
      if (d === this.distance && this.cell >= 0 && map.rank(cell) > map.rank(this.cell)) continue;
      if (!this.allowed(cell)) continue;
      this.cell = cell;
      this.distance = d;
      out.x = point.x;
      out.y = point.y;
    }
  }
}

/** Whether a neighbour at a side of a region would have the same portals to both. */
function sameSide(a: BakedRegion | undefined, b: BakedRegion | undefined, side: number): boolean {
  const p = a?.sides[side] ?? [];
  const q = b?.sides[side] ?? [];
  return (
    p.length === q.length &&
    p.every((c, i) => {
      const o = q[i];
      return (
        c.cell === o?.cell &&
        c.from === o.from &&
        c.to === o.to &&
        a?.cells[c.cell]?.area === b?.cells[o.cell]?.area
      );
    })
  );
}
