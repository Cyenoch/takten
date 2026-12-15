import { detHypot, v2, xxHash32Words } from "@takten/math";

import { BOTTOM, LEFT, RIGHT, TOP, type Box, type Decomposition, type Trapezoid } from "./bake";

/** Cells and nodes of a region are numbered from 0; with the number of the region in front, across the map. */
export const LOCAL_BITS = 12;
export const MAX_LOCAL = 1 << LOCAL_BITS;
export const LOCAL_MASK = MAX_LOCAL - 1;

/** Outward normal and distance of the four sides of every cell: 12 numbers each. */
export const PLANES = 12;
/** Every pair of nodes around a cell is a step to look at, so long portals get no more parts than this. */
const MAX_PARTS = 12;
/** Squares along a side of a region, to look up the cell at a position. */
const BUCKETS = 4;
/** A position this far outside a cell still counts as in it. */
export const TOLERANCE = 1e-4;
/** Cells of two regions that share less border than this are not connected. */
const THIN = 1e-5;

export const opposite = (side: number): number => (side + 2) % 4;

/** A cell that touches a side of its region, and from where to where. */
interface SideCell {
  readonly cell: number;
  readonly from: number;
  readonly to: number;
}

/** Numbers by the number of something else, one after another: those of `i` are from `start[i]` to `start[i + 1]`. */
export interface Lists {
  readonly start: Int32Array;
  readonly items: Int32Array;
}

function listsOf(count: number, pairs: readonly number[]): Lists {
  const start = new Int32Array(count + 1);
  for (let i = 0; i < pairs.length; i += 2) (start[(pairs[i] as number) + 1] as number)++;
  for (let i = 0; i < count; i++) (start[i + 1] as number) += start[i] as number;
  const at = start.slice();
  const items = new Int32Array(pairs.length / 2);
  for (let i = 0; i < pairs.length; i += 2) {
    items[(at[pairs[i] as number] as number)++] = pairs[i + 1] as number;
  }
  return { start, items };
}

/** What baking a region gives. It depends on nothing but the ground in and around it. */
export class BakedRegion {
  readonly cells: readonly Trapezoid[];
  readonly planes: Float64Array;
  /** Cells by side of the region, from left to right or top to bottom. */
  readonly sides: readonly SideCell[][];
  readonly hash: number;
  /** Size of the ground by area. */
  readonly sizes = new Map<number, number>();
  readonly buckets: readonly number[][];

  constructor(
    readonly mesh: Decomposition,
    readonly box: Box,
  ) {
    const { cells } = mesh;
    if (cells.length > MAX_LOCAL) {
      throw new Error(
        `[navigation] the ground between (${box.x0}, ${box.y0}) and (${box.x1}, ${box.y1}) has ${cells.length} mesh cells, but a region holds ${MAX_LOCAL}; set a smaller regionSize in meshNavigation()`,
      );
    }
    this.cells = cells;
    this.planes = new Float64Array(cells.length * PLANES);
    const values = new Float64Array(cells.length * 7);
    this.sides = [[], [], [], []];
    const touch = (side: number, cell: number, from: number, to: number) => {
      if (to - from > THIN) this.sides[side]?.push({ cell, from, to });
    };
    const near = (a: number, b: number) => Math.abs(a - b) <= THIN;
    const buckets: number[][] = Array.from({ length: BUCKETS * BUCKETS }, () => []);
    cells.forEach((c, i) => {
      writePlanes(this.planes, c, i * PLANES);
      this.sizes.set(c.area, (this.sizes.get(c.area) ?? 0) + sizeOf(c));
      values.set([c.area, c.y0, c.y1, c.left0, c.left1, c.right0, c.right1], i * 7);
      if (c.y0 === box.y0) touch(TOP, i, c.left0, c.right0);
      if (c.y1 === box.y1) touch(BOTTOM, i, c.left1, c.right1);
      if (near(c.left0, box.x0) && near(c.left1, box.x0)) touch(LEFT, i, c.y0, c.y1);
      if (near(c.right0, box.x1) && near(c.right1, box.x1)) touch(RIGHT, i, c.y0, c.y1);
      const col0 = this.bucketOf(Math.min(c.left0, c.left1) - box.x0 - TOLERANCE);
      const col1 = this.bucketOf(Math.max(c.right0, c.right1) - box.x0 + TOLERANCE);
      const row1 = this.bucketOf(c.y1 - box.y0 + TOLERANCE);
      for (let row = this.bucketOf(c.y0 - box.y0 - TOLERANCE); row <= row1; row++) {
        for (let col = col0; col <= col1; col++) buckets[row * BUCKETS + col]?.push(i);
      }
    });
    for (const side of this.sides) side.sort((a, b) => a.from - b.from);
    this.buckets = buckets;
    this.hash = xxHash32Words(new Uint32Array(values.buffer));
  }

