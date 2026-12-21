import { Predicate, Result, Schema, SchemaIssue } from "effect";

import {
  buildMainTableSnapshot,
  cloneAndFreezeRow,
  encodeTupleKey,
  freezeRow,
  setOwnProp,
} from "../readers";
import type { MainTableSnapshot, TableKeyScalar } from "../refs";
import { col, type AnyColumnDef } from "./columns";
import {
  CsvParseError,
  getCsvRowCellPositions,
  parseCsvTable,
  serializeCsvTable,
  serializeListCell,
  type CsvCellPosition,
} from "./csv";
import {
  TableValidationError,
  compareKeys,
  isIntRefColumn,
  resolveConstantEntrySpec,
  resolveConstantRowValueDef,
  type AnyTableDef,
  type DatabaseDef,
  type OrderedTableEntry,
  type RowCheckContext,
  type TableDataRoot,
  type TableIssue,
  type TableMode,
  type TableRowEntry,
} from "./dsl";

/** Tracks 1-based physical CSV line numbers and per-cell character columns for parsed `TableRowEntry` objects. */
const csvLineByRowEntry = new WeakMap<object, number>();
const csvCellPosByRowEntry = new WeakMap<object, Readonly<Record<string, CsvCellPosition>>>();

export interface ValidatedTableRootMeta {
  readonly table: AnyTableDef;
  readonly file: string;
  readonly orderedEntries: readonly OrderedTableEntry[];
}

const tableRootMetaByData = new WeakMap<object, ValidatedTableRootMeta>();

const formatIssue = SchemaIssue.makeFormatterDefault();

const INT_REF_COL = col.int();
const STR_REF_COL = col.string();

export function getCsvCellPositionsForRow(
  row: object,
): Readonly<Record<string, CsvCellPosition>> | undefined {
  return csvCellPosByRowEntry.get(row);
}

export function getTableRootMeta(data: object): ValidatedTableRootMeta | undefined {
  return tableRootMetaByData.get(data);
}

export function resolveCellIssueLocation(
  cellPositions: Readonly<Record<string, CsvCellPosition>> | undefined,
  fallbackLine: number | undefined,
  colName?: string,
): { readonly line?: number; readonly columnOffset?: number } {
  if (colName !== undefined && cellPositions && Object.hasOwn(cellPositions, colName)) {
    const pos = cellPositions[colName]!;
    return { line: pos.line, columnOffset: pos.columnOffset };
  }
  if (fallbackLine !== undefined) {
    return { line: fallbackLine, columnOffset: 1 };
  }
  return {};
}

export function orderedTableEntries(data: TableDataRoot): readonly OrderedTableEntry[] {
  const meta = tableRootMetaByData.get(data);
  if (meta) {
    return meta.orderedEntries;
  }
  const sorted = Object.entries(data).sort(
    ([keyA, a], [keyB, b]) => a.$row - b.$row || compareKeys(keyA, keyB),
  );
  return sorted.map(([key, row], rowIndex) => {
    const csvLine = csvLineByRowEntry.get(row);
    const line =
      csvLine !== undefined
        ? csvLine
        : Number.isInteger(row.$row) && row.$row >= 0
          ? row.$row + 2
          : undefined;
    return {
      key,
      row,
      rowIndex,
      ...(line !== undefined && { line }),
    };
  });
}

export function orderedTableRows(data: TableDataRoot): readonly TableRowEntry[] {
  return orderedTableEntries(data).map((e) => e.row);
}

function effectiveScalarColForDecode(colDef: AnyColumnDef): AnyColumnDef {
  if (colDef.kind === "ref") {
    return isIntRefColumn(colDef) ? INT_REF_COL : STR_REF_COL;
  }
  return colDef;
}

