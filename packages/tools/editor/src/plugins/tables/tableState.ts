import {
  expectedValueOf,
  isDataObject,
  orderedRowIds,
  rowWeightOf,
  type DataObject,
  type DataRoot,
  type DataValue,
  type ExpectedValue,
} from "@takten/commands";
import { parseListCell, serializeListCell } from "@takten/tables/schema";

import type {
  CellFocusTarget,
  ContentReferencesState,
  ContentTargetUsage,
  CoverageStatus,
  TableColumnMeta,
  TableListItemMeta,
  TableMeta,
} from "../../client/api";

export type CellAdvance = "tab" | "shift-tab" | "enter";

export type RowDialogState =
  | { readonly kind: "closed" }
  | {
      readonly kind: "insert";
      readonly id: string;
      readonly drafts: Readonly<Record<string, string>>;
      readonly error?: string;
      readonly errorField?: string;
    }
  | {
      readonly kind: "rename";
      readonly from: string;
      readonly to: string;
      readonly warning?: string;
      readonly error?: string;
    }
  | {
      readonly kind: "delete";
      readonly rowId: string;
      readonly warning?: string;
      readonly error?: string;
    };

/** Whether TableView currently holds an active local draft (cell edit/submit/conflict or open insert/rename dialog). */
export function hasActiveTableDraft(activeCell: ActiveCell, dialog: RowDialogState): boolean {
  if (activeCell.kind !== "idle") return true;
  return dialog.kind === "insert" || dialog.kind === "rename";
}

/** Top-level discriminated union for single-cell editing, in-flight submission, and conflicts. */
export type ActiveCell =
  | { readonly kind: "idle" }
  | {
      readonly kind: "editing";
      readonly file: string;
      readonly rowId: string;
      readonly column: string;
      readonly baseExpected: ExpectedValue;
      readonly draftText: string;
      readonly seeded?: boolean;
      readonly error?: string;
    }
  | {
      readonly kind: "submitting";
      readonly requestId: number;
      readonly file: string;
      readonly rowId: string;
      readonly column: string;
      readonly baseExpected: ExpectedValue;
      readonly draftText: string;
      readonly advance?: CellAdvance;
    }
  | {
      readonly kind: "conflict";
      readonly file: string;
      readonly rowId: string;
      readonly column: string;
      readonly draftText: string;
      readonly actual: ExpectedValue;
      readonly message: string;
    };

export const IDLE_ACTIVE_CELL: ActiveCell = { kind: "idle" };

export type ActiveCellAction =
  | {
      readonly type: "start";
      readonly file: string;
      readonly rowId: string;
      readonly column: string;
      readonly baseExpected: ExpectedValue;
      readonly draftText: string;
      readonly seeded?: boolean;
    }
  | {
      readonly type: "startSubmitDirect";
      readonly requestId: number;
      readonly file: string;
      readonly rowId: string;
      readonly column: string;
      readonly baseExpected: ExpectedValue;
      readonly draftText: string;
    }
  | { readonly type: "changeDraft"; readonly draftText: string }
  | { readonly type: "setError"; readonly error: string }
  | { readonly type: "beginSubmit"; readonly requestId: number; readonly advance?: CellAdvance }
  | { readonly type: "submitSucceeded"; readonly requestId: number }
  | {
      readonly type: "submitConflict";
      readonly requestId: number;
      readonly actual: ExpectedValue;
      readonly message: string;
    }
  | { readonly type: "submitFailed"; readonly requestId: number; readonly error: string }
  | { readonly type: "cancel" }
  | { readonly type: "keepExternal" }
  | { readonly type: "syncContext"; readonly file: string; readonly rowIds: ReadonlySet<string> };

/**
 * Single pure transition function for {@link ActiveCell}.
 * - Blocks duplicate submissions while `submitting`.
 * - Rejects switching targets while `submitting` or `conflict` so drafts are never silently dropped.
 * - Strictly matches `requestId` on async completion so late responses never clobber newer edits.
 */
