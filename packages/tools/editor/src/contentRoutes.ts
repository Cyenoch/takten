import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import {
  compileProjectI18n,
  compileProjectTables,
  formatTableProblem,
  loadTablesDatabase,
  localeDataPath,
  localesInSubpackages,
  managedLocaleFiles,
  scanAssets,
  tableDataPath,
  tablesInSubpackages,
  type CompiledProjectI18n,
  type CompiledProjectTables,
  type LoadedAuthoring,
} from "@takten/build";
import type { CompactCatalog } from "@takten/i18n";
import { compileCatalog } from "@takten/i18n/compiler";
import { DocumentError } from "@takten/scene";
import { findSession, lockProject, ProjectFiles, type SessionAddress } from "@takten/session";
import {
  buildMainTableEntrySnapshot,
  extractTableRowIds,
  resolveMainTableAddressing,
  type MainTableSnapshot,
} from "@takten/tables";
import {
  resolveConstantEntrySpec,
  TableValidationError,
  type AnyColumnDef,
  type AnyTableDef,
} from "@takten/tables/schema";
import {
  checkProjectPath,
  matchesAny,
  ProblemError,
  type Problem,
  type Project,
} from "@takten/tools-host";
import type { ReferenceScanContext } from "@takten/tools-host/lsp";
import { Result, Schema } from "effect";

import {
  EMPTY_CONTENT_META,
  EMPTY_CONTENT_SNAPSHOT,
  type ContentMeta,
  type DataRepairFile,
  type DataRepairSaveFile,
  type DataRepairState,
  type EditorContentSnapshot,
  type I18nMeta,
  type TableColumnMeta,
  type TableListItemMeta,
  type TableMeta,
} from "./contentTypes";

const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function getOwn<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function setOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function toColumnMeta(name: string, col: AnyColumnDef): TableColumnMeta {
  const item = col.kind === "list" ? col.item : undefined;
  const enumValues =
    col.kind === "enum" ? [...col.values] : item?.kind === "enum" ? [...item.values] : undefined;
  const refTable =
    col.kind === "ref" ? col.target().name : item?.kind === "ref" ? item.target().name : undefined;
  const assetKind =
    col.kind === "asset" ? col.assetKind : item?.kind === "asset" ? item.assetKind : undefined;
  const messageParams =
    col.kind === "message"
      ? col.messageParams
      : item?.kind === "message"
        ? item.messageParams
        : undefined;
  const min =
    col.kind === "int" || col.kind === "num" || col.kind === "ratio" ? col.min : undefined;
  const max =
    col.kind === "int" || col.kind === "num" || col.kind === "ratio" ? col.max : undefined;
  let itemMeta: TableListItemMeta | undefined;
  if (item) {
    const itemMin =
      item.kind === "int" || item.kind === "num" || item.kind === "ratio" ? item.min : undefined;
    const itemMax =
      item.kind === "int" || item.kind === "num" || item.kind === "ratio" ? item.max : undefined;
    itemMeta = {
      kind: item.kind,
      ...(itemMin !== undefined && { min: itemMin }),
      ...(itemMax !== undefined && { max: itemMax }),
      ...(item.kind === "enum" && { enumValues: [...item.values] }),
      ...(item.kind === "ref" && { refTable: item.target().name }),
      ...(item.kind === "asset" && { assetKind: item.assetKind }),
    };
  }
  return {
    name,
    kind: col.kind,
    optional: col.optional,
    ...(col.title !== undefined && { title: col.title }),
    ...(col.description !== undefined && { description: col.description }),
    ...(enumValues !== undefined && { enumValues }),
    ...(refTable !== undefined && { refTable }),
    ...(assetKind !== undefined && { assetKind }),
    ...(messageParams !== undefined && { messageParams }),
    ...(min !== undefined && { min }),
    ...(max !== undefined && { max }),
    ...(col.kind === "devNote" && { isDevNote: true }),
    ...(col.onlyFor !== undefined && {
      onlyFor: {
        column: col.onlyFor.column,
        values: [...col.onlyFor.values],
        ...(col.onlyFor.required !== undefined && { required: col.onlyFor.required }),
      },
    }),
    ...(itemMeta !== undefined && { item: itemMeta }),
  };
}

