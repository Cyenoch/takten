import { EcsError } from "./types";

const PRIME1 = 0x9e3779b1;
const PRIME2 = 0x85ebca77;
const PRIME3 = 0xc2b2ae3d;
const PRIME4 = 0x27d4eb2f;
const PRIME5 = 0x165667b1;

function rotl32(x: number, r: number): number {
  return ((x << r) | (x >>> (32 - r))) >>> 0;
}

/**
 * Pure-integer deterministic xxHash32 over 32-bit words. Pass a signed view to reuse it without allocating.
 * Uses only 32-bit integer arithmetic (`Math.imul` and bitwise shifts),
 * producing bit-identical results across V8, JSC (Bun), SpiderMonkey, and Workers.
 */
export function xxHash32Words(words: Int32Array | Uint32Array, seed = 0): number {
  const signed =
    words instanceof Int32Array
      ? words
      : new Int32Array(words.buffer, words.byteOffset, words.length);
  return xxHash32Slice(signed, signed.length, seed);
}

/**
 * Single-buffer fast path for hashing the first `len` signed 32-bit words in place.
 * The views are signed and everything stays int32 (`| 0` after each add, one `>>> 0` at the very
 * end): a `Uint32Array` load or a `>>> 0` above 2^31 leaves the int32 fast path and is handled as a double, which cost
 * JavaScriptCore ~30% of the whole hash.
 */
function xxHash32Slice(words: Int32Array, len: number, seed: number): number {
  let h: number;
  let i = 0;

  if (len >= 4) {
    let v1 = (seed + PRIME1 + PRIME2) | 0;
    let v2 = (seed + PRIME2) | 0;
    let v3 = seed | 0;
    let v4 = (seed - PRIME1) | 0;
    const limit = len - 4;

    while (i <= limit) {
      v1 = (v1 + Math.imul(words[i] as number, PRIME2)) | 0;
      v1 = Math.imul((v1 << 13) | (v1 >>> 19), PRIME1);
      v2 = (v2 + Math.imul(words[i + 1] as number, PRIME2)) | 0;
      v2 = Math.imul((v2 << 13) | (v2 >>> 19), PRIME1);
      v3 = (v3 + Math.imul(words[i + 2] as number, PRIME2)) | 0;
      v3 = Math.imul((v3 << 13) | (v3 >>> 19), PRIME1);
      v4 = (v4 + Math.imul(words[i + 3] as number, PRIME2)) | 0;
      v4 = Math.imul((v4 << 13) | (v4 >>> 19), PRIME1);
      i += 4;
    }

    h =
      (((v1 << 1) | (v1 >>> 31)) +
        ((v2 << 7) | (v2 >>> 25)) +
        ((v3 << 12) | (v3 >>> 20)) +
        ((v4 << 18) | (v4 >>> 14))) |
      0;
  } else {
    h = (seed + PRIME5) | 0;
  }

  h = (h + (len << 2)) | 0;

  while (i < len) {
    h = (h + Math.imul(words[i] as number, PRIME3)) | 0;
    h = Math.imul((h << 17) | (h >>> 15), PRIME4);
    i++;
  }

  h = Math.imul(h ^ (h >>> 15), PRIME2);
  h = Math.imul(h ^ (h >>> 13), PRIME3);
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * The hash of the first `headLength` words of `head`, a multiple of 4, followed by the first `tailLength` of `tail`.
 */
function xxHash32Int(
  head: Int32Array,
  headLength: number,
  tail: Int32Array,
  tailLength: number,
  seed: number,
): number {
  const len = headLength + tailLength;
  let h: number;
  let i = 0;

  if (len >= 4) {
    let v1 = (seed + PRIME1 + PRIME2) | 0;
    let v2 = (seed + PRIME2) | 0;
    let v3 = seed | 0;
    let v4 = (seed - PRIME1) | 0;

    const headLimit = headLength - 4;
    while (i <= headLimit) {
      v1 = (v1 + Math.imul(head[i] as number, PRIME2)) | 0;
      v1 = Math.imul((v1 << 13) | (v1 >>> 19), PRIME1);
      v2 = (v2 + Math.imul(head[i + 1] as number, PRIME2)) | 0;
      v2 = Math.imul((v2 << 13) | (v2 >>> 19), PRIME1);
      v3 = (v3 + Math.imul(head[i + 2] as number, PRIME2)) | 0;
      v3 = Math.imul((v3 << 13) | (v3 >>> 19), PRIME1);
      v4 = (v4 + Math.imul(head[i + 3] as number, PRIME2)) | 0;
      v4 = Math.imul((v4 << 13) | (v4 >>> 19), PRIME1);
      i += 4;
    }

    i = 0;
    const tailLimit = tailLength - 4;
    while (i <= tailLimit) {
      v1 = (v1 + Math.imul(tail[i] as number, PRIME2)) | 0;
      v1 = Math.imul((v1 << 13) | (v1 >>> 19), PRIME1);
      v2 = (v2 + Math.imul(tail[i + 1] as number, PRIME2)) | 0;
      v2 = Math.imul((v2 << 13) | (v2 >>> 19), PRIME1);
      v3 = (v3 + Math.imul(tail[i + 2] as number, PRIME2)) | 0;
      v3 = Math.imul((v3 << 13) | (v3 >>> 19), PRIME1);
      v4 = (v4 + Math.imul(tail[i + 3] as number, PRIME2)) | 0;
      v4 = Math.imul((v4 << 13) | (v4 >>> 19), PRIME1);
      i += 4;
    }

    h =
      (((v1 << 1) | (v1 >>> 31)) +
        ((v2 << 7) | (v2 >>> 25)) +
        ((v3 << 12) | (v3 >>> 20)) +
        ((v4 << 18) | (v4 >>> 14))) |
      0;
  } else {
    h = (seed + PRIME5) | 0;
  }

  h = (h + (len << 2)) | 0;

  while (i < tailLength) {
    h = (h + Math.imul(tail[i] as number, PRIME3)) | 0;
    h = Math.imul((h << 17) | (h >>> 15), PRIME4);
    i++;
  }

  h = Math.imul(h ^ (h >>> 15), PRIME2);
  h = Math.imul(h ^ (h >>> 13), PRIME3);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Largest Arena the int32 offset arithmetic of the layout planner can address. */
const MAX_ARENA_BYTES = 0x7ffffff8;

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer")?.get as (
  this: Uint8Array,
) => ArrayBufferLike;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, "byteOffset")
  ?.get as (this: Uint8Array) => number;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength")
  ?.get as (this: Uint8Array) => number;

