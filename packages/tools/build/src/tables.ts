import { posix } from "node:path";
import type {
  ContentRef,
  ContentTarget,
  DataAsset,
  DataKind,
  DataRoot,
  DataValue,
} from "@takten/commands";
import type { CatalogContract } from "@takten/i18n/compiler";
import { DocumentError } from "@takten/scene";
import { TABLE_DATA_PREFIX, type MainTableSnapshot } from "@takten/tables";
import {
  buildDatabaseMainSnapshot,
  generateTablesModules,
  normalizeTableData,
  orderedTableEntries,
  parseTableCsvToData,
  runtimeTableContent,
  serializeTableDataToCsv,
  TableValidationError,
  validateDatabase,
  type AnyColumnDef,
  type DatabaseDef,
  type TableDataRoot,
  type TableIssue,
} from "@takten/tables/schema";
import {
  configFile,
  importCode,
  ProblemError,
  type Problem,
  type Project,
} from "@takten/tools-host";

import { bundleCode, type Bundle } from "./bundle";
import { resolveInsideProject } from "./i18n";

export const TABLE_DATA = TABLE_DATA_PREFIX;
export const tableDataPath = (tableName: string): string => `${TABLE_DATA}${tableName}.json`;

/** Tables assigned to subpackages, keyed by table name. */
export function tablesInSubpackages({ config }: Project): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [subpkg, { tables }] of Object.entries(config.subpackages)) {
    for (const table of tables) out[table] = subpkg;
  }
  return out;
}

function isDatabaseDef(value: unknown): value is DatabaseDef {
  return (
    typeof value === "object" &&
    value !== null &&
    "dir" in value &&
    "tables" in value &&
    "tableList" in value &&
    typeof (value as DatabaseDef).dir === "string" &&
    Array.isArray((value as DatabaseDef).tableList)
  );
}

export interface LoadedTablesSchema {
  readonly db: DatabaseDef;
  readonly bundle: Bundle;
}

/**
 * Loads the project's `defineDatabase(...)` schema module (e.g. `src/tables.ts`) alongside its bundle metadata.
 * Enforces project-root containment and forbids `@project/*` imports so Batch 1 runs before authoring.
 */
export async function loadTablesSchema(project: Project): Promise<LoadedTablesSchema | undefined> {
  const tablesConfig = project.config.tables;
  if (!tablesConfig) return undefined;
  const schemaPath = resolveInsideProject(project, tablesConfig.schema, "tables");
  if (!(await Bun.file(schemaPath).exists())) {
    throw new ProblemError(
      `[tables] ${configFile(project.root)}: "tables" schema ${tablesConfig.schema} does not exist`,
      [
        {
          severity: "error",
          code: "tables",
          file: "takten.json",
          path: "/tables",
          message: `tables schema "${tablesConfig.schema}" does not exist`,
        },
      ],
    );
  }
  const source = `import * as schemaMod from ${JSON.stringify(schemaPath)};\nexport const __schemaMod = schemaMod;\n`;
  const bundle = await bundleCode(project, "headless", source, {
    externalEngine: true,
    keepRead: true,
  });
  const projectImports = [...bundle.imports.values()].flatMap((map) =>
    [...map.keys()].filter((spec) => spec.startsWith("@project/")),
  );
  if (projectImports.length > 0) {
    throw new ProblemError(
      `[tables] ${tablesConfig.schema} cannot import ${projectImports.join(", ")}; table schemas must only import @takten/tables/schema and effect`,
      [
        {
          severity: "error",
          code: "tables",
          file: tablesConfig.schema,
          message: `table schema cannot import ${projectImports.join(", ")}`,
        },
      ],
    );
  }
  const { __schemaMod } = await importCode<{ readonly __schemaMod: Record<string, unknown> }>(
    bundle.entry,
  );
  const dbs = [...new Set(Object.values(__schemaMod).filter(isDatabaseDef))];
  if (dbs.length !== 1) {
    throw new ProblemError(
      `[tables] ${tablesConfig.schema} must export exactly one defineDatabase(...) and has ${dbs.length}`,
      [
        {
          severity: "error",
          code: "tables",
          file: tablesConfig.schema,
          message: `must export exactly one defineDatabase(...) and has ${dbs.length}`,
        },
      ],
    );
  }
  return { db: dbs[0]!, bundle };
}

/**
 * Loads the project's `defineDatabase(...)` schema module (e.g. `src/tables.ts`).
 */
export async function loadTablesDatabase(project: Project): Promise<DatabaseDef | undefined> {
  return (await loadTablesSchema(project))?.db;
}

export type TableProblem = Problem;

