import { hashString } from "@takten/math";

import { resolveSchemaColumnScalarKind, setOwnProp } from "../readers";
import { TABLE_DATA_PREFIX, type SubpackageTablePayload } from "../refs";
import type { AnyColumnDef, MessageParamKind, MessageParamSpec } from "./columns";
import { orderedTableEntries, orderedTableRows, runtimeTableContent } from "./csvCodec";
import {
  compareKeys,
  isIntRefColumn,
  matchesMessageContract,
  resolveConstantEntrySpec,
  resolveTableExportNames,
  toUpperSnake,
  type AnyTableDef,
  type DatabaseDef,
  type TableDataRoot,
  type TableExportNames,
  type TableMode,
} from "./dsl";

const IDENTIFIER_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

function hashHex64(text: string): string {
  return [0, 1].map((seed) => hashString(text, seed).toString(16).padStart(8, "0")).join("");
}

function columnSignature(colDef: AnyColumnDef): unknown {
  const onlyForSig = colDef.onlyFor
    ? {
        column: colDef.onlyFor.column,
        values: colDef.onlyFor.values,
        required: colDef.onlyFor.required ?? false,
      }
    : undefined;

  const withOnlyFor = (base: Record<string, unknown>) =>
    onlyForSig !== undefined ? { ...base, onlyFor: onlyForSig } : base;

  switch (colDef.kind) {
    case "id":
      return { kind: "id", pattern: colDef.pattern.source, flags: colDef.pattern.flags };
    case "string":
      return withOnlyFor({
        kind: "string",
        optional: colDef.optional,
        minLength: colDef.minLength,
        maxLength: colDef.maxLength,
        pattern: colDef.pattern?.source,
        flags: colDef.pattern?.flags,
      });
    case "int":
      return withOnlyFor({
        kind: "int",
        optional: colDef.optional,
        min: colDef.min,
        max: colDef.max,
      });
    case "num":
      return withOnlyFor({
        kind: "num",
        optional: colDef.optional,
        min: colDef.min,
        exclusiveMin: colDef.exclusiveMin,
        max: colDef.max,
        exclusiveMax: colDef.exclusiveMax,
      });
    case "ratio":
      return withOnlyFor({ kind: "ratio", optional: colDef.optional });
    case "bool":
      return withOnlyFor({ kind: "bool", optional: colDef.optional });
    case "enum":
      return withOnlyFor({ kind: "enum", optional: colDef.optional, values: colDef.values });
    case "list":
      return { kind: "list", unique: colDef.unique, item: columnSignature(colDef.item) };
    case "ref":
      return withOnlyFor({
        kind: "ref",
        optional: colDef.optional,
        target: colDef.target().name,
      });
    case "asset":
      return withOnlyFor({
        kind: "asset",
        optional: colDef.optional,
        assetKind: colDef.assetKind,
      });
    case "message":
      return withOnlyFor({
        kind: "message",
        optional: colDef.optional,
        params: colDef.messageParams
          ? Object.keys(colDef.messageParams)
              .sort(compareKeys)
              .map((k) => [k, colDef.messageParams![k]])
          : null,
      });
    case "devNote":
      return null;
  }
}

function modeSignature(mode: TableMode): unknown {
  switch (mode.kind) {
    case "key":
      return mode.column === "id" ? "default-id" : { kind: "key", column: mode.column };
    case "compositeKey":
      return { kind: "compositeKey", columns: mode.columns };
    case "groupBy":
      return { kind: "groupBy", columns: mode.columns };
    case "constants":
      return {
        kind: "constants",
        keyColumn: mode.keyColumn,
        valueColumn: mode.valueColumn,
        typeColumn: mode.typeColumn ?? null,
        units: mode.units
          ? Object.keys(mode.units)
              .sort(compareKeys)
              .map((u) => [u, columnSignature(mode.units![u]!)])
          : null,
        valueDef: mode.valueDef ? columnSignature(mode.valueDef) : null,
        entries: mode.entries
          ? Object.keys(mode.entries)
              .sort(compareKeys)
              .map((k) => {
                const v = mode.entries![k]!;
                return [k, typeof v === "string" ? v : columnSignature(v)];
              })
          : null,
      };
  }
}

/**
 * Deterministic schema hash for a single table (excludes `col.devNote()` and cell values).
 */
export function computeTableSchemaHash(table: AnyTableDef): string {
  const cols = table.columnNames
    .filter((name) => table.columns[name]!.kind !== "devNote")
    .map((name) => [name, columnSignature(table.columns[name]!)]);
  const modeSig = modeSignature(table.mode);
  // Preserve exact historical hash input `[table.name, cols]` for default `id`-keyed tables without `onlyFor`.
  const payload = modeSig === "default-id" ? [table.name, cols] : [table.name, modeSig, cols];
  return hashHex64(JSON.stringify(payload));
}

export interface GenerateTablesOptions {
  /** Maps subpackage table names to their subpackage name (e.g. `{ dialogues_ch2: "chapter2" }`). */
  readonly subpackages?: Readonly<Record<string, string>>;
  /** Import specifier for the generated messages module (default `"./messages"`). */
  readonly messagesImport?: string;
  /**
   * Source message parameter contracts `{ [key]: { [param]: ParamKind } }`.
   * Used to derive exact `r.oneOf(...)` key sets for `col.message` columns in subpackage tables.
   */
  readonly messageContracts?: Readonly<Record<string, Readonly<Record<string, MessageParamKind>>>>;
  /**
   * Whether `./messages` exports `MESSAGE_KEYS_NO_PARAM` for no-param `col.message` subpackage checks.
   * Defaults to `true`.
   */
  readonly useMessagesNoParamExport?: boolean;
  /**
   * Valid asset paths per asset kind (from `scanAssets`) for strict `r.oneOf(...)` validation
   * of `col.asset` columns in subpackage tables without any `as` casts.
   */
  readonly assetPathsByKind?: Readonly<Record<string, readonly string[]>>;
}

