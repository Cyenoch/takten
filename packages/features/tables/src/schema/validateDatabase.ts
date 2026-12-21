import { Predicate } from "effect";

import {
  cloneAndFreezeRow,
  createLoadedCompositeTable,
  createLoadedConstantsTable,
  createLoadedGroupedTable,
  createLoadedTable,
  encodeTupleKey,
  resolveSchemaColumnScalarKind,
  resolveSchemaTableKeyScalarKind,
  setOwnProp,
} from "../readers";
import type { CompositeKeyTuple, TableKeyScalar } from "../refs";
import type { AnyColumnDef, MessageParamKind } from "./columns";
import type { CsvCellPosition } from "./csv";
import {
  getCsvCellPositionsForRow,
  getTableRootMeta,
  normalizeTableData,
  orderedTableEntries,
  resolveCellIssueLocation,
} from "./csvCodec";
import {
  TableValidationError,
  matchesMessageContract,
  type AnyTableDef,
  type DatabaseCheckIssueInput,
  type DatabaseDef,
  type DatabaseRowTarget,
  type DecodedDatabaseViews,
  type TableCheckContext,
  type TableDataRoot,
  type TableIssue,
} from "./dsl";

export interface DatabaseValidationContext {
  /** Overrides `db.dir` when resolving relative CSV paths (e.g. `project.config.tables.dir`). */
  readonly dir?: string;
  /** Optional explicit per-table file path map `{ [tableName]: file }`. */
  readonly filesByTable?: Readonly<Record<string, string>>;
  /** Base source message catalog param contracts: `{ [messageKey]: { [paramName]: ParamKind } }`. */
  readonly messageContracts?: Readonly<Record<string, Readonly<Record<string, MessageParamKind>>>>;
  /** Valid project asset paths grouped by asset kind (e.g. `{ texture: new Set(["icons/fork.png"]) }`). */
  readonly assets?: Readonly<Record<string, ReadonlySet<string>>>;
}

interface RowMeta {
  readonly rowIndex: number;
  readonly rowKey: string;
  readonly line?: number;
  readonly cellPositions?: Readonly<Record<string, CsvCellPosition>>;
}