function formatTableIssuePrefix(issue: TableIssue): string {
  const locationParts = [
    `table "${issue.table}"`,
    issue.row !== undefined ? `row ${issue.row}` : undefined,
    issue.line !== undefined
      ? `line ${issue.line}${issue.columnOffset !== undefined ? `:${issue.columnOffset}` : ""}`
      : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  return issue.column !== undefined ? `[${locationParts}] (${issue.column})` : `[${locationParts}]`;
}

function toDocumentError(error: TableValidationError): DocumentError {
  return new DocumentError({
    issues: error.issues.map((issue) => ({
      file: issue.file,
      path: issue.path || issue.table,
      message: `${formatTableIssuePrefix(issue)}: ${issue.message}`,
    })),
  });
}

export function formatTableProblem(issue: TableIssue): TableProblem {
  return {
    severity: "error" as const,
    code: "tables",
    table: issue.table,
    file: issue.file,
    ...(issue.line !== undefined ? { line: issue.line } : {}),
    ...(issue.columnOffset !== undefined ? { column: issue.columnOffset } : {}),
    ...(issue.row !== undefined ? { row: issue.row } : {}),
    ...(issue.rowId !== undefined ? { rowId: issue.rowId, entity: issue.rowId } : {}),
    ...(issue.column !== undefined ? { columnName: issue.column } : {}),
    path: issue.path || issue.table,
    message: `${formatTableIssuePrefix(issue)}: ${issue.message}`,
  };
}

/** Builds a `DataKind` for every table in `db` for `EditSession`, `ProjectDocuments`, and `checkData`. */
export function createTableDataKinds(db: DatabaseDef, dirOverride?: string): readonly DataKind[] {
  const dir = (dirOverride ?? db.dir).replace(/^\/+|\/+$/g, "");
  return db.tableList.map((table): DataKind => {
    const expectedFile = posix.normalize(`${dir}/${table.name}.csv`);
    return {
      suffix: ".csv",
      format: "csv",
      matches: (file) => posix.normalize(file) === expectedFile,
      rowOrdered: true,
      parse(text, file) {
        try {
          return parseTableCsvToData(table, text, file);
        } catch (error) {
          if (error instanceof TableValidationError) throw toDocumentError(error);
          throw error;
        }
      },
      normalize(raw, file, previous) {
        try {
          const normalized = normalizeTableData(table, raw, file) as unknown as DataRoot;
          return previous !== undefined && Bun.deepEquals(previous, normalized)
            ? previous
            : normalized;
        } catch (error) {
          if (error instanceof TableValidationError) throw toDocumentError(error);
          throw error;
        }
      },
      serialize: (data) => serializeTableDataToCsv(table, data as unknown as TableDataRoot),
      assets(data): readonly DataAsset[] {
        const out: DataAsset[] = [];
        for (const { key, row } of orderedTableEntries(data as unknown as TableDataRoot)) {
          for (const colName of table.columnNames) {
            const colDef = table.columns[colName]!;
            const val = Object.hasOwn(row, colName) ? row[colName] : undefined;
            if (val === undefined) continue;
            if (colDef.kind === "asset") {
              out.push({
                path: [key, colName],
                asset: String(val),
                ...(colDef.assetKind === "prefab" && { projectRelative: true }),
              });
            } else if (colDef.kind === "list" && colDef.item.kind === "asset") {
              const items = val as readonly string[];
              for (let i = 0; i < items.length; i++) {
                out.push({
                  path: [key, colName, String(i)],
                  asset: items[i]!,
                  ...(colDef.item.assetKind === "prefab" && { projectRelative: true }),
                });
              }
            }
          }
        }
        return out;
      },
      definedTargets(data): readonly ContentTarget[] {
        if (table.mode.kind === "groupBy") return [];
        return orderedTableEntries(data as unknown as TableDataRoot).map(({ key }) => ({
          kind: "table",
          table: table.name,
          key,
        }));
      },
      references(data, file): readonly ContentRef[] {
        const refs: ContentRef[] = [];
        const addRef = (colDef: AnyColumnDef, value: unknown, path: readonly string[]) => {
          if (colDef.kind === "ref") {
            refs.push({
              target: { kind: "table", table: colDef.target().name, key: String(value) },
              file,
              path,
            });
          } else if (colDef.kind === "message") {
            refs.push({
              target: { kind: "message", key: String(value) },
              file,
              path,
            });
          }
        };
        for (const { key, row } of orderedTableEntries(data as unknown as TableDataRoot)) {
          for (const colName of table.columnNames) {
            const colDef = table.columns[colName]!;
            const val = Object.hasOwn(row, colName) ? row[colName] : undefined;
            if (val === undefined) continue;
            if (colDef.kind === "list") {
              const items = val as readonly unknown[];
              for (let i = 0; i < items.length; i++) {
                addRef(colDef.item, items[i], [key, colName, String(i)]);
              }
            } else {
              addRef(colDef, val, [key, colName]);
            }
          }
        }
        return refs;
      },
      runtimeContent: (data) =>
        runtimeTableContent(table, data as unknown as TableDataRoot) as unknown as DataValue,
    };
  });
}

export interface CompileProjectTablesOptions {
  readonly messageContracts?: CatalogContract;
  readonly assetPathsByKind?: Readonly<Record<string, readonly string[]>>;
  /** When false (Batch 1 before plugin `runImports`), defers `col.asset` existence validation to `finalizeProjectTablesAssets`. */
  readonly validateAssets?: boolean;
}

/** Ensures every asset kind referenced by `col.asset(kind)` exists as a key (default `[]`) in `assetPathsByKind`. */
function withTableAssetKinds(
  db: DatabaseDef,
  assetPathsByKind: Readonly<Record<string, readonly string[]>> | undefined,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (!assetPathsByKind) return undefined;
  const out: Record<string, readonly string[]> = { ...assetPathsByKind };
  for (const table of db.tableList) {
    for (const colName of table.columnNames) {
      const colDef = table.columns[colName]!;
      const kind =
        colDef.kind === "asset"
          ? colDef.assetKind
          : colDef.kind === "list" && colDef.item.kind === "asset"
            ? colDef.item.assetKind
            : undefined;
      if (kind !== undefined && !Object.hasOwn(out, kind)) out[kind] = [];
    }
  }
  return out;
}

export interface CompiledProjectTables {
  readonly db: DatabaseDef;
  readonly dir: string;
  readonly dataByTable: Readonly<Record<string, TableDataRoot>>;
  /** Pure contract `.takten/tables.ts` (zero `defaultRows`). */
  readonly tablesTs: string;
  /** Host-wiring-only `.takten/tables.data.ts`. */
  readonly tablesDataTs: string;
  /** Compiled `@table/<name>.json` payloads for subpackage tables. */
  readonly compiledSubpackages: ReadonlyMap<string, string>;
  /** Canonical runtime row arrays keyed by table name (for `runContentHash`). */
  readonly runtimeTables: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  /** Canonical frozen `MainTableSnapshot` for main-package tables (for host/PlayRun/EditView). */
  readonly mainSnapshot: MainTableSnapshot;
  readonly bridgeContractHash: string;
  readonly managedFiles: readonly string[];
}

export async function compileProjectTables(
  project: Project,
  options: CompileProjectTablesOptions = {},
): Promise<CompiledProjectTables | undefined> {
  const db = await loadTablesDatabase(project);
  if (!db) return undefined;

  const dir = (project.config.tables?.dir ?? db.dir).replace(/^\/+|\/+$/g, "");
  const subpackages = tablesInSubpackages(project);
  const tableNames = new Set(db.tableList.map((t) => t.name));

  for (const [tableName, subpkg] of Object.entries(subpackages)) {
    if (!tableNames.has(tableName)) {
      throw new ProblemError(
        `[tables] takten.json: subpackage "${subpkg}" names unknown table "${tableName}"`,
        [
          {
            severity: "error",
            code: "project",
            file: "takten.json",
            path: `/subpackages/${subpkg}/tables`,
            message: `subpackage "${subpkg}" names unknown table "${tableName}"`,
          },
        ],
      );
    }
  }

  const dataByTable: Record<string, TableDataRoot> = {};
  const filesByTable: Record<string, string> = {};
  const managedFiles: string[] = [];
  const parseProblems: TableProblem[] = [];

  for (const table of db.tableList) {
    const relFile = posix.normalize(`${dir}/${table.name}.csv`);
    filesByTable[table.name] = relFile;
    managedFiles.push(relFile);
    const absFile = resolveInsideProject(project, relFile, "tables");
    const file = Bun.file(absFile);
    if (!(await file.exists())) {
      parseProblems.push({
        severity: "error",
        code: "tables",
        table: table.name,
        file: relFile,
        path: table.name,
        message: `[table "${table.name}"]: table CSV "${relFile}" does not exist`,
      });
      continue;
    }
    try {
      const text = await file.text();
      dataByTable[table.name] = parseTableCsvToData(table, text, relFile);
    } catch (error) {
      if (error instanceof TableValidationError) {
        for (const issue of error.issues) {
          parseProblems.push(formatTableProblem(issue));
        }
      } else {
        throw error;
      }
    }
  }

  if (parseProblems.length > 0) {
    throw new ProblemError(
      `[tables] CSV validation failed:\n${parseProblems.map((p) => `${p.file}: ${p.message}`).join("\n")}`,
      parseProblems,
    );
  }

  const normalizedAssetPaths = withTableAssetKinds(db, options.assetPathsByKind);
  const shouldValidateAssets = options.validateAssets !== false;
  const assetsByKindSet =
    shouldValidateAssets && normalizedAssetPaths
      ? Object.fromEntries(
          Object.entries(normalizedAssetPaths).map(([kind, paths]) => [kind, new Set(paths)]),
        )
      : undefined;

  const issues = validateDatabase(db, dataByTable, {
    dir,
    filesByTable,
    ...(options.messageContracts !== undefined && { messageContracts: options.messageContracts }),
    ...(assetsByKindSet !== undefined && { assets: assetsByKindSet }),
  });
  if (issues.length > 0) {
    const problems = issues.map(formatTableProblem);
    throw new ProblemError(
      `[tables] database validation failed:\n${problems.map((p) => `${p.file}${p.path ? ` (${p.path})` : ""}: ${p.message}`).join("\n")}`,
      problems,
    );
  }

  const generated = generateTablesModules(db, dataByTable, {
    subpackages,
    ...(options.messageContracts !== undefined && { messageContracts: options.messageContracts }),
    ...(normalizedAssetPaths !== undefined && { assetPathsByKind: normalizedAssetPaths }),
  });

  const compiledSubpackages = new Map<string, string>();
  for (const [path, payload] of Object.entries(generated.subpackagePayloads)) {
    compiledSubpackages.set(path, JSON.stringify(payload));
  }

  const runtimeTables: Record<string, readonly Readonly<Record<string, unknown>>[]> = {};
  for (const table of db.tableList) {
    runtimeTables[table.name] = runtimeTableContent(table, dataByTable[table.name]!);
  }
  const mainSnapshot = buildDatabaseMainSnapshot(db, runtimeTables, { subpackages });

  return {
    db,
    dir,
    dataByTable,
    tablesTs: generated.tablesTs,
    tablesDataTs: generated.tablesDataTs,
    compiledSubpackages,
    runtimeTables,
    mainSnapshot,
    bridgeContractHash: generated.bridgeContractHash,
    managedFiles: managedFiles.sort(),
  };
}

/**
 * Runs post-import `col.asset` existence validation and regenerates `.takten/tables.ts` + subpackage payloads
 * against the complete post-`runImports` asset inventory.
 */
export function finalizeProjectTablesAssets(
  project: Project,
  compiled: CompiledProjectTables,
  options: {
    readonly messageContracts?: CatalogContract;
    readonly assetPathsByKind: Readonly<Record<string, readonly string[]>>;
  },
): CompiledProjectTables {
  const normalizedAssetPaths = withTableAssetKinds(compiled.db, options.assetPathsByKind)!;
  const assetsByKindSet = Object.fromEntries(
    Object.entries(normalizedAssetPaths).map(([kind, paths]) => [kind, new Set(paths)]),
  );
  const issues = validateDatabase(compiled.db, compiled.dataByTable, {
    dir: compiled.dir,
    ...(options.messageContracts !== undefined && { messageContracts: options.messageContracts }),
    assets: assetsByKindSet,
  });
  if (issues.length > 0) {
    const problems = issues.map(formatTableProblem);
    throw new ProblemError(
      `[tables] database validation failed:\n${problems.map((p) => `${p.file}${p.path ? ` (${p.path})` : ""}: ${p.message}`).join("\n")}`,
      problems,
    );
  }
  const subpackages = tablesInSubpackages(project);
  const generated = generateTablesModules(compiled.db, compiled.dataByTable, {
    subpackages,
    ...(options.messageContracts !== undefined && { messageContracts: options.messageContracts }),
    assetPathsByKind: normalizedAssetPaths,
  });
  const compiledSubpackages = new Map<string, string>();
  for (const [path, payload] of Object.entries(generated.subpackagePayloads)) {
    compiledSubpackages.set(path, JSON.stringify(payload));
  }
  const mainSnapshot = buildDatabaseMainSnapshot(compiled.db, compiled.runtimeTables, {
    subpackages,
  });
  return {
    ...compiled,
    tablesTs: generated.tablesTs,
    tablesDataTs: generated.tablesDataTs,
    compiledSubpackages,
    mainSnapshot,
    bridgeContractHash: generated.bridgeContractHash,
  };
}
