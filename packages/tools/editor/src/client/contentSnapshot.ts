import type { DataRoot, DataSet } from "@takten/commands";
import type { CompactCatalog } from "@takten/i18n";
import { compileCatalog } from "@takten/i18n/compiler";
import {
  buildMainTableEntrySnapshot,
  extractTableRowIds,
  type MainTableAddressingSpec,
  type MainTableSnapshot,
} from "@takten/tables";

import type { ContentMeta, EditorContentSnapshot, TableMeta } from "../contentTypes";

export { EMPTY_CONTENT_SNAPSHOT, type EditorContentSnapshot } from "../contentTypes";

/**
 * Immutable data snapshot frozen at `PlayRun.open` so a running game instance is completely
 * isolated from live `EditView` edits and mid-play saves, while `runHashes` computes its
 * `tables` and `messages` digests from the exact same frozen object.
 */
export interface RunDataSnapshot {
  readonly bridgeContractHash: string;
  readonly mainTables: MainTableSnapshot;
  /** Combined `@table/*.json` and `@locale/*.json` text payloads served via `createPlatform`. */
  readonly dataFiles: Readonly<Record<string, string>>;
  /** Subpackage mapping passed to `createPlatform` for `@table/*` and `@locale/*`. */
  readonly subpackages: Readonly<Record<string, string>>;
  /** Subpackage mapping passed to `PlayRun` for loose assets. */
  readonly assetSubpackages: Readonly<Record<string, string>>;
  /** Subpackage mapping passed to `PlayRun` for deferred scenes keyed by scene file. */
  readonly sceneSubpackages: Readonly<Record<string, string>>;
  readonly runtimeTables: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  readonly sourceLocale: string | null;
  readonly sourceCatalog: CompactCatalog | null;
  readonly localeCatalogs: Readonly<Record<string, CompactCatalog>>;
  readonly runtimeMessages: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

function deepCloneFreeze<T>(value: T): T {
  const cloned = structuredClone(value);
  const freezeRec = (node: unknown): void => {
    if (node === null || typeof node !== "object" || Object.isFrozen(node)) return;
    Object.freeze(node);
    if (Array.isArray(node)) {
      for (const item of node) freezeRec(item);
    } else {
      for (const item of Object.values(node as Record<string, unknown>)) freezeRec(item);
    }
  };
  freezeRec(cloned);
  return cloned;
}

/** Freezes an `EditorContentSnapshot` into a deeply immutable `RunDataSnapshot` for one `PlayRun`. */
export function freezeRunDataSnapshot(snapshot: EditorContentSnapshot): RunDataSnapshot {
  const dataFiles: Record<string, string> = {
    ...snapshot.subpackageTables,
    ...snapshot.localePayloads,
  };
  return deepCloneFreeze<RunDataSnapshot>({
    bridgeContractHash: snapshot.bridgeContractHash,
    mainTables: snapshot.mainTables,
    dataFiles,
    subpackages: { ...snapshot.subpackages },
    assetSubpackages: { ...snapshot.assetSubpackages },
    sceneSubpackages: { ...snapshot.sceneSubpackages },
    runtimeTables: snapshot.runtimeTables,
    sourceLocale: snapshot.sourceLocale,
    sourceCatalog: snapshot.sourceCatalog,
    localeCatalogs: snapshot.localeCatalogs,
    runtimeMessages: snapshot.runtimeMessages,
  });
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

export interface LiveMainTableState {
  readonly mainTables: MainTableSnapshot;
  /** Explicit `$row`-sorted row ID order per main table so JS `Object.keys` never reorders numeric keys (`"10"` before `"2"`). */
  readonly mainOrder: Readonly<Record<string, readonly string[]>>;
}

const DEFAULT_MAIN_ADDRESSING: MainTableAddressingSpec = {
  kind: "key",
  column: "id",
  keyType: "string",
};
const STRICT_INT_KEY_RE = /^-?(?:0|[1-9]\d*)$/;

function addressingOf(table: TableMeta): MainTableAddressingSpec {
  return table.mode ?? DEFAULT_MAIN_ADDRESSING;
}

/**
 * Strips editor-only `$row` and `devNote` columns from live session table `DataRoot`s,
 * returning both a fresh `MainTableSnapshot` and explicit `$row`-ordered row ID lists for
 * `EditView`'s per-App `Tables` layer (`tablesPlugin({ mainData, mainOrder, liveEdit: true })`).
 */
export function buildLiveMainTableState(
  saved: MainTableSnapshot,
  meta: ContentMeta,
  data: DataSet,
  runtimeTables?: EditorContentSnapshot["runtimeTables"],
): LiveMainTableState {
  const tableByFile = new Map<string, TableMeta>();
  for (const table of meta.tables) {
    if (table.subpackage === null) tableByFile.set(table.file, table);
  }
  const mainTables: Record<string, Readonly<Record<string, unknown>>> = { ...saved };
  const mainOrder: Record<string, readonly string[]> = {};
  if (runtimeTables) {
    for (const table of meta.tables) {
      if (table.subpackage !== null) continue;
      const rows = getOwn(runtimeTables, table.name);
      if (!rows) continue;
      setOwn(mainOrder, table.name, extractTableRowIds(addressingOf(table), rows, table.name));
    }
  }
  for (const [file, table] of tableByFile) {
    const liveRoot = data.get(file);
    if (!isPlainRecord(liveRoot)) continue;
    const mode = addressingOf(table);
    const devNoteCols = new Set(
      table.columns.filter((col) => col.isDevNote === true).map((col) => col.name),
    );
    // Rebuild strictly from `liveRoot` sorted by `$row` ascending so row deletions and row moves
    // take effect immediately in `EditView`'s `Tables` (`liveEdit: true`) preview.
    const entries: [string, Readonly<Record<string, unknown>>][] = [];
    for (const [rowId, rawRow] of Object.entries(liveRoot)) {
      if (isPlainRecord(rawRow)) entries.push([rowId, rawRow]);
    }
    entries.sort(([idA, rowA], [idB, rowB]) => {
      const orderA = typeof rowA["$row"] === "number" ? rowA["$row"] : Number.POSITIVE_INFINITY;
      const orderB = typeof rowB["$row"] === "number" ? rowB["$row"] : Number.POSITIVE_INFINITY;
      if (orderA !== orderB) return orderA - orderB;
      return idA < idB ? -1 : idA > idB ? 1 : 0;
    });
    const runtimeRows: Readonly<Record<string, unknown>>[] = [];
    const orderedIds: string[] = [];
    for (const [rowId, rawRow] of entries) {
      if (mode.kind !== "groupBy") orderedIds.push(rowId);
      const runtimeRow: Record<string, unknown> = {};
      for (const [colName, cell] of Object.entries(rawRow)) {
        if (colName === "$row" || devNoteCols.has(colName)) continue;
        setOwn(runtimeRow, colName, cell);
      }
      if (mode.kind === "key" && !Object.hasOwn(runtimeRow, mode.column)) {
        if (mode.keyType === "int" && STRICT_INT_KEY_RE.test(rowId)) {
          const parsed = Number(rowId);
          setOwn(runtimeRow, mode.column, Number.isSafeInteger(parsed) ? parsed : rowId);
        } else {
          setOwn(runtimeRow, mode.column, rowId);
        }
      } else if (mode.kind === "constants" && !Object.hasOwn(runtimeRow, mode.keyColumn)) {
        setOwn(runtimeRow, mode.keyColumn, rowId);
      }
      runtimeRows.push(runtimeRow);
    }
    setOwn(
      mainTables,
      table.name,
      buildMainTableEntrySnapshot(mode, runtimeRows, table.name) as Readonly<
        Record<string, unknown>
      >,
    );
    setOwn(mainOrder, table.name, orderedIds);
  }
  return { mainTables, mainOrder };
}

/**
 * Strips editor-only `$row` and `devNote` columns from a live session table `DataRoot`,
 * returning a fresh `MainTableSnapshot` for `EditView`'s per-App `Tables` layer.
 */
export function buildLiveMainTables(
  saved: MainTableSnapshot,
  meta: ContentMeta,
  data: DataSet,
): MainTableSnapshot {
  return buildLiveMainTableState(saved, meta, data).mainTables;
}

export type LiveLocaleCompileResult =
  | { readonly ok: true; readonly catalog: CompactCatalog }
  | { readonly ok: false; readonly error: string };

/**
 * Compiles a live `.messages` session `DataRoot` into a precompiled `CompactCatalog`
 * for `EditView`'s per-App `I18n.replaceCatalog(locale, catalog)` preview, preserving the
 * exact error message when the draft is malformed or contains invalid ICU syntax.
 */
export function compileLiveLocaleCatalogResult(
  content: DataRoot,
  isSource: boolean,
): LiveLocaleCompileResult {
  if (!isPlainRecord(content)) {
    return { ok: false, error: "message catalog root must be an object" };
  }
  const raw: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(content)) {
    if (typeof value !== "string") {
      return { ok: false, error: `message "${key}" must be a string` };
    }
    raw[key] = value;
  }
  try {
    return { ok: true, catalog: compileCatalog(raw, { stripEmpty: !isSource }) };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

/**
 * Compiles a live `.messages` session `DataRoot` into a precompiled `CompactCatalog`
 * for `EditView`'s per-App `I18n.replaceCatalog(locale, catalog)` preview.
 * Returns null if the catalog is not a valid string record or contains invalid ICU syntax.
 */
export function compileLiveLocaleCatalog(
  content: DataRoot,
  isSource: boolean,
): CompactCatalog | null {
  const result = compileLiveLocaleCatalogResult(content, isSource);
  return result.ok ? result.catalog : null;
}

/** Returns unsaved files that are managed CSV tables or i18n catalogs. */
export function unsavedContentFiles(
  unsaved: readonly string[],
  meta: ContentMeta,
): readonly string[] {
  const managed = new Set<string>();
  for (const table of meta.tables) managed.add(table.file);
  if (meta.i18n) {
    managed.add(meta.i18n.sourceFile);
    for (const file of Object.values(meta.i18n.files)) managed.add(file);
    for (const overlays of Object.values(meta.i18n.targetOverlays)) {
      for (const file of Object.values(overlays)) managed.add(file);
    }
  }
  return unsaved.filter((file) => managed.has(file));
}