function buildDecodedViewsForCheck(
  db: DatabaseDef,
  normalizedByName: ReadonlyMap<string, TableDataRoot>,
  resolvedFileByTable: ReadonlyMap<string, string>,
): {
  readonly views: Record<string, unknown>;
  readonly rowMetaByObject: WeakMap<object, { readonly tableName: string; readonly meta: RowMeta }>;
  readonly tableMetaByName: ReadonlyMap<
    string,
    {
      readonly table: AnyTableDef;
      readonly file: string;
      readonly byIndex: readonly RowMeta[];
      readonly byKey: ReadonlyMap<string, RowMeta>;
    }
  >;
} {
  const views: Record<string, unknown> = {};
  const rowMetaByObject = new WeakMap<
    object,
    { readonly tableName: string; readonly meta: RowMeta }
  >();
  const tableMetaByName = new Map<
    string,
    {
      readonly table: AnyTableDef;
      readonly file: string;
      readonly byIndex: readonly RowMeta[];
      readonly byKey: ReadonlyMap<string, RowMeta>;
    }
  >();

  for (const [propKey, table] of Object.entries(db.tables)) {
    const file = resolvedFileByTable.get(table.name) ?? `${db.dir}/${table.name}.csv`;
    const data = normalizedByName.get(table.name)!;
    const ordered = orderedTableEntries(data);
    const runtimeCols = table.columnNames.filter((c) => table.columns[c]!.kind !== "devNote");

    const cleanRows: Readonly<Record<string, unknown>>[] = [];
    const byIndex: RowMeta[] = [];
    const byKey = new Map<string, RowMeta>();

    for (const entry of ordered) {
      const clean: Record<string, unknown> = {};
      for (const colName of runtimeCols) {
        const val = Object.hasOwn(entry.row, colName) ? entry.row[colName] : undefined;
        if (val !== undefined) {
          setOwnProp(clean, colName, val);
        }
      }
      const frozenRow = cloneAndFreezeRow(clean);
      const cellPositions = getCsvCellPositionsForRow(entry.row);
      const meta: RowMeta = {
        rowIndex: entry.rowIndex,
        rowKey: entry.key,
        ...(entry.line !== undefined && { line: entry.line }),
        ...(cellPositions !== undefined && { cellPositions }),
      };
      cleanRows.push(frozenRow);
      byIndex.push(meta);
      if (table.mode.kind !== "groupBy") {
        byKey.set(entry.key, meta);
      }
      rowMetaByObject.set(frozenRow, { tableName: table.name, meta });
    }

    tableMetaByName.set(table.name, { table, file, byIndex, byKey });

    let view: unknown;
    switch (table.mode.kind) {
      case "key": {
        const keyCol = table.mode.column;
        const {
          name: _n,
          all: rows,
          ...rest
        } = createLoadedTable(
          table.name,
          cleanRows.map((r) => r[keyCol] as TableKeyScalar),
          cleanRows,
        );
        view = Object.freeze({ table: table.name, file, rows, ...rest });
        break;
      }
      case "compositeKey": {
        const keyCols = table.mode.columns;
        const keys = cleanRows.map(
          (r) => keyCols.map((c) => r[c] as TableKeyScalar) as unknown as CompositeKeyTuple,
        );
        const {
          name: _n,
          all: rows,
          ...rest
        } = createLoadedCompositeTable(table.name, keyCols, keys, cleanRows);
        view = Object.freeze({ table: table.name, file, rows, ...rest });
        break;
      }
      case "groupBy": {
        const groupCols = table.mode.columns;
        const groupTypes = groupCols.map((c) => resolveSchemaColumnScalarKind(table.columns[c]!));
        const {
          name: _n,
          all: rows,
          ...rest
        } = createLoadedGroupedTable(table.name, groupCols, cleanRows, groupTypes);
        view = Object.freeze({ table: table.name, file, rows, ...rest });
        break;
      }
      case "constants": {
        const { keyColumn, valueColumn } = table.mode;
        const ids: string[] = [];
        const valsObj: Record<string, unknown> = {};
        for (const r of cleanRows) {
          const k = r[keyColumn] as string;
          ids.push(k);
          setOwnProp(valsObj, k, r[valueColumn]);
        }
        const {
          name: _n,
          all: rows,
          byId: _byId,
          ...rest
        } = createLoadedConstantsTable(table.name, ids, cleanRows, valsObj);
        view = Object.freeze({ table: table.name, file, rows, ...rest });
        break;
      }
    }

    setOwnProp(views, propKey, view);
  }

  return { views: Object.freeze(views), rowMetaByObject, tableMetaByName };
}

/**
 * Validates every table in `db` along with cross-table `col.ref` foreign keys,
 * `col.message` source catalog parameter contracts, `col.asset` path existence,
 * and optional whole-database `db.check(views, ctx)` business invariants.
 */