function distinctIdLiteralsInOrder(
  rows: readonly Readonly<Record<string, unknown>>[],
  colName: string,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    const val = Object.hasOwn(row, colName) ? row[colName] : undefined;
    if (typeof val === "string" && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

/**
 * Computes the deterministic bridge contract hash covering table names, addressing modes,
 * exact ordered row key/tuple arrays (or grouped row counts & literal sets), runtime column schemas,
 * and subpackage assignments (excludes cell values and `devNote` columns).
 */
export function computeTablesBridgeContractHash(
  db: DatabaseDef,
  dataByTable: Readonly<Record<string, TableDataRoot>>,
  subpackages: Readonly<Record<string, string>> = {},
): string {
  const summary = db.tableList.map((table) => {
    const data = Object.hasOwn(dataByTable, table.name) ? dataByTable[table.name]! : {};
    const orderedRows = orderedTableRows(data);
    const subpkg = Object.hasOwn(subpackages, table.name) ? subpackages[table.name]! : null;
    const names = resolveTableExportNames(table);
    const schemaHash = computeTableSchemaHash(table);

    switch (table.mode.kind) {
      case "key": {
        const keyCol = table.mode.column;
        const orderedIds = orderedRows.map((row) => row[keyCol]);
        return {
          name: table.name,
          mode: "key",
          keyColumn: keyCol,
          typeName: names.baseName,
          subpackage: subpkg,
          schemaHash,
          ids: orderedIds,
        };
      }
      case "compositeKey": {
        const keyCols = table.mode.columns;
        const orderedKeys = orderedRows.map((row) => keyCols.map((c) => row[c]));
        return {
          name: table.name,
          mode: "compositeKey",
          keyColumns: keyCols,
          typeName: names.baseName,
          subpackage: subpkg,
          schemaHash,
          keys: orderedKeys,
        };
      }
      case "groupBy": {
        const idLiterals = table.columnNames
          .filter((c) => table.columns[c]!.kind === "id")
          .map((c) => [c, distinctIdLiteralsInOrder(orderedRows, c)]);
        return {
          name: table.name,
          mode: "groupBy",
          groupColumns: table.mode.columns,
          typeName: names.baseName,
          subpackage: subpkg,
          schemaHash,
          rowCount: orderedRows.length,
          idLiterals,
        };
      }
      case "constants": {
        const constMode = table.mode;
        const orderedEntries = orderedTableEntries(data);
        const keySignature = orderedEntries.map(({ key, row }) => {
          const unit =
            constMode.typeColumn !== undefined ? (row[constMode.typeColumn] as string) : null;
          const spec = resolveConstantEntrySpec(constMode, key, unit ?? undefined);
          return [
            key,
            spec.expectedUnit ?? unit,
            spec.valueDef ? columnSignature(spec.valueDef) : null,
          ];
        });
        return {
          name: table.name,
          mode: "constants",
          typeName: names.baseName,
          subpackage: subpkg,
          schemaHash,
          constants: keySignature,
        };
      }
    }
  });
  return hashHex64(JSON.stringify(summary));
}

/**
 * Compiles a single subpackage table into its wire JSON payload (`@table/<name>.json`).
 */
export function compileSubpackageTable(
  table: AnyTableDef,
  data: TableDataRoot,
  schemaHash = computeTableSchemaHash(table),
): SubpackageTablePayload<Readonly<Record<string, unknown>>> {
  return {
    v: 1,
    table: table.name,
    schemaHash,
    rows: runtimeTableContent(table, data),
  };
}

function paramKindToTs(kind: MessageParamKind): string {
  switch (kind) {
    case "number":
      return "number";
    case "date":
      return "Date | number";
    case "select":
      return "string";
    case "text":
      return "string | number";
  }
}

function messageParamsTsType(params: MessageParamSpec | undefined): string {
  if (!params || Object.keys(params).length === 0) return "never";
  const entries = Object.keys(params)
    .sort(compareKeys)
    .map((key) => `readonly ${JSON.stringify(key)}: ${paramKindToTs(params[key]!)}`);
  return `{ ${entries.join("; ")} }`;
}

function messageParamsSignatureKey(params: MessageParamSpec | undefined): string {
  if (!params || Object.keys(params).length === 0) return "";
  return Object.keys(params)
    .sort(compareKeys)
    .map((k) => `${k}:${params[k]}`)
    .join(",");
}

function formatObjectKey(key: string): string {
  // In JS object literals, `"__proto__": v` sets the prototype instead of defining an own property.
  return key === "__proto__" ? '["__proto__"]' : JSON.stringify(key);
}

function formatInterfacePropKey(key: string): string {
  return IDENTIFIER_RE.test(key) ? key : JSON.stringify(key);
}

function formatRowLiteral(row: Readonly<Record<string, unknown>>, indent: string): string {
  return JSON.stringify(row, null, 2)
    .split("\n")
    .map((line, i) => (i === 0 ? line : `${indent}${line}`))
    .join("\n");
}

export interface GeneratedTablesOutput {
  /** Pure contract module `.takten/tables.ts` (zero `defaultRows`, zero bare `as` casts). */
  readonly tablesTs: string;
  /** Host-wiring-only default row data module `.takten/tables.data.ts`. */
  readonly tablesDataTs: string;
  /** Precompiled subpackage JSON payloads keyed by `@table/<name>.json`. */
  readonly subpackagePayloads: Readonly<
    Record<string, SubpackageTablePayload<Readonly<Record<string, unknown>>>>
  >;
  readonly schemaHashes: Readonly<Record<string, string>>;
  readonly bridgeContractHash: string;
}

export function generateTablesModules(
  db: DatabaseDef,
  dataByTable: Readonly<Record<string, TableDataRoot>>,
  options: GenerateTablesOptions = {},
): GeneratedTablesOutput {
  const subpackages = options.subpackages ?? {};
  const messagesImport = options.messagesImport ?? "./messages";
  const useMessagesNoParamExport = options.useMessagesNoParamExport ?? true;

  const tableByName = new Map<string, AnyTableDef>();
  const namesByTable = new Map<string, TableExportNames>();
  const schemaHashes: Record<string, string> = {};

  for (const table of db.tableList) {
    tableByName.set(table.name, table);
    namesByTable.set(table.name, resolveTableExportNames(table));
    setOwnProp(schemaHashes, table.name, computeTableSchemaHash(table));
  }

  // Track required imports for `.takten/tables.ts`.
  const assetImports = new Set<string>();
  const tableValues = new Set<string>();
  const tableTypes = new Set<string>();
  const msgImports = new Set<string>();
  const useTable = (val: string, type?: string): void => {
    tableValues.add(`${val} as __t_${val}`);
    if (type !== undefined) tableTypes.add(`type ${type} as __t_${type}`);
  };

  const helperConsts: string[] = [];
  const helperBodyByName = new Map<string, string>();
  const bodyBlocks: string[] = [];
  const mainDataImports: string[] = [];
  const mainDataEntries: string[] = [];
  const subpackagePayloads: Record<
    string,
    SubpackageTablePayload<Readonly<Record<string, unknown>>>
  > = {};

  const allocateHelperConst = (preferredName: string, rhsExpr: string): string => {
    let candidate = preferredName;
    let suffix = 2;
    for (;;) {
      const existing = helperBodyByName.get(candidate);
      if (existing === undefined) {
        helperBodyByName.set(candidate, rhsExpr);
        helperConsts.push(`const ${candidate} = ${rhsExpr};`);
        return candidate;
      }
      if (existing === rhsExpr) {
        return candidate;
      }
      candidate = `${preferredName}_${suffix++}`;
    }
  };

  const tsTypeOfColumn = (
    table: AnyTableDef,
    colName: string,
    colDef: AnyColumnDef,
    orderedRows: readonly Readonly<Record<string, unknown>>[],
  ): string => {
    switch (colDef.kind) {
      case "id": {
        if (table.mode.kind === "key" && colName === table.mode.column) {
          return namesByTable.get(table.name)!.idTypeName;
        }
        if (table.mode.kind === "constants" && colName === table.mode.keyColumn) {
          return namesByTable.get(table.name)!.idTypeName;
        }
        const vals = distinctIdLiteralsInOrder(orderedRows, colName);
        return vals.length === 0 ? "never" : vals.map((v) => JSON.stringify(v)).join(" | ");
      }
      case "string":
        return "string";
      case "int":
      case "num":
      case "ratio":
        return "number";
      case "bool":
        return "boolean";
      case "enum":
        return colDef.values.map((v) => JSON.stringify(v)).join(" | ");
      case "ref": {
        const target = colDef.target() as AnyTableDef;
        const targetDef = tableByName.get(target.name);
        const targetNames = namesByTable.get(target.name);
        if (!targetDef || !targetNames) {
          throw new Error(
            `[tables] table "${table.name}" references unregistered table "${target.name}"`,
          );
        }
        if (targetDef.mode.kind !== "key" && targetDef.mode.kind !== "constants") {
          throw new Error(
            `[tables] table "${table.name}" column "${colName}" cannot reference non-single-key table "${target.name}" (${targetDef.mode.kind})`,
          );
        }
        return targetNames.idTypeName;
      }
      case "asset":
        assetImports.add("AssetPath as __t_AssetPath");
        return `__t_AssetPath<${JSON.stringify(colDef.assetKind)}>`;
      case "message":
        msgImports.add("type MessageKeyFor as __t_MessageKeyFor");
        return `__t_MessageKeyFor<${messageParamsTsType(colDef.messageParams)}>`;
      case "list": {
        const inner = tsTypeOfColumn(table, `${colName}_item`, colDef.item, orderedRows);
        const wrapped = inner.includes("|") ? `(${inner})` : inner;
        return `readonly ${wrapped}[]`;
      }
      case "devNote":
        throw new Error("[tables] devNote columns must be excluded before TS type generation");
    }
  };

  const readExprOfColumn = (
    table: AnyTableDef,
    colName: string,
    colDef: AnyColumnDef,
    readerExpr: string,
    orderedRows: readonly Readonly<Record<string, unknown>>[],
  ): string => {
    switch (colDef.kind) {
      case "id": {
        if (table.mode.kind === "key" && colName === table.mode.column) {
          return `${readerExpr}.oneOf(${namesByTable.get(table.name)!.idsConstName})`;
        }
        if (table.mode.kind === "constants" && colName === table.mode.keyColumn) {
          return `${readerExpr}.oneOf(${namesByTable.get(table.name)!.idsConstName})`;
        }
        const vals = distinctIdLiteralsInOrder(orderedRows, colName);
        const idConst = allocateHelperConst(
          `_ID_${toUpperSnake(table.name)}_${toUpperSnake(colName)}`,
          `[${vals.map((v) => JSON.stringify(v)).join(", ")}] as const`,
        );
        return `${readerExpr}.oneOf(${idConst})`;
      }
      case "string": {
        const hasExtra =
          colDef.minLength !== 1 || colDef.maxLength !== undefined || colDef.pattern !== undefined;
        if (!hasExtra) {
          useTable("readNonEmpty");
          return `__t_readNonEmpty(${readerExpr})`;
        }
        useTable("readString");
        const parts: string[] = [];
        if (colDef.minLength !== 1) parts.push(`minLength: ${colDef.minLength}`);
        if (colDef.maxLength !== undefined) parts.push(`maxLength: ${colDef.maxLength}`);
        if (colDef.pattern !== undefined) {
          parts.push(`pattern: ${colDef.pattern.toString()}`);
        }
        return `__t_readString(${readerExpr}, { ${parts.join(", ")} })`;
      }
      case "int": {
        useTable("readInt");
        if (colDef.min === undefined && colDef.max === undefined) {
          return `__t_readInt(${readerExpr})`;
        }
        const minArg = colDef.min ?? "Number.MIN_SAFE_INTEGER";
        if (colDef.max === undefined) return `__t_readInt(${readerExpr}, ${minArg})`;
        return `__t_readInt(${readerExpr}, ${minArg}, ${colDef.max})`;
      }
      case "num": {
        if (colDef.exclusiveMin === undefined && colDef.exclusiveMax === undefined) {
          if (colDef.min === undefined && colDef.max === undefined) {
            return `${readerExpr}.number()`;
          }
          const minArg = colDef.min ?? "-Infinity";
          if (colDef.max === undefined) return `${readerExpr}.number(${minArg})`;
          return `${readerExpr}.number(${minArg}, ${colDef.max})`;
        }
        useTable("readNumber");
        const parts: string[] = [];
        if (colDef.min !== undefined) parts.push(`min: ${colDef.min}`);
        if (colDef.exclusiveMin !== undefined) parts.push(`exclusiveMin: ${colDef.exclusiveMin}`);
        if (colDef.max !== undefined) parts.push(`max: ${colDef.max}`);
        if (colDef.exclusiveMax !== undefined) parts.push(`exclusiveMax: ${colDef.exclusiveMax}`);
        return `__t_readNumber(${readerExpr}, { ${parts.join(", ")} })`;
      }
      case "ratio":
        return `${readerExpr}.number(0, 1)`;
      case "bool":
        return `${readerExpr}.boolean()`;
      case "enum": {
        const enumConst = allocateHelperConst(
          `_ENUM_${toUpperSnake(table.name)}_${toUpperSnake(colName)}`,
          `[${colDef.values.map((v) => JSON.stringify(v)).join(", ")}] as const`,
        );
        return `${readerExpr}.oneOf(${enumConst})`;
      }
      case "ref": {
        const target = colDef.target() as AnyTableDef;
        const targetDef = tableByName.get(target.name);
        const targetNames = namesByTable.get(target.name);
        if (!targetDef || !targetNames) {
          throw new Error(
            `[tables] table "${table.name}" references unregistered table "${target.name}"`,
          );
        }
        if (targetDef.mode.kind !== "key" && targetDef.mode.kind !== "constants") {
          throw new Error(
            `[tables] table "${table.name}" column "${colName}" cannot reference non-single-key table "${target.name}"`,
          );
        }
        if (isIntRefColumn(colDef)) {
          useTable("readOneOf");
          return `__t_readOneOf(${readerExpr}, ${targetNames.idsConstName})`;
        }
        return `${readerExpr}.oneOf(${targetNames.idsConstName})`;
      }
      case "message": {
        const sigKey = messageParamsSignatureKey(colDef.messageParams);
        if (sigKey === "" && useMessagesNoParamExport) {
          msgImports.add("MESSAGE_KEYS_NO_PARAM as __t_MESSAGE_KEYS_NO_PARAM");
          return `${readerExpr}.oneOf(__t_MESSAGE_KEYS_NO_PARAM)`;
        }
        if (!options.messageContracts) {
          throw new Error(
            `[tables] subpackage table "${table.name}" column "${colName}" requires messageContracts to generate validated readRow`,
          );
        }
        const matchingKeys = Object.keys(options.messageContracts)
          .filter((key) =>
            matchesMessageContract(colDef.messageParams, options.messageContracts![key]!),
          )
          .sort(compareKeys);
        const hashSuffix = hashString(sigKey || "__none__")
          .toString(16)
          .padStart(8, "0");
        const paramTs = messageParamsTsType(colDef.messageParams);
        msgImports.add("type MessageKeyFor as __t_MessageKeyFor");
        const msgConst = allocateHelperConst(
          `_MSG_KEYS_${hashSuffix}`,
          `[${matchingKeys.map((k) => JSON.stringify(k)).join(", ")}] as const satisfies readonly __t_MessageKeyFor<${paramTs}>[]`,
        );
        return `${readerExpr}.oneOf(${msgConst})`;
      }
      case "asset": {
        const paths =
          options.assetPathsByKind && Object.hasOwn(options.assetPathsByKind, colDef.assetKind)
            ? options.assetPathsByKind[colDef.assetKind]
            : undefined;
        if (paths === undefined) {
          throw new Error(
            `[tables] subpackage table "${table.name}" column "${colName}" requires assetPathsByKind[${JSON.stringify(colDef.assetKind)}] to generate validated readRow`,
          );
        }
        const sorted = [...new Set(paths)].sort(compareKeys);
        assetImports.add("AssetPath as __t_AssetPath");
        const assetConst = allocateHelperConst(
          `_ASSETS_${toUpperSnake(colDef.assetKind)}`,
          `[${sorted.map((p) => JSON.stringify(p)).join(", ")}] as const satisfies readonly __t_AssetPath<${JSON.stringify(colDef.assetKind)}>[]`,
        );
        return `${readerExpr}.oneOf(${assetConst})`;
      }
      case "list": {
        useTable("readList");
        const innerExpr = readExprOfColumn(
          table,
          `${colName}_item`,
          colDef.item,
          "item",
          orderedRows,
        );
        const optsPart = colDef.unique ? ", { unique: true }" : "";
        return `__t_readList(${readerExpr}, (item) => ${innerExpr}${optsPart})`;
      }
      case "devNote":
        throw new Error("[tables] devNote columns must be excluded before readRow generation");
    }
  };

  const buildRowReaderLines = (
    table: AnyTableDef,
    runtimeCols: readonly string[],
    orderedRows: readonly Readonly<Record<string, unknown>>[],
    customColReadExpr?: (
      colName: string,
      colDef: AnyColumnDef,
      readerExpr: string,
    ) => string | undefined,
  ): readonly string[] => {
    const onlyArgs = runtimeCols.map((c) => JSON.stringify(c)).join(", ");
    const preLines: string[] = [`    r.only(${onlyArgs});`];
    const propLines: string[] = [];

    const rawControlSet = new Set<string>();
    for (const colName of runtimeCols) {
      const rule = table.columns[colName]!.onlyFor;
      if (rule) rawControlSet.add(rule.column);
    }

    // Topologically order control columns so chained `onlyFor` dependencies evaluate upstream first.
    const sortedControlCols: string[] = [];
    const visitedCtrl = new Set<string>();
    const visitCtrl = (colName: string) => {
      if (visitedCtrl.has(colName)) return;
      visitedCtrl.add(colName);
      const dep = table.columns[colName]?.onlyFor?.column;
      if (dep !== undefined && rawControlSet.has(dep)) {
        visitCtrl(dep);
      }
      sortedControlCols.push(colName);
    };
    for (const ctrlCol of rawControlSet) {
      visitCtrl(ctrlCol);
    }
    const controlSet = new Set<string>(sortedControlCols);

    const resolveColExpr = (colName: string, colDef: AnyColumnDef): string => {
      const cellReader = `r.at(${JSON.stringify(colName)})`;
      return (
        customColReadExpr?.(colName, colDef, cellReader) ??
        readExprOfColumn(table, colName, colDef, cellReader, orderedRows)
      );
    };

    const buildOnlyForCheckExpr = (colName: string, colDef: AnyColumnDef): string => {
      const rule = colDef.onlyFor!;
      useTable("checkOnlyFor");
      const allowedConst = allocateHelperConst(
        `_ONLY_FOR_${toUpperSnake(table.name)}_${toUpperSnake(colName)}`,
        `[${rule.values.map((v) => JSON.stringify(v)).join(", ")}] as const`,
      );
      return `__t_checkOnlyFor(r, ${JSON.stringify(colName)}, ${JSON.stringify(rule.column)}, _c_${rule.column}, ${allowedConst}, ${rule.required === true})`;
    };

    for (const ctrlCol of sortedControlCols) {
      const ctrlDef = table.columns[ctrlCol]!;
      const expr = resolveColExpr(ctrlCol, ctrlDef);
      if (ctrlDef.onlyFor) {
        const checkExpr = buildOnlyForCheckExpr(ctrlCol, ctrlDef);
        if (ctrlDef.optional) {
          preLines.push(`    const _c_${ctrlCol} = ${checkExpr} ? ${expr} : undefined;`);
        } else {
          preLines.push(`    ${checkExpr};`, `    const _c_${ctrlCol} = ${expr};`);
        }
      } else if (ctrlDef.optional) {
        preLines.push(
          `    const _c_${ctrlCol} = r.has(${JSON.stringify(ctrlCol)}) ? ${expr} : undefined;`,
        );
      } else {
        preLines.push(`    const _c_${ctrlCol} = ${expr};`);
      }
    }

    for (const colName of runtimeCols) {
      const colDef = table.columns[colName]!;
      if (controlSet.has(colName)) {
        if (colDef.optional) {
          propLines.push(
            `      ...(_c_${colName} !== undefined ? { ${colName}: _c_${colName} } : {}),`,
          );
        } else {
          propLines.push(`      ${colName}: _c_${colName},`);
        }
        continue;
      }
      const expr = resolveColExpr(colName, colDef);
      if (colDef.onlyFor) {
        const checkExpr = buildOnlyForCheckExpr(colName, colDef);
        if (colDef.optional) {
          propLines.push(`      ...(${checkExpr} ? { ${colName}: ${expr} } : {}),`);
        } else {
          preLines.push(`    ${checkExpr};`);
          propLines.push(`      ${colName}: ${expr},`);
        }
      } else if (colDef.optional) {
        propLines.push(
          `      ...(r.has(${JSON.stringify(colName)}) ? { ${colName}: ${expr} } : {}),`,
        );
      } else {
        propLines.push(`      ${colName}: ${expr},`);
      }
    }

    return ["  readRow: (r) => {", ...preLines, "    return {", ...propLines, "    };", "  },"];
  };

  for (const table of db.tableList) {
    const names = namesByTable.get(table.name)!;
    const data = Object.hasOwn(dataByTable, table.name) ? dataByTable[table.name]! : {};
    const orderedEntries = orderedTableEntries(data);
    const orderedRows = orderedEntries.map((e) => e.row);
    const cleanRows = runtimeTableContent(table, data);
    const schemaHash = schemaHashes[table.name]!;
    const subpkg = Object.hasOwn(subpackages, table.name) ? subpackages[table.name] : undefined;
    const runtimeCols = table.columnNames.filter((c) => table.columns[c]!.kind !== "devNote");

    switch (table.mode.kind) {
      case "key": {
        const keyCol = table.mode.column;
        const keyColDef = table.columns[keyCol]!;
        const isIntKey = resolveSchemaColumnScalarKind(keyColDef) === "int";
        const ids = orderedRows.map((r) => r[keyCol] as string | number);
        const idUnion =
          ids.length === 0 ? "never" : ids.map((id) => JSON.stringify(id)).join(" | ");
        const idsLiteral = `[${ids.map((id) => JSON.stringify(id)).join(", ")}]`;

        const rowFields = runtimeCols.map((colName) => {
          const colDef = table.columns[colName]!;
          const optMark = colDef.optional ? "?" : "";
          const tsType =
            colName === keyCol
              ? names.idTypeName
              : tsTypeOfColumn(table, colName, colDef, orderedRows);
          return `  readonly ${colName}${optMark}: ${tsType};`;
        });

        const lines: string[] = [
          `export type ${names.idTypeName} = ${idUnion};`,
          `export interface ${names.rowTypeName} {`,
          ...rowFields,
          "}",
          `export const ${names.idsConstName} = ${idsLiteral} as const satisfies readonly ${names.idTypeName}[];`,
        ];

        if (subpkg !== undefined) {
          useTable("defineSubpackageTable", "SubpackageTableRef");
          const path = `${TABLE_DATA_PREFIX}${table.name}.json`;
          const readRowLines = buildRowReaderLines(
            table,
            runtimeCols,
            orderedRows,
            (colName, _colDef, cellReader) => {
              if (colName !== keyCol) return undefined;
              if (isIntKey) {
                useTable("readOneOf");
                return `__t_readOneOf(${cellReader}, ${names.idsConstName})`;
              }
              return `${cellReader}.oneOf(${names.idsConstName})`;
            },
          );

          lines.push(
            `export const ${names.exportName}: __t_SubpackageTableRef<${names.idTypeName}, ${names.rowTypeName}> = __t_defineSubpackageTable({`,
            `  name: ${JSON.stringify(table.name)},`,
            ...(keyCol !== "id" ? [`  keyColumn: ${JSON.stringify(keyCol)},`] : []),
            ...(isIntKey ? ['  keyType: "int",'] : []),
            `  path: ${JSON.stringify(path)},`,
            `  subpackage: ${JSON.stringify(subpkg)},`,
            `  schemaHash: ${JSON.stringify(schemaHash)},`,
            `  expectedIds: ${names.idsConstName},`,
            ...readRowLines,
            "});",
          );

          setOwnProp(subpackagePayloads, path, compileSubpackageTable(table, data, schemaHash));
        } else {
          useTable("defineMainTable", "MainTableRef");
          lines.push(
            `export const ${names.exportName}: __t_MainTableRef<${names.idTypeName}, ${names.rowTypeName}> = __t_defineMainTable({`,
            `  name: ${JSON.stringify(table.name)},`,
            ...(keyCol !== "id" ? [`  keyColumn: ${JSON.stringify(keyCol)},`] : []),
            ...(isIntKey ? ['  keyType: "int",'] : []),
            `  schemaHash: ${JSON.stringify(schemaHash)},`,
            `  ids: ${names.idsConstName},`,
            "});",
          );

          mainDataImports.push(names.idTypeName, names.rowTypeName);
          const recordKeyType = isIntKey ? `\`\${${names.idTypeName}}\`` : names.idTypeName;
          if (cleanRows.length === 0) {
            mainDataEntries.push(
              `  ${formatObjectKey(table.name)}: {} satisfies Readonly<Record<${recordKeyType}, ${names.rowTypeName}>>,`,
            );
          } else {
            const rowBlocks = cleanRows.map((row) => {
              const rowKey = String(row[keyCol]);
              return `    ${formatObjectKey(rowKey)}: ${formatRowLiteral(row, "    ")},`;
            });
            mainDataEntries.push(
              `  ${formatObjectKey(table.name)}: {\n${rowBlocks.join("\n")}\n  } satisfies Readonly<Record<${recordKeyType}, ${names.rowTypeName}>>,`,
            );
          }
        }

        bodyBlocks.push(lines.join("\n"));
        break;
      }

      case "compositeKey": {
        const keyCols = table.mode.columns;
        const keyTuples = orderedRows.map((r) => keyCols.map((c) => r[c] as string | number));
        const keyUnion =
          keyTuples.length === 0
            ? "never"
            : keyTuples
                .map((tuple) => `readonly [${tuple.map((v) => JSON.stringify(v)).join(", ")}]`)
                .join(" | ");
        const keyInputTypes = keyCols.map((c) =>
          tsTypeOfColumn(table, c, table.columns[c]!, orderedRows),
        );
        const keyInputType = `readonly [${keyInputTypes.join(", ")}]`;
        const keysLiteral = `[${keyTuples.map((t) => `[${t.map((v) => JSON.stringify(v)).join(", ")}]`).join(", ")}]`;

        const rowFields = runtimeCols.map((colName) => {
          const colDef = table.columns[colName]!;
          const optMark = colDef.optional ? "?" : "";
          const tsType = tsTypeOfColumn(table, colName, colDef, orderedRows);
          return `  readonly ${colName}${optMark}: ${tsType};`;
        });

        const lines: string[] = [
          `export type ${names.keyTypeName} = ${keyUnion};`,
          `export type ${names.keyInputTypeName} = ${keyInputType};`,
          `export interface ${names.rowTypeName} {`,
          ...rowFields,
          "}",
          `export const ${names.keysConstName} = ${keysLiteral} as const satisfies readonly ${names.keyTypeName}[];`,
        ];

        const keyColKinds = keyCols.map((c) => resolveSchemaColumnScalarKind(table.columns[c]!));
        const keyTypesLiteral = `[${keyColKinds.map((k) => JSON.stringify(k)).join(", ")}]`;

        if (subpkg !== undefined) {
          useTable("defineSubpackageCompositeTable", "SubpackageCompositeTableRef");
          const path = `${TABLE_DATA_PREFIX}${table.name}.json`;
          const readRowLines = buildRowReaderLines(table, runtimeCols, orderedRows);

          lines.push(
            `export const ${names.exportName}: __t_SubpackageCompositeTableRef<${names.keyTypeName}, ${names.rowTypeName}, ${names.keyInputTypeName}> = __t_defineSubpackageCompositeTable({`,
            `  name: ${JSON.stringify(table.name)},`,
            `  keyColumns: [${keyCols.map((c) => JSON.stringify(c)).join(", ")}],`,
            `  keyTypes: ${keyTypesLiteral},`,
            `  path: ${JSON.stringify(path)},`,
            `  subpackage: ${JSON.stringify(subpkg)},`,
            `  schemaHash: ${JSON.stringify(schemaHash)},`,
            `  expectedKeys: ${names.keysConstName},`,
            ...readRowLines,
            "});",
          );

          setOwnProp(subpackagePayloads, path, compileSubpackageTable(table, data, schemaHash));
        } else {
          useTable("defineMainCompositeTable", "MainCompositeTableRef");
          lines.push(
            `export const ${names.exportName}: __t_MainCompositeTableRef<${names.keyTypeName}, ${names.rowTypeName}, ${names.keyInputTypeName}> = __t_defineMainCompositeTable({`,
            `  name: ${JSON.stringify(table.name)},`,
            `  keyColumns: [${keyCols.map((c) => JSON.stringify(c)).join(", ")}],`,
            `  keyTypes: ${keyTypesLiteral},`,
            `  schemaHash: ${JSON.stringify(schemaHash)},`,
            `  keys: ${names.keysConstName},`,
            "});",
          );

          mainDataImports.push(names.rowTypeName);
          if (cleanRows.length === 0) {
            mainDataEntries.push(
              `  ${formatObjectKey(table.name)}: { rows: [] } satisfies { readonly rows: readonly ${names.rowTypeName}[] },`,
            );
          } else {
            const rowItems = cleanRows.map((row) => `      ${formatRowLiteral(row, "      ")},`);
            mainDataEntries.push(
              `  ${formatObjectKey(table.name)}: {\n    rows: [\n${rowItems.join("\n")}\n    ],\n  } satisfies { readonly rows: readonly ${names.rowTypeName}[] },`,
            );
          }
        }

        bodyBlocks.push(lines.join("\n"));
        break;
      }

      case "groupBy": {
        const groupCols = table.mode.columns;
        const groupKeyTs =
          groupCols.length === 1
            ? tsTypeOfColumn(table, groupCols[0]!, table.columns[groupCols[0]!]!, orderedRows)
            : `readonly [${groupCols.map((c) => tsTypeOfColumn(table, c, table.columns[c]!, orderedRows)).join(", ")}]`;

        const rowFields = runtimeCols.map((colName) => {
          const colDef = table.columns[colName]!;
          const optMark = colDef.optional ? "?" : "";
          const tsType = tsTypeOfColumn(table, colName, colDef, orderedRows);
          return `  readonly ${colName}${optMark}: ${tsType};`;
        });

        const lines: string[] = [
          `export type ${names.groupKeyTypeName} = ${groupKeyTs};`,
          `export interface ${names.rowTypeName} {`,
          ...rowFields,
          "}",
        ];

        const groupColKinds = groupCols.map((c) =>
          resolveSchemaColumnScalarKind(table.columns[c]!),
        );
        const groupTypesLiteral = `[${groupColKinds.map((k) => JSON.stringify(k)).join(", ")}]`;

        if (subpkg !== undefined) {
          useTable("defineSubpackageGroupedTable", "SubpackageGroupedTableRef");
          const path = `${TABLE_DATA_PREFIX}${table.name}.json`;
          const readRowLines = buildRowReaderLines(table, runtimeCols, orderedRows);

          lines.push(
            `export const ${names.exportName}: __t_SubpackageGroupedTableRef<${names.groupKeyTypeName}, ${names.rowTypeName}> = __t_defineSubpackageGroupedTable({`,
            `  name: ${JSON.stringify(table.name)},`,
            `  groupColumns: [${groupCols.map((c) => JSON.stringify(c)).join(", ")}],`,
            `  groupTypes: ${groupTypesLiteral},`,
            `  path: ${JSON.stringify(path)},`,
            `  subpackage: ${JSON.stringify(subpkg)},`,
            `  schemaHash: ${JSON.stringify(schemaHash)},`,
            `  rowCount: ${cleanRows.length},`,
            ...readRowLines,
            "});",
          );

          setOwnProp(subpackagePayloads, path, compileSubpackageTable(table, data, schemaHash));
        } else {
          useTable("defineMainGroupedTable", "MainGroupedTableRef");
          lines.push(
            `export const ${names.exportName}: __t_MainGroupedTableRef<${names.groupKeyTypeName}, ${names.rowTypeName}> = __t_defineMainGroupedTable({`,
            `  name: ${JSON.stringify(table.name)},`,
            `  groupColumns: [${groupCols.map((c) => JSON.stringify(c)).join(", ")}],`,
            `  groupTypes: ${groupTypesLiteral},`,
            `  schemaHash: ${JSON.stringify(schemaHash)},`,
            `  rowCount: ${cleanRows.length},`,
            "});",
          );

          mainDataImports.push(names.rowTypeName);
          if (cleanRows.length === 0) {
            mainDataEntries.push(
              `  ${formatObjectKey(table.name)}: { rows: [] } satisfies { readonly rows: readonly ${names.rowTypeName}[] },`,
            );
          } else {
            const rowItems = cleanRows.map((row) => `      ${formatRowLiteral(row, "      ")},`);
            mainDataEntries.push(
              `  ${formatObjectKey(table.name)}: {\n    rows: [\n${rowItems.join("\n")}\n    ],\n  } satisfies { readonly rows: readonly ${names.rowTypeName}[] },`,
            );
          }
        }

        bodyBlocks.push(lines.join("\n"));
        break;
      }

      case "constants": {
        const constMode = table.mode;
        const { keyColumn, valueColumn, typeColumn } = constMode;
        const ids = orderedEntries.map((e) => e.key);
        const idUnion =
          ids.length === 0 ? "never" : ids.map((id) => JSON.stringify(id)).join(" | ");
        const idsLiteral = `[${ids.map((id) => JSON.stringify(id)).join(", ")}]`;

        const perKeySpecs = orderedEntries.map(({ key, row }) => {
          const rowUnit =
            typeColumn !== undefined ? (row[typeColumn] as string | undefined) : undefined;
          const spec = resolveConstantEntrySpec(constMode, key, rowUnit);
          if (!spec.keyAllowed) {
            throw new Error(
              `[tables] constants table "${table.name}" contains undeclared constant "${key}"`,
            );
          }
          if (typeColumn !== undefined) {
            if (typeof rowUnit !== "string" || rowUnit === "") {
              throw new Error(
                `[tables] constants table "${table.name}" constant "${key}" is missing "${typeColumn}"`,
              );
            }
            if (spec.expectedUnit !== undefined && rowUnit !== spec.expectedUnit) {
              throw new Error(
                `[tables] constants table "${table.name}" constant "${key}" expected ${typeColumn}="${spec.expectedUnit}", got "${rowUnit}"`,
              );
            }
          }
          const valDef = spec.valueDef;
          if (!valDef) {
            throw new Error(
              `[tables] constants table "${table.name}" cannot resolve value schema for key "${key}"`,
            );
          }
          const expectedUnit =
            typeColumn !== undefined ? (spec.expectedUnit ?? rowUnit!) : undefined;
          return {
            key,
            expectedUnit,
            valDef,
            tsType: tsTypeOfColumn(table, valueColumn, valDef, orderedRows),
          };
        });

        const possibleValueTypes = new Set<string>();
        for (const item of perKeySpecs) possibleValueTypes.add(item.tsType);
        const rowValueTs =
          possibleValueTypes.size === 0 ? "never" : [...possibleValueTypes].join(" | ");

        const possibleUnitTypes = new Set<string>();
        if (typeColumn !== undefined) {
          for (const item of perKeySpecs) {
            if (item.expectedUnit !== undefined) {
              possibleUnitTypes.add(JSON.stringify(item.expectedUnit));
            }
          }
        }
        const rowUnitTs =
          possibleUnitTypes.size === 0 ? "never" : [...possibleUnitTypes].join(" | ");

        const lines: string[] = [];
        if (perKeySpecs.length === 0) {
          lines.push(`export type ${names.valuesTypeName} = Record<never, never>;`);
        } else {
          lines.push(
            `export interface ${names.valuesTypeName} {`,
            ...perKeySpecs.map(
              (item) => `  readonly ${formatInterfacePropKey(item.key)}: ${item.tsType};`,
            ),
            "}",
          );
        }

        const rowFields = runtimeCols.map((colName) => {
          if (colName === keyColumn) {
            return `  readonly ${colName}: ${names.idTypeName};`;
          }
          if (colName === valueColumn) {
            return `  readonly ${colName}: ${rowValueTs};`;
          }
          if (colName === typeColumn) {
            return `  readonly ${colName}: ${rowUnitTs};`;
          }
          const colDef = table.columns[colName]!;
          const optMark = colDef.optional ? "?" : "";
          return `  readonly ${colName}${optMark}: ${tsTypeOfColumn(table, colName, colDef, orderedRows)};`;
        });

        lines.push(
          `export type ${names.idTypeName} = ${idUnion};`,
          `export interface ${names.rowTypeName} {`,
          ...rowFields,
          "}",
          `export const ${names.idsConstName} = ${idsLiteral} as const satisfies readonly ${names.idTypeName}[];`,
        );

        // Emit unified key-dispatched `readRow` and `readValues` shared by BOTH main and subpackage refs
        // so `entries`, `unit`, and `value` schemas are 100% enforced identically everywhere.
        const onlyArgs = runtimeCols.map((c) => JSON.stringify(c)).join(", ");
        const preStatements: string[] = [
          `    r.only(${onlyArgs});`,
          `    const _key = r.at(${JSON.stringify(keyColumn)}).oneOf(${names.idsConstName});`,
        ];

        const buildKeyDispatchedExpr = (
          perKeyExprs: readonly { readonly key: string; readonly expr: string }[],
        ): string => {
          if (perKeyExprs.length === 0) return "_key";
          const firstExpr = perKeyExprs[0]!.expr;
          if (perKeyExprs.every((item) => item.expr === firstExpr)) {
            return firstExpr;
          }
          let chain = perKeyExprs[perKeyExprs.length - 1]!.expr;
          for (let i = perKeyExprs.length - 2; i >= 0; i--) {
            const item = perKeyExprs[i]!;
            chain = `_key === ${JSON.stringify(item.key)} ? ${item.expr} : (${chain})`;
          }
          return chain;
        };

        if (typeColumn !== undefined) {
          if (perKeySpecs.length === 0) {
            preStatements.push(`    const _unit = _key;`);
          } else {
            const unitReader = `r.at(${JSON.stringify(typeColumn)})`;
            const unitExprs = perKeySpecs.map((item) => {
              const uConst = allocateHelperConst(
                `_UNIT_${toUpperSnake(table.name)}_${toUpperSnake(item.expectedUnit!)}`,
                `[${JSON.stringify(item.expectedUnit!)}] as const`,
              );
              return { key: item.key, expr: `${unitReader}.oneOf(${uConst})` };
            });
            preStatements.push(`    const _unit = ${buildKeyDispatchedExpr(unitExprs)};`);
          }
        }

        const valReader = `r.at(${JSON.stringify(valueColumn)})`;
        const valueExpr = buildKeyDispatchedExpr(
          perKeySpecs.map((item, idx) => ({
            key: item.key,
            expr: readExprOfColumn(
              table,
              `${valueColumn}_${idx}`,
              item.valDef,
              valReader,
              orderedRows,
            ),
          })),
        );

        const propLines = runtimeCols.map((colName) => {
          if (colName === keyColumn) return `      ${colName}: _key,`;
          if (colName === valueColumn) return `      ${colName}: ${valueExpr},`;
          if (colName === typeColumn) return `      ${colName}: _unit,`;
          const colDef = table.columns[colName]!;
          const expr = readExprOfColumn(
            table,
            colName,
            colDef,
            `r.at(${JSON.stringify(colName)})`,
            orderedRows,
          );
          if (colDef.optional) {
            return `      ...(r.has(${JSON.stringify(colName)}) ? { ${colName}: ${expr} } : {}),`;
          }
          return `      ${colName}: ${expr},`;
        });

        const readRowBlock = [
          "  readRow: (r) => {",
          ...preStatements,
          "    return {",
          ...propLines,
          "    };",
          "  },",
        ];

        const readValuesLines =
          perKeySpecs.length === 0
            ? ["  readValues: (v) => {", "    v.only();", "    return {};", "  },"]
            : [
                "  readValues: (v) => {",
                `    v.only(${perKeySpecs.map((p) => JSON.stringify(p.key)).join(", ")});`,
                "    return {",
                ...perKeySpecs.map((item, idx) => {
                  const expr = readExprOfColumn(
                    table,
                    `val_${idx}`,
                    item.valDef,
                    `v.at(${JSON.stringify(item.key)})`,
                    orderedRows,
                  );
                  return `      ${formatObjectKey(item.key)}: ${expr},`;
                }),
                "    };",
                "  },",
              ];

        if (subpkg !== undefined) {
          useTable("defineSubpackageConstantsTable", "SubpackageConstantsTableRef");
          const path = `${TABLE_DATA_PREFIX}${table.name}.json`;

          lines.push(
            `export const ${names.exportName}: __t_SubpackageConstantsTableRef<${names.valuesTypeName}, ${names.rowTypeName}> = __t_defineSubpackageConstantsTable({`,
            `  name: ${JSON.stringify(table.name)},`,
            ...(keyColumn !== "id" ? [`  keyColumn: ${JSON.stringify(keyColumn)},`] : []),
            ...(valueColumn !== "value" ? [`  valueColumn: ${JSON.stringify(valueColumn)},`] : []),
            `  path: ${JSON.stringify(path)},`,
            `  subpackage: ${JSON.stringify(subpkg)},`,
            `  schemaHash: ${JSON.stringify(schemaHash)},`,
            `  expectedIds: ${names.idsConstName},`,
            ...readRowBlock,
            ...readValuesLines,
            "});",
          );

          setOwnProp(subpackagePayloads, path, compileSubpackageTable(table, data, schemaHash));
        } else {
          useTable("defineMainConstantsTable", "MainConstantsTableRef");
          lines.push(
            `export const ${names.exportName}: __t_MainConstantsTableRef<${names.valuesTypeName}, ${names.rowTypeName}> = __t_defineMainConstantsTable({`,
            `  name: ${JSON.stringify(table.name)},`,
            ...(keyColumn !== "id" ? [`  keyColumn: ${JSON.stringify(keyColumn)},`] : []),
            ...(valueColumn !== "value" ? [`  valueColumn: ${JSON.stringify(valueColumn)},`] : []),
            `  schemaHash: ${JSON.stringify(schemaHash)},`,
            `  ids: ${names.idsConstName},`,
            ...readRowBlock,
            ...readValuesLines,
            "});",
          );

          mainDataImports.push(names.idTypeName, names.rowTypeName);
          if (cleanRows.length === 0) {
            mainDataEntries.push(
              `  ${formatObjectKey(table.name)}: {} satisfies Readonly<Record<${names.idTypeName}, ${names.rowTypeName}>>,`,
            );
          } else {
            const rowBlocks = cleanRows.map((row) => {
              const rowId = String(row[keyColumn]);
              return `    ${formatObjectKey(rowId)}: ${formatRowLiteral(row, "    ")},`;
            });
            mainDataEntries.push(
              `  ${formatObjectKey(table.name)}: {\n${rowBlocks.join("\n")}\n  } satisfies Readonly<Record<${names.idTypeName}, ${names.rowTypeName}>>,`,
            );
          }
        }

        bodyBlocks.push(lines.join("\n"));
        break;
      }
    }
  }

  // Assemble `.takten/tables.ts` imports with reserved `__t_` aliases so no valid table name
  // (e.g. `defineSubpackageTable`, `readInt`) can ever collide with generated imports.
  const importLines: string[] = [];
  if (assetImports.size > 0) {
    importLines.push(
      `import type { ${[...assetImports].sort().join(", ")} } from "@takten/assets";`,
    );
  }
  const combinedTableImports = [...[...tableValues].sort(), ...[...tableTypes].sort()];
  if (combinedTableImports.length > 0) {
    importLines.push(`import { ${combinedTableImports.join(", ")} } from "@takten/tables";`);
  }
  if (msgImports.size > 0) {
    importLines.push(
      `import { ${[...msgImports].sort().join(", ")} } from ${JSON.stringify(messagesImport)};`,
    );
  }

  const tablesTsParts: string[] = [
    "// Generated by @takten/tables/schema — do not edit manually.",
    ...(importLines.length > 0 ? [importLines.join("\n")] : []),
    ...(helperConsts.length > 0 ? [helperConsts.join("\n")] : []),
    ...bodyBlocks,
  ];
  const tablesTs = `${tablesTsParts.join("\n\n")}\n`;

  const tablesDataTsParts: string[] = [
    "// Generated by @takten/tables/schema — host-wiring only (do not import from game logic).",
  ];
  if (mainDataImports.length > 0) {
    tablesDataTsParts.push(`import type { ${mainDataImports.join(", ")} } from "./tables";`);
  }
  if (mainDataEntries.length === 0) {
    tablesDataTsParts.push("export const mainTableData = {} as const;");
  } else {
    tablesDataTsParts.push(
      `export const mainTableData = {\n${mainDataEntries.join("\n")}\n} as const;`,
    );
  }
  const tablesDataTs = `${tablesDataTsParts.join("\n\n")}\n`;

  const bridgeContractHash = computeTablesBridgeContractHash(db, dataByTable, subpackages);

  return {
    tablesTs,
    tablesDataTs,
    subpackagePayloads,
    schemaHashes,
    bridgeContractHash,
  };
}