export function buildI18nMeta(project: Project): I18nMeta | null {
  const i18n = project.config.i18n;
  if (!i18n) return null;
  const dir = i18n.dir.replace(/^\/+|\/+$/g, "");
  const sourceFile = posix.normalize(`${dir}/${i18n.source}.messages`);
  const files: Record<string, string> = { [i18n.source]: sourceFile };
  for (const locale of i18n.locales) {
    files[locale] = posix.normalize(`${dir}/${locale}.messages`);
  }
  const targetOverlays: Record<string, Record<string, string>> = {};
  for (const [target, map] of Object.entries(i18n.targetOverlays ?? {})) {
    if (!map) continue;
    const normalized: Record<string, string> = {};
    for (const [locale, rel] of Object.entries(map)) {
      normalized[locale] = posix.normalize(rel);
    }
    targetOverlays[target] = normalized;
  }
  return {
    dir,
    source: i18n.source,
    sourceFile,
    locales: [...i18n.locales],
    files,
    targetOverlays,
  };
}

function validateConstantsRuntimeRows(
  table: AnyTableDef,
  rows: readonly Readonly<Record<string, unknown>>[],
): void {
  if (table.mode.kind !== "constants") return;
  const { keyColumn, valueColumn, typeColumn, entries } = table.mode;
  const seenKeys = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const key = row[keyColumn] as string;
    seenKeys.add(key);
    const rawUnit =
      typeColumn !== undefined && Object.hasOwn(row, typeColumn) ? row[typeColumn] : undefined;
    const rowUnit = typeof rawUnit === "string" ? rawUnit : undefined;
    if (typeColumn !== undefined && (rowUnit === undefined || rowUnit === "")) {
      throw new Error(
        `[tables] constants table "${table.name}" row "${key}" is missing "${typeColumn}"`,
      );
    }
    if (
      typeColumn !== undefined &&
      table.mode.units !== undefined &&
      !Object.hasOwn(table.mode.units, rowUnit!)
    ) {
      throw new Error(
        `[tables] constants table "${table.name}" constant "${key}" has unknown ${typeColumn} "${rowUnit}"`,
      );
    }
    const spec = resolveConstantEntrySpec(table.mode, key, rowUnit);
    if (!spec.keyAllowed) {
      throw new Error(
        `[tables] constants table "${table.name}" contains undeclared constant "${key}"`,
      );
    }
    if (
      typeColumn !== undefined &&
      spec.expectedUnit !== undefined &&
      rowUnit !== spec.expectedUnit
    ) {
      throw new Error(
        `[tables] constants table "${table.name}" constant "${key}" expected ${typeColumn}="${spec.expectedUnit}", got "${rowUnit}"`,
      );
    }
    if (!Object.hasOwn(row, valueColumn)) {
      throw new Error(
        `[tables] constants table "${table.name}" constant "${key}" is missing "${valueColumn}"`,
      );
    }
    const val = row[valueColumn];
    if (spec.valueDef !== undefined) {
      const decoded = Schema.decodeUnknownResult(spec.valueDef.valueSchema)(val);
      if (Result.isFailure(decoded)) {
        throw new Error(
          `[tables] constants table "${table.name}" constant "${key}" has invalid "${valueColumn}": ${String(decoded.failure)}`,
        );
      }
    } else if (
      typeof val !== "boolean" &&
      typeof val !== "string" &&
      (typeof val !== "number" || !Number.isFinite(val))
    ) {
      throw new Error(
        `[tables] constants table "${table.name}" constant "${key}" has invalid value ${JSON.stringify(val)}`,
      );
    }
  }
  if (entries) {
    for (const expectedKey of Object.keys(entries)) {
      if (!seenKeys.has(expectedKey)) {
        throw new Error(
          `[tables] constants table "${table.name}" is missing required constant "${expectedKey}"`,
        );
      }
    }
  }
}