const NO_BYTES = new Uint8Array(0);

/**
 * Checks via intrinsic getters that external `view` does not alias `arenaBuffer`, then returns a
 * plain `Uint8Array` over its intrinsic backing range. Defeats subclass overrides, shadowed
 * properties, and detached buffers (intrinsic `byteLength === 0` returns an empty view so callers
 * reach typed `SNAPSHOT_MISMATCH` instead of a native `TypeError`).
 */
export function plainExternalBytes(
  view: Uint8Array,
  arenaBuffer: ArrayBuffer | undefined,
  op: "snapshot" | "restore",
): Uint8Array {
  const buffer = typedArrayBuffer.call(view);
  if (buffer === arenaBuffer) {
    throw new EcsError(
      "INVALID_OPERATION",
      op === "snapshot"
        ? "snapshot() target cannot alias the World's Arena buffer"
        : "restore() snapshot cannot alias the World's Arena buffer",
    );
  }
  const byteLength = typedArrayByteLength.call(view);
  if (byteLength === 0) return NO_BYTES;
  return new Uint8Array(buffer, typedArrayByteOffset.call(view), byteLength);
}

/** Where something is in the Arena. */
export interface ArenaRange {
  readonly offset: number;
}

interface RowColumn {
  offset: number;
  end: number;
  readonly rowBytes: number;
  /** What every byte outside the rows in use is. */
  readonly empty: number;
  /** The rows that were in use at the last copy: in most steps as many as now. */
  used: Uint8Array;
}

/** Non-exact tables up to this size are copied whole whenever non-empty rather than packed column-by-column. */
const SMALL_TABLE_BYTES = 16 * 1024;

