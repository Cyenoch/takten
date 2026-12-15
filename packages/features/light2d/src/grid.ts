import type { Edges } from "./shadows";

const DEFAULT_CELL_SIZE = 128;
const MIN_CELL_SIZE = 32;
const MAX_CELL_SIZE = 512;
const MAX_CELLS_PER_EDGE = 64;
const EDGE_STRIDE = 4;

function cellHash(cx: number, cy: number): number {
  return (Math.imul(cx | 0, 73856093) ^ Math.imul(cy | 0, 19349663)) >>> 0;
}

function nextPow2(n: number): number {
  let p = 256;
  while (p < n) p <<= 1;
  return p;
}

function fitsInt32CellRange(cMinX: number, cMaxX: number, cMinY: number, cMaxY: number): boolean {
  return (
    (cMinX | 0) === cMinX && (cMaxX | 0) === cMaxX && (cMinY | 0) === cMinY && (cMaxY | 0) === cMaxY
  );
}

/** Pick a power-of-two cell size near twice the average edge span so normal edges touch 1-4 cells. */
function pickCellSize(edges: Edges): number {
  if (edges.count === 0) return DEFAULT_CELL_SIZE;
  const step = Math.max(1, edges.count >> 6);
  let sum = 0;
  let samples = 0;
  for (let e = 0; e < edges.count; e += step) {
    const base = e * EDGE_STRIDE;
    const ax = edges.data[base] as number;
    const ay = edges.data[base + 1] as number;
    const bx = edges.data[base + 2] as number;
    const by = edges.data[base + 3] as number;
    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(bx) ||
      !Number.isFinite(by)
    ) {
      continue;
    }
    sum += Math.max(Math.abs(bx - ax), Math.abs(by - ay));
    samples++;
  }
  if (samples === 0) return DEFAULT_CELL_SIZE;
  const target = (sum / samples) * 2;
  let size = MIN_CELL_SIZE;
  while (size < MAX_CELL_SIZE && size < target) size <<= 1;
  return size;
}

/**
 * Deterministic flat spatial hash grid over `Edges`, supporting full rebuilds on topology changes
 * and incremental per-edge updates when only dynamic occluders move.
 */
export class EdgeGrid {
  cellSize = DEFAULT_CELL_SIZE;
  candidates = new Int32Array(64);
  candidateCount = 0;

  private valid = false;
  private indexedCount = 0;
  private tableMask = 255;
  private bucketHead = new Int32Array(256).fill(-1);

  private edgeHead = new Int32Array(64).fill(-1);
  private overflowPos = new Int32Array(64).fill(-1);
  private overflowEdges = new Int32Array(64);
  private overflowCount = 0;
  private visited = new Uint32Array(64);
  private stamp = 0;

  private nodeEdge = new Int32Array(256);
  private nodeCx = new Int32Array(256);
  private nodeCy = new Int32Array(256);
  private nodeNext = new Int32Array(256);
  private nodePrev = new Int32Array(256);
  private nodeEdgeNext = new Int32Array(256);
  private nodeCount = 0;
  private freeHead = -1;

  invalidate(): void {
    this.valid = false;
  }

  sync(edges: Edges, changed: readonly unknown[] | "all", changedEdges: readonly number[]): void {
    if (
      !this.valid ||
      changed === "all" ||
      edges.count !== this.indexedCount ||
      changedEdges.length > edges.count >> 1
    ) {
      this.rebuild(edges);
      return;
    }
    if (changedEdges.length === 0) return;
    if (edges.count > this.edgeHead.length) {
      this.rebuild(edges);
      return;
    }
    for (let i = 0; i < changedEdges.length; i++) {
      const e = changedEdges[i] as number;
      this.removeEdge(e);
      this.insertEdge(edges, e);
    }
  }