export function reduceActiveCell(state: ActiveCell, action: ActiveCellAction): ActiveCell {
  switch (action.type) {
    case "start":
      if (state.kind !== "idle") return state;
      return {
        kind: "editing",
        file: action.file,
        rowId: action.rowId,
        column: action.column,
        baseExpected: action.baseExpected,
        draftText: action.draftText,
        ...(action.seeded ? { seeded: true } : {}),
      };
    case "startSubmitDirect":
      if (state.kind !== "idle") return state;
      return {
        kind: "submitting",
        requestId: action.requestId,
        file: action.file,
        rowId: action.rowId,
        column: action.column,
        baseExpected: action.baseExpected,
        draftText: action.draftText,
      };
    case "changeDraft":
      if (state.kind !== "editing") return state;
      return {
        kind: "editing",
        file: state.file,
        rowId: state.rowId,
        column: state.column,
        baseExpected: state.baseExpected,
        draftText: action.draftText,
      };
    case "setError":
      if (state.kind === "editing") {
        return { ...state, error: action.error };
      }
      if (state.kind === "conflict") {
        return {
          kind: "editing",
          file: state.file,
          rowId: state.rowId,
          column: state.column,
          baseExpected: state.actual,
          draftText: state.draftText,
          error: action.error,
        };
      }
      return state;
    case "beginSubmit":
      if (state.kind === "editing") {
        return {
          kind: "submitting",
          requestId: action.requestId,
          file: state.file,
          rowId: state.rowId,
          column: state.column,
          baseExpected: state.baseExpected,
          draftText: state.draftText,
          ...(action.advance !== undefined ? { advance: action.advance } : {}),
        };
      }
      if (state.kind === "conflict") {
        return {
          kind: "submitting",
          requestId: action.requestId,
          file: state.file,
          rowId: state.rowId,
          column: state.column,
          // Conflict overwrite ALWAYS binds expected: actual (never blind overwrite).
          baseExpected: state.actual,
          draftText: state.draftText,
        };
      }
      return state;
    case "submitSucceeded":
      if (state.kind !== "submitting" || state.requestId !== action.requestId) return state;
      return IDLE_ACTIVE_CELL;
    case "submitConflict":
      if (state.kind !== "submitting" || state.requestId !== action.requestId) return state;
      return {
        kind: "conflict",
        file: state.file,
        rowId: state.rowId,
        column: state.column,
        draftText: state.draftText,
        actual: action.actual,
        message: action.message,
      };
    case "submitFailed":
      if (state.kind !== "submitting" || state.requestId !== action.requestId) return state;
      return {
        kind: "editing",
        file: state.file,
        rowId: state.rowId,
        column: state.column,
        baseExpected: state.baseExpected,
        draftText: state.draftText,
        error: action.error,
      };
    case "cancel":
      if (state.kind === "submitting") return state;
      return IDLE_ACTIVE_CELL;
    case "keepExternal":
      if (state.kind !== "conflict") return state;
      return IDLE_ACTIVE_CELL;
    case "syncContext":
      if (state.kind === "idle") return state;
      if (state.file !== action.file || !action.rowIds.has(state.rowId)) {
        return IDLE_ACTIVE_CELL;
      }
      return state;
  }
}

export interface ConditionalSetInput {
  readonly file: string;
  readonly path: readonly [string, string];
  readonly value?: DataValue;
  readonly expected: ExpectedValue;
}

/**
 * Builds the conditional `data.set` payload from an active cell.
 * Conflict overwrite ALWAYS binds `expected: cell.actual` and never performs a blind overwrite.
 */
export function buildConditionalSetInput(
  cell: Exclude<ActiveCell, { readonly kind: "idle" }>,
  value: DataValue | undefined,
): ConditionalSetInput {
  const expected = cell.kind === "conflict" ? cell.actual : cell.baseExpected;
  return value === undefined
    ? { file: cell.file, path: [cell.rowId, cell.column], expected }
    : { file: cell.file, path: [cell.rowId, cell.column], value, expected };
}

export interface TableRowEntry {
  readonly id: string;
  readonly order: number;
  readonly cells: DataObject;
}

/** Extracts ordered rows from a table `DataRoot`, matching `@takten/commands` `$row` ordering. */
export function orderedTableRowEntries(dataRoot: DataRoot | undefined): readonly TableRowEntry[] {
  if (!isDataObject(dataRoot)) return [];
  const ids = orderedRowIds(dataRoot);
  const out: TableRowEntry[] = [];
  for (const id of ids) {
    const raw = dataRoot[id];
    if (!isDataObject(raw)) continue;
    out.push({ id, order: rowWeightOf(raw), cells: raw });
  }
  return out;
}

/** Returns schema-defined columns from `ContentMeta` (no heuristic guessing fallback). */
export function columnsForTable(meta: TableMeta | undefined): readonly TableColumnMeta[] {
  return meta?.columns ?? [];
}

/** Returns the exact `ExpectedValue` for a cell (`{ kind: "absent" }` when the key is missing). */
export function cellExpectedValue(row: DataObject, column: string): ExpectedValue {
  if (!Object.hasOwn(row, column)) return { kind: "absent" };
  return expectedValueOf(row[column]);
}

/** A row is classified as unused ONLY when code reference coverage is `"complete"` and count is 0. */
export function isRowUnused(usage: ContentTargetUsage): boolean {
  return usage.coverage === "complete" && usage.totalCount === 0;
}

export type TableFilterStatus = "all" | "errors" | "unused";

export interface TableFilterState {
  readonly query: string;
  readonly status: TableFilterStatus;
}

/**
 * Filters table rows by search query and status while ALWAYS keeping the currently active
 * (`editing`/`submitting`/`conflict`) row in the returned array so active edits are never dropped.
 */
