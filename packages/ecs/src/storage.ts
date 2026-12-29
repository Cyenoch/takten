import type { ArenaBuffer, ArenaLayout, ArenaRange, RowTable } from "./arena";
import type {
  AnyDataComponentDef,
  BinaryResourceDef,
  ColumnMap,
  ComponentInit,
  ComponentSchema,
  ComponentSnapshot,
  Cursor,
  DenseComponentDef,
  FieldDef,
  FixedArrayView,
  ReadonlyCursor,
  ReadonlyFixedArrayView,
  ScalarFieldKind,
  ScalarLogicalValue,
  SparseComponentDef,
  TypedArrayInstance,
} from "./schema";
import { EcsError, type EntityId } from "./types";
import { decodeUtf8, encodeUtf8Into as writeUtf8Into, utf8ByteLength } from "./utf8";

export interface FieldRuntime {
  readonly arena: ArenaBuffer;
  readonly name: string;
  readonly owner: AnyDataComponentDef | BinaryResourceDef;
  readonly def: FieldDef;
  readonly scalarKind: ScalarFieldKind;
  readonly isFloat: boolean;
  readonly isBool: boolean;
  readonly isEid: boolean;
  readonly isSymbol: boolean;
  readonly isString: boolean;
  readonly symbols: readonly string[] | undefined;
  readonly symbolToIndex: ReadonlyMap<string, number> | undefined;
  readonly stringBytes: number;
  readonly stringStride: number;
  readonly length: number;
  readonly defaultNum: number;
  readonly defaultString: string;
  readonly col: TypedArrayInstance;
  readonly columnCode: number;
}

export interface StoreLayoutOffsets {
  readonly fields: readonly ArenaRange[];
}

export interface SparseLayoutOffsets extends StoreLayoutOffsets {
  readonly sparse: ArenaRange;
  readonly denseSlots: ArenaRange;
  readonly countOffset: number;
}

function validateStringBytes(value: unknown, field: FieldRuntime): number {
  const { stringBytes: maxBytes, name, owner } = field;
  if (typeof value !== "string") {
    throw new EcsError(
      "INVALID_CONFIG",
      `Field "${owner.name}.${name}" expects a string, got ${typeof value}`,
    );
  }
  const len = utf8ByteLength(value);
  if (len > maxBytes) {
    throw new EcsError(
      "CAPACITY_EXCEEDED",
      `Field "${owner.name}.${name}" string "${value.slice(0, 40)}" is ${len} UTF-8 bytes, exceeding maxBytes (${maxBytes})`,
      {
        capacity: {
          kind: "field",
          name,
          definition: owner.name,
          definitionKind: "storage" in owner ? "component" : "resource",
          required: len,
          available: maxBytes,
          capacity: maxBytes,
          unit: "bytes",
        },
      },
    );
  }
  return len;
}

function encodeUtf8Into(
  col: Uint8Array,
  offset: number,
  value: unknown,
  field: FieldRuntime,
): void {
  const len = validateStringBytes(value, field);
  field.arena.mutationEpoch++;
  col[offset] = len;
  const written = writeUtf8Into(value as string, col, offset + 1);
  col.fill(0, offset + 1 + written, offset + 1 + field.stringBytes);
}

function decodeUtf8From(col: Uint8Array, offset: number): string {
  const len = col[offset] as number;
  if (len === 0) return "";
  return decodeUtf8(col, offset + 1, offset + 1 + len);
}

function validateFieldElement(f: FieldRuntime, value: unknown): void {
  if (f.isString) {
    validateStringBytes(value, f);
  } else if (f.isSymbol) {
    toSymbolIndex(f.symbolToIndex!, f.symbols!, value, f.name);
  }
}

function toSymbolIndex(
  symbolToIndex: ReadonlyMap<string, number>,
  symbols: readonly string[],
  value: unknown,
  fieldName: string,
): number {
  if (typeof value !== "string") {
    throw new EcsError(
      "INVALID_CONFIG",
      `Field "${fieldName}" expects a symbol string (${symbols.join(", ")}), got ${typeof value}`,
    );
  }
  const idx = symbolToIndex.get(value);
  if (idx === undefined) {
    throw new EcsError(
      "INVALID_CONFIG",
      `Field "${fieldName}" received unknown symbol "${value}"; expected one of [${symbols.join(", ")}]`,
    );
  }
  return idx;
}

/**
 * Logical value -> stored number. Floats are stored as given (`-0` included); NaN bit patterns
 * are unified by `ArenaBuffer.normalizeFloats()` before hashing/snapshotting.
 */
function toStored(f: FieldRuntime, value: ScalarLogicalValue): number {
  if (f.isBool) return value ? 1 : 0;
  if (f.isSymbol) {
    return toSymbolIndex(
      f.symbolToIndex as ReadonlyMap<string, number>,
      f.symbols as readonly string[],
      value,
      f.name,
    );
  }
  return value as number;
}

function fromStored(f: FieldRuntime, raw: number): ScalarLogicalValue {
  if (f.isBool) return raw !== 0;
  if (f.isSymbol) return (f.symbols as readonly string[])[raw] as string;
  if (f.isEid) return raw as EntityId;
  return raw;
}

function writeElement(f: FieldRuntime, index: number, value: ScalarLogicalValue): void {
  if (f.isString) {
    encodeUtf8Into(f.col as Uint8Array, index * f.stringStride, value, f);
    return;
  }
  storeAt(f, index, toStored(f, value));
}