export interface SnapshotTableReport {
  readonly owner: string;
  /** Live entries. Dense tables can span holes below their last occupied slot. */
  readonly rows: number;
  readonly rowBytes: number;
  readonly bytes: number;
  readonly capacity: number;
}

export interface SnapshotReport {
  readonly fixedBytes: number;
  readonly totalBytes: number;
  readonly tables: readonly SnapshotTableReport[];
}

/**
 * Columns whose first `count` rows are in use, where `count` is a u32 in the fixed part of the Arena. Whoever lowers
 * the count empties the rows first, so copies and hashes of the Arena can leave out what is past it.
 */
export class RowTable {
  readonly columns: RowColumn[] = [];
  offset = 0;
  end = 0;
  fullBytes = 0;
  /** Row count from which this table is copied whole (`capacity + 1` for exact tables; always `>= 1`). */
  wholeFromRows = 1;
  /** View of the whole table inside the Arena; bound once by `ArenaBuffer`. */
  whole: Uint8Array = NO_BYTES;
  private sumRowBytes = 0;
  private countMod1 = 0;
  private countMod2 = 0;
  private countMod3 = 0;
  readonly countOffset: number;
  readonly countWord: number;
  readonly capacity: number;
  /** Copies never contain a row that is not in use. */
  readonly isExact: boolean;
  readonly owner: string;

  constructor(
    countOffset: number,
    capacity: number,
    isExact: boolean,
    owner = "table",
    readonly membershipOffset?: number,
  ) {
    this.countOffset = countOffset;
    this.countWord = countOffset >>> 2;
    this.capacity = capacity;
    this.isExact = isExact;
    this.owner = owner;
  }

  // Dense stores zero removed rows. Their membership bits in the fixed header
  // determine the exact prefix to copy, even in an unaligned external image.
  span(view: DataView): number {
    if (this.membershipOffset === undefined) return view.getUint32(this.countOffset, true);
    for (let i = (this.capacity - 1) >>> 5; i >= 0; i--) {
      const bits = view.getUint32(this.membershipOffset + 4 * i, true);
      if (bits) return i * 32 + 32 - Math.clz32(bits);
    }
    return 0;
  }

  liveRows(words: Uint32Array): number {
    if (this.membershipOffset === undefined) return words[this.countWord]!;
    let count = 0;
    for (let i = (this.capacity - 1) >>> 5; i >= 0; i--) {
      let bits = words[(this.membershipOffset >>> 2) + i]!;
      while (bits) {
        bits &= bits - 1;
        count++;
      }
    }
    return count;
  }

  /** Sum of bytes per row across all columns of this table. */
  get rowBytes(): number {
    return this.sumRowBytes;
  }

  /** The offset is set when the World's whole layout is planned. */
  column(rowBytes: number, empty = 0): ArenaRange {
    const column = { offset: 0, end: 0, rowBytes, empty, used: NO_BYTES };
    this.columns.push(column);
    return column;
  }

  /** Precomputes O(1) packing length terms and the row threshold above which a whole copy is faster. */
  finalize(): void {
    this.fullBytes = this.end - this.offset;
    let sum = 0;
    let m1 = 0;
    let m2 = 0;
    let m3 = 0;
    for (const { rowBytes } of this.columns) {
      sum += rowBytes;
      const rem = rowBytes & 3;
      if (rem === 1) m1++;
      else if (rem === 2) m2++;
      else if (rem === 3) m3++;
    }
    this.sumRowBytes = sum;
    this.countMod1 = m1;
    this.countMod2 = m2;
    this.countMod3 = m3;
    this.wholeFromRows = this.isExact
      ? this.capacity + 1
      : this.membershipOffset !== undefined
        ? this.capacity
        : this.fullBytes <= SMALL_TABLE_BYTES
          ? 1
          : Math.max(1, Math.ceil((this.capacity * 3) / 8));
  }

  /** O(1) packed byte length for `rows > 0`, matching the sum of `wordAligned(rows * col.rowBytes)` across columns. */
  packedLength(rows: number): number {
    return (
      rows * this.sumRowBytes +
      this.countMod2 * ((rows & 1) << 1) +
      this.countMod1 * (-rows & 3) +
      this.countMod3 * (rows & 3)
    );
  }
}

