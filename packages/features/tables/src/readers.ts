import { DataError, DataReader } from "@takten/assets";

import type {
  AnyMainTableRef,
  AnySubpackageTableRef,
  CompositeKeyTuple,
  ConstantsValueMap,
  GroupKeySpec,
  LoadedCompositeTable,
  LoadedConstantsTable,
  LoadedGroupedTable,
  LoadedTable,
  MainTableAddressingSpec,
  MainTableEntrySnapshot,
  MainTableSnapshot,
  NonEmptyProperPrefix,
  SchemaColumnLike,
  SchemaTableLike,
  SubpackageCompositeTableRef,
  SubpackageConstantsTableRef,
  SubpackageGroupedTableRef,
  SubpackageTableRef,
  TableGroup,
  TableKeyScalar,
  TableKeyScalarKind,
  WidenedKey,
  WidenedTuple,
} from "./refs";

const EMPTY_ROWS: readonly never[] = Object.freeze([]);

export function encodeTupleKey(parts: readonly TableKeyScalar[]): string {
  return parts.map((p) => String(p).replace(/\\/g, "\\\\").replace(/\|/g, "\\|")).join("|");
}

export function encodeTypedTuple(parts: readonly unknown[]): string {
  return parts
    .map((p) => {
      const tag = typeof p === "number" ? "n:" : typeof p === "string" ? "s:" : `${typeof p}:`;
      return `${tag}${String(p).replace(/\\/g, "\\\\").replace(/\|/g, "\\|")}`;
    })
    .join("|");
}

export function normalizeTupleArgs(args: readonly unknown[]): readonly unknown[] {
  return args.length === 1 && Array.isArray(args[0]) ? (args[0] as readonly unknown[]) : args;
}

export function readNonEmpty(r: DataReader): string {
  const value = r.string();
  return value.length > 0 ? value : r.fail("expected a non-empty string");
}

export function readOneOf<const T extends TableKeyScalar>(r: DataReader, values: readonly T[]): T {
  for (let i = 0; i < values.length; i++) {
    if (values[i] === r.value) return values[i]!;
  }
  return r.fail(`expected one of ${values.join(", ")}`);
}

export function readString(
  r: DataReader,
  opts?: {
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly pattern?: RegExp;
  },
): string {
  const value = r.string();
  const minLength = opts?.minLength ?? 1;
  if (value.length < minLength) {
    r.fail(`expected a string with length >= ${minLength}`);
  }
  if (opts?.maxLength !== undefined && value.length > opts.maxLength) {
    r.fail(`expected a string with length <= ${opts.maxLength}`);
  }
  if (opts?.pattern !== undefined) {
    opts.pattern.lastIndex = 0;
    const matched = opts.pattern.test(value);
    opts.pattern.lastIndex = 0;
    if (!matched) {
      r.fail(`string "${value}" does not match ${opts.pattern}`);
    }
  }
  return value;
}

export function readInt(
  r: DataReader,
  min = Number.MIN_SAFE_INTEGER,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const safeMin = Math.max(min, Number.MIN_SAFE_INTEGER);
  const safeMax = Math.min(max, Number.MAX_SAFE_INTEGER);
  const value = r.integer(safeMin, safeMax);
  if (!Number.isSafeInteger(value)) {
    r.fail(`expected a safe integer, got ${value}`);
  }
  return value;
}

export function readNumber(
  r: DataReader,
  opts?: {
    readonly min?: number;
    readonly exclusiveMin?: number;
    readonly max?: number;
    readonly exclusiveMax?: number;
  },
): number {
  const value = r.number(opts?.min, opts?.max);
  if (opts?.exclusiveMin !== undefined && value <= opts.exclusiveMin) {
    r.fail(`expected a number > ${opts.exclusiveMin}, got ${value}`);
  }
  if (opts?.exclusiveMax !== undefined && value >= opts.exclusiveMax) {
    r.fail(`expected a number < ${opts.exclusiveMax}, got ${value}`);
  }
  return value;
}

export function readList<T>(
  r: DataReader,
  readItem: (item: DataReader) => T,
  opts?: { readonly unique?: boolean },
): readonly T[] {
  const items = r.list();
  const out: T[] = [];
  const seen = opts?.unique ? new Set<T>() : undefined;
  for (let i = 0; i < items.length; i++) {
    const itemReader = items[i]!;
    const value = readItem(itemReader);
    if (seen) {
      if (seen.has(value)) {
        itemReader.fail(`duplicate list item "${String(value)}"`);
      }
      seen.add(value);
    }
    out.push(value);
  }
  return Object.freeze(out);
}

/**
 * Enforces a declarative `onlyFor` column constraint on a `DataReader` row object.
 * Returns `true` when the cell is present and permitted, `false` when absent and optional,
 * or fails via `r.at(column).fail(...)` when forbidden or missing while conditionally required.
 */
export function checkOnlyFor(
  r: DataReader,
  column: string,
  controlColumn: string,
  controlValue: unknown,
  allowedValues: readonly (string | number | boolean)[],
  required = false,
): boolean {
  const present = r.has(column);
  const allowed = controlValue !== undefined && allowedValues.includes(controlValue as never);
  if (!allowed && present) {
    return r
      .at(column)
      .fail(
        `forbidden unless ${controlColumn} is one of ${allowedValues.map((v) => JSON.stringify(v)).join(", ")} (got ${JSON.stringify(controlValue)})`,
      );
  }
  if (allowed && required && !present) {
    return r.at(column).fail(`required when ${controlColumn} is ${JSON.stringify(controlValue)}`);
  }
  return present;
}

export function setOwnProp<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

type AddressingInput = MainTableAddressingSpec | AnyMainTableRef | SchemaTableLike;

function isAnyMainTableRef(value: AddressingInput): value is AnyMainTableRef {
  return (
    "kind" in value &&
    (value.kind === "main" ||
      value.kind === "main-composite" ||
      value.kind === "main-grouped" ||
      value.kind === "main-constants")
  );
}

function isSchemaTableLike(value: unknown): value is SchemaTableLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "mode" in value &&
    typeof (value as SchemaTableLike).mode === "object" &&
    (value as SchemaTableLike).mode !== null &&
    "columns" in value &&
    typeof (value as SchemaTableLike).columns === "object" &&
    (value as SchemaTableLike).columns !== null &&
    !Array.isArray((value as SchemaTableLike).columns)
  );
}