function readElement(f: FieldRuntime, index: number): ScalarLogicalValue {
  if (f.isString) {
    return decodeUtf8From(f.col as Uint8Array, index * f.stringStride);
  }
  return fromStored(f, loadAt(f, index));
}

function bindTypedArray(
  arena: ArenaBuffer,
  kind: ScalarFieldKind,
  byteOffset: number,
  length: number,
  usedLength: () => number,
): TypedArrayInstance {
  switch (kind) {
    case "f32":
      return arena.f32(byteOffset, length, usedLength);
    case "f64":
      return arena.f64(byteOffset, length, usedLength);
    case "i32":
      return arena.i32(byteOffset, length);
    case "u32":
    case "eid":
      return arena.u32(byteOffset, length);
    case "i16":
      return arena.i16(byteOffset, length);
    case "u16":
      return arena.u16(byteOffset, length);
    case "i8":
      return arena.i8(byteOffset, length);
    case "u8":
    case "bool":
      return arena.u8(byteOffset, length);
  }
}

/** Index into the `switch`es of `loadAt` / `storeAt`; kinds sharing a TypedArray share a code. */
const COLUMN_CODE: Record<ScalarFieldKind, number> = {
  f32: 0,
  f64: 1,
  i32: 2,
  u32: 3,
  eid: 3,
  i16: 4,
  u16: 5,
  i8: 6,
  u8: 7,
  bool: 7,
};

/**
 * Element read for code that serves every table (init, zero, copy, getField). One generic
 * `f.col[i]` there sees every TypedArray kind and goes megamorphic (20-140 ns per access); with
 * one access site per kind each stays monomorphic.
 */
function loadAt(f: FieldRuntime, index: number): number {
  switch (f.columnCode) {
    case 0:
      return (f.col as Float32Array)[index] as number;
    case 1:
      return (f.col as Float64Array)[index] as number;
    case 2:
      return (f.col as Int32Array)[index] as number;
    case 3:
      return (f.col as Uint32Array)[index] as number;
    case 4:
      return (f.col as Int16Array)[index] as number;
    case 5:
      return (f.col as Uint16Array)[index] as number;
    case 6:
      return (f.col as Int8Array)[index] as number;
    default:
      return (f.col as Uint8Array)[index] as number;
  }
}

function storeAt(f: FieldRuntime, index: number, value: number): void {
  f.arena.mutationEpoch++;
  switch (f.columnCode) {
    case 0:
      (f.col as Float32Array)[index] = value;
      return;
    case 1:
      (f.col as Float64Array)[index] = value;
      return;
    case 2:
      (f.col as Int32Array)[index] = value;
      return;
    case 3:
      (f.col as Uint32Array)[index] = value;
      return;
    case 4:
      (f.col as Int16Array)[index] = value;
      return;
    case 5:
      (f.col as Uint16Array)[index] = value;
      return;
    case 6:
      (f.col as Int8Array)[index] = value;
      return;
    default:
      (f.col as Uint8Array)[index] = value;
  }
}

/** Pre-bound access to one scalar field of one component; see `World.field`. */
export interface FieldRef<T> {
  /** Whether `eid` is alive and carries the component. */
  has(eid: EntityId): boolean;
  /** Throws `INVALID_ENTITY` / `MISSING_COMPONENT` like `getField`. */
  get(eid: EntityId): T;
  set(eid: EntityId, value: T): void;
}

/**
 * `componentBits` is a subset of the alive bits, so "bit set and generation matches" already
 * means "alive and has the component": two loads per access instead of the five guards
 * `getField` runs. `sparseIndex` maps slot to row for a sparse store.
 */
export function createFieldRef(
  f: FieldRuntime,
  componentBits: Uint32Array,
  generations: Uint16Array,
  sparseIndex: Uint16Array | undefined,
  missing: (eid: EntityId) => EcsError,
): FieldRef<ScalarLogicalValue> {
  const isBool = f.isBool;
  function has(eid: EntityId): boolean {
    const slot = eid & 0xffff;
    return (
      (((componentBits[slot >>> 5] as number) >>> (slot & 31)) & 1) !== 0 &&
      (((generations[slot] as number) << 16) | slot) === eid
    );
  }
  if (f.isString) {
    const col = f.col as Uint8Array;
    const stride = f.stringStride;
    return {
      has,
      get(eid) {
        if (!has(eid)) throw missing(eid);
        const slot = eid & 0xffff;
        const row = sparseIndex === undefined ? slot : (sparseIndex[slot] as number);
        return decodeUtf8From(col, row * stride);
      },
      set(eid, value) {
        if (!has(eid)) throw missing(eid);
        const slot = eid & 0xffff;
        const row = sparseIndex === undefined ? slot : (sparseIndex[slot] as number);
        encodeUtf8Into(col, row * stride, value, f);
      },
    };
  }
  if (f.isSymbol) {
    const symbols = f.symbols as readonly string[];
    const symbolToIndex = f.symbolToIndex as ReadonlyMap<string, number>;
    const name = f.name;
    return {
      has,
      get(eid) {
        if (!has(eid)) throw missing(eid);
        const slot = eid & 0xffff;
        const raw = loadAt(f, sparseIndex === undefined ? slot : (sparseIndex[slot] as number));
        return symbols[raw] as string;
      },
      set(eid, value) {
        if (!has(eid)) throw missing(eid);
        const slot = eid & 0xffff;
        storeAt(
          f,
          sparseIndex === undefined ? slot : (sparseIndex[slot] as number),
          toSymbolIndex(symbolToIndex, symbols, value, name),
        );
      },
    };
  }
  return {
    has,
    get(eid) {
      if (!has(eid)) throw missing(eid);
      const slot = eid & 0xffff;
      const raw = loadAt(f, sparseIndex === undefined ? slot : (sparseIndex[slot] as number));
      return isBool ? raw !== 0 : raw;
    },
    set(eid, value) {
      if (!has(eid)) throw missing(eid);
      const slot = eid & 0xffff;
      storeAt(
        f,
        sparseIndex === undefined ? slot : (sparseIndex[slot] as number),
        isBool ? (value ? 1 : 0) : (value as number),
      );
    },
  };
}