function decodeCellFromCsv(
  colDef: AnyColumnDef,
  rawText: string,
):
  | { readonly ok: true; readonly value: unknown; readonly omit: boolean }
  | { readonly ok: false; readonly message: string } {
  if (rawText === "") {
    if (colDef.kind === "list") {
      return { ok: true, value: Object.freeze([]), omit: false };
    }
    if (colDef.optional) {
      return { ok: true, value: undefined, omit: true };
    }
    return { ok: false, message: "Required column cannot be empty" };
  }
  if (colDef.kind === "list" && colDef.item.kind === "ref" && isIntRefColumn(colDef.item)) {
    const intListCol = col.list(INT_REF_COL, { unique: colDef.unique });
    const result = Schema.decodeUnknownResult(intListCol.csvSchema)(rawText);
    if (Result.isFailure(result)) {
      return { ok: false, message: formatIssue(result.failure.issue) };
    }
    return { ok: true, value: cloneAndFreezeRow(result.success), omit: false };
  }
  const effective = effectiveScalarColForDecode(colDef);
  const result = Schema.decodeUnknownResult(effective.csvSchema)(rawText);
  if (Result.isFailure(result)) {
    return { ok: false, message: formatIssue(result.failure.issue) };
  }
  return { ok: true, value: cloneAndFreezeRow(result.success), omit: false };
}

function validateCellValue(
  colDef: AnyColumnDef,
  cellVal: unknown,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string } {
  if (colDef.kind === "list" && colDef.item.kind === "ref" && isIntRefColumn(colDef.item)) {
    const intListCol = col.list(INT_REF_COL, { unique: colDef.unique });
    const result = Schema.decodeUnknownResult(intListCol.valueSchema)(cellVal);
    if (Result.isFailure(result)) {
      return { ok: false, message: formatIssue(result.failure.issue) };
    }
    return { ok: true, value: cloneAndFreezeRow(result.success) };
  }
  const effective = effectiveScalarColForDecode(colDef);
  const result = Schema.decodeUnknownResult(effective.valueSchema)(cellVal);
  if (Result.isFailure(result)) {
    return { ok: false, message: formatIssue(result.failure.issue) };
  }
  return { ok: true, value: cloneAndFreezeRow(result.success) };
}

function encodeCellToCsv(
  colDef: AnyColumnDef,
  value: unknown,
): Result.Result<string, Schema.SchemaError> {
  if (colDef.kind === "list" && colDef.item.kind === "ref" && isIntRefColumn(colDef.item)) {
    const items = (value as readonly unknown[]).map((v) => String(v));
    return Result.succeed(serializeListCell(items));
  }
  const effective = effectiveScalarColForDecode(colDef);
  return Schema.encodeUnknownResult(effective.csvSchema)(value);
}

function makeCleanRowView(
  table: AnyTableDef,
  rowObj: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const clean: Record<string, unknown> = {};
  for (const colName of table.columnNames) {
    if (table.columns[colName]!.kind === "devNote") continue;
    if (Object.hasOwn(rowObj, colName) && rowObj[colName] !== undefined) {
      setOwnProp(clean, colName, rowObj[colName]);
    }
  }
  return cloneAndFreezeRow(clean);
}

function runRowRulesAndHook(
  table: AnyTableDef,
  rowObj: Readonly<Record<string, unknown>>,
  meta: {
    readonly file: string;
    readonly rowIndex: number;
    readonly line?: number;
    readonly cellPositions?: Readonly<Record<string, CsvCellPosition>>;
    readonly rowId?: string;
    readonly pathPrefix: string;
  },
  issues: TableIssue[],
): void {
  let onlyForFailed = false;
  for (const colName of table.columnNames) {
    const rule = table.columns[colName]!.onlyFor;
    if (!rule) continue;
    const controlVal = Object.hasOwn(rowObj, rule.column) ? rowObj[rule.column] : undefined;
    const cellPresent = Object.hasOwn(rowObj, colName) && rowObj[colName] !== undefined;
    const matches =
      controlVal !== undefined && rule.values.some((allowed) => allowed === controlVal);

    if (!matches && cellPresent) {
      onlyForFailed = true;
      const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, colName);
      issues.push({
        table: table.name,
        file: meta.file,
        path: `${meta.pathPrefix}.${colName}`,
        ...loc,
        row: meta.rowIndex,
        ...(meta.rowId !== undefined && { rowId: meta.rowId }),
        column: colName,
        message: `Column "${colName}" is only allowed when ${rule.column} is ${rule.values.map((v) => JSON.stringify(v)).join(" | ")} (got ${rule.column}=${JSON.stringify(controlVal)})`,
      });
    } else if (matches && rule.required === true && !cellPresent) {
      onlyForFailed = true;
      const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, colName);
      issues.push({
        table: table.name,
        file: meta.file,
        path: `${meta.pathPrefix}.${colName}`,
        ...loc,
        row: meta.rowIndex,
        ...(meta.rowId !== undefined && { rowId: meta.rowId }),
        column: colName,
        message: `Column "${colName}" is required when ${rule.column}=${JSON.stringify(controlVal)}`,
      });
    }
  }

  if (onlyForFailed || !table.checkRow) return;

  const cleanRow = makeCleanRowView(table, rowObj);
  const pushRowIssue = (column: string | undefined, message: string) => {
    const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, column);
    issues.push({
      table: table.name,
      file: meta.file,
      path: column ? `${meta.pathPrefix}.${column}` : meta.pathPrefix,
      ...loc,
      row: meta.rowIndex,
      ...(meta.rowId !== undefined && { rowId: meta.rowId }),
      ...(column !== undefined && { column }),
      message,
    });
  };

  const ctx: RowCheckContext<string> = {
    table: table.name,
    file: meta.file,
    rowIndex: meta.rowIndex,
    ...(meta.line !== undefined && { line: meta.line }),
    error(column, message) {
      pushRowIssue(column, message);
    },
    report(issue) {
      if (typeof issue === "string") {
        pushRowIssue(undefined, issue);
      } else {
        pushRowIssue(issue.column, issue.message);
      }
    },
  };

  const returned = table.checkRow(cleanRow, ctx);
  if (returned !== undefined) {
    const list = Array.isArray(returned) ? returned : [returned];
    for (const item of list) {
      pushRowIssue(item.column, item.message);
    }
  }
}