/** Copies are hashed as words, so each column in them begins at one. */
function wordAligned(byteLength: number): number {
  return (byteLength + 3) & ~3;
}

/** Up to here, one copy of all tables is faster than one of each column, however few rows are in use. */
const SMALL_TABLES_BYTES = 128 * 1024;

/**
 * Pass-1 layout planner that computes exact 8-byte aligned offsets for the Single Arena: the fixed part, which every
 * copy contains whole and at the same offsets, then the columns of the row tables. If the tables are
 * small, only the exact ones come after the fixed part.
 */
export class ArenaLayout {
  readonly tables: RowTable[] = [];
  private cursor = 0;

  table(
    countOffset: number,
    capacity: number,
    isExact = false,
    owner = "table",
    membershipOffset?: number,
  ): RowTable {
    const table = new RowTable(countOffset, capacity, isExact, owner, membershipOffset);
    this.tables.push(table);
    return table;
  }

  /** Places the columns. `variable` are the tables after the fixed part. */
  finish(): {
    readonly baseFixedBytes: number;
    readonly fixedLength: number;
    readonly byteLength: number;
    readonly fixedTables: readonly RowTable[];
    readonly variable: readonly RowTable[];
  } {
    const exact = this.tables.filter((table) => table.isExact);
    const others = this.tables.filter((table) => !table.isExact);
    const start = this.reserve(0);
    for (const table of others) this.place(table);
    const end = this.reserve(0);
    const areSmall = end - start <= SMALL_TABLES_BYTES;
    for (const table of exact) this.place(table);
    return {
      baseFixedBytes: start,
      fixedLength: areSmall ? end : start,
      byteLength: this.reserve(0),
      fixedTables: areSmall ? others : [],
      variable: areSmall ? exact : [...others, ...exact],
    };
  }

  private place(table: RowTable): void {
    table.offset = this.reserve(0);
    for (const column of table.columns) {
      column.offset = this.reserve(table.capacity * column.rowBytes);
      column.end = this.reserve(0);
    }
    table.end = this.reserve(0);
    table.finalize();
  }

  /** A range of the fixed part. */
  reserve(byteLength: number, align = 8): number {
    const mask = align - 1;
    const offset = (this.cursor + mask) & ~mask;
    const end = offset + byteLength;
    // Offsets are aligned with int32 arithmetic; past this the masks above would wrap.
    if (!(end <= MAX_ARENA_BYTES)) {
      throw new EcsError(
        "INVALID_CONFIG",
        `World layout needs more than ${MAX_ARENA_BYTES} bytes (a ${byteLength}-byte range at offset ${offset}); lower maxEntities or the component, relation and resource capacities`,
      );
    }
    this.cursor = end;
    return offset;
  }
}

/** Room for a copy of `byteLength` bytes and for some growth of the state, so that it rarely has to be replaced. */
export function roomFor(byteLength: number, most: number): Uint8Array<ArrayBuffer> {
  // Use plain number math and cap before aligning so headroom near MAX_ARENA_BYTES never wraps int32.
  const target = Math.min(byteLength + Math.floor(byteLength / 8), most);
  const aligned = target === most ? most : Math.min(Math.ceil(target / 4) * 4, most);
  return new Uint8Array(aligned);
}

/** Index of the high (sign/exponent) u32 half of a float64 on this platform. */
const F64_HI = new Uint8Array(new Float64Array([-0]).buffer)[7] === 0x80 ? 1 : 0;
const F64_LO = 1 - F64_HI;

const F32_CANONICAL_NAN = 0x7fc00000;
const F64_CANONICAL_NAN_HI = 0x7ff80000;

/**
 * Single contiguous 8-byte-aligned `ArrayBuffer` backing all deterministic World state.
 * Tracks every float column so float bit patterns can be canonicalized before hashing.
 */