export function filterTableRows(options: {
  readonly file: string;
  readonly rows: readonly TableRowEntry[];
  readonly columns: readonly TableColumnMeta[];
  readonly filter: TableFilterState;
  readonly activeCell: ActiveCell;
  readonly errorRowIds: ReadonlySet<string>;
  readonly getRowUsage: (rowId: string) => ContentTargetUsage;
}): readonly TableRowEntry[] {
  const { file, rows, columns, filter, activeCell, errorRowIds, getRowUsage } = options;
  const pinnedRowId =
    activeCell.kind !== "idle" && activeCell.file === file ? activeCell.rowId : null;
  const needle = filter.query.trim().toLowerCase();

  return rows.filter((row) => {
    if (pinnedRowId !== null && row.id === pinnedRowId) return true;

    if (filter.status === "errors" && !errorRowIds.has(row.id)) return false;
    if (filter.status === "unused" && !isRowUnused(getRowUsage(row.id))) return false;

    if (needle === "") return true;
    if (row.id.toLowerCase().includes(needle)) return true;

    for (const col of columns) {
      if (col.name === "id") continue;
      if (!Object.hasOwn(row.cells, col.name)) continue;
      const text = formatCellDisplay(row.cells[col.name], col).toLowerCase();
      if (text.includes(needle)) return true;
    }
    return false;
  });
}

/** Formats a stored cell value for display in the table grid. */
export function formatCellDisplay(value: DataValue | undefined, column: TableColumnMeta): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    const items = value.map((item) => String(item));
    return items.length === 0 ? "" : serializeListCell(items);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return value;
  if (column.kind === "list") return "";
  return JSON.stringify(value);
}

/** Formats a cell value as initial editable draft text. */
export function formatCellDraft(value: DataValue | undefined, column: TableColumnMeta): string {
  return formatCellDisplay(value, column);
}

/** Formats an {@link ExpectedValue} for conflict comparison UI. */
export function formatExpectedValue(expected: ExpectedValue, column: TableColumnMeta): string {
  if (expected.kind === "absent") return "(empty)";
  const text = formatCellDisplay(expected.value, column);
  return text === "" ? "(empty string)" : text;
}

const STRICT_INT_RE = /^-?(?:0|[1-9]\d*)$/;
const STRICT_NUM_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

export type ParseDraftResult =
  | { readonly ok: true; readonly value: DataValue | undefined }
  | { readonly ok: false; readonly error: string };

function parseScalarValue(
  spec: Pick<TableListItemMeta, "kind" | "min" | "max" | "enumValues">,
  rawText: string,
):
  | { readonly ok: true; readonly value: DataValue }
  | { readonly ok: false; readonly error: string } {
  const trimmed = rawText.trim();
  switch (spec.kind) {
    case "int": {
      if (!STRICT_INT_RE.test(trimmed)) {
        return { ok: false, error: `Enter an integer (got "${rawText}")` };
      }
      const n = Number(trimmed);
      if (!Number.isSafeInteger(n)) {
        return { ok: false, error: "Integer out of safe range" };
      }
      if (spec.min !== undefined && n < spec.min) {
        return { ok: false, error: `Must be at least ${spec.min}` };
      }
      if (spec.max !== undefined && n > spec.max) {
        return { ok: false, error: `Must be at most ${spec.max}` };
      }
      return { ok: true, value: n };
    }
    case "num":
    case "ratio": {
      if (!STRICT_NUM_RE.test(trimmed)) {
        return { ok: false, error: `Enter a valid number (got "${rawText}")` };
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n)) {
        return { ok: false, error: "Enter a finite number" };
      }
      const min = spec.kind === "ratio" ? (spec.min ?? 0) : spec.min;
      const max = spec.kind === "ratio" ? (spec.max ?? 1) : spec.max;
      if (min !== undefined && n < min) {
        return { ok: false, error: `Must be at least ${min}` };
      }
      if (max !== undefined && n > max) {
        return { ok: false, error: `Must be at most ${max}` };
      }
      return { ok: true, value: n };
    }
    case "bool": {
      if (trimmed === "true") return { ok: true, value: true };
      if (trimmed === "false") return { ok: true, value: false };
      return { ok: false, error: "Enter true or false" };
    }
    case "enum": {
      if (spec.enumValues && !spec.enumValues.includes(trimmed)) {
        return { ok: false, error: `Allowed values: ${spec.enumValues.join(" / ")}` };
      }
      return { ok: true, value: trimmed };
    }
    case "ref":
    case "asset":
    case "message":
    case "id":
      return { ok: true, value: trimmed };
    default:
      return { ok: true, value: rawText };
  }
}

/** Parses inline text draft according to {@link TableColumnMeta} (including `col.list` item metadata). */
export function parseCellDraft(column: TableColumnMeta, draftText: string): ParseDraftResult {
  const trimmed = draftText.trim();

  if (column.kind === "devNote") {
    return { ok: true, value: draftText === "" ? undefined : draftText };
  }

  if (column.kind === "list") {
    if (trimmed === "") return { ok: true, value: [] };
    let tokens: readonly string[];
    try {
      tokens = parseListCell(draftText);
    } catch (error: unknown) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const itemMeta = column.item;
    if (!itemMeta) return { ok: true, value: tokens };
    const converted: DataValue[] = [];
    for (const token of tokens) {
      const itemResult = parseScalarValue(itemMeta, token);
      if (!itemResult.ok) {
        return { ok: false, error: `List item "${token}": ${itemResult.error}` };
      }
      converted.push(itemResult.value);
    }
    return { ok: true, value: converted };
  }

  if (draftText === "") {
    if (column.optional) return { ok: true, value: undefined };
    if (column.kind === "string") return { ok: true, value: "" };
    return { ok: false, error: `Column "${column.title ?? column.name}" is required` };
  }

  return parseScalarValue(column, draftText);
}