function validateConstantsRowSemantics(
  tableName: string,
  mode: Extract<TableMode, { readonly kind: "constants" }>,
  rowKey: string | undefined,
  rowUnit: string | undefined,
  meta: {
    readonly file: string;
    readonly rowIndex: number;
    readonly line?: number;
    readonly cellPositions?: Readonly<Record<string, CsvCellPosition>>;
    readonly pathPrefix: string;
  },
  issues: TableIssue[],
): boolean {
  if (rowKey === undefined) return true;
  const spec = resolveConstantEntrySpec(mode, rowKey, rowUnit);
  if (!spec.keyAllowed) {
    const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, mode.keyColumn);
    issues.push({
      table: tableName,
      file: meta.file,
      path: `${meta.pathPrefix}.${mode.keyColumn}`,
      ...loc,
      row: meta.rowIndex,
      rowId: rowKey,
      column: mode.keyColumn,
      message: `Unregistered constant "${rowKey}"`,
    });
    return false;
  }
  if (
    spec.expectedUnit !== undefined &&
    mode.typeColumn !== undefined &&
    rowUnit !== undefined &&
    rowUnit !== spec.expectedUnit
  ) {
    const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, mode.typeColumn);
    issues.push({
      table: tableName,
      file: meta.file,
      path: `${meta.pathPrefix}.${mode.typeColumn}`,
      ...loc,
      row: meta.rowIndex,
      rowId: rowKey,
      column: mode.typeColumn,
      message: `Constant "${rowKey}" unit must be "${spec.expectedUnit}", got "${rowUnit}"`,
    });
    return false;
  }
  return true;
}

function validateConstantsCompleteness(
  tableName: string,
  mode: Extract<TableMode, { readonly kind: "constants" }>,
  seenKeys: ReadonlySet<string>,
  file: string,
  issues: TableIssue[],
): void {
  if (!mode.entries) return;
  for (const expectedKey of Object.keys(mode.entries)) {
    if (!seenKeys.has(expectedKey)) {
      issues.push({
        table: tableName,
        file,
        path: expectedKey,
        line: 1,
        columnOffset: 1,
        rowId: expectedKey,
        column: mode.keyColumn,
        message: `Missing required constant "${expectedKey}"`,
      });
    }
  }
}