export class ArenaBuffer {
  /** Host-side only. Neither snapshots nor state hashes include this counter. */
  mutationEpoch = 0;
  readonly buffer: ArrayBuffer;
  readonly bytes: Uint8Array;
  readonly words: Uint32Array;
  private readonly view: DataView;
  private readonly signedWords: Int32Array;
  private readonly baseFixedBytes: number;
  private readonly fixedLength: number;
  /** Tables folded into `fixedLength` when non-exact tables are small. */
  private readonly fixedTables: readonly RowTable[];
  /** Those after the fixed part. */
  readonly tables: readonly RowTable[];
  /** Scratch storage for table row counts populated by `measure()` / `tryReplace()`. */
  private readonly scratchRows: Uint32Array;
  /** Tables copied whole from the start of the Arena by the last `measure()`, and where they end. */
  private lastLeading = 0;
  private lastLeadingEnd: number;
  /** What the last copy began with: in most steps as long as now. */
  private start: Uint8Array = NO_BYTES;
  /** For `hash`: a copy of what it cannot read where it is. */
  private copy = new Uint8Array(0);
  private copyWords = new Int32Array(0);
  /** u32 aliases of every f32 column (one word per element). */
  private readonly f32Bits: Uint32Array[] = [];
  private readonly f32Used: (() => number)[] = [];
  /** u32 aliases of every f64 column (two words per element). */
  private readonly f64Bits: Uint32Array[] = [];
  private readonly f64Used: (() => number)[] = [];

  constructor(layout: ArenaLayout) {
    const { baseFixedBytes, fixedLength, byteLength, fixedTables, variable } = layout.finish();
    this.buffer = new ArrayBuffer(byteLength);
    this.view = new DataView(this.buffer);
    this.bytes = new Uint8Array(this.buffer);
    this.words = new Uint32Array(this.buffer);
    this.signedWords = new Int32Array(this.buffer);
    this.baseFixedBytes = baseFixedBytes;
    this.fixedLength = fixedLength;
    this.fixedTables = fixedTables;
    this.tables = variable;
    this.scratchRows = new Uint32Array(variable.length);
    this.lastLeadingEnd = fixedLength;
    for (const table of variable) {
      table.whole = this.bytes.subarray(table.offset, table.end);
    }
    for (const { columns } of layout.tables) {
      for (const { empty, end, offset } of columns) {
        if (empty !== 0) this.bytes.fill(empty, offset, end);
      }
    }
  }

  u8(byteOffset: number, length: number): Uint8Array {
    return new Uint8Array(this.buffer, byteOffset, length);
  }

  i8(byteOffset: number, length: number): Int8Array {
    return new Int8Array(this.buffer, byteOffset, length);
  }

  u16(byteOffset: number, length: number): Uint16Array {
    return new Uint16Array(this.buffer, byteOffset, length);
  }

  i16(byteOffset: number, length: number): Int16Array {
    return new Int16Array(this.buffer, byteOffset, length);
  }

  u32(byteOffset: number, length: number): Uint32Array {
    return new Uint32Array(this.buffer, byteOffset, length);
  }

  i32(byteOffset: number, length: number): Int32Array {
    return new Int32Array(this.buffer, byteOffset, length);
  }

  /**
   * `usedLength` reports how many leading elements can currently hold data. Elements past it
   * are all-zero by construction, so float canonicalization skips them.
   */
  f32(byteOffset: number, length: number, usedLength: () => number): Float32Array {
    this.f32Bits.push(new Uint32Array(this.buffer, byteOffset, length));
    this.f32Used.push(usedLength);
    return new Float32Array(this.buffer, byteOffset, length);
  }

  f64(byteOffset: number, length: number, usedLength: () => number): Float64Array {
    this.f64Bits.push(new Uint32Array(this.buffer, byteOffset, length * 2));
    this.f64Used.push(usedLength);
    return new Float64Array(this.buffer, byteOffset, length);
  }

