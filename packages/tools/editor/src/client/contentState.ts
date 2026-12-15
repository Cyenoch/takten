import {
  CommandError,
  contentRefsInFiles,
  contentTargetKey,
  findDataKind,
  type ContentRef,
  type ContentTarget,
  type DataAsset,
  type DataKind,
  type DataRoot,
  type DataSet,
  type ExpectedValue,
} from "@takten/commands";
import {
  compareKeys,
  documentKind,
  isObject,
  type ComponentRegistry,
  type DocumentSet,
} from "@takten/scene";
import { RequestError } from "@takten/session/client";
import type {
  CodeRefSite,
  CoverageStatus,
  TableCoverage,
  TsCodeRefSnapshot,
  UnknownCodeReason,
} from "@takten/tools-host/lsp";
import { defaultRangeExtractor, type Range } from "@tanstack/react-virtual";

import type { ContentMeta } from "../contentTypes";
import { useEditor, useSession } from "./hooks";
import { useStore } from "./store";

export {
  EMPTY_CONTENT_META,
  type ContentMeta,
  type DataRepairFile,
  type DataRepairSaveFile,
  type DataRepairSaveResponse,
  type DataRepairState,
  type EditorContentStateResponse,
  type I18nMeta,
  type TableColumnMeta,
  type TableListItemMeta,
  type TableMeta,
} from "../contentTypes";
export type { ContentRef, ContentTarget, CoverageStatus, ExpectedValue };

export interface ContentCodeSite {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly preview: string;
  readonly confidence: "confirmed" | "possible";
}

export interface ContentTargetUsage {
  readonly target: ContentTarget;
  readonly confirmedCode: number;
  readonly possibleCode: number;
  readonly dataRefs: readonly ContentRef[];
  readonly sceneRefs: readonly ContentRef[];
  readonly totalCount: number;
  readonly coverage: CoverageStatus;
  readonly unknownReasons: readonly string[];
  readonly codeSites: readonly ContentCodeSite[];
}

export interface TableColumnUsage {
  readonly table: string;
  readonly column: string;
  readonly confirmedCode: number;
  readonly possibleCode: number;
  readonly totalCount: number;
  readonly coverage: CoverageStatus;
  readonly unknownReasons: readonly string[];
  readonly codeSites: readonly ContentCodeSite[];
}

export interface ContentReferencesState {
  readonly status: CoverageStatus;
  readonly revision: number;
  readonly epoch: number;
  readonly messagesCoverage: CoverageStatus;
  readonly tablesCoverage: Readonly<Record<string, TableCoverage>>;
  readonly unknownReasons: readonly UnknownCodeReason[];
  readonly snapshot: TsCodeRefSnapshot | null;
  readonly byTarget: ReadonlyMap<string, ContentTargetUsage>;
  get(target: ContentTarget): ContentTargetUsage;
  getColumn(table: string, column: string): TableColumnUsage;
}

export interface CellFocusTarget {
  readonly file: string;
  readonly rowId?: string;
  readonly column?: string;
  readonly seq: number;
}

function codeSiteTarget(site: CodeRefSite): ContentTarget | null {
  if (site.target.kind === "message" && site.target.key !== undefined) {
    return { kind: "message", key: site.target.key };
  }
  if (site.target.kind === "table-row" && site.target.key !== undefined) {
    return { kind: "table", table: site.target.table, key: site.target.key };
  }
  return null;
}

export function coverageForContentTarget(
  snapshot: TsCodeRefSnapshot | null,
  target: ContentTarget,
): CoverageStatus {
  if (!snapshot) return "unavailable";
  if (snapshot.status === "unavailable" || snapshot.status === "stale") return snapshot.status;
  if (target.kind === "message") return snapshot.messagesCoverage;
  return snapshot.tablesCoverage[target.table]?.rows ?? snapshot.status;
}

export function refKeysOf(value: unknown): readonly string[] {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (typeof value === "number" && Number.isFinite(value)) return [String(value)];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item !== "") out.push(item);
      else if (typeof item === "number" && Number.isFinite(item)) out.push(String(item));
    }
    return out;
  }
  return [];
}

function nonEmptyStringsOf(value: unknown): readonly string[] {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item !== "");
  }
  return [];
}