  rebuild(edges: Edges): void {
    this.valid = true;
    this.indexedCount = edges.count;
    this.cellSize = pickCellSize(edges);
    this.ensureEdgeCapacity(edges.count);
    const wantedBuckets = nextPow2(Math.max(256, edges.count * 4));
    if (this.bucketHead.length < wantedBuckets) {
      this.bucketHead = new Int32Array(wantedBuckets);
    }
    this.tableMask = this.bucketHead.length - 1;
    this.bucketHead.fill(-1);
    this.edgeHead.fill(-1, 0, edges.count);
    this.overflowPos.fill(-1, 0, edges.count);
    this.overflowCount = 0;
    this.nodeCount = 0;
    this.freeHead = -1;
    for (let e = 0; e < edges.count; e++) {
      this.insertEdge(edges, e);
    }
  }

  /**
   * Collects deduplicated candidate edge indices whose cells intersect `[minX, maxX] x [minY, maxY]`.
   * Returns `false` when the query box covers more cells than total edges (caller should scan all edges).
   */
  queryBox(minX: number, minY: number, maxX: number, maxY: number, totalEdges: number): boolean {
    if (!this.valid || totalEdges === 0) {
      this.candidateCount = 0;
      return true;
    }
    if (
      !Number.isFinite(minX) ||
      !Number.isFinite(minY) ||
      !Number.isFinite(maxX) ||
      !Number.isFinite(maxY)
    ) {
      return false;
    }
    if (maxX < minX || maxY < minY) {
      this.candidateCount = 0;
      return true;
    }
    const inv = 1 / this.cellSize;
    const cMinX = Math.floor(minX * inv);
    const cMaxX = Math.floor(maxX * inv);
    const cMinY = Math.floor(minY * inv);
    const cMaxY = Math.floor(maxY * inv);
    if (!fitsInt32CellRange(cMinX, cMaxX, cMinY, cMaxY)) return false;
    const cellCount = (cMaxX - cMinX + 1) * (cMaxY - cMinY + 1);
    if (cellCount <= 0 || cellCount > totalEdges) return false;

    let stamp = ++this.stamp;
    if (stamp === 0xffffffff) {
      this.visited.fill(0);
      stamp = 1;
      this.stamp = 1;
    }

    let count = 0;
    for (let i = 0; i < this.overflowCount; i++) {
      const e = this.overflowEdges[i] as number;
      this.visited[e] = stamp;
      this.candidates[count++] = e;
    }

    const { bucketHead, nodeCx, nodeCy, nodeEdge, nodeNext, visited, candidates, tableMask } = this;
    for (let cy = cMinY; cy <= cMaxY; cy++) {
      for (let cx = cMinX; cx <= cMaxX; cx++) {
        let node = bucketHead[cellHash(cx, cy) & tableMask] as number;
        while (node !== -1) {
          if (nodeCx[node] === cx && nodeCy[node] === cy) {
            const e = nodeEdge[node] as number;
            if (visited[e] !== stamp) {
              visited[e] = stamp;
              candidates[count++] = e;
            }
          }
          node = nodeNext[node] as number;
        }
      }
    }
    this.candidateCount = count;
    return true;
  }

  private ensureEdgeCapacity(count: number): void {
    if (count <= this.edgeHead.length) return;
    let cap = this.edgeHead.length;
    while (cap < count) cap <<= 1;
    const nextHead = new Int32Array(cap).fill(-1);
    nextHead.set(this.edgeHead);
    this.edgeHead = nextHead;

    const nextOverflowPos = new Int32Array(cap).fill(-1);
    nextOverflowPos.set(this.overflowPos);
    this.overflowPos = nextOverflowPos;

    const nextOverflowEdges = new Int32Array(cap);
    nextOverflowEdges.set(this.overflowEdges);
    this.overflowEdges = nextOverflowEdges;

    const nextVisited = new Uint32Array(cap);
    nextVisited.set(this.visited);
    this.visited = nextVisited;

    const nextCandidates = new Int32Array(cap);
    nextCandidates.set(this.candidates);
    this.candidates = nextCandidates;
  }