  /**
   * Rewrites every NaN (any sign or payload; `0/0` yields a different sign bit on x86 and ARM)
   * to the single quiet NaN, so equal simulation states hash equally on every CPU and engine.
   * JS cannot tell NaN bit patterns apart, so the rewrite is invisible to the simulation.
   * `-0` is left alone: it is observable (`1 / x`, `Math.atan2`), IEEE-754 produces it
   * identically everywhere, and rewriting it would let a peer that hashes or snapshots on a
   * different step diverge from one that does not.
   */
  normalizeFloats(): void {
    const f32Bits = this.f32Bits;
    for (let v = 0; v < f32Bits.length; v++) {
      const bits = f32Bits[v] as Uint32Array;
      const end = (this.f32Used[v] as () => number)();
      for (let i = 0; i < end; i++) {
        const w = bits[i] as number;
        // `w << 1` drops the sign: NaN is exactly "magnitude above the infinity pattern".
        if ((w << 1) >>> 0 > 0xff000000) {
          bits[i] = F32_CANONICAL_NAN;
        }
      }
    }
    const f64Bits = this.f64Bits;
    for (let v = 0; v < f64Bits.length; v++) {
      const bits = f64Bits[v] as Uint32Array;
      const end = (this.f64Used[v] as () => number)() * 2;
      for (let i = 0; i < end; i += 2) {
        const hi = bits[i + F64_HI] as number;
        const magnitude = (hi << 1) >>> 0;
        if (magnitude >= 0xffe00000) {
          // All-ones exponent: NaN unless the whole mantissa is zero (infinity).
          if (magnitude > 0xffe00000 || (bits[i + F64_LO] as number) !== 0) {
            bits[i + F64_HI] = F64_CANONICAL_NAN_HI;
            bits[i + F64_LO] = 0;
          }
        }
      }
    }
  }

  /**
   * Computes the byte length of a copy of the present trusted Arena state, preparing
   * `copyPrepared()` / `hash()`. Reads aligned count words directly without capacity validation.
   */
  measure(): number {
    const { fixedLength, tables, scratchRows } = this;
    if (tables.length === 0) return fixedLength;
    let length = fixedLength;
    let leading = 0;
    let leadingEnd = fixedLength;
    let allLeading = true;
    for (let t = 0; t < tables.length; t++) {
      const table = tables[t] as RowTable;
      const rows = table.span(this.view);
      scratchRows[t] = rows;
      if (rows >= table.wholeFromRows) {
        length += table.fullBytes;
        if (allLeading) {
          leading = t + 1;
          leadingEnd = table.end;
        }
      } else {
        allLeading = false;
        if (rows > 0) length += table.packedLength(rows);
      }
    }
    this.lastLeading = leading;
    this.lastLeadingEnd = leadingEnd;
    return length;
  }

  /** Length of a copy of the present state. */
  get copiedLength(): number {
    return this.measure();
  }

  /** Non-mutating byte breakdown of the current snapshot image (`fixedBytes + sum(tables.bytes) === totalBytes`). */
  inspectSnapshot(): SnapshotReport {
    const { baseFixedBytes, fixedTables, tables, words } = this;
    const entries: SnapshotTableReport[] = [];
    let totalBytes = baseFixedBytes;
    for (const table of [...fixedTables, ...tables]) {
      const span = table.span(this.view);
      const bytes =
        table.end <= this.fixedLength || span >= table.wholeFromRows
          ? table.fullBytes
          : table.packedLength(span);
      totalBytes += bytes;
      entries.push({
        owner: table.owner,
        rows: table.liveRows(words),
        rowBytes: table.rowBytes,
        bytes,
        capacity: table.capacity,
      });
    }
    return {
      fixedBytes: baseFixedBytes,
      totalBytes,
      tables: entries,
    };
  }

  /**
   * Copies the state prepared by the immediately preceding `measure()` call to the start of `target`.
   * Caller must pass a plain `Uint8Array` with `target.buffer !== this.buffer` and `target.byteLength >= length`.
   */
  copyPrepared(target: Uint8Array, length: number): void {
    const end = this.lastLeadingEnd;
    if (this.start.length !== end) {
      this.start = end === this.bytes.length ? this.bytes : this.bytes.subarray(0, end);
    }
    target.set(this.start);
    if (end < length) {
      this.copyTables(this.lastLeading, target, end);
    }
  }