function computeCanonicalRowKey(
  table: AnyTableDef,
  rowObj: Readonly<Record<string, unknown>>,
  fallbackIndex: number,
):
  | { readonly ok: true; readonly key: string; readonly keyColumn?: string }
  | { readonly ok: false } {
  switch (table.mode.kind) {
    case "key": {
      const val = Object.hasOwn(rowObj, table.mode.column) ? rowObj[table.mode.column] : undefined;
      if (typeof val !== "string" && typeof val !== "number") return { ok: false };
      return { ok: true, key: String(val), keyColumn: table.mode.column };
    }
    case "constants": {
      const val = Object.hasOwn(rowObj, table.mode.keyColumn)
        ? rowObj[table.mode.keyColumn]
        : undefined;
      if (typeof val !== "string") return { ok: false };
      return { ok: true, key: val, keyColumn: table.mode.keyColumn };
    }
    case "compositeKey": {
      const parts: TableKeyScalar[] = [];
      for (const colName of table.mode.columns) {
        const val = Object.hasOwn(rowObj, colName) ? rowObj[colName] : undefined;
        if (typeof val !== "string" && typeof val !== "number") return { ok: false };
        parts.push(val);
      }
      return {
        ok: true,
        key: encodeTupleKey(parts),
        keyColumn: table.mode.columns[table.mode.columns.length - 1]!,
      };
    }
    case "groupBy":
      return { ok: true, key: String(fallbackIndex) };
  }
}

type DecodedCellResult =
  | { readonly ok: true; readonly value: unknown; readonly omit: boolean }
  | { readonly ok: false; readonly message: string };

function decodeTableRow(
  table: AnyTableDef,
  file: string,
  rowIndex: number,
  effectiveRow: number,
  rowKeyHint: string | undefined,
  line: number | undefined,
  cellPositions: Readonly<Record<string, CsvCellPosition>> | undefined,
  decodeCell: (colDef: AnyColumnDef | undefined, colName: string) => DecodedCellResult,
  issues: TableIssue[],
): {
  readonly entry: TableRowEntry;
  readonly keyInfo: ReturnType<typeof computeCanonicalRowKey>;
} {
  const out: Record<string, unknown> = { $row: effectiveRow };
  let rowCellFailed = false;

  const pushCellIssue = (
    pathPrefix: string,
    column: string,
    message: string,
    rowId?: string,
  ): void => {
    issues.push({
      table: table.name,
      file,
      path: `${pathPrefix}.${column}`,
      ...resolveCellIssueLocation(cellPositions, line, column),
      row: rowIndex,
      ...(rowId !== undefined && { rowId }),
      column,
      message,
    });
  };

  if (table.mode.kind === "constants") {
    const { keyColumn, valueColumn, typeColumn } = table.mode;
    const keyDec = decodeCell(table.columns[keyColumn]!, keyColumn);
    let rowKey: string | undefined;
    if (!keyDec.ok) {
      rowCellFailed = true;
      pushCellIssue(rowKeyHint ?? `row[${rowIndex}]`, keyColumn, keyDec.message, rowKeyHint);
    } else {
      rowKey = keyDec.value as string;
      setOwnProp(out, keyColumn, rowKey);
    }

    const pathPrefix = rowKeyHint ?? rowKey ?? `row[${rowIndex}]`;
    const rowId = rowKeyHint ?? rowKey;

    let rowUnit: string | undefined;
    if (typeColumn !== undefined) {
      const typeDec = decodeCell(table.columns[typeColumn]!, typeColumn);
      if (!typeDec.ok) {
        rowCellFailed = true;
        pushCellIssue(pathPrefix, typeColumn, typeDec.message, rowId);
      } else {
        rowUnit = typeDec.value as string;
        setOwnProp(out, typeColumn, rowUnit);
      }
    }

    const semOk = validateConstantsRowSemantics(
      table.name,
      table.mode,
      rowKey,
      rowUnit,
      { file, rowIndex, line, cellPositions, pathPrefix },
      issues,
    );
    if (!semOk) rowCellFailed = true;

    const entrySpec = resolveConstantEntrySpec(table.mode, rowKey, rowUnit);
    if (entrySpec.keyAllowed) {
      const valDec = decodeCell(entrySpec.valueDef, valueColumn);
      if (!valDec.ok) {
        rowCellFailed = true;
        pushCellIssue(pathPrefix, valueColumn, valDec.message, rowId);
      } else if (!valDec.omit) {
        setOwnProp(out, valueColumn, valDec.value);
      }
    }

    for (const colName of table.columnNames) {
      if (colName === keyColumn || colName === valueColumn || colName === typeColumn) continue;
      const dec = decodeCell(table.columns[colName]!, colName);
      if (!dec.ok) {
        rowCellFailed = true;
        pushCellIssue(pathPrefix, colName, dec.message, rowId);
      } else if (!dec.omit) {
        setOwnProp(out, colName, dec.value);
      }
    }
  } else {
    let tentativeRowId = rowKeyHint;
    for (const colName of table.columnNames) {
      const decoded = decodeCell(table.columns[colName]!, colName);
      if (!decoded.ok) {
        rowCellFailed = true;
        pushCellIssue(
          tentativeRowId ?? `row[${rowIndex}]`,
          colName,
          decoded.message,
          tentativeRowId,
        );
        continue;
      }
      if (!decoded.omit) {
        setOwnProp(out, colName, decoded.value);
        if (
          rowKeyHint === undefined &&
          table.mode.kind === "key" &&
          colName === table.mode.column
        ) {
          tentativeRowId = String(decoded.value);
        }
      }
    }
  }

  const entry = cloneAndFreezeRow(out) as TableRowEntry;
  const keyInfo = computeCanonicalRowKey(table, entry, rowIndex);

  if (
    rowKeyHint !== undefined &&
    table.mode.kind !== "groupBy" &&
    keyInfo.ok &&
    keyInfo.key !== rowKeyHint
  ) {
    rowCellFailed = true;
    pushCellIssue(
      rowKeyHint,
      keyInfo.keyColumn!,
      `Row primary key "${keyInfo.key}" does not match map key "${rowKeyHint}"`,
      rowKeyHint,
    );
  }

  const resolvedKey =
    rowKeyHint !== undefined
      ? table.mode.kind === "groupBy"
        ? String(rowIndex)
        : rowKeyHint
      : keyInfo.ok
        ? keyInfo.key
        : undefined;

  if (!rowCellFailed) {
    runRowRulesAndHook(
      table,
      entry,
      {
        file,
        rowIndex,
        line,
        cellPositions,
        rowId: table.mode.kind === "groupBy" ? undefined : resolvedKey,
        pathPrefix: resolvedKey ?? `row[${rowIndex}]`,
      },
      issues,
    );
  }

  return { entry, keyInfo };
}