function fieldElementBytes(field: FieldDef): number {
  const scalar = field.isFixedArray ? field.element : field;
  return scalar.stringBytes !== undefined ? scalar.stringBytes + 1 : scalar.byteSize;
}

export function planSchemaFields(
  schema: ComponentSchema,
  reserve: (rowBytes: number, align: number) => ArenaRange,
): ArenaRange[] {
  return Object.values(schema).map((field) => {
    const elemBytes = fieldElementBytes(field);
    return reserve(field.isFixedArray ? field.length * elemBytes : elemBytes, field.align);
  });
}

function scalarSignature(field: {
  readonly kind: ScalarFieldKind;
  readonly symbols?: readonly string[];
  readonly stringBytes?: number;
}): string {
  if (field.symbols !== undefined) {
    return `sym(${field.kind},${field.symbols.map((s) => JSON.stringify(s)).join(",")})`;
  }
  if (field.stringBytes !== undefined) {
    return `str(${field.stringBytes})`;
  }
  return field.kind;
}

/** Stable description of a schema's Arena footprint, used for the World layout fingerprint. */
export function schemaSignature(schema: ComponentSchema): string {
  const keys = Object.keys(schema);
  let out = "";
  for (let i = 0; i < keys.length; i++) {
    const name = keys[i] as string;
    const field = schema[name] as FieldDef;
    out += field.isFixedArray
      ? `${JSON.stringify(name)}:${scalarSignature(field.element)}[${field.length}],`
      : `${JSON.stringify(name)}:${scalarSignature(field)},`;
  }
  return out;
}

export function planDenseStore(def: DenseComponentDef, slots: RowTable): StoreLayoutOffsets {
  return { fields: planSchemaFields(def.schema, (rowBytes) => slots.column(rowBytes)) };
}

export function planSparseStore(
  layout: ArenaLayout,
  def: SparseComponentDef,
  slots: RowTable,
): SparseLayoutOffsets {
  const countOffset = layout.reserve(4, 4);
  const rows = layout.table(countOffset, def.capacity, true, `component:${def.name}`);
  return {
    sparse: slots.column(2, SPARSE_ABSENT & 0xff),
    denseSlots: rows.column(2),
    countOffset,
    fields: planSchemaFields(def.schema, (rowBytes) => rows.column(rowBytes)),
  };
}

export function planComponentBitsets(
  layout: ArenaLayout,
  componentCount: number,
  wordCount: number,
): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < componentCount; i++) {
    offsets.push(layout.reserve(wordCount * 4, 4));
  }
  return offsets;
}

/** Component-major bitsets inside Arena (`bits[compIdx][slot >>> 5]`). */
export class ComponentBitsets {
  readonly bits: readonly Uint32Array[];
  readonly versions: Uint32Array;
  readonly wordCount: number;
  /** Changes whenever any component bit is cleared; lets a running query loop notice removals. */
  clears = 0;

  constructor(arena: ArenaBuffer, offsets: readonly number[], wordCount: number) {
    this.wordCount = wordCount;
    const list: Uint32Array[] = [];
    for (let i = 0; i < offsets.length; i++) {
      list.push(arena.u32(offsets[i] as number, wordCount));
    }
    this.bits = list;
    this.versions = new Uint32Array(offsets.length);
  }

  has(compIdx: number, slot: number): boolean {
    const arr = this.bits[compIdx] as Uint32Array;
    return (((arr[slot >>> 5] as number) >>> (slot & 31)) & 1) !== 0;
  }

  set(compIdx: number, slot: number): boolean {
    const arr = this.bits[compIdx] as Uint32Array;
    const wordIdx = slot >>> 5;
    const bit = 1 << (slot & 31);
    const prev = arr[wordIdx] as number;
    if ((prev & bit) !== 0) return false;
    arr[wordIdx] = (prev | bit) >>> 0;
    this.versions[compIdx] = ((this.versions[compIdx] as number) + 1) >>> 0;
    return true;
  }

  clear(compIdx: number, slot: number): boolean {
    const arr = this.bits[compIdx] as Uint32Array;
    const wordIdx = slot >>> 5;
    const bit = 1 << (slot & 31);
    const prev = arr[wordIdx] as number;
    if ((prev & bit) === 0) return false;
    arr[wordIdx] = (prev & ~bit) >>> 0;
    this.versions[compIdx] = ((this.versions[compIdx] as number) + 1) >>> 0;
    this.clears = (this.clears + 1) & 0x3fffffff;
    return true;
  }
}