export function validateDatabase<Tables extends Readonly<Record<string, AnyTableDef>>>(
  db: DatabaseDef<Tables>,
  dataByTable: Readonly<Record<string, TableDataRoot>>,
  context: DatabaseValidationContext = {},
): readonly TableIssue[] {
  const issues: TableIssue[] = [];
  const normalizedByName = new Map<string, TableDataRoot>();
  const resolvedFileByTable = new Map<string, string>();
  const tableSet = new Set(db.tableList);
  const effectiveDir = (context.dir ?? db.dir).replace(/^\/+|\/+$/g, "") || db.dir;
  let hasBrokenForeignKeys = false;

  const resolveTableFile = (tableName: string, raw?: unknown): string => {
    if (context.filesByTable && Object.hasOwn(context.filesByTable, tableName)) {
      return context.filesByTable[tableName]!;
    }
    if (Predicate.isObject(raw) && !Array.isArray(raw)) {
      const meta = getTableRootMeta(raw);
      if (meta !== undefined) return meta.file;
    }
    return `${effectiveDir}/${tableName}.csv`;
  };

  for (const table of db.tableList) {
    const raw = Object.hasOwn(dataByTable, table.name) ? dataByTable[table.name] : undefined;
    const file = resolveTableFile(table.name, raw);
    resolvedFileByTable.set(table.name, file);
    if (raw === undefined) {
      issues.push({
        table: table.name,
        file,
        path: "",
        message: `Missing data for table "${table.name}"`,
      });
      continue;
    }
    try {
      normalizedByName.set(table.name, normalizeTableData(table, raw, file));
    } catch (error) {
      if (error instanceof TableValidationError) {
        issues.push(...error.issues);
      } else {
        throw error;
      }
    }
  }

  for (const table of db.tableList) {
    const file = resolvedFileByTable.get(table.name)!;
    const data = normalizedByName.get(table.name);
    if (!data) continue;

    for (const entry of orderedTableEntries(data)) {
      const { key: rowKey, row, rowIndex, line } = entry;
      const cellPositions = getCsvCellPositionsForRow(row);
      const rowId = table.mode.kind === "groupBy" ? undefined : rowKey;
      const pathPrefix = rowId ?? `row[${rowIndex}]`;

      for (const colName of table.columnNames) {
        const colDef = table.columns[colName]!;
        const value = Object.hasOwn(row, colName) ? row[colName] : undefined;
        if (value === undefined) continue;
        const loc = resolveCellIssueLocation(cellPositions, line, colName);

        const checkScalar = (scalarDef: AnyColumnDef, scalarVal: unknown, subPath: string) => {
          if (scalarDef.kind === "ref") {
            const target = scalarDef.target() as AnyTableDef;
            if (!tableSet.has(target)) {
              hasBrokenForeignKeys = true;
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Foreign key target table "${target.name}" is not registered in defineDatabase`,
              });
              return;
            }
            if (target.mode.kind !== "key" && target.mode.kind !== "constants") {
              hasBrokenForeignKeys = true;
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Foreign key target table "${target.name}" must be a single-column key table (got ${target.mode.kind})`,
              });
              return;
            }
            let expectedScalarKind: "int" | "string";
            try {
              expectedScalarKind = resolveSchemaTableKeyScalarKind(target);
            } catch (cycleErr) {
              hasBrokenForeignKeys = true;
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: cycleErr instanceof Error ? cycleErr.message : String(cycleErr),
              });
              return;
            }
            const targetData = normalizedByName.get(target.name);
            const lookupKey = String(scalarVal);
            if (targetData) {
              const typeMatches =
                expectedScalarKind === "int"
                  ? typeof scalarVal === "number" && Number.isSafeInteger(scalarVal)
                  : typeof scalarVal === "string";
              if (!typeMatches || !Object.hasOwn(targetData, lookupKey)) {
                hasBrokenForeignKeys = true;
                issues.push({
                  table: table.name,
                  file,
                  path: subPath,
                  ...loc,
                  row: rowIndex,
                  ...(rowId !== undefined && { rowId }),
                  column: colName,
                  message: `Foreign key "${lookupKey}" does not exist in target table "${target.name}"`,
                });
              }
            }
          } else if (scalarDef.kind === "message" && context.messageContracts !== undefined) {
            const key = String(scalarVal);
            if (!Object.hasOwn(context.messageContracts, key)) {
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Message key "${key}" does not exist in source catalog`,
              });
              return;
            }
            const msgContract = context.messageContracts[key]!;
            if (!matchesMessageContract(scalarDef.messageParams, msgContract)) {
              const expected = scalarDef.messageParams
                ? JSON.stringify(scalarDef.messageParams)
                : "no params";
              const actual =
                Object.keys(msgContract).length > 0 ? JSON.stringify(msgContract) : "no params";
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Message "${key}" param contract mismatch: column declares ${expected}, source message has ${actual}`,
              });
            }
          } else if (scalarDef.kind === "asset" && context.assets !== undefined) {
            const known = Object.hasOwn(context.assets, scalarDef.assetKind)
              ? context.assets[scalarDef.assetKind]
              : undefined;
            const pathStr = String(scalarVal);
            if (!known || !known.has(pathStr)) {
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Asset (${scalarDef.assetKind}) "${pathStr}" does not exist`,
              });
            }
          }
        };

        if (colDef.kind === "list") {
          const items = value as readonly unknown[];
          for (let i = 0; i < items.length; i++) {
            checkScalar(colDef.item, items[i], `${pathPrefix}.${colName}[${i}]`);
          }
        } else {
          checkScalar(colDef, value, `${pathPrefix}.${colName}`);
        }
      }
    }
  }

  if (
    db.check !== undefined &&
    normalizedByName.size === db.tableList.length &&
    !hasBrokenForeignKeys
  ) {
    const { views, rowMetaByObject, tableMetaByName } = buildDecodedViewsForCheck(
      db,
      normalizedByName,
      resolvedFileByTable,
    );

    const recordDbIssue = (input: DatabaseCheckIssueInput) => {
      const tableName = typeof input.table === "string" ? input.table : input.table.name;
      const tMeta = tableMetaByName.get(tableName);
      const file = tMeta ? tMeta.file : resolveTableFile(tableName);
      const isGroupBy = tMeta?.table.mode.kind === "groupBy";

      let resolvedMeta: RowMeta | undefined;
      const target = input.row;
      if (target !== undefined && target !== null && tMeta) {
        if (Array.isArray(target)) {
          resolvedMeta = tMeta.byKey.get(encodeTupleKey(target as readonly TableKeyScalar[]));
        } else if (typeof target === "object") {
          if (
            "index" in target &&
            typeof (target as { readonly index: unknown }).index === "number"
          ) {
            const idx = (target as { readonly index: number }).index;
            if (!rowMetaByObject.has(target)) {
              resolvedMeta = tMeta.byIndex[idx];
            }
          }
          if (!resolvedMeta) {
            const hit = rowMetaByObject.get(target);
            if (hit && hit.tableName === tableName) {
              resolvedMeta = hit.meta;
            }
          }
        } else if (typeof target === "string") {
          resolvedMeta = tMeta.byKey.get(target);
        } else if (typeof target === "number") {
          // Never fall back a missing numeric primary key to `byIndex`!
          // Row-index addressing is strictly limited to `groupBy` tables or explicit `{ index: n }`.
          if (isGroupBy) {
            resolvedMeta = tMeta.byIndex[target];
          } else {
            resolvedMeta = tMeta.byKey.get(String(target));
          }
        }
      }

      const cellLoc =
        resolvedMeta !== undefined
          ? resolveCellIssueLocation(resolvedMeta.cellPositions, resolvedMeta.line, input.column)
          : undefined;
      const line =
        input.line ??
        cellLoc?.line ??
        resolvedMeta?.line ??
        (target === undefined || target === null ? 1 : undefined);
      const columnOffset =
        cellLoc?.columnOffset ?? (target === undefined || target === null ? 1 : undefined);
      const rowIdx = resolvedMeta?.rowIndex;
      const rowId =
        !isGroupBy && resolvedMeta
          ? resolvedMeta.rowKey
          : typeof target === "string"
            ? target
            : typeof target === "number" && !isGroupBy
              ? String(target)
              : Array.isArray(target)
                ? encodeTupleKey(target as readonly TableKeyScalar[])
                : undefined;
      const pathBase = rowId !== undefined ? rowId : rowIdx !== undefined ? `row[${rowIdx}]` : "";
      const path =
        input.column !== undefined
          ? pathBase
            ? `${pathBase}.${input.column}`
            : input.column
          : pathBase;

      issues.push({
        table: tableName,
        file,
        path,
        ...(line !== undefined && { line }),
        ...(columnOffset !== undefined && { columnOffset }),
        ...(rowIdx !== undefined && { row: rowIdx }),
        ...(rowId !== undefined && { rowId }),
        ...(input.column !== undefined && { column: input.column }),
        message: input.message,
      });
    };

    const ctx: TableCheckContext<Tables> = {
      error(
        table: AnyTableDef | string,
        row: DatabaseRowTarget,
        column: string | undefined,
        message: string,
      ) {
        recordDbIssue({
          table,
          row,
          ...(column !== undefined && { column }),
          message,
        });
      },
      report: recordDbIssue,
    };

    const returned = db.check(views as DecodedDatabaseViews<Tables>, ctx);
    if (returned !== undefined) {
      for (const item of returned) {
        recordDbIssue(item);
      }
    }
  }

  return issues;
}
