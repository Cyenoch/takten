import { Database } from "bun:sqlite";

import type { LeaderboardEntry, MemoryCacheSnapshot } from "../../../server/src/cache/index";
import {
  diffObjectStoreSnapshots,
  type MemoryObjectStoreSnapshot,
  type ObjectMetadata,
  type ObjectStoreSnapshotDiff,
} from "../../../server/src/storage/index";

export const DEFAULT_INSPECT_MAX_TABLES = 64;
export const DEFAULT_INSPECT_MAX_ROWS_PER_TABLE = 500;
export const DEFAULT_INSPECT_MAX_CELL_CHARS = 512;
export const DEFAULT_INSPECT_MAX_TOTAL_BYTES = 1024 * 1024;
export const DEFAULT_INSPECT_MAX_CACHE_ENTRIES = 500;
export const DEFAULT_INSPECT_MAX_LEADERBOARD_BOARDS = 32;
export const DEFAULT_INSPECT_MAX_LEADERBOARD_ENTRIES = 200;
export const DEFAULT_INSPECT_MAX_OBJECT_ENTRIES = 500;

export interface InspectRow {
  readonly key: string;
  readonly values: Readonly<Record<string, unknown>>;
}

export interface InspectTableView {
  readonly name: string;
  readonly columns: readonly string[];
  readonly primaryKey: readonly string[];
  readonly rows: readonly InspectRow[];
  readonly totalRows: number;
  readonly truncated: boolean;
}

export interface InspectRowModification {
  readonly key: string;
  readonly before: Readonly<Record<string, unknown>>;
  readonly after: Readonly<Record<string, unknown>>;
  readonly changedColumns: readonly string[];
}

export interface InspectTableDiff {
  readonly table: string;
  readonly added: readonly {
    readonly key: string;
    readonly row: Readonly<Record<string, unknown>>;
  }[];
  readonly modified: readonly InspectRowModification[];
  readonly removed: readonly {
    readonly key: string;
    readonly row: Readonly<Record<string, unknown>>;
  }[];
}

export interface InspectKvEntry {
  readonly key: string;
  readonly value: string;
  readonly remainingTtlMs: number | null;
}

export interface InspectLockEntry {
  readonly key: string;
  readonly token: string;
  readonly remainingTtlMs: number;
}

export interface InspectLeaderboardView {
  readonly board: string;
  readonly entries: readonly LeaderboardEntry[];
}

export interface InspectStepResult {
  readonly _tag: "InspectStep";
  readonly dbCheckpointId: number;
  readonly prevCheckpointId?: number;
  readonly step: number;
  readonly sqlite: {
    readonly tables: readonly InspectTableView[];
    readonly diffs: readonly InspectTableDiff[];
    readonly truncated: boolean;
  };
  readonly cache: {
    readonly kv: readonly InspectKvEntry[];
    readonly locks: readonly InspectLockEntry[];
    readonly leaderboards: readonly InspectLeaderboardView[];
    readonly truncated?: boolean;
  };
  readonly objectStore: {
    readonly entries: readonly ObjectMetadata[];
    readonly uniqueBlobCount: number;
    readonly totalLogicalBytes: number;
    readonly totalDeduplicatedBytes: number;
    readonly diff: ObjectStoreSnapshotDiff;
    readonly truncated?: boolean;
  };
}

export interface InspectLimits {
  readonly maxTables?: number;
  readonly maxRowsPerTable?: number;
  readonly maxCellChars?: number;
  readonly maxTotalBytes?: number;
  readonly maxCacheEntries?: number;
  readonly maxObjectEntries?: number;
}

export interface ResolvedInspectLimits {
  readonly maxTables: number;
  readonly maxRowsPerTable: number;
  readonly maxCellChars: number;
  readonly maxTotalBytes: number;
  readonly maxCacheEntries: number;
  readonly maxObjectEntries: number;
}

export interface TableRowSnapshot {
  readonly name: string;
  readonly columns: readonly string[];
  readonly primaryKey: readonly string[];
  readonly rows: readonly InspectRow[];
  readonly rowMap: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
  readonly totalRows: number;
  readonly truncated: boolean;
}

export interface SqliteTablesSnapshot {
  readonly tables: readonly TableRowSnapshot[];
  readonly tableMap: ReadonlyMap<string, TableRowSnapshot>;
  readonly truncated: boolean;
}