/** Shared SoA table logic for DenseStore, SparseStore, and BinaryResource. */
export class SoATable<TSchema extends ComponentSchema = ComponentSchema> {
  readonly schema: TSchema;
  readonly capacity: number;
  readonly fields: readonly FieldRuntime[];
  readonly fieldMap: Map<string, FieldRuntime>;
  readonly columnMap: ColumnMap<TSchema>;
  private readonly hasValidatedFields: boolean;
  /**
   * `usedRows` reports how many leading rows can currently hold data (rows past it are all-zero),
   * which bounds the float canonicalization pass.
   */
  constructor(
    arena: ArenaBuffer,
    schema: TSchema,
    fieldRanges: readonly ArenaRange[],
    capacity: number,
    usedRows: () => number,
    owner: AnyDataComponentDef | BinaryResourceDef,
  ) {
    this.schema = schema;
    this.capacity = capacity;
    const keys = Object.keys(schema);
    const fields: FieldRuntime[] = [];
    const fieldMap = new Map<string, FieldRuntime>();
    const cols: Record<string, TypedArrayInstance> = {};

    for (let i = 0; i < keys.length; i++) {
      const name = keys[i] as string;
      const def = schema[name] as FieldDef;
      const elem = def.isFixedArray ? def.element : def;
      const scalarKind = elem.kind;
      const length = def.isFixedArray ? def.length : 1;
      const stringBytes = elem.stringBytes ?? 0;
      const isString = elem.stringBytes !== undefined;
      const stringStride = isString ? stringBytes + 1 : 0;
      const totalElements = isString ? capacity * length * stringStride : capacity * length;
      const col = bindTypedArray(
        arena,
        scalarKind,
        (fieldRanges[i] as ArenaRange).offset,
        totalElements,
        () => usedRows() * length,
      );
      const symbols = elem.symbols;
      const isSymbol = symbols !== undefined;
      const symbolToIndex =
        symbols !== undefined ? new Map(symbols.map((s, idx) => [s, idx])) : undefined;
      const defaultRaw = elem.defaultValue;
      const defaultNum = isString
        ? 0
        : isSymbol
          ? (symbolToIndex!.get(defaultRaw as string) ?? 0)
          : scalarKind === "bool"
            ? defaultRaw
              ? 1
              : 0
            : (defaultRaw as number);
      const runtime: FieldRuntime = {
        arena,
        name,
        owner,
        def,
        scalarKind,
        isFloat: scalarKind === "f32" || scalarKind === "f64",
        isBool: scalarKind === "bool",
        isEid: scalarKind === "eid",
        isSymbol,
        isString,
        symbols,
        symbolToIndex,
        stringBytes,
        stringStride,
        length,
        defaultNum,
        defaultString: isString ? (defaultRaw as string) : "",
        col,
        columnCode: COLUMN_CODE[scalarKind],
      };
      fields.push(runtime);
      fieldMap.set(name, runtime);
      cols[name] = col;
    }

    this.fields = fields;
    this.fieldMap = fieldMap;
    this.columnMap = cols as ColumnMap<TSchema>;
    this.hasValidatedFields = fields.some((f) => f.isSymbol || f.isString);
  }