  /** Copies what comes after the first `leading` tables to `target`, from its byte `at` on. */
  private copyTables(leading: number, target: Uint8Array, at: number): void {
    const { bytes, tables, scratchRows } = this;
    for (let t = leading; t < tables.length; t++) {
      const table = tables[t] as RowTable;
      const rows = scratchRows[t] as number;
      if (rows === 0) continue;
      if (rows >= table.wholeFromRows) {
        target.set(table.whole, at);
        at += table.fullBytes;
        continue;
      }
      const cols = table.columns;
      for (let c = 0; c < cols.length; c++) {
        const column = cols[c] as RowColumn;
        const used = rows * column.rowBytes;
        if (column.used.length !== used) {
          column.used = bytes.subarray(column.offset, column.offset + used);
        }
        target.set(column.used, at);
        const end = at + wordAligned(used);
        for (let i = at + used; i < end; i++) target[i] = 0;
        at = end;
      }
    }
  }

  /**
   * Validates `copy` completely before writing a single byte, then replaces the Arena state.
   * Returns `false` without mutating the Arena if any row count exceeds its capacity or disagrees
   * with `copy.byteLength`. Caller must pass a plain `Uint8Array` that does not alias `this.buffer`.
   */
  tryReplace(copy: Uint8Array, prepare?: () => void): boolean {
    const { bytes, fixedLength, fixedTables, tables, scratchRows } = this;
    const copyLen = copy.byteLength;
    if (copyLen < fixedLength) return false;
    const view = new DataView(copy.buffer, copy.byteOffset, copyLen);
    for (let i = 0; i < fixedTables.length; i++) {
      const table = fixedTables[i] as RowTable;
      const rows = table.span(view);
      if (
        rows > table.capacity ||
        (table.membershipOffset !== undefined && rows > view.getUint32(table.countOffset, true))
      )
        return false;
    }
    let expected = fixedLength;
    let leading = 0;
    let leadingEnd = fixedLength;
    let allLeading = true;
    let dirtyTail = false;
    for (let t = 0; t < tables.length; t++) {
      const table = tables[t] as RowTable;
      const rows = table.span(view);
      if (
        rows > table.capacity ||
        (table.membershipOffset !== undefined && rows > view.getUint32(table.countOffset, true))
      )
        return false;
      scratchRows[t] = rows;
      if (rows >= table.wholeFromRows) {
        expected += table.fullBytes;
        if (allLeading) {
          leading = t + 1;
          leadingEnd = table.end;
        }
      } else {
        allLeading = false;
        if (rows > 0) expected += table.packedLength(rows);
        else if (table.span(this.view) !== 0) dirtyTail = true;
      }
    }
    if (copyLen !== expected) return false;
    prepare?.();
    if (leadingEnd === expected) {
      if (dirtyTail) this.unpackTables(copy, leading, leadingEnd);
      bytes.set(copy);
      return true;
    }
    this.unpackTables(copy, leading, leadingEnd);
    bytes.set(copy.subarray(0, leadingEnd));
    return true;
  }

  /** Resizable raw resources are the final, exact single-column tables. Called only after validation. */
  candidateRaw(copy: Uint8Array, offset: number, fixedSize: number | undefined): Uint8Array {
    if (fixedSize !== undefined) return copy.slice(offset, offset + fixedSize);
    let end = copy.byteLength;
    for (let i = this.tables.length - 1; i >= 0; i--) {
      const table = this.tables[i]!;
      const rows = this.scratchRows[i]!;
      end -= table.packedLength(rows);
      if (table.offset === offset) return copy.slice(end, end + rows);
    }
    throw new EcsError("INVALID_CONFIG", `Missing raw resource table at offset ${offset}`);
  }