/**
 * Derives lightweight client-side `DataKind` definitions from `/api/content/meta` so browser-side
 * reference counting (`computeContentReferencesState`) and missing-asset checks (`missingInData`)
 * cover managed `tables/*.csv` (`col.ref`, `col.message`, `col.asset`) and `<i18n.dir>/<source>.messages`
 * without counting translation catalog fallback entries as business usages.
 */
export function deriveContentDataKinds(meta: ContentMeta): readonly DataKind[] {
  const kinds: DataKind[] = [];

  for (const table of meta.tables) {
    const refCols = table.columns.filter((col) => col.refTable !== undefined);
    const msgCols = table.columns.filter(
      (col) => col.kind === "message" || (col.kind === "list" && col.item?.kind === "message"),
    );
    const assetCols = table.columns.filter((col) => col.assetKind !== undefined);

    kinds.push({
      suffix: ".csv",
      rowOrdered: true,
      matches: (file) => file === table.file,
      normalize: (raw) => raw as DataRoot,
      serialize: (data) => JSON.stringify(data),
      definedTargets(data): readonly ContentTarget[] {
        if (table.mode?.kind === "groupBy" || !isObject(data)) return [];
        return Object.keys(data)
          .sort(compareKeys)
          .map((key) => ({ kind: "table", table: table.name, key }));
      },
      references(data, file): readonly ContentRef[] {
        if (!isObject(data) || (refCols.length === 0 && msgCols.length === 0)) return [];
        const refs: ContentRef[] = [];
        for (const rowId of Object.keys(data).sort(compareKeys)) {
          const row = data[rowId];
          if (!isObject(row)) continue;
          for (const col of refCols) {
            for (const targetKey of refKeysOf(row[col.name])) {
              refs.push({
                target: { kind: "table", table: col.refTable!, key: targetKey },
                file,
                path: [rowId, col.name],
                label: `${table.name}#${rowId}.${col.name}`,
              });
            }
          }
          for (const col of msgCols) {
            for (const targetKey of nonEmptyStringsOf(row[col.name])) {
              refs.push({
                target: { kind: "message", key: targetKey },
                file,
                path: [rowId, col.name],
                label: `${table.name}#${rowId}.${col.name}`,
              });
            }
          }
        }
        return refs;
      },
      assets(data): readonly DataAsset[] {
        if (!isObject(data) || assetCols.length === 0) return [];
        const uses: DataAsset[] = [];
        for (const rowId of Object.keys(data).sort(compareKeys)) {
          const row = data[rowId];
          if (!isObject(row)) continue;
          for (const col of assetCols) {
            for (const asset of nonEmptyStringsOf(row[col.name])) {
              uses.push({
                path: [rowId, col.name],
                asset,
                ...(col.assetKind === "prefab" && { projectRelative: true }),
              });
            }
          }
        }
        return uses;
      },
    });
  }

  if (meta.i18n) {
    const { sourceFile } = meta.i18n;
    kinds.push({
      suffix: ".messages",
      matches: (file) => file === sourceFile,
      normalize: (raw) => raw as DataRoot,
      serialize: (data) => JSON.stringify(data),
      definedTargets(data, file): readonly ContentTarget[] {
        if (file !== sourceFile || !isObject(data)) return [];
        return Object.keys(data)
          .sort(compareKeys)
          .map((key) => ({ kind: "message", key }));
      },
    });
  }

  return kinds;
}

export function unknownReasonsForTarget(
  snapshot: TsCodeRefSnapshot | null,
  target: ContentTarget,
): readonly string[] {
  if (!snapshot) return ["LSP code reference scanner is unavailable"];
  if (snapshot.status === "unavailable" || snapshot.status === "stale") {
    return snapshot.reason ? [snapshot.reason] : [`LSP coverage is "${snapshot.status}"`];
  }
  const formatted = snapshot.unknownReasons
    .filter(
      (reason) =>
        reason.scope === "all" ||
        (target.kind === "message" && reason.scope === "messages") ||
        (target.kind === "table" &&
          reason.scope === "table-rows" &&
          (reason.table === undefined || reason.table === target.table)),
    )
    .map((reason) => {
      const place =
        reason.location !== undefined ? `${reason.file}:${reason.location.line}` : reason.file;
      return `${place}: ${reason.message}`;
    });
  return [...new Set(formatted)];
}

export function coverageForColumn(
  snapshot: TsCodeRefSnapshot | null,
  table: string,
): CoverageStatus {
  if (!snapshot) return "unavailable";
  if (snapshot.status === "unavailable" || snapshot.status === "stale") return snapshot.status;
  return snapshot.tablesCoverage[table]?.columns ?? snapshot.status;
}