/**
 * Parses a CSV file against a `TableDef` into the canonical single-map `TableDataRoot`
 * with physical row indices stored in `$row`.
 */
export function parseTableCsvToData(
  table: AnyTableDef,
  csvText: string,
  file: string,
): TableDataRoot {
  let csvRows;
  try {
    csvRows = parseCsvTable(csvText, file, table.columnNames);
  } catch (error) {
    if (error instanceof CsvParseError) {
      throw new TableValidationError(
        error.issues.map((i) => ({
          table: table.name,
          file,
          path: i.column ?? (i.row !== undefined ? `row[${i.row}]` : ""),
          line: i.line,
          ...(i.columnOffset !== undefined && { columnOffset: i.columnOffset }),
          ...(i.row !== undefined && { row: i.row }),
          ...(i.column !== undefined && { column: i.column }),
          message: i.message,
        })),
      );
    }
    throw error;
  }

  const issues: TableIssue[] = [];
  const rows: Record<string, TableRowEntry> = {};
  const orderedEntries: OrderedTableEntry[] = [];
  const seenKeys = new Map<string, number>();

  for (let idx = 0; idx < csvRows.length; idx++) {
    const csvRow = csvRows[idx]!;
    const cellPositions = getCsvRowCellPositions(csvRow);
    const { entry, keyInfo } = decodeTableRow(
      table,
      file,
      idx,
      idx,
      undefined,
      csvRow.line,
      cellPositions,
      (colDef, colName) => {
        const rawText = Object.hasOwn(csvRow.cells, colName) ? csvRow.cells[colName]! : "";
        if (colDef === undefined) {
          return rawText === ""
            ? { ok: false, message: "Required column cannot be empty" }
            : { ok: true, value: undefined, omit: true };
        }
        return decodeCellFromCsv(colDef, rawText);
      },
      issues,
    );

    if (keyInfo.ok) {
      if (table.mode.kind !== "groupBy") {
        const prevLine = seenKeys.get(keyInfo.key);
        if (prevLine !== undefined) {
          const dupCol = keyInfo.keyColumn!;
          const label =
            table.mode.kind === "compositeKey"
              ? `Duplicate composite primary key (${table.mode.columns.map((c) => `${c}=${JSON.stringify(entry[c])}`).join(", ")}) (first seen at line ${prevLine})`
              : `Duplicate primary key "${keyInfo.key}" (first seen at line ${prevLine})`;
          issues.push({
            table: table.name,
            file,
            path: `${keyInfo.key}.${dupCol}`,
            ...resolveCellIssueLocation(cellPositions, csvRow.line, dupCol),
            row: idx,
            rowId: keyInfo.key,
            column: dupCol,
            message: label,
          });
          continue;
        }
        seenKeys.set(keyInfo.key, csvRow.line);
      }
      csvLineByRowEntry.set(entry, csvRow.line);
      if (cellPositions !== undefined) csvCellPosByRowEntry.set(entry, cellPositions);
      setOwnProp(rows, keyInfo.key, entry);
      orderedEntries.push(
        Object.freeze({ key: keyInfo.key, row: entry, rowIndex: idx, line: csvRow.line }),
      );
    }
  }

  if (table.mode.kind === "constants") {
    validateConstantsCompleteness(table.name, table.mode, new Set(seenKeys.keys()), file, issues);
  }

  if (issues.length > 0) {
    throw new TableValidationError(issues);
  }
  const frozenRoot = freezeRow(rows);
  tableRootMetaByData.set(frozenRoot, {
    table,
    file,
    orderedEntries: Object.freeze(orderedEntries),
  });
  return frozenRoot;
}