/** Formats a table command error into clean user-facing text and extracts the offending column name when present. */
export function formatTableError(
  error: unknown,
  columns: readonly Pick<TableColumnMeta, "name" | "title">[] = [],
): { readonly message: string; readonly field?: string } {
  const raw = error instanceof Error ? error.message : String(error);
  let text = raw.replace(/^(?:table\.row\.(?:insert|rename|delete)|data\.set):\s*/i, "").trim();
  text = text.replace(/^\[scene\]\s*/i, "").trim();

  let field: string | undefined;
  const pathMatch = /^[^\s#]+#[^.:\s]+(?:\.([^\s:]+))?:\s*/.exec(text);
  if (pathMatch) {
    if (pathMatch[1]) field = pathMatch[1];
    text = text.slice(pathMatch[0].length).trim();
  }
  const tableLocMatch = /^\[table\s+"[^"]+",\s*row\s+\d+\]\s*(?:\(([^)]+)\):\s*)?/.exec(text);
  if (tableLocMatch) {
    if (tableLocMatch[1]) field ??= tableLocMatch[1];
    text = text.slice(tableLocMatch[0].length).trim();
  }
  if (field === undefined) {
    if (/\bID\b|"id"/i.test(text) && /already exists|primary key|row ID/i.test(text)) {
      field = "id";
    }
  }
  if (field !== undefined) {
    const colMeta = columns.find((c) => c.name === field);
    const label = colMeta?.title ?? field;
    const prefix = `${label}: `;
    const rawPrefix = `${field}: `;
    if (!text.startsWith(prefix) && !text.startsWith(rawPrefix)) {
      text = `${prefix}${text}`;
    }
  }
  return field !== undefined ? { message: text, field } : { message: text };
}

/** Returns a human-readable reason when renaming a row PK is blocked, or `null` when allowed. */
export function rowRenameBlockReason(
  meta: TableMeta | undefined,
  usage: ContentTargetUsage,
  allowIncompleteCoverage = false,
): string | null {
  if (meta?.boundToNameList) {
    return "Bound to a component name list; edit the CSV and run takten check";
  }
  const codeCount = usage.confirmedCode + usage.possibleCode;
  if (codeCount > 0) {
    return `Referenced ${codeCount} ${codeCount === 1 ? "time" : "times"} in code; update code references manually`;
  }
  if (usage.coverage !== "complete") {
    if (allowIncompleteCoverage && usage.coverage === "unknown-code") return null;
    return `Code reference coverage is incomplete (${coverageLabel(usage.coverage)}); primary key rename is disabled`;
  }
  return null;
}

/** Returns a human-readable reason when deleting a row is blocked, or `null` when allowed. */
export function rowDeleteBlockReason(
  usage: ContentTargetUsage,
  allowIncompleteCoverage = false,
): string | null {
  if (usage.totalCount > 0) {
    return `${usage.totalCount} ${usage.totalCount === 1 ? "reference remains" : "references remain"}; clear references before deleting`;
  }
  if (usage.coverage !== "complete") {
    if (allowIncompleteCoverage && usage.coverage === "unknown-code") return null;
    return `Code reference coverage is incomplete (${coverageLabel(usage.coverage)}); cannot verify zero code references`;
  }
  return null;
}

/** Human-readable label for a {@link CoverageStatus}. */
export function coverageLabel(status: CoverageStatus): string {
  switch (status) {
    case "complete":
      return "Full coverage";
    case "stale":
      return "Index stale";
    case "unknown-code":
      return "Unanalyzed code";
    case "unavailable":
      return "Code refs unavailable";
  }
}

/** Resolves row-level coverage for a table from {@link ContentReferencesState}. */
export function tableRowCoverage(refs: ContentReferencesState, tableName: string): CoverageStatus {
  if (refs.status === "unavailable" || refs.status === "stale") return refs.status;
  return refs.tablesCoverage[tableName]?.rows ?? refs.status;
}

/** Extracts row IDs referenced by data validation issues for `file` (JSON Pointer `/<rowId>/...`). */
export function issueRowIdsForFile(
  issues: readonly { readonly file: string; readonly path: string }[],
  file: string,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const issue of issues) {
    if (issue.file !== file) continue;
    const first = issue.path.split("/")[1];
    if (first !== undefined && first !== "") {
      ids.add(first.replaceAll("~1", "/").replaceAll("~0", "~"));
    }
  }
  return ids;
}

export interface RowErrorCheckContext {
  readonly file: string;
  readonly rows: readonly TableRowEntry[];
  readonly columns: readonly TableColumnMeta[];
  readonly refRowIdsByTable: ReadonlyMap<string, ReadonlySet<string>>;
  readonly messageKeys: ReadonlySet<string>;
  readonly hasI18nCatalog: boolean;
  readonly assetNames: ReadonlySet<string>;
  readonly prefabNames: ReadonlySet<string>;
  readonly externalIssues: readonly {
    readonly file: string;
    readonly path: string;
    readonly message?: string;
  }[];
}

