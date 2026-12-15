/** What a grid is made over. */
export interface Boxes {
  readonly capacity: number;
  readonly minX: Float64Array;
  readonly minY: Float64Array;
  readonly maxX: Float64Array;
  readonly maxY: Float64Array;
}

/** A collider covering more cells than this is tested against everything instead of filling the grid. */
const MAX_CELLS = 64;
/** Keeps cell coordinates inside int32 whatever the position. */
const CELL_LIMIT = 1e9;

function hashCell(cx: number, cy: number): number {
  return (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663)) >>> 0;
}

/**
 * Uniform grid over bounds, for example those of `Hulls`, hashed so the world needs no limits. It is derived data: rebuilt from the
 * hulls whenever they change, and its cell size and hashing never affect results, only which candidates are looked at.
 */
export class Grid {
  private readonly hulls: Boxes;
  private n = 0;
  private cell = 1;
  private inv = 1;
  private pad = 0;
  private mask = 0;
  private starts = new Uint32Array(0);
  private entryHull = new Uint16Array(0);
  private entryX = new Int32Array(0);
  private entryY = new Int32Array(0);
  private big: number[] = [];
  /** Hulls that moved since the grid was built: skipped in the cells, always looked at. */
  private loose: number[] = [];
  private isLoose = new Uint8Array(0);
  private stamps = new Uint32Array(0);
  private stamp = 0;

  /** Candidates of the last `collect`, each hull once, in no particular order. */
  found = new Uint16Array(0);
  foundCount = 0;
  /** Pairs of the last `findPairs` as `i << 16 | j` with i < j, ascending. */
  pairs = new Uint32Array(256);
  pairCount = 0;

  constructor(hulls: Boxes) {
    this.hulls = hulls;
  }

  get looseCount(): number {
    return this.loose.length;
  }

  markLoose(i: number): void {
    if (this.isLoose[i] === 1) return;
    this.isLoose[i] = 1;
    this.loose.push(i);
  }

  private toCell(v: number): number {
    const c = Math.floor(v * this.inv);
    return c < -CELL_LIMIT ? -CELL_LIMIT : c > CELL_LIMIT ? CELL_LIMIT : c;
  }

  /** `pad` is how close two bounds must come to form a pair. */
  build(n: number, pad: number): void {
    const h = this.hulls;
    this.n = n;
    this.pad = pad / 2;
    this.loose.length = 0;
    this.big.length = 0;
    if (this.isLoose.length < n) {
      this.isLoose = new Uint8Array(h.capacity);
      this.stamps = new Uint32Array(h.capacity);
      this.found = new Uint16Array(h.capacity);
      this.stamp = 0;
    }
    this.isLoose.fill(0);
    if (n === 0) return;

    // Harmonic mean of the sizes: a few huge platforms do not blow up the cells of many small bodies.
    let inverseSum = 0;
    let sized = 0;
    for (let i = 0; i < n; i++) {
      const w = h.maxX[i]! - h.minX[i]!;
      const t = h.maxY[i]! - h.minY[i]!;
      const span = w > t ? w : t;
      if (span > 0) {
        inverseSum += 1 / span;
        sized++;
      }
    }
    this.cell = sized > 0 ? (2 * sized) / inverseSum : 64;
    this.inv = 1 / this.cell;

    let total = 0;
    for (let i = 0; i < n; i++) {
      const cells = this.cellsOf(i);
      if (cells > MAX_CELLS) this.big.push(i);
      else total += cells;
    }
    let buckets = 16;
    while (buckets < total) buckets *= 2;
    this.mask = buckets - 1;
    if (this.starts.length < buckets + 1) this.starts = new Uint32Array(buckets + 1);
    const starts = this.starts;
    starts.fill(0);
    if (this.entryHull.length < total) {
      this.entryHull = new Uint16Array(total * 2);
      this.entryX = new Int32Array(total * 2);
      this.entryY = new Int32Array(total * 2);
    }

    // Counting sort by bucket, filled from the back so hulls stay ascending inside a bucket.
    for (let i = 0; i < n; i++) {
      if (this.cellsOf(i) > MAX_CELLS) continue;
      this.eachCell(i, (bucket) => {
        starts[bucket] = starts[bucket]! + 1;
      });
    }
    for (let k = 1; k <= buckets; k++) starts[k] = starts[k]! + starts[k - 1]!;
    for (let i = n - 1; i >= 0; i--) {
      if (this.cellsOf(i) > MAX_CELLS) continue;
      this.eachCell(i, (bucket, cx, cy) => {
        const at = starts[bucket]! - 1;
        starts[bucket] = at;
        this.entryHull[at] = i;
        this.entryX[at] = cx;
        this.entryY[at] = cy;
      });
    }
  }