  /** Unpacks tables after the leading contiguous span while `fixed` still holds the previous row counts. */
  private unpackTables(copy: Uint8Array, leading: number, leadingEnd: number): void {
    const { bytes, tables, scratchRows } = this;
    let at = leadingEnd;
    for (let t = leading; t < tables.length; t++) {
      const table = tables[t] as RowTable;
      const rows = scratchRows[t] as number;
      const before = table.span(this.view);
      if (rows >= table.wholeFromRows) {
        bytes.set(copy.subarray(at, at + table.fullBytes), table.offset);
        at += table.fullBytes;
        continue;
      }
      if (rows === 0 && before === 0) continue;
      const wasWhole = before >= table.wholeFromRows;
      const cols = table.columns;
      for (let c = 0; c < cols.length; c++) {
        const col = cols[c] as RowColumn;
        const used = rows * col.rowBytes;
        if (used > 0) bytes.set(copy.subarray(at, at + used), col.offset);
        if (wasWhole) bytes.fill(col.empty, col.offset + used, col.end);
        else if (before > rows) {
          bytes.fill(col.empty, col.offset + used, col.offset + before * col.rowBytes);
        }
        at += wordAligned(used);
      }
    }
  }

  /** xxHash32 of a copy with every NaN as one bit pattern. Only what is not in the Arena in one piece gets copied. */
  hash(seed = 0): number {
    this.normalizeFloats();
    const length = this.measure();
    const end = this.lastLeadingEnd;
    if (end === length) {
      return xxHash32Slice(this.signedWords, end >>> 2, seed);
    }
    const inPlace = end & ~15;
    const rest = length - inPlace;
    if (rest > this.copy.length) {
      this.copy = roomFor(rest, this.bytes.length);
      this.copyWords = new Int32Array(this.copy.buffer);
    }
    const spillWords = (end - inPlace) >>> 2;
    const baseWord = inPlace >>> 2;
    for (let w = 0; w < spillWords; w++) {
      this.copyWords[w] = this.signedWords[baseWord + w] as number;
    }
    this.copyTables(this.lastLeading, this.copy, end - inPlace);
    return xxHash32Int(this.signedWords, inPlace >>> 2, this.copyWords, rest >>> 2, seed);
  }
}

/**
 * Deterministic xoshiro128++ PRNG whose 4×u32 state lives inside the World Arena Header.
 * Automatically snapshotted and rolled back by `world.snapshot()` / `world.restore()`.
 */
export class DeterministicRng {
  private readonly state: Uint32Array;
  private writes = 0;

  /** @internal Includes reseeds, even when they reproduce the same sequence. */
  get mutationEpoch(): number {
    return this.writes;
  }

  constructor(stateView: Uint32Array) {
    this.state = stateView;
  }

  seed(seed: number): void {
    this.writes++;
    let x = seed >>> 0;
    for (let i = 0; i < 4; i++) {
      x = (x + 0x9e3779b9) >>> 0;
      let z = x;
      z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
      this.state[i] = (z ^ (z >>> 16)) >>> 0;
    }
    if (
      (this.state[0] as number) === 0 &&
      (this.state[1] as number) === 0 &&
      (this.state[2] as number) === 0 &&
      (this.state[3] as number) === 0
    ) {
      this.state[0] = 1;
    }
  }

  nextU32(): number {
    this.writes++;
    const s = this.state;
    const s0 = s[0] as number;
    const s1 = s[1] as number;
    let s2 = s[2] as number;
    let s3 = s[3] as number;

    const result = (rotl32((s0 + s3) >>> 0, 7) + s0) >>> 0;
    const t = (s1 << 9) >>> 0;

    s2 ^= s0;
    s3 ^= s1;
    const nextS1 = (s1 ^ s2) >>> 0;
    const nextS0 = (s0 ^ s3) >>> 0;
    const nextS2 = (s2 ^ t) >>> 0;
    const nextS3 = rotl32(s3 >>> 0, 11);

    s[0] = nextS0;
    s[1] = nextS1;
    s[2] = nextS2;
    s[3] = nextS3;
    return result;
  }

  /** Uniform float in `[0, 1)`. */
  nextFloat(): number {
    return this.nextU32() / 4294967296;
  }

  /** Uniform float in `[min, max)`. */
  nextRange(min: number, max: number): number {
    return min + this.nextFloat() * (max - min);
  }

  /** Uniform integer in `[min, maxExclusive)`. */
  nextInt(min: number, maxExclusive: number): number {
    const span = maxExclusive - min;
    if (span <= 0) {
      return min;
    }
    return min + Math.floor(this.nextFloat() * span);
  }

  chance(probability: number): boolean {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    return this.nextFloat() < probability;
  }
}