function unescapePointerSegment(segment: string): string {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

function recordCellError(
  errors: Map<string, Map<string, string>>,
  rowId: string,
  column: string,
  message: string,
): void {
  let rowMap = errors.get(rowId);
  if (!rowMap) {
    rowMap = new Map<string, string>();
    errors.set(rowId, rowMap);
  }
  if (!rowMap.has(column)) rowMap.set(column, message);
}

/**
 * Collects per-cell validation error messages by `(rowId, column)`: external `DataFiles.problems`
 * issues, missing required values, dangling `ref`/`message`/`asset` pointers, or invalid enum values.
 */
export function detectCellErrors(
  ctx: RowErrorCheckContext,
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const errors = new Map<string, Map<string, string>>();
  for (const issue of ctx.externalIssues) {
    if (issue.file !== ctx.file) continue;
    const parts = issue.path.split("/");
    const rawRow = parts[1];
    if (rawRow === undefined || rawRow === "") continue;
    const rowId = unescapePointerSegment(rawRow);
    const rawCol = parts[2];
    const col = rawCol !== undefined && rawCol !== "" ? unescapePointerSegment(rawCol) : "id";
    recordCellError(errors, rowId, col, issue.message ?? "Validation error");
  }

  for (const row of ctx.rows) {
    for (const col of ctx.columns) {
      if (col.name === "id") continue;
      const present = Object.hasOwn(row.cells, col.name);
      const val = present ? row.cells[col.name] : undefined;
      if (!present || val === undefined || val === null) {
        if (!col.optional && col.kind !== "devNote" && col.kind !== "list") {
          recordCellError(
            errors,
            row.id,
            col.name,
            `Column "${col.title ?? col.name}" is required`,
          );
        }
        continue;
      }
      if (col.kind === "enum" && col.enumValues && typeof val === "string") {
        if (!col.enumValues.includes(val)) {
          recordCellError(
            errors,
            row.id,
            col.name,
            `Invalid enum value "${val}" (allowed: ${col.enumValues.join(" / ")})`,
          );
        }
      } else if (
        col.kind === "ref" &&
        col.refTable &&
        (typeof val === "string" || typeof val === "number")
      ) {
        const targetIds = ctx.refRowIdsByTable.get(col.refTable);
        if (targetIds && !targetIds.has(String(val))) {
          recordCellError(
            errors,
            row.id,
            col.name,
            `Missing referenced row "${String(val)}" in ${col.refTable}`,
          );
        }
      } else if (col.kind === "message" && ctx.hasI18nCatalog && typeof val === "string") {
        if (!ctx.messageKeys.has(val)) {
          recordCellError(errors, row.id, col.name, `Missing message key "${val}"`);
        }
      } else if (col.kind === "asset" && typeof val === "string" && val !== "") {
        if (!(col.assetKind === "prefab" ? ctx.prefabNames : ctx.assetNames).has(val)) {
          recordCellError(errors, row.id, col.name, `Missing asset "${val}"`);
        }
      }
    }
  }
  return errors;
}

/**
 * Collects row IDs that currently have data issues: external `DataFiles.problems` issues,
 * missing required values, dangling `ref`/`message`/`asset` pointers, or invalid enum values.
 */
export function detectErrorRowIds(ctx: RowErrorCheckContext): ReadonlySet<string> {
  return new Set(detectCellErrors(ctx).keys());
}

export interface NewRowLookup {
  readonly refRowIdsByTable: ReadonlyMap<string, readonly string[]>;
  readonly messageKeys: readonly string[];
  readonly firstAssetOfKind?: (assetKind: string) => string | undefined;
}

/** Builds sensible initial draft text for required non-`id` columns when inserting a new row. */
export function defaultDraftsForNewRow(
  columns: readonly TableColumnMeta[],
  lookup: NewRowLookup,
): Readonly<Record<string, string>> {
  const drafts: Record<string, string> = {};
  for (const col of columns) {
    if (col.name === "id" || col.optional) continue;
    switch (col.kind) {
      case "int":
      case "num":
      case "ratio": {
        const floor = col.min ?? 0;
        drafts[col.name] = String(floor);
        break;
      }
      case "bool":
        drafts[col.name] = "false";
        break;
      case "enum":
        drafts[col.name] = col.enumValues?.[0] ?? "";
        break;
      case "ref": {
        const firstRef = col.refTable ? lookup.refRowIdsByTable.get(col.refTable)?.[0] : undefined;
        drafts[col.name] = firstRef ?? "";
        break;
      }
      case "message":
        drafts[col.name] = lookup.messageKeys[0] ?? "";
        break;
      case "asset":
        drafts[col.name] = lookup.firstAssetOfKind?.(col.assetKind ?? "") ?? "";
        break;
      case "list":
      case "string":
      default:
        drafts[col.name] = "";
        break;
    }
  }
  return drafts;
}

export interface GridCoord {
  readonly rowIndex: number;
  readonly colIndex: number;
}

/** Computes the next grid cell coordinate for spreadsheet keyboard navigation. */
export function nextGridCell(
  current: GridCoord,
  rowCount: number,
  colCount: number,
  key: string,
  shiftKey = false,
): GridCoord | null {
  if (rowCount <= 0 || colCount <= 0) return null;
  let { rowIndex, colIndex } = current;
  switch (key) {
    case "ArrowUp":
      rowIndex = Math.max(0, rowIndex - 1);
      return { rowIndex, colIndex };
    case "ArrowDown":
      rowIndex = Math.min(rowCount - 1, rowIndex + 1);
      return { rowIndex, colIndex };
    case "ArrowLeft":
      colIndex = Math.max(0, colIndex - 1);
      return { rowIndex, colIndex };
    case "ArrowRight":
      colIndex = Math.min(colCount - 1, colIndex + 1);
      return { rowIndex, colIndex };
    case "Tab": {
      if (shiftKey) {
        if (colIndex > 0) return { rowIndex, colIndex: colIndex - 1 };
        if (rowIndex > 0) return { rowIndex: rowIndex - 1, colIndex: colCount - 1 };
        return { rowIndex: 0, colIndex: 0 };
      }
      if (colIndex + 1 < colCount) return { rowIndex, colIndex: colIndex + 1 };
      if (rowIndex + 1 < rowCount) return { rowIndex: rowIndex + 1, colIndex: 0 };
      return { rowIndex: rowCount - 1, colIndex: colCount - 1 };
    }
    default:
      return null;
  }
}

/** Computes horizontal `scrollLeft` needed so `[cellLeft, cellRight]` clears the sticky left pane. */
export function horizontalScrollForCell(options: {
  readonly cellLeft: number;
  readonly cellWidth: number;
  readonly stickyLeftWidth: number;
  readonly scrollLeft: number;
  readonly clientWidth: number;
}): number | null {
  const { cellLeft, cellWidth, stickyLeftWidth, scrollLeft, clientWidth } = options;
  const visibleLeft = scrollLeft + stickyLeftWidth;
  const visibleRight = scrollLeft + clientWidth;
  const cellRight = cellLeft + cellWidth;
  if (cellLeft < visibleLeft) {
    return Math.max(0, cellLeft - stickyLeftWidth);
  }
  if (cellRight > visibleRight) {
    return Math.max(0, cellRight - clientWidth);
  }
  return null;
}

export interface TableFocusResolution {
  readonly rowId?: string;
  readonly column: string;
  readonly needsClearFilter: boolean;
}

/**
 * Resolves a cross-panel `focusedCell` request for `TableView`, accepting both explicit row+column
 * jumps and column-only jumps (`rowId` omitted) while rejecting invalid rowIds or unknown columns.
 */
export function resolveTableFocusTarget(
  focusedCell: Pick<CellFocusTarget, "rowId" | "column">,
  allRowIds: ReadonlySet<string>,
  allRowIdsOrdered: readonly string[],
  visibleRowIds: readonly string[],
  dataColumns: readonly TableColumnMeta[],
): TableFocusResolution | null {
  const validCol =
    focusedCell.column !== undefined && dataColumns.some((c) => c.name === focusedCell.column)
      ? focusedCell.column
      : undefined;

  if (focusedCell.rowId !== undefined) {
    if (!allRowIds.has(focusedCell.rowId)) return null;
    const column = validCol ?? dataColumns[0]?.name ?? "id";
    return {
      rowId: focusedCell.rowId,
      column,
      needsClearFilter: !visibleRowIds.includes(focusedCell.rowId),
    };
  }

  if (validCol === undefined) return null;
  const fallbackRowId = visibleRowIds[0] ?? allRowIdsOrdered[0];
  return {
    ...(fallbackRowId !== undefined ? { rowId: fallbackRowId } : {}),
    column: validCol,
    needsClearFilter: visibleRowIds.length === 0 && allRowIdsOrdered.length > 0,
  };
}

export interface CellCoordId {
  readonly rowId: string;
  readonly column: string;
}

export interface TableSelection {
  readonly anchor: CellCoordId;
  readonly focus: CellCoordId;
}

export interface NormalizedCellRange {
  readonly startRow: number;
  readonly endRow: number;
  readonly startCol: number;
  readonly endCol: number;
}

/** Resolves a rectangular multi-cell selection onto visible row/column indices. */
export function normalizeCellRange(
  selection: TableSelection | null,
  visibleRows: readonly TableRowEntry[],
  dataColumns: readonly TableColumnMeta[],
): NormalizedCellRange | null {
  if (!selection) return null;
  const focusRow = visibleRows.findIndex((r) => r.id === selection.focus.rowId);
  const focusCol = dataColumns.findIndex((c) => c.name === selection.focus.column);
  if (focusRow < 0 || focusCol < 0) return null;

  const anchorRow = visibleRows.findIndex((r) => r.id === selection.anchor.rowId);
  const anchorCol = dataColumns.findIndex((c) => c.name === selection.anchor.column);
  if (anchorRow < 0 || anchorCol < 0) {
    return { startRow: focusRow, endRow: focusRow, startCol: focusCol, endCol: focusCol };
  }

  return {
    startRow: Math.min(anchorRow, focusRow),
    endRow: Math.max(anchorRow, focusRow),
    startCol: Math.min(anchorCol, focusCol),
    endCol: Math.max(anchorCol, focusCol),
  };
}

/** Whether `(rowIndex, colIndex)` lies inside `range`. */
export function isCellInRange(
  rowIndex: number,
  colIndex: number,
  range: NormalizedCellRange | null,
): boolean {
  if (!range) return false;
  return (
    rowIndex >= range.startRow &&
    rowIndex <= range.endRow &&
    colIndex >= range.startCol &&
    colIndex <= range.endCol
  );
}

function escapeTsvField(value: string): string {
  if (/[\t\r\n"]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/** Serializes a rectangular cell range to TSV format. */
export function serializeSelectionToTsv(
  range: NormalizedCellRange,
  visibleRows: readonly TableRowEntry[],
  dataColumns: readonly TableColumnMeta[],
): string {
  const rows: string[][] = [];
  for (let r = range.startRow; r <= range.endRow; r++) {
    const row = visibleRows[r];
    if (!row) continue;
    const cells: string[] = [];
    for (let c = range.startCol; c <= range.endCol; c++) {
      const col = dataColumns[c];
      if (!col) continue;
      cells.push(escapeTsvField(formatCellDisplay(row.cells[col.name], col)));
    }
    rows.push(cells);
  }
  // Preserve an intentionally empty trailing row in a multi-row single-column
  // selection; parseTsvGrid trims one trailing line terminator.
  if (rows.length > 1) {
    const lastRow = rows[rows.length - 1]!;
    if (lastRow.length === 1 && lastRow[0] === "") {
      lastRow[0] = '""';
    }
  }
  return rows.map((cells) => cells.join("\t")).join("\n");
}

/** Parses TSV clipboard text into a 2D grid of raw string cell values. */
export function parseTsvGrid(text: string): readonly (readonly string[])[] {
  if (text === "") return [];
  const normalized = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n") || text.endsWith("\r")
      ? text.slice(0, -1)
      : text;
  if (normalized === "") return [[""]];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
    } else if (ch === "\t") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && normalized[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field);
  rows.push(row);
  return rows;
}

export interface TsvPasteLookup {
  readonly refRowIdsByTable: ReadonlyMap<string, ReadonlySet<string>>;
  readonly messageKeys: ReadonlySet<string>;
  readonly hasI18nCatalog: boolean;
  readonly assetNames: ReadonlySet<string>;
  readonly prefabNames: ReadonlySet<string>;
}

export interface TsvPasteCommand {
  readonly name: "data.set";
  readonly input: ConditionalSetInput;
}

export type TsvPastePlanResult =
  | { readonly ok: true; readonly commands: readonly TsvPasteCommand[] }
  | { readonly ok: false; readonly error: string };

function sameExpectedAndValue(expected: ExpectedValue, value: DataValue | undefined): boolean {
  if (value === undefined) return expected.kind === "absent";
  if (expected.kind === "absent") return false;
  const next = expectedValueOf(value);
  return next.kind === "value" && JSON.stringify(expected.value) === JSON.stringify(next.value);
}

/**
 * Validates a TSV clipboard payload against target column schemas and builds an atomic
 * list of conditional `data.set` commands. Rejects the entire paste if any cell is invalid.
 */
export function buildTsvPastePlan(options: {
  readonly file: string;
  readonly tsvText: string;
  readonly range: NormalizedCellRange;
  readonly visibleRows: readonly TableRowEntry[];
  readonly dataColumns: readonly TableColumnMeta[];
  readonly lookup?: TsvPasteLookup;
}): TsvPastePlanResult {
  const { file, tsvText, range, visibleRows, dataColumns, lookup } = options;
  const grid = parseTsvGrid(tsvText);
  if (grid.length === 0) {
    return { ok: false, error: "Clipboard is empty" };
  }

  const singleValue = grid.length === 1 && grid[0]!.length === 1 ? grid[0]![0]! : null;
  const multiCellTarget = range.endRow > range.startRow || range.endCol > range.startCol;

  const assignments: { readonly rowIdx: number; readonly colIdx: number; readonly raw: string }[] =
    [];
  if (singleValue !== null && multiCellTarget) {
    for (let r = range.startRow; r <= range.endRow; r++) {
      for (let c = range.startCol; c <= range.endCol; c++) {
        assignments.push({ rowIdx: r, colIdx: c, raw: singleValue });
      }
    }
  } else {
    const pasteRows = grid.length;
    const pasteCols = Math.max(...grid.map((r) => r.length));
    if (
      range.startRow + pasteRows > visibleRows.length ||
      range.startCol + pasteCols > dataColumns.length
    ) {
      return {
        ok: false,
        error: `Paste area (${pasteRows}×${pasteCols}) exceeds table bounds`,
      };
    }
    for (let r = 0; r < grid.length; r++) {
      const cells = grid[r]!;
      for (let c = 0; c < cells.length; c++) {
        assignments.push({
          rowIdx: range.startRow + r,
          colIdx: range.startCol + c,
          raw: cells[c]!,
        });
      }
    }
  }

  const commands: TsvPasteCommand[] = [];
  for (const { rowIdx, colIdx, raw } of assignments) {
    const row = visibleRows[rowIdx];
    const col = dataColumns[colIdx];
    if (!row || !col) {
      return { ok: false, error: "Paste target is out of bounds" };
    }
    const label = col.title ?? col.name;
    const parsed = parseCellDraft(col, raw);
    if (!parsed.ok) {
      return { ok: false, error: `Row "${row.id}", column "${label}": ${parsed.error}` };
    }
    if (lookup && parsed.value !== undefined) {
      if (
        col.kind === "ref" &&
        col.refTable &&
        (typeof parsed.value === "string" || typeof parsed.value === "number")
      ) {
        const targetIds = lookup.refRowIdsByTable.get(col.refTable);
        if (targetIds && !targetIds.has(String(parsed.value))) {
          return {
            ok: false,
            error: `Row "${row.id}", column "${label}": missing reference "${String(parsed.value)}" in ${col.refTable}`,
          };
        }
      } else if (
        col.kind === "message" &&
        lookup.hasI18nCatalog &&
        typeof parsed.value === "string" &&
        !lookup.messageKeys.has(parsed.value)
      ) {
        return {
          ok: false,
          error: `Row "${row.id}", column "${label}": missing message key "${parsed.value}"`,
        };
      } else if (
        col.kind === "asset" &&
        typeof parsed.value === "string" &&
        parsed.value !== "" &&
        !(col.assetKind === "prefab" ? lookup.prefabNames : lookup.assetNames).has(parsed.value)
      ) {
        return {
          ok: false,
          error: `Row "${row.id}", column "${label}": missing asset "${parsed.value}"`,
        };
      }
    }
    const expected = cellExpectedValue(row.cells, col.name);
    if (sameExpectedAndValue(expected, parsed.value)) continue;
    commands.push({
      name: "data.set",
      input:
        parsed.value === undefined
          ? { file, path: [row.id, col.name], expected }
          : { file, path: [row.id, col.name], value: parsed.value, expected },
    });
  }
  return { ok: true, commands };
}

export type SortDirection = "asc" | "desc";

export type TableSortState =
  | { readonly kind: "none" }
  | { readonly kind: "sorted"; readonly column: string; readonly direction: SortDirection };

export const NONE_TABLE_SORT: TableSortState = { kind: "none" };

/** Cycles column sort state through `none -> asc -> desc -> none`. */
export function cycleColumnSort(current: TableSortState, column: string): TableSortState {
  if (current.kind === "none" || current.column !== column) {
    return { kind: "sorted", column, direction: "asc" };
  }
  if (current.direction === "asc") {
    return { kind: "sorted", column, direction: "desc" };
  }
  return NONE_TABLE_SORT;
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Sorts rows stably by the requested column without mutating row IDs or underlying `$row` weights. */
export function sortTableRows(
  rows: readonly TableRowEntry[],
  columns: readonly TableColumnMeta[],
  sort: TableSortState,
): readonly TableRowEntry[] {
  if (sort.kind === "none") return rows;
  const col: TableColumnMeta | undefined =
    sort.column === "id"
      ? { name: "id", kind: "id", optional: false }
      : columns.find((c) => c.name === sort.column);
  if (!col) return rows;

  const sign = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (col.name === "id") {
      const cmp = naturalCollator.compare(a.id, b.id);
      return cmp !== 0 ? cmp * sign : a.order - b.order;
    }
    const rawA = a.cells[col.name];
    const rawB = b.cells[col.name];
    const emptyA = rawA === undefined || rawA === null || rawA === "";
    const emptyB = rawB === undefined || rawB === null || rawB === "";
    if (emptyA && emptyB) return a.order - b.order;
    if (emptyA) return 1;
    if (emptyB) return -1;

    let cmp = 0;
    if (typeof rawA === "number" && typeof rawB === "number") {
      cmp = rawA - rawB;
    } else if (typeof rawA === "boolean" && typeof rawB === "boolean") {
      cmp = Number(rawA) - Number(rawB);
    } else {
      cmp = naturalCollator.compare(formatCellDisplay(rawA, col), formatCellDisplay(rawB, col));
    }
    return cmp !== 0 ? cmp * sign : a.order - b.order;
  });
}

/** Allocates a clean schema-compliant unique primary key ID when duplicating `baseId`. */
export function allocateDuplicateRowId(baseId: string, existingIds: ReadonlySet<string>): string {
  const stem = baseId.replace(/_copy(?:_\d+)?$/, "");
  const first = `${stem}_copy`;
  if (!existingIds.has(first)) return first;
  let index = 2;
  while (existingIds.has(`${stem}_copy_${index}`)) {
    index++;
  }
  return `${stem}_copy_${index}`;
}