export function resolveSchemaTableKeyScalarKind(
  table: SchemaTableLike,
  visited: Set<object> = new Set<object>(),
): TableKeyScalarKind {
  if (visited.has(table)) {
    throw new Error(`[tables] circular col.ref primary-key chain involving table "${table.name}"`);
  }
  if (table.mode.kind === "constants") {
    return "string";
  }
  if (table.mode.kind === "key") {
    const keyCol = Object.hasOwn(table.columns, table.mode.column)
      ? table.columns[table.mode.column]
      : undefined;
    if (!keyCol) {
      throw new Error(
        `[tables] table "${table.name}" key column "${table.mode.column}" does not exist in schema columns`,
      );
    }
    visited.add(table);
    return resolveSchemaColumnScalarKind(keyCol, visited);
  }
  return "string";
}

export function resolveSchemaColumnScalarKind(
  colDef: SchemaColumnLike,
  visited: Set<object> = new Set<object>(),
): TableKeyScalarKind {
  if (colDef.kind === "int") return "int";
  if (colDef.kind === "ref" && typeof colDef.target === "function") {
    const target = colDef.target();
    if (isSchemaTableLike(target)) {
      return resolveSchemaTableKeyScalarKind(target, visited);
    }
  }
  return "string";
}

function resolveSchemaColumnKindByName(
  table: SchemaTableLike,
  colName: string,
): TableKeyScalarKind {
  const colDef = Object.hasOwn(table.columns, colName) ? table.columns[colName] : undefined;
  if (!colDef) {
    throw new Error(
      `[tables] table "${table.name}" column "${colName}" does not exist in schema columns`,
    );
  }
  return resolveSchemaColumnScalarKind(colDef);
}

export type ResolvedMainTableAddressing =
  | { readonly kind: "key"; readonly column: string; readonly keyType: TableKeyScalarKind }
  | { readonly kind: "constants"; readonly keyColumn: string; readonly valueColumn: string }
  | {
      readonly kind: "compositeKey";
      readonly columns: readonly [string, string, ...string[]];
      readonly keyTypes: readonly TableKeyScalarKind[];
    }
  | {
      readonly kind: "groupBy";
      readonly columns: readonly [string, ...string[]];
      readonly groupTypes: readonly TableKeyScalarKind[];
    };

function validateSingleKind(
  tableName: string,
  column: string,
  rawKind: unknown,
): TableKeyScalarKind {
  if (rawKind === undefined) {
    throw new Error(
      `[tables] table "${tableName}" addressing mode for column "${column}" requires explicit keyType ("int" | "string") or schema columns`,
    );
  }
  if (rawKind !== "int" && rawKind !== "string") {
    throw new Error(
      `[tables] table "${tableName}" column "${column}" has invalid keyType ${JSON.stringify(rawKind)}`,
    );
  }
  return rawKind;
}

function validateTupleKinds(
  tableName: string,
  columns: readonly string[],
  rawKinds: readonly TableKeyScalarKind[] | undefined,
  fieldName: "keyTypes" | "groupTypes",
): readonly TableKeyScalarKind[] {
  if (rawKinds === undefined) {
    throw new Error(`[tables] table "${tableName}" descriptor is missing required ${fieldName}`);
  }
  if (!Array.isArray(rawKinds) || rawKinds.length !== columns.length) {
    throw new Error(
      `[tables] table "${tableName}" ${fieldName} length must match columns length (${columns.length})`,
    );
  }
  return Object.freeze(rawKinds.map((k, c) => validateSingleKind(tableName, columns[c]!, k)));
}

function resolveAddressingTableName(input: AddressingInput, fallback = "<table-entry>"): string {
  if (isAnyMainTableRef(input) || isSchemaTableLike(input)) return input.name;
  return fallback;
}

function resolveNormalizedAddressing(
  specOrRef: AddressingInput,
  tableName: string,
): ResolvedMainTableAddressing {
  if (isSchemaTableLike(specOrRef)) {
    const mode = specOrRef.mode;
    switch (mode.kind) {
      case "key":
        return {
          kind: "key",
          column: mode.column,
          keyType:
            mode.keyType !== undefined
              ? validateSingleKind(tableName, mode.column, mode.keyType)
              : resolveSchemaColumnKindByName(specOrRef, mode.column),
        };
      case "constants":
        return {
          kind: "constants",
          keyColumn: mode.keyColumn,
          valueColumn: mode.valueColumn ?? "value",
        };
      case "compositeKey":
        return {
          kind: "compositeKey",
          columns: mode.columns,
          keyTypes:
            mode.keyTypes !== undefined
              ? validateTupleKinds(tableName, mode.columns, mode.keyTypes, "keyTypes")
              : Object.freeze(mode.columns.map((c) => resolveSchemaColumnKindByName(specOrRef, c))),
        };
      case "groupBy":
        return {
          kind: "groupBy",
          columns: mode.columns,
          groupTypes:
            mode.groupTypes !== undefined
              ? validateTupleKinds(tableName, mode.columns, mode.groupTypes, "groupTypes")
              : Object.freeze(mode.columns.map((c) => resolveSchemaColumnKindByName(specOrRef, c))),
        };
    }
  }
  if (isAnyMainTableRef(specOrRef)) {
    switch (specOrRef.kind) {
      case "main":
        return {
          kind: "key",
          column: specOrRef.keyColumn,
          keyType: validateSingleKind(tableName, specOrRef.keyColumn, specOrRef.keyType),
        };
      case "main-constants":
        return {
          kind: "constants",
          keyColumn: specOrRef.keyColumn,
          valueColumn: specOrRef.valueColumn,
        };
      case "main-composite":
        return {
          kind: "compositeKey",
          columns: specOrRef.keyColumns,
          keyTypes: validateTupleKinds(
            tableName,
            specOrRef.keyColumns,
            specOrRef.keyTypes,
            "keyTypes",
          ),
        };
      case "main-grouped":
        return {
          kind: "groupBy",
          columns: specOrRef.groupColumns,
          groupTypes: validateTupleKinds(
            tableName,
            specOrRef.groupColumns,
            specOrRef.groupTypes,
            "groupTypes",
          ),
        };
    }
  }
  switch (specOrRef.kind) {
    case "key":
      return {
        kind: "key",
        column: specOrRef.column,
        keyType: validateSingleKind(tableName, specOrRef.column, specOrRef.keyType),
      };
    case "constants":
      return {
        kind: "constants",
        keyColumn: specOrRef.keyColumn,
        valueColumn: specOrRef.valueColumn ?? "value",
      };
    case "compositeKey":
      return {
        kind: "compositeKey",
        columns: specOrRef.columns,
        keyTypes: validateTupleKinds(tableName, specOrRef.columns, specOrRef.keyTypes, "keyTypes"),
      };
    case "groupBy":
      return {
        kind: "groupBy",
        columns: specOrRef.columns,
        groupTypes: validateTupleKinds(
          tableName,
          specOrRef.columns,
          specOrRef.groupTypes,
          "groupTypes",
        ),
      };
  }
}