  private bucketOf(v: number): number {
    const size = (this.box.x1 - this.box.x0) / BUCKETS;
    return v2.clamp(Math.floor(v / size), 0, BUCKETS - 1);
  }

  /** Cells that may be at a position. */
  bucketAt(x: number, y: number): readonly number[] {
    const { box } = this;
    return this.buckets[
      this.bucketOf(y - box.y0) * BUCKETS + this.bucketOf(x - box.x0)
    ] as readonly number[];
  }

  /** How far a position is outside a cell; 0 or less inside. */
  outside(cell: number, x: number, y: number): number {
    const { planes } = this;
    let worst = -Infinity;
    for (let i = cell * PLANES, end = i + PLANES; i < end; i += 3) {
      const d =
        (planes[i] as number) * x + (planes[i + 1] as number) * y - (planes[i + 2] as number);
      if (d > worst) worst = d;
    }
    return worst;
  }
}

/** Size of a cell. */
export const sizeOf = (c: Trapezoid): number =>
  ((c.right0 - c.left0 + c.right1 - c.left1) / 2) * (c.y1 - c.y0);

function writePlanes(planes: Float64Array, c: Trapezoid, at: number): void {
  const height = c.y1 - c.y0;
  planes.set([0, -1, -c.y0], at + 3 * TOP);
  planes.set([0, 1, c.y1], at + 3 * BOTTOM);
  const right = c.right1 - c.right0;
  const rightLength = detHypot(right, height);
  let nx = height / rightLength;
  let ny = -right / rightLength;
  planes.set([nx, ny, nx * c.right0 + ny * c.y0], at + 3 * RIGHT);
  const left = c.left1 - c.left0;
  const leftLength = detHypot(left, height);
  nx = -height / leftLength;
  ny = left / leftLength;
  planes.set([nx, ny, nx * c.left0 + ny * c.y0], at + 3 * LEFT);
}

/**
 * Borders that cells share, and the nodes on them that searches may pass through: both ends and, on long portals, points
 * in between. First come the portals inside the region, then those to its neighbours by side. A portal to a neighbour
 * exists in both regions, at the same place among those of its side.
 */
export interface Portals {
  readonly count: number;
  /** Cell of this region. */
  readonly a: Int32Array;
  /** The cell behind it, numbered across the map. */
  readonly b: Int32Array;
  /** Side of `a` it is on. */
  readonly side: Uint8Array;
  /** Both ends: x0, y0, x1, y1. */
  readonly ends: Float64Array;
  /** First portal to the neighbour at each side, and the end. */
  readonly sideStart: Int32Array;
  readonly ofCell: Lists;
  readonly nodeX: Float64Array;
  readonly nodeY: Float64Array;
  readonly nodePortal: Int32Array;
  readonly nodesOfCell: Lists;
  /** First node of each portal, and the end. */
  readonly nodeStart: Int32Array;
  /** Nodes in the same place are one point. */
  readonly pointOfNode: Int32Array;
  readonly pointCount: number;
  readonly pointsOfCell: Lists;
}