  initAt(index: number, values?: ComponentInit<TSchema>): void {
    const fields = this.fields;
    const record = values as Record<string, unknown> | undefined;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i] as FieldRuntime;
      const provided = record !== undefined ? record[f.name] : undefined;
      if (f.def.isFixedArray) {
        const base = index * f.length;
        const arr = provided as readonly ScalarLogicalValue[] | undefined;
        let copyLen = 0;
        if (arr !== undefined) {
          copyLen = Math.min(arr.length, f.length);
          for (let k = 0; k < copyLen; k++) {
            writeElement(f, base + k, arr[k] as ScalarLogicalValue);
          }
        }
        for (let k = copyLen; k < f.length; k++) {
          if (f.isString) {
            encodeUtf8Into(f.col as Uint8Array, (base + k) * f.stringStride, f.defaultString, f);
          } else {
            storeAt(f, base + k, f.defaultNum);
          }
        }
      } else if (provided !== undefined) {
        writeElement(f, index, provided as ScalarLogicalValue);
      } else if (f.isString) {
        encodeUtf8Into(f.col as Uint8Array, index * f.stringStride, f.defaultString, f);
      } else {
        storeAt(f, index, f.defaultNum);
      }
    }
  }

  patchAt(index: number, patch: ComponentInit<TSchema>): void {
    const record = patch as Record<string, unknown>;
    const keys = Object.keys(record);
    if (this.hasValidatedFields) {
      for (let i = 0; i < keys.length; i++) {
        const name = keys[i] as string;
        const provided = record[name];
        if (provided === undefined) continue;
        const f = this.fieldMap.get(name);
        if (f === undefined || (!f.isString && !f.isSymbol)) continue;
        if (f.def.isFixedArray) {
          const arr = provided as readonly ScalarLogicalValue[];
          const copyLen = Math.min(arr.length, f.length);
          for (let k = 0; k < copyLen; k++) {
            validateFieldElement(f, arr[k]);
          }
        } else {
          validateFieldElement(f, provided);
        }
      }
    }
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i] as string;
      const provided = record[name];
      if (provided === undefined) continue;
      const f = this.fieldMap.get(name);
      if (f === undefined) continue;
      if (f.def.isFixedArray) {
        const base = index * f.length;
        const arr = provided as readonly ScalarLogicalValue[];
        const copyLen = Math.min(arr.length, f.length);
        for (let k = 0; k < copyLen; k++) {
          writeElement(f, base + k, arr[k] as ScalarLogicalValue);
        }
        for (let k = copyLen; k < f.length; k++) {
          if (f.isString) {
            encodeUtf8Into(f.col as Uint8Array, (base + k) * f.stringStride, f.defaultString, f);
          } else {
            storeAt(f, base + k, f.defaultNum);
          }
        }
      } else {
        writeElement(f, index, provided as ScalarLogicalValue);
      }
    }
  }

  zeroAt(index: number): void {
    const fields = this.fields;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i] as FieldRuntime;
      if (f.isString) {
        const start = index * f.length * f.stringStride;
        f.arena.mutationEpoch++;
        (f.col as Uint8Array).fill(0, start, start + f.length * f.stringStride);
      } else if (f.def.isFixedArray) {
        const base = index * f.length;
        for (let k = 0; k < f.length; k++) {
          storeAt(f, base + k, 0);
        }
      } else {
        storeAt(f, index, 0);
      }
    }
  }

  copyIndex(srcIndex: number, dstIndex: number): void {
    const fields = this.fields;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i] as FieldRuntime;
      if (f.isString) {
        const span = f.length * f.stringStride;
        const col = f.col as Uint8Array;
        const srcStart = srcIndex * span;
        f.arena.mutationEpoch++;
        col.copyWithin(dstIndex * span, srcStart, srcStart + span);
      } else if (f.def.isFixedArray) {
        const srcBase = srcIndex * f.length;
        const dstBase = dstIndex * f.length;
        for (let k = 0; k < f.length; k++) {
          storeAt(f, dstBase + k, loadAt(f, srcBase + k));
        }
      } else {
        storeAt(f, dstIndex, loadAt(f, srcIndex));
      }
    }
  }

  getScalarField(index: number, fieldName: string): ScalarLogicalValue {
    const f = this.fieldMap.get(fieldName);
    if (f === undefined || f.def.isFixedArray) {
      throw new EcsError("INVALID_CONFIG", `Scalar field "${fieldName}" not found`);
    }
    return readElement(f, index);
  }

  setScalarField(index: number, fieldName: string, value: ScalarLogicalValue): void {
    const f = this.fieldMap.get(fieldName);
    if (f === undefined || f.def.isFixedArray) {
      throw new EcsError("INVALID_CONFIG", `Scalar field "${fieldName}" not found`);
    }
    writeElement(f, index, value);
  }

  snapshotAt(index: number): ComponentSnapshot<TSchema> {
    const out: Record<string, unknown> = {};
    const fields = this.fields;
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i] as FieldRuntime;
      if (f.def.isFixedArray) {
        const base = index * f.length;
        const arr: ScalarLogicalValue[] = Array.from({ length: f.length });
        for (let k = 0; k < f.length; k++) {
          arr[k] = readElement(f, base + k);
        }
        out[f.name] = arr;
      } else {
        out[f.name] = readElement(f, index);
      }
    }
    return out as ComponentSnapshot<TSchema>;
  }
}

/** Sentinel in `SparseStore.sparse` for "this slot has no packed row". */
export const SPARSE_ABSENT = 0xffff;

/**
 * Depth-indexed pool of scratch cursors for `world.read()` / `world.mutate()`.
 * Nested calls on the same component each get their own cursor, so an outer cursor keeps
 * pointing at its own entity while an inner callback runs. Grows once per nesting depth.
 */
export class ScratchCursors<TView> {
  private readonly pool: BoundCursor<TView>[] = [];
  private depth = 0;
  private readonly create: () => BoundCursor<TView>;
  /** The store's list of cursors in use, which it parks or moves when their row goes away. */
  private readonly live: CursorHandle[];

  constructor(create: () => BoundCursor<TView>, live: CursorHandle[]) {
    this.create = create;
    this.live = live;
  }

  acquire(index: number): TView {
    const depth = this.depth++;
    let cursor = this.pool[depth];
    if (cursor === undefined) {
      cursor = this.create();
      this.pool.push(cursor);
    }
    cursor.handle.idx = index;
    this.live.push(cursor.handle);
    return cursor.view;
  }

  release(): void {
    this.depth--;
    this.live.pop();
  }
}

abstract class StoreBase<TSchema extends ComponentSchema> {
  readonly compIdx: number;
  readonly table: SoATable<TSchema>;
  readonly readCursors: ScratchCursors<ReadonlyCursor<TSchema>>;
  readonly writeCursors: ScratchCursors<Cursor<TSchema>>;

  constructor(compIdx: number, table: SoATable<TSchema>, liveHandles: CursorHandle[]) {
    this.compIdx = compIdx;
    this.table = table;
    this.readCursors = new ScratchCursors(() => createReadonlyCursor(table), liveHandles);
    this.writeCursors = new ScratchCursors(() => createCursor(table), liveHandles);
  }
}

export class DenseStore<
  TSchema extends ComponentSchema = ComponentSchema,