/**
 * Validates and normalizes an in-memory `DataRoot` object (`{ [rowKey]: { $row?, ... } }`,
 * or an array of row objects for `groupBy` tables).
 * Rows omitting `$row` are appended after `maxRow` (`compareKeys` order for keyed tables,
 * exact entry order for `groupBy` tables).
 * Validation (`onlyFor` & `checkRow`) always runs in canonical `$row` CSV order—never JS `Object.entries` order.
 */
export function normalizeTableData(table: AnyTableDef, raw: unknown, file: string): TableDataRoot {
  if (Predicate.isObject(raw) && !Array.isArray(raw)) {
    const existingMeta = tableRootMetaByData.get(raw);
    if (existingMeta && existingMeta.table === table) {
      if (existingMeta.file === file) {
        return raw as TableDataRoot;
      }
      const rebound: Record<string, TableRowEntry> = {};
      for (const e of existingMeta.orderedEntries) {
        setOwnProp(rebound, e.key, e.row);
      }
      const frozenRebound = Object.freeze(rebound);
      tableRootMetaByData.set(frozenRebound, {
        table,
        file,
        orderedEntries: existingMeta.orderedEntries,
      });
      return frozenRebound;
    }
  }

  let rawEntries: [string, unknown][];
  if (Array.isArray(raw) && table.mode.kind === "groupBy") {
    rawEntries = raw.map((item, idx) => [String(idx), item]);
  } else if (Predicate.isObject(raw) && !Array.isArray(raw)) {
    rawEntries = Object.entries(raw as Record<string, unknown>);
  } else {
    throw new TableValidationError([
      {
        table: table.name,
        file,
        path: "",
        message: "Table data must be an object map keyed by primary key",
      },
    ]);
  }

  const issues: TableIssue[] = [];
  const declaredCols = new Set(table.columnNames);
  let maxRow = -1;

  interface StagedEntry {
    readonly key: string;
    readonly rowObj: Record<string, unknown>;
    readonly hasValidRow: boolean;
    readonly explicitRow?: number;
    readonly preservedLine?: number;
    readonly preservedPositions?: Readonly<Record<string, CsvCellPosition>>;
  }

  const staged: StagedEntry[] = [];
  const missingRowOrderKeys: string[] = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const [key, val] = rawEntries[i]!;
    if (!Predicate.isObject(val) || Array.isArray(val)) {
      issues.push({
        table: table.name,
        file,
        path: key,
        row: i,
        rowId: key,
        message: "Row data must be an object",
      });
      continue;
    }
    const rowObj = val as Record<string, unknown>;
    const preservedLine = csvLineByRowEntry.get(rowObj);
    const preservedPositions = csvCellPosByRowEntry.get(rowObj);
    const rowIndexVal = Object.hasOwn(rowObj, "$row") ? rowObj.$row : undefined;
    let hasValidRow = false;
    let explicitRow: number | undefined;

    if (rowIndexVal !== undefined) {
      if (typeof rowIndexVal !== "number" || !Number.isFinite(rowIndexVal)) {
        issues.push({
          table: table.name,
          file,
          path: `${key}.$row`,
          ...(preservedLine !== undefined && { line: preservedLine }),
          rowId: key,
          column: "$row",
          message: "$row must be a finite number",
        });
        missingRowOrderKeys.push(key);
      } else {
        hasValidRow = true;
        explicitRow = rowIndexVal;
        if (rowIndexVal > maxRow) maxRow = rowIndexVal;
      }
    } else {
      missingRowOrderKeys.push(key);
    }

    staged.push({
      key,
      rowObj,
      hasValidRow,
      ...(explicitRow !== undefined && { explicitRow }),
      ...(preservedLine !== undefined && { preservedLine }),
      ...(preservedPositions !== undefined && { preservedPositions }),
    });
  }

  // Assign missing `$row` weights BEFORE sorting so we validate in true canonical CSV order (`10 -> 2`),
  // never in V8 `Object.entries` integer-index order (`2 -> 10`).
  if (table.mode.kind !== "groupBy") {
    missingRowOrderKeys.sort(compareKeys);
  }
  const assignedRow = new Map<string, number>();
  let nextRow = Math.floor(maxRow) + 1;
  for (const key of missingRowOrderKeys) {
    assignedRow.set(key, nextRow++);
  }

  const orderedStaged = staged
    .map((item) => ({
      ...item,
      effectiveRow: item.hasValidRow ? item.explicitRow! : assignedRow.get(item.key)!,
    }))
    .sort((a, b) => a.effectiveRow - b.effectiveRow || compareKeys(a.key, b.key));

  const normalizedEntries: {
    readonly key: string;
    readonly entry: TableRowEntry;
    readonly rowIndex: number;
    readonly line?: number;
  }[] = [];

  for (let canonicalIdx = 0; canonicalIdx < orderedStaged.length; canonicalIdx++) {
    const { key, rowObj, effectiveRow, preservedLine, preservedPositions } =
      orderedStaged[canonicalIdx]!;

    for (const field of Object.keys(rowObj)) {
      if (field !== "$row" && !declaredCols.has(field)) {
        issues.push({
          table: table.name,
          file,
          path: `${key}.${field}`,
          ...resolveCellIssueLocation(preservedPositions, preservedLine, field),
          row: canonicalIdx,
          rowId: key,
          column: field,
          message: `Unknown column "${field}"`,
        });
      }
    }

    const { entry: typedEntry } = decodeTableRow(
      table,
      file,
      canonicalIdx,
      effectiveRow,
      key,
      preservedLine,
      preservedPositions,
      (colDef, colName) => {
        const cellVal = Object.hasOwn(rowObj, colName) ? rowObj[colName] : undefined;
        if (cellVal === undefined) {
          if (colDef !== undefined && colDef.optional) {
            return { ok: true, value: undefined, omit: true };
          }
          return { ok: false, message: "Missing required column" };
        }
        if (colDef === undefined || (colDef.kind === "devNote" && cellVal === "")) {
          return { ok: true, value: undefined, omit: true };
        }
        const res = validateCellValue(colDef, cellVal);
        return res.ok ? { ok: true, value: res.value, omit: false } : res;
      },
      issues,
    );

    const outKeyKey = table.mode.kind === "groupBy" ? String(canonicalIdx) : key;
    if (preservedLine !== undefined) {
      csvLineByRowEntry.set(typedEntry, preservedLine);
    }
    if (preservedPositions !== undefined) {
      csvCellPosByRowEntry.set(typedEntry, preservedPositions);
    }
    const inferredLine =
      preservedLine !== undefined
        ? preservedLine
        : Number.isInteger(effectiveRow) && effectiveRow >= 0
          ? effectiveRow + 2
          : undefined;
    normalizedEntries.push({
      key: outKeyKey,
      entry: typedEntry,
      rowIndex: canonicalIdx,
      ...(inferredLine !== undefined && { line: inferredLine }),
    });
  }

  if (table.mode.kind === "constants") {
    validateConstantsCompleteness(
      table.name,
      table.mode,
      new Set(normalizedEntries.map((e) => e.key)),
      file,
      issues,
    );
  }

  if (issues.length > 0) {
    throw new TableValidationError(issues);
  }

  const result: Record<string, TableRowEntry> = {};
  const orderedMeta: OrderedTableEntry[] = [];
  for (const item of normalizedEntries) {
    setOwnProp(result, item.key, item.entry);
    orderedMeta.push(
      Object.freeze({
        key: item.key,
        row: item.entry,
        rowIndex: item.rowIndex,
        ...(item.line !== undefined && { line: item.line }),
      }),
    );
  }
  const frozenResult = freezeRow(result);
  tableRootMetaByData.set(frozenResult, {
    table,
    file,
    orderedEntries: Object.freeze(orderedMeta),
  });
  return frozenResult;
}