/** `neighbors` by side, each with the number of its first cell across the map. */
export function linkRegion(
  baked: BakedRegion,
  firstCell: number,
  neighbors: readonly ({ readonly baked: BakedRegion; readonly firstCell: number } | undefined)[],
  spacing: number,
): Portals {
  const { mesh, box } = baked;
  const a: number[] = [];
  const b: number[] = [];
  const sides: number[] = [];
  const ends: number[] = [];
  for (const p of mesh.portals) {
    a.push(p.a);
    b.push(firstCell + p.b);
    sides.push(p.side);
    ends.push(p.x0, p.y0, p.x1, p.y1);
  }
  const sideStart = new Int32Array(5);
  neighbors.forEach((neighbor, side) => {
    sideStart[side] = a.length;
    if (neighbor === undefined) return;
    const own = baked.sides[side] as readonly SideCell[];
    const others = neighbor.baked.sides[opposite(side)] as readonly SideCell[];
    for (let i = 0, j = 0; i < own.length && j < others.length;) {
      const p = own[i] as SideCell;
      const q = others[j] as SideCell;
      const from = Math.max(p.from, q.from);
      const to = Math.min(p.to, q.to);
      if (to - from > THIN) {
        a.push(p.cell);
        b.push(neighbor.firstCell + q.cell);
        sides.push(side);
        if (side === TOP) ends.push(from, box.y0, to, box.y0);
        else if (side === BOTTOM) ends.push(from, box.y1, to, box.y1);
        else if (side === LEFT) ends.push(box.x0, from, box.x0, to);
        else ends.push(box.x1, from, box.x1, to);
      }
      if (p.to < q.to) i++;
      else j++;
    }
  });
  sideStart[4] = a.length;

  const portalsOfCell: number[] = [];
  const nodesOfCell: number[] = [];
  const nodeX: number[] = [];
  const nodeY: number[] = [];
  const nodePortal: number[] = [];
  const nodeStart = new Int32Array(a.length + 1);
  a.forEach((cell, p) => {
    const inner = p < mesh.portals.length;
    portalsOfCell.push(cell, p);
    if (inner) portalsOfCell.push((b[p] as number) - firstCell, p);
    const x0 = ends[4 * p] as number;
    const y0 = ends[4 * p + 1] as number;
    const x1 = ends[4 * p + 2] as number;
    const y1 = ends[4 * p + 3] as number;
    const parts = v2.clamp(Math.ceil(detHypot(x1 - x0, y1 - y0) / spacing), 1, MAX_PARTS);
    for (let k = 0; k <= parts; k++) {
      nodesOfCell.push(cell, nodeX.length);
      if (inner) nodesOfCell.push((b[p] as number) - firstCell, nodeX.length);
      nodeX.push(k === parts ? x1 : x0 + ((x1 - x0) * k) / parts);
      nodeY.push(k === parts ? y1 : y0 + ((y1 - y0) * k) / parts);
      nodePortal.push(p);
    }
    nodeStart[p + 1] = nodeX.length;
  });
  if (nodeX.length > MAX_LOCAL) {
    throw new Error(
      `[navigation] the mesh between (${box.x0}, ${box.y0}) and (${box.x1}, ${box.y1}) has ${nodeX.length} portal points, but a region holds ${MAX_LOCAL}; set a smaller regionSize or a larger portalSpacing in meshNavigation()`,
    );
  }
  const points = new Map<number, Map<number, number>>();
  let pointCount = 0;
  const pointOfNode = Int32Array.from(nodeX, (x, n) => {
    const y = nodeY[n] as number;
    let column = points.get(x);
    if (column === undefined) points.set(x, (column = new Map()));
    let point = column.get(y);
    if (point === undefined) column.set(y, (point = pointCount++));
    return point;
  });
  const seen = new Set<number>();
  const pointsOfCell: number[] = [];
  for (let i = 0; i < nodesOfCell.length; i += 2) {
    const cell = nodesOfCell[i] as number;
    const point = pointOfNode[nodesOfCell[i + 1] as number] as number;
    if (seen.has(cell * MAX_LOCAL + point)) continue;
    seen.add(cell * MAX_LOCAL + point);
    pointsOfCell.push(cell, point);
  }
  return {
    count: a.length,
    a: Int32Array.from(a),
    b: Int32Array.from(b),
    side: Uint8Array.from(sides),
    ends: Float64Array.from(ends),
    sideStart,
    ofCell: listsOf(mesh.cells.length, portalsOfCell),
    nodeX: Float64Array.from(nodeX),
    nodeY: Float64Array.from(nodeY),
    nodePortal: Int32Array.from(nodePortal),
    nodesOfCell: listsOf(mesh.cells.length, nodesOfCell),
    nodeStart,
    pointOfNode,
    pointCount,
    pointsOfCell: listsOf(mesh.cells.length, pointsOfCell),
  };
}