> extends StoreBase<TSchema> {
  readonly kind = "dense" as const;
  readonly def: DenseComponentDef<string, TSchema>;
  /** `read` / `mutate` cursors in use; parked when their entity loses the component. */
  readonly liveHandles: CursorHandle[];
  private readonly slotCount: number;

  constructor(
    arena: ArenaBuffer,
    def: DenseComponentDef<string, TSchema>,
    compIdx: number,
    offsets: StoreLayoutOffsets,
    slotCount: number,
    usedSlots: () => number,
  ) {
    const liveHandles: CursorHandle[] = [];
    super(
      compIdx,
      new SoATable(arena, def.schema, offsets.fields, slotCount, usedSlots, def),
      liveHandles,
    );
    this.liveHandles = liveHandles;
    this.slotCount = slotCount;
    this.def = def;
  }

  /** Moves the cursors on `slot` past the last row: reads give `undefined`, writes are dropped. */
  parkHandles(slot: number): void {
    const live = this.liveHandles;
    for (let i = 0; i < live.length; i++) {
      const handle = live[i] as CursorHandle;
      if (handle.idx === slot) handle.idx = this.slotCount;
    }
  }
}

export class SparseStore<
  TSchema extends ComponentSchema = ComponentSchema,
> extends StoreBase<TSchema> {
  readonly kind = "sparse" as const;
  readonly def: SparseComponentDef<string, TSchema>;
  readonly capacity: number;
  /** `sparse[slot]` is the packed row of `slot`, or `SPARSE_ABSENT`. */
  readonly sparse: Uint16Array;
  /** `denseSlots[row]` is the slot owning packed row `row` (rows `>= count` are zero). */
  readonly denseSlots: Uint16Array;
  readonly countView: Uint32Array;
  /**
   * Handles of the cursors in use right now: `read()` / `mutate()` callbacks and running
   * `each` loops. Swap-and-pop moves the last row into the removed one; `removeSlot` moves these
   * handles with it, so a callback that removes this component from another entity keeps
   * writing to its own. A cursor whose own row was removed is parked past the last row, where
   * reads give `undefined` and writes are dropped instead of landing on another entity.
   */
  readonly liveHandles: CursorHandle[];

  constructor(
    arena: ArenaBuffer,
    def: SparseComponentDef<string, TSchema>,
    compIdx: number,
    offsets: SparseLayoutOffsets,
    slotCount: number,
  ) {
    const countView = arena.u32(offsets.countOffset, 1);
    const liveHandles: CursorHandle[] = [];
    super(
      compIdx,
      new SoATable(arena, def.schema, offsets.fields, def.capacity, () => countView[0] ?? 0, def),
      liveHandles,
    );
    this.liveHandles = liveHandles;
    this.def = def;
    this.capacity = def.capacity;
    this.sparse = arena.u16(offsets.sparse.offset, slotCount);
    this.denseSlots = arena.u16(offsets.denseSlots.offset, def.capacity);
    this.countView = countView;
  }

  get count(): number {
    return this.countView[0] as number;
  }

  /** The next unclaimed row. Throws if the requested rows would exceed capacity. */
  nextRow(additional = 1, blueprint?: string): number {
    const count = this.countView[0] as number;
    if (count + additional > this.capacity) {
      const context = blueprint === undefined ? "" : ` while spawning "${blueprint}"`;
      throw new EcsError(
        "CAPACITY_EXCEEDED",
        `Sparse component "${this.def.name}" capacity (${this.capacity}) exceeded${context}`,
        {
          capacity: {
            kind: "component",
            name: this.def.name,
            required: count + additional,
            available: this.capacity,
            capacity: this.capacity,
            unit: "count",
          },
        },
      );
    }
    return count;
  }

  /** Gives `nextRow()` to `slot`. The caller guarantees the slot has no row yet. */
  claimRow(slot: number): void {
    const count = this.countView[0] as number;
    this.sparse[slot] = count;
    this.denseSlots[count] = slot;
    this.countView[0] = count + 1;
  }

  /** Swap-and-pop removal with tail zeroing. The caller guarantees the slot has a row. */
  removeSlot(slot: number): void {
    const idx = this.sparse[slot] as number;
    const lastIdx = (this.countView[0] as number) - 1;
    const live = this.liveHandles;
    for (let i = 0; i < live.length; i++) {
      const handle = live[i] as CursorHandle;
      if (handle.idx === idx) {
        handle.idx = this.capacity;
      } else if (handle.idx === lastIdx) {
        handle.idx = idx;
      }
    }
    if (idx !== lastIdx) {
      const movedSlot = this.denseSlots[lastIdx] as number;
      this.table.copyIndex(lastIdx, idx);
      this.denseSlots[idx] = movedSlot;
      this.sparse[movedSlot] = idx;
    }
    this.table.zeroAt(lastIdx);
    this.denseSlots[lastIdx] = 0;
    this.sparse[slot] = SPARSE_ABSENT;
    this.countView[0] = lastIdx;
  }
}

export type AnyComponentStore<TSchema extends ComponentSchema = ComponentSchema> =
  DenseStore<TSchema> | SparseStore<TSchema>;

// ---- Zero-Alloc Reusable Cursor & FixedArrayView ----

/** Mutable row pointer read by every accessor of the cursor views bound to it. */
export interface CursorHandle {
  idx: number;
}

/** A cursor view plus the row pointer its accessors read through. */
export interface BoundCursor<TView> {
  readonly handle: CursorHandle;
  readonly view: TView;
}