export function unknownReasonsForColumn(
  snapshot: TsCodeRefSnapshot | null,
  table: string,
): readonly string[] {
  if (!snapshot) return ["LSP code reference scanner is unavailable"];
  if (snapshot.status === "unavailable" || snapshot.status === "stale") {
    return snapshot.reason ? [snapshot.reason] : [`LSP coverage is "${snapshot.status}"`];
  }
  const formatted = snapshot.unknownReasons
    .filter(
      (reason) =>
        reason.scope === "all" ||
        (reason.scope === "table-columns" &&
          (reason.table === undefined || reason.table === table)),
    )
    .map((reason) => {
      const place =
        reason.location !== undefined ? `${reason.file}:${reason.location.line}` : reason.file;
      return `${place}: ${reason.message}`;
    });
  return [...new Set(formatted)];
}

export function emptyUsageForColumn(
  snapshot: TsCodeRefSnapshot | null,
  table: string,
  column: string,
): TableColumnUsage {
  return {
    table,
    column,
    confirmedCode: 0,
    possibleCode: 0,
    totalCount: 0,
    coverage: coverageForColumn(snapshot, table),
    unknownReasons: unknownReasonsForColumn(snapshot, table),
    codeSites: [],
  };
}

export function emptyUsageForTarget(
  snapshot: TsCodeRefSnapshot | null,
  target: ContentTarget,
): ContentTargetUsage {
  return {
    target,
    confirmedCode: 0,
    possibleCode: 0,
    dataRefs: [],
    sceneRefs: [],
    totalCount: 0,
    coverage: coverageForContentTarget(snapshot, target),
    unknownReasons: unknownReasonsForTarget(snapshot, target),
    codeSites: [],
  };
}

/**
 * Aggregates live session documents/data references with the latest `TsCodeRefSnapshot`
 * in the browser without requiring Node APIs.
 */
export function computeContentReferencesState(options: {
  readonly documents: DocumentSet;
  readonly data: DataSet;
  readonly registry: ComponentRegistry;
  readonly dataKinds: readonly DataKind[];
  readonly snapshot: TsCodeRefSnapshot | null;
  readonly extraTableNames?: readonly string[];
}): ContentReferencesState {
  const { documents, data, registry, dataKinds, snapshot, extraTableNames } = options;
  const kindOf = (file: string) => findDataKind(dataKinds, file);
  const nonCodeRefs = contentRefsInFiles(
    { documents, data },
    registry,
    kindOf,
    extraTableNames ? new Set(extraTableNames) : undefined,
  );

  const refsByKey = new Map<string, { dataRefs: ContentRef[]; sceneRefs: ContentRef[] }>();
  const targetByKey = new Map<string, ContentTarget>();
  for (const ref of nonCodeRefs) {
    const key = contentTargetKey(ref.target);
    targetByKey.set(key, ref.target);
    let bucket = refsByKey.get(key);
    if (!bucket) {
      bucket = { dataRefs: [], sceneRefs: [] };
      refsByKey.set(key, bucket);
    }
    if (documentKind(ref.file) !== null) bucket.sceneRefs.push(ref);
    else bucket.dataRefs.push(ref);
  }

  const sitesByKey = new Map<string, ContentCodeSite[]>();
  const colSitesByKey = new Map<string, ContentCodeSite[]>();
  for (const site of snapshot?.sites ?? []) {
    const entry: ContentCodeSite = {
      file: site.location.file,
      line: site.location.line,
      column: site.location.column,
      preview: site.location.preview ?? `${site.location.file}:${site.location.line}`,
      confidence: site.confidence,
    };
    if (site.target.kind === "table-column" && site.target.column !== undefined) {
      const colKey = `${site.target.table}\0${site.target.column}`;
      const list = colSitesByKey.get(colKey);
      if (list) list.push(entry);
      else colSitesByKey.set(colKey, [entry]);
      continue;
    }
    const target = codeSiteTarget(site);
    if (!target) continue;
    const key = contentTargetKey(target);
    targetByKey.set(key, target);
    const list = sitesByKey.get(key);
    if (list) list.push(entry);
    else sitesByKey.set(key, [entry]);
  }

  const byColumn = new Map<string, TableColumnUsage>();
  for (const [colKey, codeSites] of colSitesByKey) {
    const sep = colKey.indexOf("\0");
    const table = colKey.slice(0, sep);
    const column = colKey.slice(sep + 1);
    let confirmedCode = 0;
    let possibleCode = 0;
    for (const site of codeSites) {
      if (site.confidence === "confirmed") confirmedCode += 1;
      else possibleCode += 1;
    }
    byColumn.set(colKey, {
      table,
      column,
      confirmedCode,
      possibleCode,
      totalCount: confirmedCode + possibleCode,
      coverage: coverageForColumn(snapshot, table),
      unknownReasons: unknownReasonsForColumn(snapshot, table),
      codeSites,
    });
  }

  const byTarget = new Map<string, ContentTargetUsage>();
  for (const [key, target] of targetByKey) {
    const refs = refsByKey.get(key);
    const dataRefs = refs?.dataRefs ?? [];
    const sceneRefs = refs?.sceneRefs ?? [];
    const codeSites = sitesByKey.get(key) ?? [];
    let confirmedCode = 0;
    let possibleCode = 0;
    for (const site of codeSites) {
      if (site.confidence === "confirmed") confirmedCode += 1;
      else possibleCode += 1;
    }
    byTarget.set(key, {
      target,
      confirmedCode,
      possibleCode,
      dataRefs,
      sceneRefs,
      totalCount: confirmedCode + possibleCode + dataRefs.length + sceneRefs.length,
      coverage: coverageForContentTarget(snapshot, target),
      unknownReasons: unknownReasonsForTarget(snapshot, target),
      codeSites,
    });
  }

  return {
    status: snapshot?.status ?? "unavailable",
    revision: snapshot?.revision ?? 0,
    epoch: snapshot?.epoch ?? 0,
    messagesCoverage: snapshot?.messagesCoverage ?? "unavailable",
    tablesCoverage: snapshot?.tablesCoverage ?? {},
    unknownReasons: snapshot?.unknownReasons ?? [],
    snapshot,
    byTarget,
    get(target) {
      return byTarget.get(contentTargetKey(target)) ?? emptyUsageForTarget(snapshot, target);
    },
    getColumn(table, column) {
      return byColumn.get(`${table}\0${column}`) ?? emptyUsageForColumn(snapshot, table, column);
    },
  };
}