export const EMPTY_TABLES_SNAPSHOT: SqliteTablesSnapshot = {
  tables: [],
  tableMap: new Map(),
  truncated: false,
};

export const EMPTY_OBJECT_SNAPSHOT: MemoryObjectStoreSnapshot = {
  entries: new Map(),
  blobs: new Map(),
};

export function resolveInspectLimits(limits?: InspectLimits): ResolvedInspectLimits {
  return {
    maxTables: limits?.maxTables ?? DEFAULT_INSPECT_MAX_TABLES,
    maxRowsPerTable: limits?.maxRowsPerTable ?? DEFAULT_INSPECT_MAX_ROWS_PER_TABLE,
    maxCellChars: limits?.maxCellChars ?? DEFAULT_INSPECT_MAX_CELL_CHARS,
    maxTotalBytes: limits?.maxTotalBytes ?? DEFAULT_INSPECT_MAX_TOTAL_BYTES,
    maxCacheEntries: limits?.maxCacheEntries ?? DEFAULT_INSPECT_MAX_CACHE_ENTRIES,
    maxObjectEntries: limits?.maxObjectEntries ?? DEFAULT_INSPECT_MAX_OBJECT_ENTRIES,
  };
}

function quoteSqlIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function kvSnapshotsEqual(
  a: MemoryCacheSnapshot["kv"],
  b: MemoryCacheSnapshot["kv"],
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, va] of a) {
    const vb = b.get(k);
    if (!vb || va.value !== vb.value || va.remainingTtlMs !== vb.remainingTtlMs) return false;
  }
  return true;
}

export function lockSnapshotsEqual(
  a: MemoryCacheSnapshot["locks"],
  b: MemoryCacheSnapshot["locks"],
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, va] of a) {
    const vb = b.get(k);
    if (!vb || va.token !== vb.token || va.remainingTtlMs !== vb.remainingTtlMs) return false;
  }
  return true;
}

export function leaderboardSnapshotsEqual(
  a: MemoryCacheSnapshot["leaderboards"],
  b: MemoryCacheSnapshot["leaderboards"],
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, ma] of a) {
    const mb = b.get(k);
    if (!mb || ma.size !== mb.size) return false;
    for (const [member, score] of ma) {
      if (mb.get(member) !== score) return false;
    }
  }
  return true;
}

export function cacheSnapshotsEqual(a: MemoryCacheSnapshot, b: MemoryCacheSnapshot): boolean {
  return (
    kvSnapshotsEqual(a.kv, b.kv) &&
    lockSnapshotsEqual(a.locks, b.locks) &&
    leaderboardSnapshotsEqual(a.leaderboards, b.leaderboards)
  );
}

export function objectSnapshotsEqual(
  a: MemoryObjectStoreSnapshot,
  b: MemoryObjectStoreSnapshot,
): boolean {
  if (a.entries.size !== b.entries.size) return false;
  for (const [k, ma] of a.entries) {
    const mb = b.entries.get(k);
    if (
      !mb ||
      ma.sha256 !== mb.sha256 ||
      ma.contentType !== mb.contentType ||
      ma.byteLength !== mb.byteLength
    ) {
      return false;
    }
  }
  return true;
}

function normalizeSqlValue(value: unknown, maxCellChars: number): unknown {
  if (value === null || value === undefined || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") {
    if (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(value);
    }
    return value.toString();
  }
  if (value instanceof Uint8Array) {
    return `<Blob ${value.byteLength}B>`;
  }
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  return text.length > maxCellChars ? `${text.slice(0, maxCellChars)}…` : text;
}

function rowsEqual(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
  columns: readonly string[],
): string[] {
  const changed: string[] = [];
  for (const col of columns) {
    if (!Object.is(a[col], b[col])) {
      changed.push(col);
    }
  }
  return changed;
}