export function resolveMainTableAddressing(specOrRef: AddressingInput): MainTableAddressingSpec {
  return resolveNormalizedAddressing(specOrRef, resolveAddressingTableName(specOrRef));
}

const STRICT_INT_KEY_RE = /^-?(?:0|[1-9]\d*)$/;

function parseExplicitOrderScalar(
  rawKey: string,
  expectedKind: TableKeyScalarKind,
): TableKeyScalar | undefined {
  if (expectedKind === "string") return rawKey;
  if (!STRICT_INT_KEY_RE.test(rawKey)) return undefined;
  const num = Number(rawKey);
  return Number.isSafeInteger(num) ? num : undefined;
}

function validateAddressingKeyScalar(
  tableName: string,
  column: string,
  value: unknown,
  expectedKind: TableKeyScalarKind,
  location: string,
): TableKeyScalar {
  if (expectedKind === "int") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw new Error(
        `[tables] table "${tableName}" ${location} key column "${column}" must be a safe integer, got ${JSON.stringify(value)}`,
      );
    }
    return value;
  }
  if (typeof value !== "string") {
    throw new Error(
      `[tables] table "${tableName}" ${location} key column "${column}" must be a string, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

export function validateAndFreezeAddressingRows<Row>(
  mode: ResolvedMainTableAddressing,
  rows: readonly unknown[],
  tableName: string,
): readonly Row[] {
  switch (mode.kind) {
    case "key": {
      const keyCol = mode.column;
      const seen = new Set<TableKeyScalar>();
      const frozenRows: Row[] = [];
      for (let i = 0; i < rows.length; i++) {
        const rawRow = rows[i];
        if (typeof rawRow !== "object" || rawRow === null || Array.isArray(rawRow)) {
          throw new Error(`[tables] table "${tableName}" row[${i}] must be a plain object`);
        }
        const val = Object.hasOwn(rawRow, keyCol)
          ? (rawRow as Record<string, unknown>)[keyCol]
          : undefined;
        const checked = validateAddressingKeyScalar(
          tableName,
          keyCol,
          val,
          mode.keyType,
          `row[${i}]`,
        );
        if (seen.has(checked)) {
          throw new Error(
            `[tables] table "${tableName}" snapshot has duplicate key ${JSON.stringify(checked)} on column "${keyCol}"`,
          );
        }
        seen.add(checked);
        frozenRows.push(cloneAndFreezeRow(rawRow as Row));
      }
      return Object.freeze(frozenRows);
    }
    case "constants": {
      const keyCol = mode.keyColumn;
      const seen = new Set<string>();
      const frozenRows: Row[] = [];
      for (let i = 0; i < rows.length; i++) {
        const rawRow = rows[i];
        if (typeof rawRow !== "object" || rawRow === null || Array.isArray(rawRow)) {
          throw new Error(`[tables] table "${tableName}" row[${i}] must be a plain object`);
        }
        const val = Object.hasOwn(rawRow, keyCol)
          ? (rawRow as Record<string, unknown>)[keyCol]
          : undefined;
        if (typeof val !== "string" || val === "") {
          throw new Error(
            `[tables] table "${tableName}" row[${i}] missing valid key column "${keyCol}"`,
          );
        }
        if (seen.has(val)) {
          throw new Error(
            `[tables] table "${tableName}" snapshot has duplicate key "${val}" on column "${keyCol}"`,
          );
        }
        seen.add(val);
        frozenRows.push(cloneAndFreezeRow(rawRow as Row));
      }
      return Object.freeze(frozenRows);
    }
    case "compositeKey": {
      const seen = new Set<string>();
      const frozenRows: Row[] = [];
      for (let i = 0; i < rows.length; i++) {
        const rawRow = rows[i];
        if (typeof rawRow !== "object" || rawRow === null || Array.isArray(rawRow)) {
          throw new Error(`[tables] table "${tableName}" row[${i}] must be a plain object`);
        }
        const parts: TableKeyScalar[] = [];
        for (let c = 0; c < mode.columns.length; c++) {
          const col = mode.columns[c]!;
          const val = Object.hasOwn(rawRow, col)
            ? (rawRow as Record<string, unknown>)[col]
            : undefined;
          parts.push(
            validateAddressingKeyScalar(tableName, col, val, mode.keyTypes[c]!, `row[${i}]`),
          );
        }
        const encoded = encodeTypedTuple(parts);
        if (seen.has(encoded)) {
          throw new Error(
            `[tables] table "${tableName}" snapshot has duplicate composite key ${JSON.stringify(parts)}`,
          );
        }
        seen.add(encoded);
        frozenRows.push(cloneAndFreezeRow(rawRow as Row));
      }
      return Object.freeze(frozenRows);
    }
    case "groupBy": {
      const frozenRows: Row[] = [];
      for (let i = 0; i < rows.length; i++) {
        const rawRow = rows[i];
        if (typeof rawRow !== "object" || rawRow === null || Array.isArray(rawRow)) {
          throw new Error(`[tables] grouped table "${tableName}" row[${i}] must be a plain object`);
        }
        for (let c = 0; c < mode.columns.length; c++) {
          const col = mode.columns[c]!;
          const val = Object.hasOwn(rawRow, col)
            ? (rawRow as Record<string, unknown>)[col]
            : undefined;
          validateAddressingKeyScalar(tableName, col, val, mode.groupTypes[c]!, `row[${i}]`);
        }
        frozenRows.push(cloneAndFreezeRow(rawRow as Row));
      }
      return Object.freeze(frozenRows);
    }
  }
}

/**
 * Extracts canonical addressable string row IDs for `scanTables` / content reference indexing:
 * - `key` / `constants`: `String(row[keyColumn])` (after strict scalar key type validation)
 * - `compositeKey`: `encodeTupleKey([row[c0], ...])`
 * - `groupBy`: `[]` (grouped child tables have no primary key)
 */
export function extractTableRowIds(
  specOrRef: MainTableAddressingSpec | AnyMainTableRef | SchemaTableLike,
  rows: readonly Readonly<Record<string, unknown>>[],
  tableName = resolveAddressingTableName(specOrRef),
): readonly string[] {
  const mode = resolveNormalizedAddressing(specOrRef, tableName);
  switch (mode.kind) {
    case "key": {
      const col = mode.column;
      return Object.freeze(
        rows.map((row, idx) => {
          const val = Object.hasOwn(row, col) ? row[col] : undefined;
          return String(
            validateAddressingKeyScalar(tableName, col, val, mode.keyType, `row[${idx}]`),
          );
        }),
      );
    }
    case "constants": {
      const col = mode.keyColumn;
      return Object.freeze(
        rows.map((row, idx) => {
          const val = Object.hasOwn(row, col) ? row[col] : undefined;
          if (typeof val !== "string" || val.length === 0) {
            throw new Error(
              `[tables] constants table "${tableName}" row[${idx}] missing valid string key column "${col}"`,
            );
          }
          return val;
        }),
      );
    }
    case "compositeKey":
      return Object.freeze(
        rows.map((row, idx) => {
          const parts = mode.columns.map((col, c) => {
            const val = Object.hasOwn(row, col) ? row[col] : undefined;
            return validateAddressingKeyScalar(
              tableName,
              col,
              val,
              mode.keyTypes[c]!,
              `row[${idx}]`,
            );
          });
          return encodeTupleKey(parts);
        }),
      );
    case "groupBy":
      return EMPTY_ROWS;
  }
}

/**
 * Builds the canonical, JSON- & `structuredClone`-serializable `MainTableSnapshot` entry for a single
 * main-package table across all 4 addressing modes (`{ rows: [frozenRow, ...] }`), preserving exact row order
 * (including integer keys like `[10, 2]`) across Worker/IPC/JSON boundaries without in-memory `WeakMap` state.
 */
export function buildMainTableEntrySnapshot<Row extends Readonly<Record<string, unknown>>>(
  specOrRef: MainTableAddressingSpec | AnyMainTableRef<any> | SchemaTableLike,
  rows: readonly Row[],
  tableName = resolveAddressingTableName(specOrRef),
): MainTableEntrySnapshot<Row> {
  const mode = resolveNormalizedAddressing(specOrRef, tableName);
  return Object.freeze({
    rows: validateAndFreezeAddressingRows<Row>(mode, rows, tableName),
  });
}

export type MainTableSchemaLike =
  | SchemaTableLike
  | { readonly name: string; readonly mode: MainTableAddressingSpec }
  | AnyMainTableRef;

/**
 * Builds a complete, frozen `MainTableSnapshot` from runtime row arrays for all main-package tables
 * (automatically skipping tables assigned in `options.subpackages`).
 */
export function buildMainTableSnapshot(
  tables:
    | Readonly<Record<string, MainTableAddressingSpec | AnyMainTableRef | SchemaTableLike>>
    | readonly MainTableSchemaLike[],
  runtimeTables: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>,
  options?: { readonly subpackages?: Readonly<Record<string, string>> },
): MainTableSnapshot {
  const subpackages = options?.subpackages;
  const out: Record<string, Readonly<Record<string, unknown>>> = {};

  if (Array.isArray(tables)) {
    for (const item of tables as readonly MainTableSchemaLike[]) {
      const name = item.name;
      if (subpackages && Object.hasOwn(subpackages, name)) continue;
      const spec: AddressingInput = isSchemaTableLike(item)
        ? item
        : "mode" in item
          ? item.mode
          : item;
      const rows = Object.hasOwn(runtimeTables, name) ? runtimeTables[name]! : [];
      setOwnProp(
        out,
        name,
        buildMainTableEntrySnapshot(spec, rows, name) as Readonly<Record<string, unknown>>,
      );
    }
  } else {
    const record = tables as Readonly<Record<string, AddressingInput>>;
    for (const [name, spec] of Object.entries(record)) {
      if (subpackages && Object.hasOwn(subpackages, name)) continue;
      const rows = Object.hasOwn(runtimeTables, name) ? runtimeTables[name]! : [];
      setOwnProp(
        out,
        name,
        buildMainTableEntrySnapshot(spec, rows, name) as Readonly<Record<string, unknown>>,
      );
    }
  }
  return Object.freeze(out);
}

export function isRowsEnvelope(
  rawTable: Readonly<Record<string, unknown>>,
): rawTable is { readonly rows: readonly unknown[] } {
  return (
    Object.keys(rawTable).length === 1 &&
    Object.hasOwn(rawTable, "rows") &&
    Array.isArray(rawTable.rows)
  );
}

/**
 * Recovers ordered row objects from a single table's `MainTableSnapshot` entry across all 4 modes,
 * supporting both the canonical `{ rows: [...] }` envelope (preserving `[10, 2]` across `structuredClone`/JSON)
 * and keyed `{ [key]: rowOrScalar }` maps (honoring `explicitOrder`, descriptor `ids`, and custom `valueColumn`).
 */
export function restoreMainTableRows<Row = Readonly<Record<string, unknown>>>(
  specOrRef: MainTableAddressingSpec | AnyMainTableRef<any> | SchemaTableLike,
  rawTable: Readonly<Record<string, unknown>>,
  explicitOrder?: readonly string[],
): readonly Row[] {
  const tableName = resolveAddressingTableName(specOrRef);
  const mode = resolveNormalizedAddressing(specOrRef, tableName);
  if (typeof rawTable !== "object" || rawTable === null || Array.isArray(rawTable)) {
    throw new Error(`[tables] table "${tableName}" snapshot entry must be a plain object`);
  }
  if (isRowsEnvelope(rawTable)) {
    const frozenRows = validateAndFreezeAddressingRows<Row>(mode, rawTable.rows, tableName);
    if (explicitOrder === undefined || (mode.kind !== "key" && mode.kind !== "constants")) {
      return frozenRows;
    }
    if (mode.kind === "constants") {
      const byKey = new Map<string, Row>();
      for (const row of frozenRows) {
        byKey.set((row as Record<string, unknown>)[mode.keyColumn] as string, row);
      }
      const ordered: Row[] = [];
      const seen = new Set<string>();
      for (const k of explicitOrder) {
        if (!seen.has(k) && byKey.has(k)) {
          seen.add(k);
          ordered.push(byKey.get(k)!);
        }
      }
      for (const [k, row] of byKey) {
        if (!seen.has(k)) {
          seen.add(k);
          ordered.push(row);
        }
      }
      return Object.freeze(ordered);
    }
    const byKey = new Map<TableKeyScalar, Row>();
    for (const row of frozenRows) {
      byKey.set((row as Record<string, unknown>)[mode.column] as TableKeyScalar, row);
    }
    const ordered: Row[] = [];
    const seen = new Set<TableKeyScalar>();
    for (const rawK of explicitOrder) {
      const parsed = parseExplicitOrderScalar(rawK, mode.keyType);
      if (parsed !== undefined && !seen.has(parsed) && byKey.has(parsed)) {
        seen.add(parsed);
        ordered.push(byKey.get(parsed)!);
      }
    }
    for (const [k, row] of byKey) {
      if (!seen.has(k)) {
        seen.add(k);
        ordered.push(row);
      }
    }
    return Object.freeze(ordered);
  }

  const refIdsOrder =
    isAnyMainTableRef(specOrRef) && "ids" in specOrRef
      ? specOrRef.ids.map((id: TableKeyScalar) => String(id))
      : undefined;
  const order = explicitOrder ?? refIdsOrder;
  const keys: string[] = [];
  if (order !== undefined) {
    const seen = new Set<string>();
    for (const k of order) {
      if (!seen.has(k) && Object.hasOwn(rawTable, k)) {
        seen.add(k);
        keys.push(k);
      }
    }
    for (const k of Object.keys(rawTable)) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  } else {
    keys.push(...Object.keys(rawTable));
  }

  if (mode.kind === "constants") {
    const candidateRows = keys.map((k) => {
      const entry = rawTable[k];
      if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
        if (
          Object.hasOwn(entry, mode.keyColumn) &&
          (entry as Record<string, unknown>)[mode.keyColumn] !== k
        ) {
          throw new Error(
            `[tables] table "${tableName}" snapshot row "${k}" has mismatched ${mode.keyColumn}=${JSON.stringify((entry as Record<string, unknown>)[mode.keyColumn])}`,
          );
        }
        return entry;
      }
      const synth: Record<string, unknown> = {};
      setOwnProp(synth, mode.keyColumn, k);
      setOwnProp(synth, mode.valueColumn, entry);
      return synth;
    });
    return validateAndFreezeAddressingRows<Row>(mode, candidateRows, tableName);
  }

  const candidateRows = keys.map((k) => rawTable[k]);
  const frozenRows = validateAndFreezeAddressingRows<Row>(mode, candidateRows, tableName);

  if (mode.kind === "key") {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const rowKey = (frozenRows[i] as Record<string, unknown>)[mode.column] as TableKeyScalar;
      if (String(rowKey) !== k) {
        throw new Error(
          `[tables] table "${tableName}" snapshot row "${k}" has mismatched ${mode.column}=${JSON.stringify(rowKey)}`,
        );
      }
    }
  } else if (mode.kind === "compositeKey") {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const parts = mode.columns.map(
        (col) => (frozenRows[i] as Record<string, unknown>)[col] as TableKeyScalar,
      );
      if (encodeTupleKey(parts) !== k) {
        throw new Error(
          `[tables] table "${tableName}" snapshot row "${k}" has mismatched composite key ${JSON.stringify(parts)}`,
        );
      }
    }
  }

  return frozenRows;
}

export function cloneAndFreezeRow<Row>(row: Row): Row {
  if (typeof row !== "object" || row === null) return row;
  if (Array.isArray(row)) {
    return Object.freeze(row.map((item) => cloneAndFreezeRow(item))) as unknown as Row;
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(row as Record<string, unknown>)) {
    setOwnProp(copy, key, cloneAndFreezeRow((row as Record<string, unknown>)[key]));
  }
  return Object.freeze(copy) as Row;
}

export function freezeRow<Row>(row: Row): Row {
  if (typeof row !== "object" || row === null) return row;
  if (Array.isArray(row)) {
    for (let i = 0; i < row.length; i++) freezeRow(row[i]);
    return Object.freeze(row);
  }
  for (const val of Object.values(row as Record<string, unknown>)) {
    freezeRow(val);
  }
  return Object.freeze(row);
}

export function createLoadedTable<Id extends TableKeyScalar, Row>(
  name: string,
  ids: readonly Id[],
  all: readonly Row[],
): LoadedTable<Id, Row> {
  const frozenIds = Object.freeze([...ids]);
  const frozenAll = Object.freeze(all.map(freezeRow));
  const map: Record<string, Row> = Object.create(null);
  const exactMap = new Map<TableKeyScalar, Row>();
  for (let i = 0; i < frozenIds.length; i++) {
    const id = frozenIds[i]!;
    const row = frozenAll[i]!;
    map[String(id)] = row;
    exactMap.set(id, row);
  }
  const frozenById = Object.freeze(map) as Readonly<Record<Id, Row>>;
  return Object.freeze({
    name,
    ids: frozenIds,
    byId: frozenById,
    all: frozenAll,
    has(id: Id | WidenedKey<Id>): id is Id {
      return exactMap.has(id);
    },
    get(id: Id): Row {
      const row = exactMap.get(id);
      if (row === undefined) {
        throw new Error(`[tables] unknown row ${JSON.stringify(id)} in table "${name}"`);
      }
      return row;
    },
    tryGet(id: Id | WidenedKey<Id>): Row | undefined {
      return exactMap.get(id);
    },
  });
}

export function createLoadedCompositeTable<
  KeyTuple extends CompositeKeyTuple,
  Row,
  SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
>(
  name: string,
  keyColumns: readonly [string, string, ...string[]],
  keys: readonly KeyTuple[],
  all: readonly Row[],
): LoadedCompositeTable<KeyTuple, Row, SearchTuple> {
  const arity = keyColumns.length;
  const frozenKeys = Object.freeze(keys.map((k) => Object.freeze([...k]) as unknown as KeyTuple));
  const frozenAll = Object.freeze(all.map(freezeRow));
  const byFullKey = new Map<string, Row>();
  const prefixBuckets = new Map<string, Row[]>();

  for (let i = 0; i < frozenKeys.length; i++) {
    const tuple = frozenKeys[i]!;
    const row = frozenAll[i]!;
    byFullKey.set(encodeTypedTuple(tuple), row);
    for (let prefixLen = 1; prefixLen < arity; prefixLen++) {
      const pKey = encodeTypedTuple(tuple.slice(0, prefixLen));
      let bucket = prefixBuckets.get(pKey);
      if (!bucket) {
        bucket = [];
        prefixBuckets.set(pKey, bucket);
      }
      bucket.push(row);
    }
  }

  const frozenPrefixes = new Map<string, readonly Row[]>();
  for (const [pKey, bucket] of prefixBuckets) {
    frozenPrefixes.set(pKey, Object.freeze(bucket));
  }

  const hasImpl = (...rawArgs: readonly unknown[]): boolean => {
    const parts = normalizeTupleArgs(rawArgs);
    if (parts.length !== arity) return false;
    return byFullKey.has(encodeTypedTuple(parts));
  };

  const getImpl = (...rawArgs: readonly unknown[]): Row => {
    const parts = normalizeTupleArgs(rawArgs);
    if (parts.length === arity) {
      const found = byFullKey.get(encodeTypedTuple(parts));
      if (found !== undefined) return found;
    }
    throw new Error(`[tables] unknown composite key ${JSON.stringify(parts)} in table "${name}"`);
  };

  const tryGetImpl = (...rawArgs: readonly unknown[]): Row | undefined => {
    const parts = normalizeTupleArgs(rawArgs);
    if (parts.length !== arity) return undefined;
    return byFullKey.get(encodeTypedTuple(parts));
  };

  const prefixImpl = (...rawArgs: readonly unknown[]): readonly Row[] => {
    const parts = normalizeTupleArgs(rawArgs);
    if (parts.length < 1 || parts.length >= arity) {
      throw new Error(
        `[tables] invalid prefix length ${parts.length} for ${arity}-column composite key in table "${name}"`,
      );
    }
    return frozenPrefixes.get(encodeTypedTuple(parts)) ?? EMPTY_ROWS;
  };

  return Object.freeze({
    name,
    keys: frozenKeys,
    all: frozenAll,
    has: hasImpl as LoadedCompositeTable<KeyTuple, Row, SearchTuple>["has"],
    get: getImpl as LoadedCompositeTable<KeyTuple, Row, SearchTuple>["get"],
    tryGet: tryGetImpl as LoadedCompositeTable<KeyTuple, Row, SearchTuple>["tryGet"],
    prefix: prefixImpl as LoadedCompositeTable<KeyTuple, Row, SearchTuple>["prefix"],
  });
}

export function createLoadedGroupedTable<GroupKey extends GroupKeySpec, Row>(
  name: string,
  groupColumns: readonly [string, ...string[]],
  all: readonly Row[],
  groupTypes: readonly TableKeyScalarKind[],
): LoadedGroupedTable<GroupKey, Row> {
  const arity = groupColumns.length;
  const frozenAll = Object.freeze(all.map(freezeRow));
  const groupBuckets = new Map<string, { readonly key: GroupKey; readonly rows: Row[] }>();
  const prefixBuckets = arity > 1 ? new Map<string, Row[]>() : undefined;

  for (let i = 0; i < frozenAll.length; i++) {
    const row = frozenAll[i]!;
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      throw new Error(`[tables] grouped table "${name}" row[${i}] must be a plain object`);
    }
    const rowObj = row as Readonly<Record<string, unknown>>;
    const parts: TableKeyScalar[] = [];
    for (let c = 0; c < arity; c++) {
      const col = groupColumns[c]!;
      const val = Object.hasOwn(rowObj, col) ? rowObj[col] : undefined;
      parts.push(validateAddressingKeyScalar(name, col, val, groupTypes[c]!, `row[${i}]`));
    }
    const gKeyStr = encodeTypedTuple(parts);
    let entry = groupBuckets.get(gKeyStr);
    if (!entry) {
      const groupKey = (arity === 1 ? parts[0]! : Object.freeze([...parts])) as unknown as GroupKey;
      entry = { key: groupKey, rows: [] };
      groupBuckets.set(gKeyStr, entry);
    }
    entry.rows.push(row);

    if (prefixBuckets) {
      for (let prefixLen = 1; prefixLen < arity; prefixLen++) {
        const pKey = encodeTypedTuple(parts.slice(0, prefixLen));
        let pBucket = prefixBuckets.get(pKey);
        if (!pBucket) {
          pBucket = [];
          prefixBuckets.set(pKey, pBucket);
        }
        pBucket.push(row);
      }
    }
  }

  const byGroupMap = new Map<string, readonly Row[]>();
  const orderedGroups: TableGroup<GroupKey, Row>[] = [];
  const orderedGroupKeys: GroupKey[] = [];

  for (const [gKeyStr, entry] of groupBuckets) {
    const frozenGroupRows = Object.freeze(entry.rows);
    byGroupMap.set(gKeyStr, frozenGroupRows);
    orderedGroupKeys.push(entry.key);
    orderedGroups.push(Object.freeze({ key: entry.key, rows: frozenGroupRows }));
  }

  const frozenGroups = Object.freeze(orderedGroups);
  const frozenGroupKeys = Object.freeze(orderedGroupKeys);
  const frozenPrefixes = new Map<string, readonly Row[]>();
  if (prefixBuckets) {
    for (const [pKey, bucket] of prefixBuckets) {
      frozenPrefixes.set(pKey, Object.freeze(bucket));
    }
  }

  const byGroupImpl = (...rawArgs: readonly unknown[]): readonly Row[] => {
    const parts = arity === 1 ? rawArgs : normalizeTupleArgs(rawArgs);
    if (parts.length !== arity) {
      throw new Error(
        `[tables] expected ${arity} group key argument(s) for table "${name}", got ${parts.length}`,
      );
    }
    return byGroupMap.get(encodeTypedTuple(parts)) ?? EMPTY_ROWS;
  };

  const prefixImpl = (...rawArgs: readonly unknown[]): readonly Row[] => {
    if (arity <= 1) {
      throw new Error(
        `[tables] prefix() requires a multi-column groupBy in table "${name}" (use byGroup instead)`,
      );
    }
    const parts = normalizeTupleArgs(rawArgs);
    if (parts.length < 1 || parts.length >= arity) {
      throw new Error(
        `[tables] invalid prefix length ${parts.length} for ${arity}-column groupBy in table "${name}"`,
      );
    }
    return frozenPrefixes.get(encodeTypedTuple(parts)) ?? EMPTY_ROWS;
  };

  return Object.freeze({
    name,
    all: frozenAll,
    byGroup: byGroupImpl as LoadedGroupedTable<GroupKey, Row>["byGroup"],
    groups: () => frozenGroups,
    groupKeys: () => frozenGroupKeys,
    prefix: prefixImpl as LoadedGroupedTable<GroupKey, Row>["prefix"],
  });
}

export function createLoadedConstantsTable<Values extends ConstantsValueMap, Row>(
  name: string,
  ids: readonly (keyof Values & string)[],
  all: readonly Row[],
  values: Values,
): LoadedConstantsTable<Values, Row> {
  const frozenIds = Object.freeze([...ids]);
  const frozenAll = Object.freeze(all.map(freezeRow));
  const byIdMap: Record<string, Row> = Object.create(null);
  const valueMap = new Map<string, unknown>();

  for (let i = 0; i < frozenIds.length; i++) {
    const id = frozenIds[i]!;
    byIdMap[id] = frozenAll[i]!;
    valueMap.set(id, (values as Record<string, unknown>)[id]);
  }

  const frozenValues = cloneAndFreezeRow(values);
  const frozenById = Object.freeze(byIdMap) as Readonly<Record<keyof Values & string, Row>>;

  return Object.freeze({
    name,
    ids: frozenIds,
    values: frozenValues,
    byId: frozenById,
    all: frozenAll,
    has(key: string): key is keyof Values & string {
      return valueMap.has(key);
    },
    get<K extends keyof Values & string>(key: K): Values[K] {
      if (!valueMap.has(key)) {
        throw new Error(`[tables] unknown constant "${key}" in constants table "${name}"`);
      }
      return valueMap.get(key) as Values[K];
    },
    tryGet(key: string): Values[keyof Values & string] | undefined {
      return valueMap.get(key) as Values[keyof Values & string] | undefined;
    },
  });
}

function parseEnvelope(text: string, path: string, expectedName: string, expectedHash: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new DataError(
      JSON.stringify(path),
      [],
      `invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const r = new DataReader(raw, JSON.stringify(path));
  r.only("v", "table", "schemaHash", "rows");
  r.at("v").integer(1, 1);

  const table = r.at("table").string();
  if (table !== expectedName) {
    r.at("table").fail(`expected table "${expectedName}", got "${table}"`);
  }

  const schemaHash = r.at("schemaHash").string();
  if (schemaHash !== expectedHash) {
    r.at("schemaHash").fail(`schemaHash mismatch: expected "${expectedHash}", got "${schemaHash}"`);
  }

  const rowsReader = r.at("rows");
  return { rootReader: r, rowsReader, rawRows: rowsReader.list() };
}

/**
 * Validates and freezes a compiled subpackage single-key table JSON payload before it can enter
 * the `Assets` cache. Rejects mismatched table name, mismatched `schemaHash`, invalid
 * column values, duplicate row keys, and missing expected keys, and materializes rows
 * strictly in `handle.expectedIds` order.
 */
export function parseSubpackagePayload<Id extends TableKeyScalar, Row>(
  text: string,
  path: string,
  handle: SubpackageTableRef<Id, Row>,
): LoadedTable<Id, Row> {
  const { rowsReader, rawRows } = parseEnvelope(text, path, handle.name, handle.schemaHash);
  const keyCol = handle.keyColumn;
  const expectedSet = new Set<TableKeyScalar>(handle.expectedIds);
  const seen = new Set<TableKeyScalar>();
  const rowsByKey = new Map<TableKeyScalar, Row>();

  for (let i = 0; i < rawRows.length; i++) {
    const itemReader = rowsReader.item(i);
    const row = handle.readRow(itemReader);
    const rowKey =
      typeof row === "object" && row !== null && Object.hasOwn(row, keyCol)
        ? Reflect.get(row, keyCol)
        : undefined;
    if ((typeof rowKey !== "string" && typeof rowKey !== "number") || !expectedSet.has(rowKey)) {
      return itemReader.at(keyCol).fail(`expected one of ${handle.expectedIds.join(", ")}`);
    }
    if (seen.has(rowKey)) {
      return itemReader.at(keyCol).fail(`duplicate row ${keyCol} ${JSON.stringify(rowKey)}`);
    }
    seen.add(rowKey);
    rowsByKey.set(rowKey, row);
  }

  if (seen.size !== handle.expectedIds.length) {
    const missing = handle.expectedIds.filter((id) => !seen.has(id));
    return rowsReader.fail(
      `expected ${handle.expectedIds.length} rows, got ${seen.size} (missing: ${missing.join(", ")})`,
    );
  }

  // Always materialize `ids` and `all` in the generated `expectedIds` order regardless of wire order.
  const orderedAll = handle.expectedIds.map((id) => rowsByKey.get(id)!);
  return createLoadedTable(handle.name, handle.expectedIds, orderedAll);
}

/**
 * Validates and freezes a compiled subpackage composite-key table JSON payload, enforcing exact
 * `expectedKeys` completeness, uniqueness, and deterministic CSV order.
 */
export function parseSubpackageCompositePayload<
  KeyTuple extends CompositeKeyTuple,
  Row,
  SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
>(
  text: string,
  path: string,
  handle: SubpackageCompositeTableRef<KeyTuple, Row, SearchTuple>,
): LoadedCompositeTable<KeyTuple, Row, SearchTuple> {
  const { rowsReader, rawRows } = parseEnvelope(text, path, handle.name, handle.schemaHash);
  const keyCols = handle.keyColumns;
  const keyTypes = handle.keyTypes;
  const expectedMap = new Map<string, KeyTuple>();
  for (const k of handle.expectedKeys) {
    expectedMap.set(encodeTypedTuple(k), k);
  }
  const seen = new Set<string>();
  const rowsByKey = new Map<string, Row>();

  for (let i = 0; i < rawRows.length; i++) {
    const itemReader = rowsReader.item(i);
    const row = handle.readRow(itemReader);
    const parts: TableKeyScalar[] = [];
    for (let c = 0; c < keyCols.length; c++) {
      const col = keyCols[c]!;
      const val =
        typeof row === "object" && row !== null && Object.hasOwn(row, col)
          ? Reflect.get(row, col)
          : undefined;
      const expected = keyTypes[c]!;
      if (expected === "int") {
        if (typeof val !== "number" || !Number.isSafeInteger(val)) {
          return itemReader.at(col).fail(`expected safe integer composite key part "${col}"`);
        }
        parts.push(val);
      } else {
        if (typeof val !== "string") {
          return itemReader.at(col).fail(`expected string composite key part "${col}"`);
        }
        parts.push(val);
      }
    }
    const encoded = encodeTypedTuple(parts);
    if (!expectedMap.has(encoded)) {
      return itemReader
        .at(keyCols[keyCols.length - 1]!)
        .fail(`unexpected composite key ${JSON.stringify(parts)}`);
    }
    if (seen.has(encoded)) {
      return itemReader
        .at(keyCols[keyCols.length - 1]!)
        .fail(`duplicate composite key ${JSON.stringify(parts)}`);
    }
    seen.add(encoded);
    rowsByKey.set(encoded, row);
  }

  if (seen.size !== expectedMap.size) {
    const missing = handle.expectedKeys
      .filter((k) => !seen.has(encodeTypedTuple(k)))
      .map((k) => JSON.stringify(k));
    return rowsReader.fail(
      `expected ${expectedMap.size} rows, got ${seen.size} (missing: ${missing.join(", ")})`,
    );
  }

  const orderedAll = handle.expectedKeys.map((k) => rowsByKey.get(encodeTypedTuple(k))!);
  return createLoadedCompositeTable(
    handle.name,
    handle.keyColumns,
    handle.expectedKeys,
    orderedAll,
  );
}

/**
 * Validates and freezes a compiled subpackage grouped child table JSON payload,
 * strictly preserving exact wire/CSV row sequence without reordering.
 */
export function parseSubpackageGroupedPayload<GroupKey extends GroupKeySpec, Row>(
  text: string,
  path: string,
  handle: SubpackageGroupedTableRef<GroupKey, Row>,
): LoadedGroupedTable<GroupKey, Row> {
  const { rowsReader, rawRows } = parseEnvelope(text, path, handle.name, handle.schemaHash);
  if (rawRows.length !== handle.rowCount) {
    return rowsReader.fail(`expected ${handle.rowCount} rows, got ${rawRows.length}`);
  }
  const orderedRows: Row[] = [];
  for (let i = 0; i < rawRows.length; i++) {
    orderedRows.push(handle.readRow(rowsReader.item(i)));
  }
  return createLoadedGroupedTable(handle.name, handle.groupColumns, orderedRows, handle.groupTypes);
}

/**
 * Validates and freezes a compiled subpackage constants table JSON payload,
 * checking both row-level schemas and per-constant `readValues` types.
 */
export function parseSubpackageConstantsPayload<Values extends ConstantsValueMap, Row>(
  text: string,
  path: string,
  handle: SubpackageConstantsTableRef<Values, Row>,
): LoadedConstantsTable<Values, Row> {
  const { rowsReader, rawRows } = parseEnvelope(text, path, handle.name, handle.schemaHash);
  const keyCol = handle.keyColumn;
  const valCol = handle.valueColumn;
  const expectedSet = new Set<string>(handle.expectedIds);
  const seen = new Set<string>();
  const rowsById = new Map<string, Row>();
  const rawValuesObj: Record<string, unknown> = Object.create(null);

  for (let i = 0; i < rawRows.length; i++) {
    const itemReader = rowsReader.item(i);
    const row = handle.readRow(itemReader);
    const key =
      typeof row === "object" && row !== null && Object.hasOwn(row, keyCol)
        ? Reflect.get(row, keyCol)
        : undefined;
    if (typeof key !== "string" || !expectedSet.has(key)) {
      return itemReader.at(keyCol).fail(`expected one of ${handle.expectedIds.join(", ")}`);
    }
    if (seen.has(key)) {
      return itemReader.at(keyCol).fail(`duplicate constant key "${key}"`);
    }
    const val =
      typeof row === "object" && row !== null && Object.hasOwn(row, valCol)
        ? Reflect.get(row, valCol)
        : undefined;
    seen.add(key);
    rowsById.set(key, row);
    rawValuesObj[key] = val;
  }

  if (seen.size !== handle.expectedIds.length) {
    const missing = handle.expectedIds.filter((id) => !seen.has(id));
    return rowsReader.fail(
      `expected ${handle.expectedIds.length} constants, got ${seen.size} (missing: ${missing.join(", ")})`,
    );
  }

  const valuesReader = new DataReader(rawValuesObj, JSON.stringify(path), ["values"]);
  valuesReader.only(...handle.expectedIds);
  const typedValues = handle.readValues(valuesReader);
  const orderedAll = handle.expectedIds.map((id) => rowsById.get(id)!);
  return createLoadedConstantsTable(handle.name, handle.expectedIds, orderedAll, typedValues);
}

export type AnyLoadedSubpackageTable =
  | LoadedTable<any, any>
  | LoadedCompositeTable<any, any, any>
  | LoadedGroupedTable<any, any>
  | LoadedConstantsTable<any, any>;

export function parseAnySubpackagePayload(
  text: string,
  path: string,
  handle: AnySubpackageTableRef,
): AnyLoadedSubpackageTable {
  switch (handle.kind) {
    case "subpackage":
      return parseSubpackagePayload(text, path, handle);
    case "subpackage-composite":
      return parseSubpackageCompositePayload(text, path, handle);
    case "subpackage-grouped":
      return parseSubpackageGroupedPayload(text, path, handle);
    case "subpackage-constants":
      return parseSubpackageConstantsPayload(text, path, handle);
  }
}

export type { NonEmptyProperPrefix };