function isExpectedValue(value: unknown): value is ExpectedValue {
  if (!isObject(value)) return false;
  if (value["kind"] === "absent") return true;
  return value["kind"] === "value" && "value" in value;
}

/**
 * Extracts structured optimistic-concurrency conflict info (`actual: ExpectedValue`) from a failed
 * conditional `data.set` error (`RequestError`, `CommandError`, or serialized error object).
 */
export function extractConflictActual(
  error: unknown,
): { readonly actual: ExpectedValue; readonly message: string } | null {
  if (error instanceof RequestError && error.code === "CONFLICT" && error.actual !== undefined) {
    return { actual: error.actual, message: error.message };
  }
  if (error instanceof CommandError && error.code === "CONFLICT" && error.actual !== undefined) {
    return { actual: error.actual, message: error.message };
  }
  if (isObject(error) && error["code"] === "CONFLICT" && isExpectedValue(error["actual"])) {
    const message =
      typeof error["message"] === "string" ? error["message"] : "Value changed concurrently";
    return { actual: error["actual"], message };
  }
  return null;
}

/**
 * Wraps `@tanstack/react-virtual`'s `defaultRangeExtractor` so an actively edited row index stays
 * mounted in the DOM even when scrolled outside the viewport, preventing draft loss.
 */
export function createPinnedRangeExtractor(pinnedIndex: number | null): (range: Range) => number[] {
  return (range) => {
    const indices = defaultRangeExtractor(range);
    if (pinnedIndex === null || pinnedIndex < 0 || pinnedIndex >= range.count) return indices;
    if (indices.includes(pinnedIndex)) return indices;
    return [...indices, pinnedIndex].sort((a, b) => a - b);
  };
}

export function useContentMeta(): ContentMeta {
  return useStore(useEditor().contentMeta, (state) => state);
}

export function useContentReferences(): ContentReferencesState {
  const editor = useEditor();
  useSession((state) => state.documents);
  useSession((state) => state.data);
  useStore(editor.codeRefSnapshot, (state) => state.current);
  useStore(editor.contentMeta, (state) => state);
  return editor.getContentReferences();
}

export function useFocusedCell(): CellFocusTarget | null {
  return useStore(useEditor().focusedCell, (state) => state.current);
}