class FixedArrayViewImpl<T extends ScalarLogicalValue>
  implements FixedArrayView<T>, ReadonlyFixedArrayView<T>
{
  readonly length: number;
  private readonly handle: CursorHandle;
  private readonly field: FieldRuntime;
  private readonly isReadonly: boolean;

  constructor(handle: CursorHandle, field: FieldRuntime, isReadonly: boolean) {
    this.handle = handle;
    this.field = field;
    this.length = field.length;
    this.isReadonly = isReadonly;
  }

  get(index: number): T {
    // `>>> 0` round-trips only non-negative integers, which also rejects NaN and fractions.
    if (index >>> 0 !== index || index >= this.length) {
      throw new RangeError(
        `FixedArray "${this.field.name}" index ${index} out of range [0, ${this.length})`,
      );
    }
    return readElement(this.field, this.handle.idx * this.length + index) as T;
  }

  set(index: number, value: T): void {
    if (this.isReadonly) {
      throw new EcsError(
        "READONLY_CURSOR",
        `Cannot mutate fixedArray "${this.field.name}" through a Read() cursor`,
      );
    }
    // `>>> 0` round-trips only non-negative integers, which also rejects NaN and fractions.
    if (index >>> 0 !== index || index >= this.length) {
      throw new RangeError(
        `FixedArray "${this.field.name}" index ${index} out of range [0, ${this.length})`,
      );
    }
    writeElement(this.field, this.handle.idx * this.length + index, value);
  }

  fill(value: T): void {
    if (this.isReadonly) {
      throw new EcsError(
        "READONLY_CURSOR",
        `Cannot mutate fixedArray "${this.field.name}" through a Read() cursor`,
      );
    }
    const base = this.handle.idx * this.length;
    if (this.field.isString) {
      for (let i = 0; i < this.length; i++) {
        writeElement(this.field, base + i, value);
      }
      return;
    }
    const num = toStored(this.field, value);
    for (let i = 0; i < this.length; i++) {
      storeAt(this.field, base + i, num);
    }
  }

  indexOf(value: T): number {
    const base = this.handle.idx * this.length;
    if (this.field.isString) {
      if (typeof value !== "string") return -1;
      for (let i = 0; i < this.length; i++) {
        if (readElement(this.field, base + i) === value) return i;
      }
      return -1;
    }
    if (this.field.isSymbol) {
      if (typeof value !== "string") return -1;
      const target = this.field.symbolToIndex?.get(value);
      if (target === undefined) return -1;
      for (let i = 0; i < this.length; i++) {
        if (loadAt(this.field, base + i) === target) return i;
      }
      return -1;
    }
    const target = toStored(this.field, value);
    for (let i = 0; i < this.length; i++) {
      if (loadAt(this.field, base + i) === target) {
        return i;
      }
    }
    return -1;
  }
}

interface FieldAccessors {
  readonly get: () => number | boolean | string | undefined;
  readonly set: (value: never) => void;
}

/*
 * One accessor factory per TypedArray type, deliberately not merged into a generic one.
 *
 * Both V8 and JavaScriptCore keep inline-cache feedback per function literal, shared by every
 * closure created from it. A single generic `() => col[handle.idx]` would see every column type
 * of every component in the process; past four it goes megamorphic and each field access costs
 * 20-140 ns instead of ~1 ns (measured on V8 and JSC). With one literal per TypedArray type the
 * element access stays monomorphic no matter how many components exist, and the only object the
 * accessors load from is the `{ idx }` handle, which has a single shape.
 */
function i8Accessors(field: FieldRuntime, handle: CursorHandle): FieldAccessors {
  const col = field.col as Int8Array;
  return {
    get: () => col[handle.idx] as number,
    set: (value: number) => {
      field.arena.mutationEpoch++;
      col[handle.idx] = value;
    },
  };
}
function u8Accessors(field: FieldRuntime, handle: CursorHandle): FieldAccessors {
  const col = field.col as Uint8Array;
  return {
    get: () => col[handle.idx] as number,
    set: (value: number) => {
      field.arena.mutationEpoch++;
      col[handle.idx] = value;
    },
  };
}
function i16Accessors(field: FieldRuntime, handle: CursorHandle): FieldAccessors {
  const col = field.col as Int16Array;
  return {
    get: () => col[handle.idx] as number,
    set: (value: number) => {
      field.arena.mutationEpoch++;
      col[handle.idx] = value;
    },
  };
}
function u16Accessors(field: FieldRuntime, handle: CursorHandle): FieldAccessors {
  const col = field.col as Uint16Array;
  return {
    get: () => col[handle.idx] as number,
    set: (value: number) => {
      field.arena.mutationEpoch++;
      col[handle.idx] = value;
    },
  };
}
function i32Accessors(field: FieldRuntime, handle: CursorHandle): FieldAccessors {
  const col = field.col as Int32Array;
  return {
    get: () => col[handle.idx] as number,
    set: (value: number) => {
      field.arena.mutationEpoch++;
      col[handle.idx] = value;
    },
  };
}
function u32Accessors(field: FieldRuntime, handle: CursorHandle): FieldAccessors {
  const col = field.col as Uint32Array;
  return {
    get: () => col[handle.idx] as number,
    set: (value: number) => {
      field.arena.mutationEpoch++;
      col[handle.idx] = value;
    },
  };
}
function f32Accessors(field: FieldRuntime, handle: CursorHandle): FieldAccessors {
  const col = field.col as Float32Array;
  return {
    get: () => col[handle.idx] as number,
    set: (value: number) => {
      field.arena.mutationEpoch++;
      col[handle.idx] = value;
    },
  };
}
function f64Accessors(field: FieldRuntime, handle: CursorHandle): FieldAccessors {
  const col = field.col as Float64Array;
  return {
    get: () => col[handle.idx] as number,
    set: (value: number) => {
      field.arena.mutationEpoch++;
      col[handle.idx] = value;
    },
  };
}
function boolAccessors(field: FieldRuntime, handle: CursorHandle): FieldAccessors {
  const col = field.col as Uint8Array;
  return {
    get: () => (col[handle.idx] as number) !== 0,
    set: (value: boolean) => {
      field.arena.mutationEpoch++;
      col[handle.idx] = value ? 1 : 0;
    },
  };
}
function symbolAccessors(
  field: FieldRuntime,
  col: Uint8Array | Uint16Array,
  handle: CursorHandle,
  symbols: readonly string[],
  symbolToIndex: ReadonlyMap<string, number>,
  fieldName: string,
): FieldAccessors {
  return {
    get: () => symbols[col[handle.idx] as number],
    set: (value: string) => {
      if (handle.idx >= col.length) return;
      col[handle.idx] = toSymbolIndex(symbolToIndex, symbols, value, fieldName);
      field.arena.mutationEpoch++;
    },
  };
}
function shortStringAccessors(
  col: Uint8Array,
  handle: CursorHandle,
  stride: number,
  field: FieldRuntime,
): FieldAccessors {
  return {
    get: () => {
      const offset = handle.idx * stride;
      if (offset >= col.length) return undefined;
      return decodeUtf8From(col, offset);
    },
    set: (value: string) => {
      const offset = handle.idx * stride;
      if (offset >= col.length) return;
      encodeUtf8Into(col, offset, value, field);
    },
  };
}