/**
 * Serializes a normalized `TableDataRoot` to canonical RFC 4180 CSV ordered by
 * `($row, compareKeys(key))`, stripping `$row` and preserving exact row sequence.
 */
export function serializeTableDataToCsv(table: AnyTableDef, data: TableDataRoot): string {
  const ordered = orderedTableEntries(data);
  const csvRows: Record<string, string>[] = [];

  for (const { key, row } of ordered) {
    const encodedRow: Record<string, string> = Object.create(null);
    const constMode = table.mode.kind === "constants" ? table.mode : undefined;
    const rowUnit =
      constMode?.typeColumn !== undefined && Object.hasOwn(row, constMode.typeColumn)
        ? (row[constMode.typeColumn] as string)
        : undefined;

    for (const colName of table.columnNames) {
      const colDef =
        constMode !== undefined && colName === constMode.valueColumn
          ? (resolveConstantRowValueDef(constMode, key, rowUnit) ?? table.columns[colName]!)
          : table.columns[colName]!;
      const value = Object.hasOwn(row, colName) ? row[colName] : undefined;
      if (value === undefined) {
        encodedRow[colName] = "";
        continue;
      }
      const encoded = encodeCellToCsv(colDef, value);
      if (Result.isFailure(encoded)) {
        throw new Error(
          `[tables] cannot serialize ${table.name}.${key}.${colName}: ${formatIssue(encoded.failure.issue)}`,
        );
      }
      encodedRow[colName] = encoded.success;
    }
    csvRows.push(encodedRow);
  }

  return serializeCsvTable(table.columnNames, csvRows);
}