  private allocNode(): number {
    if (this.freeHead !== -1) {
      const node = this.freeHead;
      this.freeHead = this.nodeNext[node] as number;
      return node;
    }
    if (this.nodeCount === this.nodeEdge.length) this.growNodes();
    return this.nodeCount++;
  }

  private growNodes(): void {
    const cap = this.nodeEdge.length << 1;
    const grow = (src: Int32Array) => {
      const dst = new Int32Array(cap);
      dst.set(src);
      return dst;
    };
    this.nodeEdge = grow(this.nodeEdge);
    this.nodeCx = grow(this.nodeCx);
    this.nodeCy = grow(this.nodeCy);
    this.nodeNext = grow(this.nodeNext);
    this.nodePrev = grow(this.nodePrev);
    this.nodeEdgeNext = grow(this.nodeEdgeNext);
  }

  private removeEdge(e: number): void {
    const pos = this.overflowPos[e] as number;
    if (pos !== -1) {
      const last = --this.overflowCount;
      if (pos !== last) {
        const moved = this.overflowEdges[last] as number;
        this.overflowEdges[pos] = moved;
        this.overflowPos[moved] = pos;
      }
      this.overflowPos[e] = -1;
    }
    let node = this.edgeHead[e] as number;
    this.edgeHead[e] = -1;
    while (node !== -1) {
      const nextForEdge = this.nodeEdgeNext[node] as number;
      const bucket =
        cellHash(this.nodeCx[node] as number, this.nodeCy[node] as number) & this.tableMask;
      const prev = this.nodePrev[node] as number;
      const next = this.nodeNext[node] as number;
      if (prev !== -1) this.nodeNext[prev] = next;
      else this.bucketHead[bucket] = next;
      if (next !== -1) this.nodePrev[next] = prev;
      this.nodeNext[node] = this.freeHead;
      this.freeHead = node;
      node = nextForEdge;
    }
  }

  private insertEdge(edges: Edges, e: number): void {
    const base = e * EDGE_STRIDE;
    const ax = edges.data[base] as number;
    const ay = edges.data[base + 1] as number;
    const bx = edges.data[base + 2] as number;
    const by = edges.data[base + 3] as number;
    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(bx) ||
      !Number.isFinite(by)
    ) {
      return;
    }
    const minX = ax < bx ? ax : bx;
    const maxX = ax > bx ? ax : bx;
    const minY = ay < by ? ay : by;
    const maxY = ay > by ? ay : by;
    const inv = 1 / this.cellSize;
    const cMinX = Math.floor(minX * inv);
    const cMaxX = Math.floor(maxX * inv);
    const cMinY = Math.floor(minY * inv);
    const cMaxY = Math.floor(maxY * inv);
    const span = (cMaxX - cMinX + 1) * (cMaxY - cMinY + 1);
    if (!fitsInt32CellRange(cMinX, cMaxX, cMinY, cMaxY) || span <= 0 || span > MAX_CELLS_PER_EDGE) {
      const pos = this.overflowCount++;
      this.overflowEdges[pos] = e;
      this.overflowPos[e] = pos;
      return;
    }
    for (let cy = cMinY; cy <= cMaxY; cy++) {
      for (let cx = cMinX; cx <= cMaxX; cx++) {
        const node = this.allocNode();
        const bucket = cellHash(cx, cy) & this.tableMask;
        const oldHead = this.bucketHead[bucket] as number;
        this.nodeEdge[node] = e;
        this.nodeCx[node] = cx;
        this.nodeCy[node] = cy;
        this.nodePrev[node] = -1;
        this.nodeNext[node] = oldHead;
        if (oldHead !== -1) this.nodePrev[oldHead] = node;
        this.bucketHead[bucket] = node;
        this.nodeEdgeNext[node] = this.edgeHead[e] as number;
        this.edgeHead[e] = node;
      }
    }
  }
}