function scalarAccessors(f: FieldRuntime, handle: CursorHandle): FieldAccessors {
  if (f.isString) {
    return shortStringAccessors(f.col as Uint8Array, handle, f.stringStride, f);
  }
  if (f.isSymbol) {
    return symbolAccessors(
      f,
      f.col as Uint8Array | Uint16Array,
      handle,
      f.symbols as readonly string[],
      f.symbolToIndex as ReadonlyMap<string, number>,
      f.name,
    );
  }
  // `bindTypedArray` created `f.col` from `f.scalarKind`, so each cast names the actual type.
  switch (f.scalarKind) {
    case "i8":
      return i8Accessors(f, handle);
    case "u8":
      return u8Accessors(f, handle);
    case "i16":
      return i16Accessors(f, handle);
    case "u16":
      return u16Accessors(f, handle);
    case "i32":
      return i32Accessors(f, handle);
    case "u32":
    case "eid":
      return u32Accessors(f, handle);
    case "f32":
      return f32Accessors(f, handle);
    case "f64":
      return f64Accessors(f, handle);
    case "bool":
      return boolAccessors(f, handle);
  }
}

/**
 * A view is a sealed object whose prototype carries one accessor pair per scalar field, each
 * closed over the view's row `handle`; fixedArray fields are own data properties.
 *
 * The accessors sit on a per-view prototype rather than on the view itself: in V8, defining own
 * accessors with a different closure under a name the hidden-class transition tree already holds
 * drops the object into dictionary mode (~100x slower reads).
 */
function createView<TSchema extends ComponentSchema>(
  table: SoATable<TSchema>,
  handle: CursorHandle,
  isReadonly: boolean,
): object {
  const proto = {};
  const own: PropertyDescriptorMap = {};
  const fields = table.fields;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i] as FieldRuntime;
    if (f.def.isFixedArray) {
      own[f.name] = { enumerable: true, value: new FixedArrayViewImpl(handle, f, isReadonly) };
      continue;
    }
    const name = f.name;
    const accessors = scalarAccessors(f, handle);
    Object.defineProperty(proto, name, {
      enumerable: true,
      get: accessors.get,
      set: isReadonly
        ? () => {
            throw new EcsError(
              "READONLY_CURSOR",
              `Cannot assign field "${name}" on a Read() cursor`,
            );
          }
        : accessors.set,
    });
  }
  // Sealed so a misspelled field assignment throws instead of silently adding a property.
  return Object.seal(Object.create(proto, own));
}

/**
 * Builds a writable cursor view. Several views (e.g. every dense cursor of one Query) can follow
 * a single shared `handle`, so moving them all to another row is one store.
 */
export function createCursorView<TSchema extends ComponentSchema>(
  table: SoATable<TSchema>,
  handle: CursorHandle,
): Cursor<TSchema> {
  return createView(table, handle, false) as Cursor<TSchema>;
}

export function createReadonlyCursorView<TSchema extends ComponentSchema>(
  table: SoATable<TSchema>,
  handle: CursorHandle,
): ReadonlyCursor<TSchema> {
  return createView(table, handle, true) as ReadonlyCursor<TSchema>;
}

export function createCursor<TSchema extends ComponentSchema>(
  table: SoATable<TSchema>,
): BoundCursor<Cursor<TSchema>> {
  const handle = { idx: 0 };
  return { handle, view: createCursorView(table, handle) };
}

export function createReadonlyCursor<TSchema extends ComponentSchema>(
  table: SoATable<TSchema>,
): BoundCursor<ReadonlyCursor<TSchema>> {
  const handle = { idx: 0 };
  return { handle, view: createReadonlyCursorView(table, handle) };
}