/**
 * Produces the canonical runtime row array for a table: sorted by `($row, compareKeys(key))`,
 * stripping `$row` and every `col.devNote()` column. Used by `runContentHash` and subpackage payloads.
 */
export function runtimeTableContent(
  table: AnyTableDef,
  data: TableDataRoot,
): readonly Readonly<Record<string, unknown>>[] {
  const ordered = orderedTableRows(data);
  const runtimeCols = table.columnNames.filter((name) => table.columns[name]!.kind !== "devNote");

  return ordered.map((row) => {
    const out: Record<string, unknown> = {};
    for (const colName of runtimeCols) {
      const value = Object.hasOwn(row, colName) ? row[colName] : undefined;
      if (value !== undefined) {
        setOwnProp(out, colName, Array.isArray(value) ? [...value] : value);
      }
    }
    return out;
  });
}

/**
 * Builds a canonical `MainTableSnapshot` from `DatabaseDef` and runtime row arrays
 * (or `TableDataRoot` map via `runtimeTableContent`), shared across build, runtime, and editor PlayRun.
 */
export function buildDatabaseMainSnapshot(
  db: DatabaseDef,
  tablesOrData: Readonly<
    Record<string, readonly Readonly<Record<string, unknown>>[] | TableDataRoot>
  >,
  options?: { readonly subpackages?: Readonly<Record<string, string>> },
): MainTableSnapshot {
  const runtimeTables: Record<string, readonly Readonly<Record<string, unknown>>[]> = {};
  for (const table of db.tableList) {
    if (options?.subpackages && Object.hasOwn(options.subpackages, table.name)) continue;
    const src = Object.hasOwn(tablesOrData, table.name) ? tablesOrData[table.name] : undefined;
    if (src === undefined) {
      setOwnProp(runtimeTables, table.name, []);
    } else if (Array.isArray(src)) {
      setOwnProp(runtimeTables, table.name, src as readonly Readonly<Record<string, unknown>>[]);
    } else {
      setOwnProp(runtimeTables, table.name, runtimeTableContent(table, src as TableDataRoot));
    }
  }
  return buildMainTableSnapshot(db.tableList, runtimeTables, options);
}