  private cellsOf(i: number): number {
    const h = this.hulls;
    const p = this.pad;
    const w = this.toCell(h.maxX[i]! + p) - this.toCell(h.minX[i]! - p) + 1;
    return w * (this.toCell(h.maxY[i]! + p) - this.toCell(h.minY[i]! - p) + 1);
  }

  private eachCell(i: number, visit: (bucket: number, cx: number, cy: number) => void): void {
    const h = this.hulls;
    const p = this.pad;
    const x1 = this.toCell(h.maxX[i]! + p);
    const y1 = this.toCell(h.maxY[i]! + p);
    for (let cy = this.toCell(h.minY[i]! - p); cy <= y1; cy++) {
      for (let cx = this.toCell(h.minX[i]! - p); cx <= x1; cx++) {
        visit(hashCell(cx, cy) & this.mask, cx, cy);
      }
    }
  }

  /** All pairs with bounds within `pad` of each other and at least one `movable` member. The grid must be fresh. */
  findPairs(movable: Uint8Array): void {
    const h = this.hulls;
    const { minX, minY, maxX, maxY } = h;
    const { starts, entryHull, entryX, entryY, pad } = this;
    const reach = pad * 2;
    this.pairCount = 0;
    if (this.n === 0) return;
    for (let bucket = 0; bucket <= this.mask; bucket++) {
      const end = starts[bucket + 1]!;
      for (let p = starts[bucket]!; p < end - 1; p++) {
        const i = entryHull[p]!;
        const cx = entryX[p]!;
        const cy = entryY[p]!;
        const iMovable = movable[i]!;
        for (let q = p + 1; q < end; q++) {
          const j = entryHull[q]!;
          if ((iMovable | movable[j]!) === 0) continue;
          if (entryX[q] !== cx || entryY[q] !== cy) continue;
          if (minX[i]! - reach > maxX[j]! || minX[j]! - reach > maxX[i]!) continue;
          if (minY[i]! - reach > maxY[j]! || minY[j]! - reach > maxY[i]!) continue;
          // Both cover every cell of their common area: report the pair only in its first one.
          if (this.toCell(Math.max(minX[i]!, minX[j]!) - pad) !== cx) continue;
          if (this.toCell(Math.max(minY[i]!, minY[j]!) - pad) !== cy) continue;
          this.addPair(i, j);
        }
      }
    }
    for (const i of this.big) {
      for (let j = 0; j < this.n; j++) {
        if (j === i || (movable[i]! | movable[j]!) === 0) continue;
        if (minX[i]! - reach > maxX[j]! || minX[j]! - reach > maxX[i]!) continue;
        if (minY[i]! - reach > maxY[j]! || minY[j]! - reach > maxY[i]!) continue;
        if (j < i && this.cellsOf(j) > MAX_CELLS) continue;
        if (i < j) this.addPair(i, j);
        else this.addPair(j, i);
      }
    }
    this.pairs.subarray(0, this.pairCount).sort();
  }

  private addPair(i: number, j: number): void {
    if (this.pairCount === this.pairs.length) {
      const grown = new Uint32Array(this.pairs.length * 2);
      grown.set(this.pairs);
      this.pairs = grown;
    }
    this.pairs[this.pairCount++] = ((i << 16) | j) >>> 0;
  }