/** Extracts bounded SQLite tables & normalized rows using UTF-8 byte budgeting and early outer-loop cutoff. */
export function extractSqliteTables(
  bytes: Uint8Array,
  limits: ResolvedInspectLimits,
): SqliteTablesSnapshot {
  const db = Database.deserialize(bytes, { strict: true, safeIntegers: true });
  try {
    const tableRows = db
      .query<{ readonly name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();

    let totalTruncated = tableRows.length > limits.maxTables;
    let totalBytes = 0;
    let byteBudgetReached = false;
    const tables: TableRowSnapshot[] = [];
    const tableMap = new Map<string, TableRowSnapshot>();

    for (const { name } of tableRows.slice(0, limits.maxTables)) {
      if (byteBudgetReached) {
        totalTruncated = true;
        break;
      }
      const ident = quoteSqlIdent(name);
      const colInfos = db
        .query<{ readonly name: string; readonly pk: number | bigint }, []>(
          `PRAGMA table_info(${ident})`,
        )
        .all();
      const columns = colInfos.map((c) => c.name);
      const primaryKey = colInfos
        .filter((c) => Number(c.pk) > 0)
        .sort((a, b) => Number(a.pk) - Number(b.pk))
        .map((c) => c.name);

      const countRow = db
        .query<{ readonly cnt: number | bigint }, []>(`SELECT count(*) AS cnt FROM ${ident}`)
        .get();
      const totalRows = Number(countRow?.cnt ?? 0);

      let rawRows: Record<string, unknown>[];
      let hasRowid = false;
      try {
        rawRows = db
          .query<Record<string, unknown>, []>(
            `SELECT rowid AS __takten_rowid__, * FROM ${ident} LIMIT ${limits.maxRowsPerTable + 1}`,
          )
          .all();
        hasRowid = true;
      } catch {
        rawRows = db
          .query<Record<string, unknown>, []>(
            `SELECT * FROM ${ident} LIMIT ${limits.maxRowsPerTable + 1}`,
          )
          .all();
      }

      let tableTruncated =
        rawRows.length > limits.maxRowsPerTable || totalRows > limits.maxRowsPerTable;
      const sliced = rawRows.slice(0, limits.maxRowsPerTable);
      const rows: InspectRow[] = [];
      const rowMap = new Map<string, Readonly<Record<string, unknown>>>();

      for (let i = 0; i < sliced.length; i++) {
        const raw = sliced[i]!;
        const values: Record<string, unknown> = {};
        for (const col of columns) {
          values[col] = normalizeSqlValue(raw[col], limits.maxCellChars);
        }
        const key =
          primaryKey.length > 0
            ? primaryKey.map((pk) => JSON.stringify(values[pk])).join("|")
            : hasRowid && raw.__takten_rowid__ !== undefined
              ? `rowid:${String(raw.__takten_rowid__)}`
              : `idx:${i}`;

        const estimatedBytes =
          Buffer.byteLength(JSON.stringify(values), "utf8") + Buffer.byteLength(key, "utf8");
        if (totalBytes + estimatedBytes > limits.maxTotalBytes) {
          tableTruncated = true;
          totalTruncated = true;
          byteBudgetReached = true;
          break;
        }
        totalBytes += estimatedBytes;
        rows.push({ key, values });
        rowMap.set(key, values);
      }

      if (tableTruncated) totalTruncated = true;
      const tableSnap: TableRowSnapshot = {
        name,
        columns,
        primaryKey,
        rows,
        rowMap,
        totalRows,
        truncated: tableTruncated,
      };
      tables.push(tableSnap);
      tableMap.set(name, tableSnap);
    }

    return { tables, tableMap, truncated: totalTruncated };
  } finally {
    db.close(false);
  }
}

export function diffSqliteTables(
  prev: SqliteTablesSnapshot,
  curr: SqliteTablesSnapshot,
): readonly InspectTableDiff[] {
  const names = new Set([...prev.tableMap.keys(), ...curr.tableMap.keys()]);
  const diffs: InspectTableDiff[] = [];

  for (const name of [...names].sort()) {
    const prevTable = prev.tableMap.get(name);
    const currTable = curr.tableMap.get(name);
    const cols = currTable?.columns ?? prevTable?.columns ?? [];
    const added: { readonly key: string; readonly row: Readonly<Record<string, unknown>> }[] = [];
    const modified: InspectRowModification[] = [];
    const removed: { readonly key: string; readonly row: Readonly<Record<string, unknown>> }[] = [];

    if (prevTable && currTable) {
      for (const [key, after] of currTable.rowMap) {
        const before = prevTable.rowMap.get(key);
        if (!before) {
          added.push({ key, row: after });
        } else {
          const changedColumns = rowsEqual(before, after, cols);
          if (changedColumns.length > 0) {
            modified.push({ key, before, after, changedColumns });
          }
        }
      }
      for (const [key, before] of prevTable.rowMap) {
        if (!currTable.rowMap.has(key)) {
          removed.push({ key, row: before });
        }
      }
    } else if (currTable) {
      for (const [key, row] of currTable.rowMap) added.push({ key, row });
    } else if (prevTable) {
      for (const [key, row] of prevTable.rowMap) removed.push({ key, row });
    }

    if (added.length > 0 || modified.length > 0 || removed.length > 0) {
      diffs.push({ table: name, added, modified, removed });
    }
  }

  return diffs;
}

export function inspectCacheSnapshot(
  snapshot: MemoryCacheSnapshot,
  limits: ResolvedInspectLimits,
): InspectStepResult["cache"] {
  let truncated = false;
  const kvEntries = [...snapshot.kv.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (kvEntries.length > limits.maxCacheEntries) truncated = true;
  const kv: InspectKvEntry[] = kvEntries.slice(0, limits.maxCacheEntries).map(([key, entry]) => ({
    key,
    value:
      entry.value.length > limits.maxCellChars
        ? `${entry.value.slice(0, limits.maxCellChars)}…`
        : entry.value,
    remainingTtlMs: entry.remainingTtlMs ?? null,
  }));

  const lockEntries = [...snapshot.locks.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (lockEntries.length > limits.maxCacheEntries) truncated = true;
  const locks: InspectLockEntry[] = lockEntries
    .slice(0, limits.maxCacheEntries)
    .map(([key, entry]) => ({
      key,
      token: entry.token,
      remainingTtlMs: entry.remainingTtlMs,
    }));

  const lbBoards = [...snapshot.leaderboards.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (lbBoards.length > DEFAULT_INSPECT_MAX_LEADERBOARD_BOARDS) truncated = true;
  const leaderboards: InspectLeaderboardView[] = lbBoards
    .slice(0, DEFAULT_INSPECT_MAX_LEADERBOARD_BOARDS)
    .map(([board, members]) => {
      const sorted = [...members.entries()].sort((a, b) =>
        b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
      );
      if (sorted.length > DEFAULT_INSPECT_MAX_LEADERBOARD_ENTRIES) truncated = true;
      return {
        board,
        entries: sorted
          .slice(0, DEFAULT_INSPECT_MAX_LEADERBOARD_ENTRIES)
          .map(([member, score], idx) => ({ member, score, rank: idx + 1 })),
      };
    });

  return { kv, locks, leaderboards, ...(truncated ? { truncated: true } : {}) };
}

export function inspectObjectSnapshot(
  curr: MemoryObjectStoreSnapshot,
  prev: MemoryObjectStoreSnapshot,
  limits: ResolvedInspectLimits,
): InspectStepResult["objectStore"] {
  const sorted = [...curr.entries.values()].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  const truncated = sorted.length > limits.maxObjectEntries;
  const entries = sorted.slice(0, limits.maxObjectEntries);
  let totalLogicalBytes = 0;
  for (const entry of sorted) totalLogicalBytes += entry.byteLength;
  let totalDeduplicatedBytes = 0;
  for (const blob of curr.blobs.values()) totalDeduplicatedBytes += blob.byteLength;
  const rawDiff = diffObjectStoreSnapshots(prev, curr);
  const diffTruncated =
    rawDiff.added.length > limits.maxObjectEntries ||
    rawDiff.removed.length > limits.maxObjectEntries ||
    rawDiff.modified.length > limits.maxObjectEntries;
  const diff: ObjectStoreSnapshotDiff = {
    added: rawDiff.added.slice(0, limits.maxObjectEntries),
    removed: rawDiff.removed.slice(0, limits.maxObjectEntries),
    modified: rawDiff.modified.slice(0, limits.maxObjectEntries),
  };
  return {
    entries,
    uniqueBlobCount: curr.blobs.size,
    totalLogicalBytes,
    totalDeduplicatedBytes,
    diff,
    ...(truncated || diffTruncated ? { truncated: true } : {}),
  };
}