export interface ProjectContentState {
  readonly meta: ContentMeta;
  readonly snapshot: EditorContentSnapshot;
  readonly bridgeContractHash: string;
  readonly referenceScanContext: ReferenceScanContext;
}

/**
 * Compiles (or reuses pre-compiled) tables and i18n data for the editor's `/api/content/*`
 * endpoints, ordered `bridgeContractHash`, and `ProjectLsp` reference scan context.
 */
export async function computeProjectContentState(
  project: Project,
  options: {
    readonly i18n?: CompiledProjectI18n | undefined;
    readonly tables?: CompiledProjectTables | undefined;
    readonly authoring?: LoadedAuthoring | undefined;
  } = {},
): Promise<ProjectContentState> {
  const compiledI18n =
    options.i18n !== undefined
      ? options.i18n
      : project.config.i18n
        ? await compileProjectI18n(project, "dev")
        : undefined;
  const compiledTables =
    options.tables !== undefined
      ? options.tables
      : project.config.tables
        ? await compileProjectTables(project, {
            ...(compiledI18n !== undefined && { messageContracts: compiledI18n.contract }),
            validateAssets: false,
          })
        : undefined;

  const tableSubpkgs = tablesInSubpackages(project);
  const localeSubpkgs = localesInSubpackages(project);
  const nameLists = options.authoring?.registry.nameLists ?? {};

  const tablesMeta: TableMeta[] = [];
  let mainTables: MainTableSnapshot = {};
  const subpackageTables: Record<string, string> = {};
  const runtimeTables: Record<string, readonly Readonly<Record<string, unknown>>[]> = {};
  const subpackages: Record<string, string> = {};
  const scanTables: Record<
    string,
    { readonly columns: readonly string[]; readonly rowIds: readonly string[] }
  > = {};
  const managedFiles = new Set<string>();

  if (compiledTables) {
    const knownTableNames = new Set(compiledTables.db.tableList.map((t) => t.name));
    for (const [tableName, subpkg] of Object.entries(tableSubpkgs)) {
      if (!knownTableNames.has(tableName)) {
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
    for (const file of compiledTables.managedFiles) managedFiles.add(file);
    for (const [path, text] of compiledTables.compiledSubpackages) {
      setOwn(subpackageTables, path, text);
    }
    const mainTablesRecord: Record<string, Readonly<Record<string, unknown>>> = {};
    for (const table of compiledTables.db.tableList) {
      const file = posix.normalize(`${compiledTables.dir}/${table.name}.csv`);
      const subpackage = getOwn(tableSubpkgs, table.name) ?? null;
      const rawRows: unknown = Object.hasOwn(compiledTables.runtimeTables, table.name)
        ? compiledTables.runtimeTables[table.name]
        : [];
      if (!Array.isArray(rawRows)) {
        throw new Error(`[tables] runtimeTables["${table.name}"] must be a row array`);
      }
      const rows = rawRows as readonly Readonly<Record<string, unknown>>[];
      const entrySnapshot = buildMainTableEntrySnapshot(table, rows, table.name);
      const frozenRows: readonly Readonly<Record<string, unknown>>[] = Array.isArray(
        entrySnapshot.rows,
      )
        ? entrySnapshot.rows
        : rows;
      validateConstantsRuntimeRows(table, frozenRows);
      setOwn(runtimeTables, table.name, frozenRows);
      const rowIds = extractTableRowIds(table, frozenRows);
      setOwn(scanTables, table.name, {
        columns: [...table.columnNames],
        rowIds,
      });
      if (subpackage === null) {
        setOwn(mainTablesRecord, table.name, entrySnapshot);
      } else {
        const subpkgPath = tableDataPath(table.name);
        if (!Object.hasOwn(subpackageTables, subpkgPath)) {
          throw new Error(
            `[tables] subpackage table "${table.name}" ("${subpkgPath}") is missing compiled subpackage payload`,
          );
        }
        setOwn(subpackages, subpkgPath, subpackage);
      }
      tablesMeta.push({
        name: table.name,
        file,
        subpackage,
        boundToNameList: Object.hasOwn(nameLists, table.name),
        mode: resolveMainTableAddressing(table),
        columns: table.columnNames.map((colName) => toColumnMeta(colName, table.columns[colName]!)),
      });
    }
    mainTables = Object.freeze(mainTablesRecord);
  }

  let sourceLocale: string | null = null;
  let sourceCatalog: CompactCatalog | null = null;
  const localeCatalogs: Record<string, CompactCatalog> = {};
  const localePayloads: Record<string, string> = {};
  const runtimeMessages: Record<string, Readonly<Record<string, string>>> = {};
  const messageKeys: string[] = [];

  if (compiledI18n) {
    for (const file of compiledI18n.managedFiles) managedFiles.add(file);
    sourceLocale = compiledI18n.config.source;
    sourceCatalog = compileCatalog(compiledI18n.effective.effectiveSource, { stripEmpty: false });
    for (const key of Object.keys(compiledI18n.contract).sort(compareKeys)) {
      messageKeys.push(key);
    }
    for (const locale of compiledI18n.config.locales) {
      const effective = getOwn(compiledI18n.effective.effectiveLocales, locale) ?? {};
      setOwn(localeCatalogs, locale, compileCatalog(effective, { stripEmpty: true }));
      const payload = compiledI18n.compiledLocales.get(localeDataPath(locale));
      if (payload !== undefined) setOwn(localePayloads, localeDataPath(locale), payload);
      const subpkg = getOwn(localeSubpkgs, locale);
      if (subpkg !== undefined) setOwn(subpackages, localeDataPath(locale), subpkg);
    }
    for (const [locale, messages] of Object.entries(compiledI18n.runtimeMessages)) {
      runtimeMessages[locale] = messages;
    }
  }

  const bridgeContractHash =
    compiledTables || compiledI18n
      ? sha256(
          JSON.stringify([
            compiledTables?.bridgeContractHash ?? "",
            compiledI18n?.bridgeContractHash ?? "",
          ]),
        )
      : "";

  const meta: ContentMeta = {
    tables: tablesMeta,
    i18n: buildI18nMeta(project),
  };

  const assetSubpackages: Record<string, string> = {};
  const sceneSubpackages: Record<string, string> = {};
  const subpackageEntries = Object.entries(project.config.subpackages);
  if (subpackageEntries.length > 0) {
    for (const { path } of scanAssets(project)) {
      const found = subpackageEntries.find(([, { assets }]) => matchesAny(assets, path));
      if (found) setOwn(assetSubpackages, path, found[0]);
    }
    for (const [name, { scenes }] of subpackageEntries) {
      for (const file of scenes) setOwn(sceneSubpackages, file, name);
    }
  }

  const hasAssetSubpackages = Object.keys(assetSubpackages).length > 0;
  const hasSceneSubpackages = Object.keys(sceneSubpackages).length > 0;
  const snapshot: EditorContentSnapshot =
    compiledTables || compiledI18n || hasAssetSubpackages || hasSceneSubpackages
      ? {
          bridgeContractHash,
          mainTables,
          subpackageTables,
          runtimeTables,
          sourceLocale,
          sourceCatalog,
          localeCatalogs,
          localePayloads,
          runtimeMessages,
          subpackages,
          ...(hasAssetSubpackages ? { assetSubpackages } : {}),
          ...(hasSceneSubpackages ? { sceneSubpackages } : {}),
        }
      : EMPTY_CONTENT_SNAPSHOT;

  return {
    meta,
    snapshot,
    bridgeContractHash,
    referenceScanContext: {
      messageKeys,
      tables: scanTables,
      managedFiles: [...managedFiles].sort(compareKeys),
    },
  };
}

export function emptyProjectContentState(project: Project): ProjectContentState {
  return {
    meta: { tables: EMPTY_CONTENT_META.tables, i18n: buildI18nMeta(project) },
    snapshot: EMPTY_CONTENT_SNAPSHOT,
    bridgeContractHash: "",
    referenceScanContext: { messageKeys: [], tables: {}, managedFiles: [] },
  };
}

/** Whether a cold-start failure should open the standalone `data-repair` mode instead of aborting. */
export function isDataRepairStartupError(project: Project, error: unknown): boolean {
  if (project.config.tables === undefined && project.config.i18n === undefined) return false;
  if (
    error instanceof ProblemError ||
    error instanceof DocumentError ||
    error instanceof TableValidationError
  ) {
    return true;
  }
  if (error instanceof Error) {
    return (
      /has no name with that index/.test(error.message) ||
      error.message.includes("[tables]") ||
      error.message.includes("[i18n]")
    );
  }
  return false;
}

function addManagedRepairPath(
  projectRoot: string,
  out: Map<string, "table" | "i18n">,
  rawPath: string,
  kind: "table" | "i18n",
): void {
  const normalized = posix.normalize(rawPath.replaceAll("\\", "/"));
  if (Result.isFailure(checkProjectPath(projectRoot, normalized, "write"))) {
    return;
  }
  out.set(normalized, kind);
}

/** Lists every managed table CSV and i18n catalog path eligible for `data-repair` editing. */
export async function managedRepairPaths(
  project: Project,
): Promise<ReadonlyMap<string, "table" | "i18n">> {
  const out = new Map<string, "table" | "i18n">();

  if (project.config.tables) {
    const dir = project.config.tables.dir.replace(/^\/+|\/+$/g, "");
    try {
      const db = await loadTablesDatabase(project);
      if (db) {
        for (const table of db.tableList) {
          addManagedRepairPath(project.root, out, `${dir}/${table.name}.csv`, "table");
        }
      }
    } catch {
      // Schema itself may fail to load; still list existing top-level CSV files in `tables.dir`.
    }
    const absDir = join(project.root, dir);
    if (existsSync(absDir)) {
      try {
        for (const entry of readdirSync(absDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith(".csv")) {
            addManagedRepairPath(project.root, out, `${dir}/${entry.name}`, "table");
          }
        }
      } catch {
        // Unreadable directory surfaces in repair reason.
      }
    }
  }

  for (const file of managedLocaleFiles(project)) {
    addManagedRepairPath(project.root, out, file, "i18n");
  }

  return out;
}

function problemsByFileFromError(error: unknown): ReadonlyMap<string, string> {
  const byFile = new Map<string, string[]>();
  const add = (file: string, message: string) => {
    const normalized = posix.normalize(file);
    const list = byFile.get(normalized);
    if (list) list.push(message);
    else byFile.set(normalized, [message]);
  };
  if (error instanceof ProblemError) {
    for (const problem of error.problems) {
      if (problem.file) add(problem.file, problem.message);
    }
  } else if (error instanceof TableValidationError) {
    for (const issue of error.issues) {
      const formatted = formatTableProblem(issue);
      if (formatted.file) add(formatted.file, formatted.message);
    }
  } else if (error instanceof DocumentError) {
    for (const issue of error.issues) {
      add(issue.file, issue.message);
    }
  }
  const out = new Map<string, string>();
  for (const [file, messages] of byFile) out.set(file, messages.join("; "));
  return out;
}

/** Builds the `DataRepairState` payload returned by `GET /api/repair/state` without calling `loadAuthoring`. */
export async function collectDataRepairState(
  project: Project,
  reason: string,
  error?: unknown,
): Promise<DataRepairState> {
  const allowed = await managedRepairPaths(project);
  const projectFiles = await ProjectFiles.open(project.root);
  const errorByFile = error ? problemsByFileFromError(error) : new Map<string, string>();
  const files: DataRepairFile[] = [];

  for (const path of [...allowed.keys()].sort(compareKeys)) {
    const kind = allowed.get(path)!;
    let text: string | null = null;
    let version = "";
    let fileError = errorByFile.get(path);
    try {
      const read = await projectFiles.read(path);
      if (read === null) {
        fileError = fileError ?? "file does not exist on disk";
      } else {
        text = read;
        version = sha256(read);
      }
    } catch (readError) {
      fileError = fileError ?? (readError instanceof Error ? readError.message : String(readError));
    }
    files.push({
      path,
      kind,
      text,
      version,
      ...(fileError !== undefined && { error: fileError }),
    });
  }

  return { active: true, reason, files };
}

/** Raised when `POST /api/repair/save` sees disk content diverge from the client's `expectedText`. */
export class RepairConflictError extends Error {
  constructor(
    readonly files: readonly string[],
    readonly state: DataRepairState,
  ) {
    super(`Files changed on disk before repair save: ${files.join(", ")}`);
  }
}

/** Raised when `POST /api/repair/save` sees an active workbench session already running for this project. */
export class RepairAlreadyRecoveredError extends Error {
  constructor(
    readonly session: SessionAddress,
    readonly state: DataRepairState,
  ) {
    super("An active editor session is already running for this project");
  }
}

/**
 * Atomically verifies every edited managed file against the client's `expectedText` baseline
 * (`null` = missing on disk, `""` = existing empty file) under `@takten/session`'s shared
 * `lockProject` exclusive lock before writing any bytes through `ProjectFiles`.
 * Rejects writes if an active workbench session already exists (`RepairAlreadyRecoveredError`)
 * or if any file drifted on disk (`RepairConflictError`).
 */
export async function saveDataRepairFiles(
  project: Project,
  updates: readonly DataRepairSaveFile[],
  currentReason: string,
  currentError?: unknown,
): Promise<void> {
  const allowed = await managedRepairPaths(project);
  const seenPaths = new Set<string>();
  const seenIdentities = new Set<string>();
  for (const { path } of updates) {
    const normalized = posix.normalize(path.replaceAll("\\", "/"));
    if (normalized !== path || !allowed.has(normalized)) {
      throw new Error(`[repair] "${path}" is not a managed table or i18n file`);
    }
    const policy = checkProjectPath(project.root, normalized, "write");
    if (Result.isFailure(policy)) {
      throw new Error(policy.failure.message);
    }
    if (seenPaths.has(normalized) || seenIdentities.has(policy.success.identityKey)) {
      throw new Error(`[repair] duplicate path "${path}" in repair save`);
    }
    seenPaths.add(normalized);
    seenIdentities.add(policy.success.identityKey);
  }

  const unlock = await lockProject(project.root);
  try {
    // Reject repair writes if another tab/process already brought up a live workbench session.
    const existingSession = await findSession(project.root);
    if (existingSession !== null) {
      const freshState = await collectDataRepairState(project, currentReason, currentError);
      throw new RepairAlreadyRecoveredError(existingSession, freshState);
    }

    const projectFiles = await ProjectFiles.open(project.root);

    // Pre-check every file before writing a single byte so external disk edits are never overwritten.
    const conflicts: string[] = [];
    for (const { path, expectedText } of updates) {
      const onDisk = await projectFiles.read(path);
      if (onDisk !== expectedText) {
        conflicts.push(path);
      }
    }
    if (conflicts.length > 0) {
      const freshState = await collectDataRepairState(project, currentReason, currentError);
      throw new RepairConflictError(conflicts.sort(compareKeys), freshState);
    }

    for (const { path, text, expectedText } of updates) {
      try {
        await projectFiles.write(path, text, expectedText);
      } catch (error) {
        if (error instanceof Error && error.name === "FileChangedError") {
          const freshState = await collectDataRepairState(project, currentReason, currentError);
          throw new RepairConflictError([path], freshState);
        }
        throw error;
      }
    }
  } finally {
    unlock();
  }
}

/** Extracts displayable problems from a `ProblemError`, `TableValidationError`, or `DocumentError` when keeping a live workbench running. */
export function problemsFromDataError(error: unknown): readonly Problem[] | null {
  if (error instanceof ProblemError) return error.problems;
  if (error instanceof TableValidationError) return error.issues.map(formatTableProblem);
  if (error instanceof DocumentError) {
    return error.issues.map((issue) => ({
      severity: "error" as const,
      code: "data",
      file: issue.file,
      ...(issue.path ? { path: issue.path } : {}),
      message: issue.message,
    }));
  }
  return null;
}