  /** Collects every hull whose bounds a box sweeping from its position by (dx, dy) may touch (plus some it does not). */
  collect(minX: number, minY: number, maxX: number, maxY: number, dx: number, dy: number): void {
    this.foundCount = 0;
    if (this.n === 0) return;
    if (++this.stamp === 0x100000000) {
      this.stamps.fill(0);
      this.stamp = 1;
    }
    const width = maxX - minX;
    const height = maxY - minY;
    const columns = (width + Math.abs(dx)) * this.inv + 2;
    const cells = columns * (height * this.inv + 2) + Math.abs(dy) * this.inv;
    if (!(cells < 2 * this.n + 32)) {
      for (let i = 0; i < this.n; i++) this.found[i] = i;
      this.foundCount = this.n;
      return;
    }
    for (const i of this.big) this.take(i);
    for (const i of this.loose) this.take(i);

    if (dx === 0 && dy === 0) {
      const x0 = this.toCell(minX);
      const x1 = this.toCell(maxX);
      const y0 = this.toCell(minY);
      const y1 = this.toCell(maxY);
      const { entryHull, entryX, entryY, found, isLoose, mask, stamp, stamps, starts } = this;
      let count = this.foundCount;
      for (let cy = y0; cy <= y1; cy++) {
        const yHash = Math.imul(cy, 19349663);
        for (let cx = x0; cx <= x1; cx++) {
          const bucket = ((Math.imul(cx, 73856093) ^ yHash) >>> 0) & mask;
          for (let p = starts[bucket]!, end = starts[bucket + 1]!; p < end; p++) {
            if (entryX[p] !== cx || entryY[p] !== cy) continue;
            const i = entryHull[p]!;
            if (isLoose[i] !== 0 || stamps[i] === stamp) continue;
            stamps[i] = stamp;
            found[count++] = i;
          }
        }
      }
      this.foundCount = count;
      return;
    }

    // Column by column: the part of the motion during which the box is over the column gives the rows to visit.
    const last = this.toCell(Math.max(maxX, maxX + dx));
    for (let cx = this.toCell(Math.min(minX, minX + dx)); cx <= last; cx++) {
      let t0 = 0;
      let t1 = 1;
      if (dx !== 0) {
        const left = (cx * this.cell - maxX) / dx;
        const right = ((cx + 1) * this.cell - minX) / dx;
        t0 = Math.min(1, Math.max(0, Math.min(left, right)));
        t1 = Math.max(0, Math.min(1, Math.max(left, right)));
      }
      const y0 = dy * t0;
      const y1 = dy * t1;
      const bottom = this.toCell(maxY + Math.max(y0, y1));
      for (let cy = this.toCell(minY + Math.min(y0, y1)); cy <= bottom; cy++) this.takeCell(cx, cy);
    }
  }

  private takeCell(cx: number, cy: number): void {
    const bucket = hashCell(cx, cy) & this.mask;
    for (let p = this.starts[bucket]!, end = this.starts[bucket + 1]!; p < end; p++) {
      if (this.entryX[p] !== cx || this.entryY[p] !== cy) continue;
      const i = this.entryHull[p]!;
      if (this.isLoose[i] === 0) this.take(i);
    }
  }

  private take(i: number): void {
    if (this.stamps[i] === this.stamp) return;
    this.stamps[i] = this.stamp;
    this.found[this.foundCount++] = i;
  }
}

/** Sorts the first `count` entries of `found` ascending without allocating a subarray for small counts. */
export function sortFound(found: Uint16Array, count: number): void {
  if (count <= 24) {
    for (let i = 1; i < count; i++) {
      const key = found[i]!;
      let j = i - 1;
      while (j >= 0 && found[j]! > key) {
        found[j + 1] = found[j]!;
        j--;
      }
      found[j + 1] = key;
    }
    return;
  }
  found.subarray(0, count).sort();
}
