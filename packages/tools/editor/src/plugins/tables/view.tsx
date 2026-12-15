import { isDataObject, orderedRowIds, type DataValue, type ExpectedValue } from "@takten/commands";
import * as stylex from "@stylexjs/stylex";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  CoveragePopover,
  assetNames,
  assetsOfKind,
  createPinnedRangeExtractor,
  extractConflictActual,
  locateCsvLineForRowId,
  openCodeLocation,
  useContentMeta,
  useContentReferences,
  useEditor,
  useExtensions,
  useFocusedCell,
  useSession,
  type ContentTarget,
  type TableColumnMeta,
} from "../../client/api";
import {
  Badge,
  Button,
  Dialog,
  Empty,
  Icon,
  IconButton,
  isComposing,
  PanelToolbar,
  SearchInput,
  Select,
  shared,
  TextInput,
  Tooltip,
  useScrollFade,
} from "../../ui";
import { color, font, motion, radius, size, space } from "../../ui/tokens.stylex";
import { escapeAttrValue, useVirtualFocusTarget } from "../../ui/useVirtualFocusTarget";
import { TableDataCell, type TableCellLookup } from "./cellEditor";
import {
  IDLE_ACTIVE_CELL,
  NONE_TABLE_SORT,
  allocateDuplicateRowId,
  buildConditionalSetInput,
  buildTsvPastePlan,
  cellExpectedValue,
  columnsForTable,
  coverageLabel,
  cycleColumnSort,
  defaultDraftsForNewRow,
  detectCellErrors,
  filterTableRows,
  formatCellDisplay,
  formatCellDraft,
  formatTableError,
  hasActiveTableDraft,
  horizontalScrollForCell,
  isCellInRange,
  isRowUnused,
  nextGridCell,
  normalizeCellRange,
  orderedTableRowEntries,
  parseCellDraft,
  reduceActiveCell,
  resolveTableFocusTarget,
  rowDeleteBlockReason,
  rowRenameBlockReason,
  serializeSelectionToTsv,
  sortTableRows,
  tableRowCoverage,
  type ActiveCell,
  type ActiveCellAction,
  type CellAdvance,
  type RowDialogState,
  type TableFilterState,
  type TableFilterStatus,
  type TableRowEntry,
  type TableSelection,
  type TableSortState,
} from "./tableState";

const HEADER_HEIGHT = 36;
const ROW_HEIGHT = 26;
const COL_ORDER_WIDTH = 56;
const COL_REFS_WIDTH = 64;
const COL_PK_WIDTH = 176;
const LEFT_REFS = COL_ORDER_WIDTH;
const LEFT_PK = COL_ORDER_WIDTH + COL_REFS_WIDTH;
const MIN_COLUMN_WIDTH = 72;
const MIN_PK_WIDTH = 120;
const MAX_DEFAULT_COLUMN_WIDTH = 360;
const MAX_COLUMN_WIDTH = 640;

const PK_COLUMN_META: TableColumnMeta = { name: "id", kind: "id", optional: false };

function estimateTextWidth(text: string, asciiPx: number, widePx: number): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code >= 0x2e80 ? widePx : asciiPx;
  }
  return width;
}

function headerSubText(col: TableColumnMeta): string {
  return `${col.kind}${col.item ? `<${col.item.kind}>` : ""}${col.optional ? "?" : ""}${col.refTable ? ` → ${col.refTable}` : ""}`;
}

function headerRequiredWidth(col: TableColumnMeta): number {
  if (col.name === "id") return COL_PK_WIDTH;
  const titleWidth = estimateTextWidth(col.title ?? col.name, 7.5, 12);
  const subWidth = estimateTextWidth(headerSubText(col), 6.4, 10.5);
  // Header chrome: paddingInline (12) + border (1) + gap (2) + colRefBtn (~40) + resize handle buffer (8).
  return Math.ceil(Math.max(titleWidth, subWidth)) + 63;
}

function baseWidthForColumnKind(kind: TableColumnMeta["kind"]): number {
  switch (kind) {
    case "bool":
      return 72;
    case "int":
    case "num":
    case "ratio":
      return 112;
    case "enum":
      return 132;
    case "devNote":
      return 220;
    case "list":
    case "asset":
    case "message":
      return 200;
    default:
      return 156;
  }
}

export function minWidthForColumn(col: Pick<TableColumnMeta, "name">): number {
  return col.name === "id" ? MIN_PK_WIDTH : MIN_COLUMN_WIDTH;
}

export function clampColumnWidth(col: Pick<TableColumnMeta, "name">, width: number): number {
  const min = minWidthForColumn(col);
  return Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(min, width)));
}

/** Default column width that accommodates header title/subtitle without truncation. */
export function widthForColumn(col: TableColumnMeta): number {
  if (col.name === "id") return COL_PK_WIDTH;
  const base = baseWidthForColumnKind(col.kind);
  const headerMin = headerRequiredWidth(col);
  return Math.min(MAX_DEFAULT_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, base, headerMin));
}

/** Computes a best-fit column width from the header and all row cell contents. */
export function autoFitColumnWidth(col: TableColumnMeta, rows: readonly TableRowEntry[]): number {
  if (col.name === "id") {
    let needed = Math.max(MIN_PK_WIDTH, Math.ceil(estimateTextWidth("id", 7.5, 12)) + 84);
    for (const row of rows) {
      needed = Math.max(needed, Math.ceil(estimateTextWidth(row.id, 7.6, 12)) + 76);
    }
    return clampColumnWidth(col, needed);
  }
  let needed = headerRequiredWidth(col);
  const cellChrome =
    col.kind === "asset"
      ? 56
      : col.kind === "ref" || col.kind === "message"
        ? 44
        : col.kind === "list"
          ? 36
          : 24;
  for (const row of rows) {
    const text = formatCellDisplay(row.cells[col.name], col);
    if (text === "") continue;
    needed = Math.max(needed, Math.ceil(estimateTextWidth(text, 7.6, 12)) + cellChrome);
  }
  return clampColumnWidth(col, needed);
}

export interface ColumnResizeOptions {
  readonly pointerId: number;
  readonly startX: number;
  readonly startWidth: number;
  readonly minWidth: number;
  readonly maxWidth?: number;
  readonly onWidth: (width: number) => void;
  readonly onEnd?: () => void;
}

/** Attaches window pointer/blur listeners for a column resize drag and returns an idempotent cleanup. */
export function startColumnResize(options: ColumnResizeOptions): () => void {
  const {
    pointerId,
    startX,
    startWidth,
    minWidth,
    maxWidth = MAX_COLUMN_WIDTH,
    onWidth,
    onEnd,
  } = options;
  const stop = new AbortController();
  const finish = () => {
    if (stop.signal.aborted) return;
    stop.abort();
    onEnd?.();
  };
  const onMove = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    const next = Math.round(
      Math.min(maxWidth, Math.max(minWidth, startWidth + (event.clientX - startX))),
    );
    onWidth(next);
  };
  const onUp = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    finish();
  };
  window.addEventListener("pointermove", onMove, { signal: stop.signal });
  window.addEventListener("pointerup", onUp, { signal: stop.signal });
  window.addEventListener("pointercancel", onUp, { signal: stop.signal });
  window.addEventListener("blur", finish, { signal: stop.signal });
  return finish;
}

/** Computes scrollTop that centers a virtualized row within `[headerHeight, viewportHeight]`. */
export function centeredTableScrollTop(options: {
  readonly itemStart: number;
  readonly itemSize: number;
  readonly viewportHeight: number;
  readonly headerHeight: number;
  readonly maxScrollTop: number;
}): number {
  const { itemStart, itemSize, viewportHeight, headerHeight, maxScrollTop } = options;
  const visibleBodyHeight = Math.max(0, viewportHeight - headerHeight);
  const targetViewportTop = headerHeight + Math.max(0, (visibleBodyHeight - itemSize) / 2);
  return Math.max(0, Math.min(maxScrollTop, itemStart - targetViewportTop));
}

interface PendingFocus {
  readonly rowId?: string;
  readonly column?: string;
  readonly seq: number;
  readonly align?: "auto" | "center";
}

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    backgroundColor: color.panel,
    color: color.ink,
  },
  toolbar: {
    flexWrap: "wrap",
    gap: space.m,
    backgroundColor: color.panel,
  },
  titleGroup: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    minWidth: 0,
  },
  title: {
    fontWeight: font.strong,
    whiteSpace: "nowrap",
  },
  metaTag: {
    paddingInline: space.m,
    paddingBlock: 2,
    borderRadius: radius.sm,
    backgroundColor: color.field,
    color: color.muted,
    fontSize: size.small,
    whiteSpace: "nowrap",
  },
  searchBox: {
    maxWidth: 260,
    minWidth: 160,
  },
  filterGroup: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
  },
  spacer: {
    flexGrow: 1,
  },
  warnBanner: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    paddingInline: space.xl,
    paddingBlock: space.s,
    backgroundColor: color.warningSoft,
    color: color.warning,
    fontSize: size.small,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  errorBanner: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
    paddingInline: space.xl,
    paddingBlock: space.s,
    backgroundColor: color.errorSoft,
    color: color.error,
    fontSize: size.small,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  sortGlyph: {
    marginInlineStart: space.xs,
    color: color.accent,
    fontSize: 10,
  },
  selectableText: {
    userSelect: "text",
  },
  scroller: {
    flex: "1 1 0",
    minHeight: 0,
    overflow: "auto",
    position: "relative",
    outline: "none",
  },
  tableCanvas: {
    position: "relative",
    minWidth: "100%",
  },
  headerRow: {
    position: "sticky",
    top: 0,
    zIndex: 5,
    display: "flex",
    alignItems: "stretch",
    height: HEADER_HEIGHT,
    backgroundColor: color.rail,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    cursor: "default",
    userSelect: "none",
  },
  headerCell: {
    position: "relative",
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.xs,
    paddingInline: space.m,
    boxSizing: "border-box",
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: color.line,
    fontSize: size.small,
    fontWeight: font.strong,
    color: color.muted,
    backgroundColor: color.rail,
    cursor: "default",
  },
  headerSticky: {
    position: "sticky",
    zIndex: 7,
  },
  pkStickyEdge: {
    borderRightColor: color.lineStrong,
  },
  pkStickyShadow: {
    boxShadow: "4px 0 10px -4px rgb(17 17 27 / 0.55)",
  },
  resizeHandle: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: -3,
    width: 6,
    zIndex: 2,
    cursor: "col-resize",
    touchAction: "none",
    borderRadius: 2,
    outline: "none",
    backgroundColor: {
      default: "transparent",
      ":hover": color.accent,
      ":focus-visible": color.accent,
      ":active": color.accent,
    },
    transitionProperty: "background-color",
    transitionDuration: motion.fast,
  },
  resizeHandleActive: {
    backgroundColor: color.accent,
  },
  headerMeta: {
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
    lineHeight: 1.2,
  },
  headerSub: {
    fontWeight: font.regular,
    fontSize: 10,
    color: color.muted,
  },
  virtualBody: {
    position: "relative",
  },
  dataRow: {
    position: "absolute",
    top: 0,
    left: 0,
    display: "flex",
    alignItems: "stretch",
    height: ROW_HEIGHT,
    scrollMarginTop: 36,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: {
      default: color.panel,
      ":hover": color.hover,
    },
    cursor: "default",
  },
  dataRowError: {
    backgroundColor: {
      default: color.errorSoft,
      ":hover": color.errorSoft,
    },
  },
  stickyCell: {
    position: "sticky",
    zIndex: 4,
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    boxSizing: "border-box",
    overflow: "hidden",
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: color.line,
    backgroundColor: color.panel,
  },
  stickyCellError: {
    backgroundColor: color.errorSoft,
  },
  orderCell: {
    justifyContent: "space-between",
    paddingInline: space.xs,
    gap: 2,
    color: color.muted,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
  },
  orderBtns: {
    display: "flex",
    flexDirection: "column",
    gap: 1,
  },
  orderBtn: {
    width: 16,
    height: 11,
    padding: 0,
    borderRadius: radius.sm,
  },
  refsCell: {
    justifyContent: "center",
    paddingInline: space.xs,
  },
  refBadgeBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: 28,
    height: 20,
    paddingInline: space.s,
    borderRadius: radius.sm,
    backgroundColor: {
      default: color.field,
      ":hover": color.pressed,
    },
    color: color.ink,
    fontSize: size.small,
    fontWeight: font.strong,
    fontVariantNumeric: "tabular-nums",
    cursor: "default",
  },
  refBadgeZero: {
    color: color.muted,
    fontWeight: font.regular,
  },
  refBadgeWarn: {
    backgroundColor: color.warningSoft,
    color: color.warning,
  },
  pkCell: {
    justifyContent: "space-between",
    paddingInline: space.m,
    gap: space.xs,
  },
  pkText: {
    flexGrow: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontFamily: font.code,
    fontSize: size.small,
    fontWeight: font.strong,
    userSelect: "text",
    cursor: "text",
  },
  pkErrorDot: {
    flexShrink: 0,
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.error,
  },
  pkActions: {
    display: "flex",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  gridCellWrap: {
    flexShrink: 0,
    display: "flex",
    alignItems: "stretch",
    boxSizing: "border-box",
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: color.line,
  },
  dialogBody: {
    display: "flex",
    flexDirection: "column",
    gap: space.l,
    padding: space.xl,
  },
  dialogFields: {
    display: "grid",
    gridTemplateColumns: "minmax(88px, auto) minmax(0, 1fr)",
    alignItems: "center",
    gap: `${space.m} ${space.l}`,
    maxHeight: "42vh",
    overflowY: "auto",
    paddingRight: space.xs,
  },
  dialogScrollHint: {
    fontSize: size.small,
    color: color.muted,
    textAlign: "right",
  },
  dialogSelectInvalid: {
    borderColor: color.error,
  },
  dialogWarning: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.s,
    padding: space.m,
    borderRadius: radius.control,
    backgroundColor: color.warningSoft,
    color: color.warning,
    fontSize: size.small,
  },
  disabledActionWrap: {
    display: "inline-flex",
  },
  dialogFieldLabel: {
    color: color.muted,
    fontSize: size.small,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  dialogError: {
    color: color.error,
    fontSize: size.small,
    userSelect: "text",
  },
  dialogFooter: {
    display: "flex",
    justifyContent: "flex-end",
    gap: space.m,
  },
  colRefBtn: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    height: 18,
    paddingInline: space.s,
    borderRadius: radius.sm,
    backgroundColor: {
      default: color.field,
      ":hover": color.pressed,
    },
    color: color.ink,
    fontSize: 10,
    fontWeight: font.strong,
    fontVariantNumeric: "tabular-nums",
    cursor: "default",
    whiteSpace: "nowrap",
  },
  colRefDead: {
    color: color.muted,
    fontWeight: font.regular,
  },
  colRefWarn: {
    backgroundColor: color.warningSoft,
    color: color.warning,
  },
});

const MOVE_UP_ICON = { path: "M4 10l4-4 4 4" } as const;
const MOVE_DOWN_ICON = { path: "M4 6l4 4 4-4" } as const;
const TYPE_EDITABLE_KINDS = new Set(["int", "num", "ratio", "string", "list", "devNote"]);

function hasNativeTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
}

/** Drag & double-click resize handle placed on the trailing edge of a table header cell. */
function ColumnResizeHandle({
  col,
  width,
  active,
  allRows,
  onResizeStart,
  onWidthChange,
}: {
  readonly col: TableColumnMeta;
  readonly width: number;
  readonly active: boolean;
  readonly allRows: readonly TableRowEntry[];
  onResizeStart(col: TableColumnMeta, event: ReactPointerEvent<HTMLDivElement>): void;
  onWidthChange(colName: string, width: number): void;
}) {
  return (
    <div
      role="separator"
      tabIndex={0}
      data-resize-handle={col.name}
      aria-orientation="vertical"
      aria-label={`Resize ${col.title ?? col.name} column`}
      aria-valuenow={width}
      aria-valuemin={minWidthForColumn(col)}
      aria-valuemax={MAX_COLUMN_WIDTH}
      title="Drag to resize column; double-click to auto-fit"
      onPointerDown={(event) => {
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId);
        } catch {}
        onResizeStart(col, event);
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onWidthChange(col.name, autoFitColumnWidth(col, allRows));
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === "ArrowRight" ? 16 : -16;
        onWidthChange(col.name, clampColumnWidth(col, width + delta));
      }}
      {...stylex.props(styles.resizeHandle, active && styles.resizeHandleActive)}
    />
  );
}

/** Visual spreadsheet editor for managed `tables/*.csv` files. */
export function TableView({ file }: { readonly file: string }) {
  const editor = useEditor();
  const dataRoot = useSession((s) => s.data.get(file));
  const allData = useSession((s) => s.data);
  const assets = useSession((s) => s.assets);
  const dataFiles = useExtensions((s) => s.dataFiles);
  const contentMeta = useContentMeta();
  const contentRefs = useContentReferences();
  const focusedCell = useFocusedCell();

  const tableMeta = useMemo(
    () => contentMeta.tables.find((t) => t.file === file),
    [contentMeta.tables, file],
  );
  const tableName = tableMeta?.name ?? file;

  const allRows = useMemo(() => orderedTableRowEntries(dataRoot), [dataRoot]);
  const allRowIds = useMemo(() => new Set(allRows.map((r) => r.id)), [allRows]);
  const columns = useMemo(() => columnsForTable(tableMeta), [tableMeta]);
  const dataColumns = useMemo(() => columns.filter((c) => c.name !== "id"), [columns]);

  const documents = useSession((s) => s.documents);
  const prefabNames = useMemo(() => new Set(assetsOfKind(editor, "prefab")), [editor, documents]);

  const [activeCell, rawDispatchActive] = useReducer(reduceActiveCell, IDLE_ACTIVE_CELL);
  // Synchronous shadow ref prevents same-tick Enter+blur double-submits and stale reads.
  const activeCellRef = useRef<ActiveCell>(activeCell);
  activeCellRef.current = activeCell;
  const dispatchActive = useCallback((action: ActiveCellAction): ActiveCell => {
    const next = reduceActiveCell(activeCellRef.current, action);
    activeCellRef.current = next;
    rawDispatchActive(action);
    return next;
  }, []);

  const nextRequestIdRef = useRef(0);
  const [filter, setFilter] = useState<TableFilterState>({ query: "", status: "all" });
  const [sort, setSort] = useState<TableSortState>(NONE_TABLE_SORT);
  const [selection, setSelection] = useState<TableSelection | null>(null);
  const selected = selection?.focus ?? null;
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<RowDialogState>({ kind: "closed" });
  const dialogRef = useRef<RowDialogState>(dialog);
  dialogRef.current = dialog;
  const [highlighted, setHighlighted] = useState<PendingFocus | null>(null);
  const [columnWidthsByFile, setColumnWidthsByFile] = useState<
    Readonly<Record<string, Readonly<Record<string, number>>>>
  >({});
  const [resizingCol, setResizingCol] = useState<string | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const suppressHeaderClickRef = useRef(false);
  const clearSuppressHeaderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      resizeCleanupRef.current?.();
      if (clearSuppressHeaderTimerRef.current !== null) {
        clearTimeout(clearSuppressHeaderTimerRef.current);
        clearSuppressHeaderTimerRef.current = null;
      }
    },
    [],
  );

  // Register active local draft guard (cell edits/submits/conflicts + open insert/rename dialogs)
  // so server reload defers until the user finishes or cancels without dropping input.
  useEffect(
    () =>
      editor.registerLocalDraftGuard(() =>
        hasActiveTableDraft(activeCellRef.current, dialogRef.current),
      ),
    [editor],
  );

  useEffect(() => {
    editor.notifyLocalDraftChanged();
  }, [activeCell.kind, dialog.kind, editor]);

  // Clean up ActiveCell whenever switching files or when active row is deleted / undone.
  useEffect(() => {
    dispatchActive({ type: "syncContext", file, rowIds: allRowIds });
  }, [allRowIds, dispatchActive, file]);

  // Precompute cross-table reference and message lookup maps for pickers, jump links, and error detection.
  const lookup = useMemo<TableCellLookup>(() => {
    const refRowIdsByTable = new Map<string, readonly string[]>();
    const refFileByTable = new Map<string, string>();
    for (const t of contentMeta.tables) {
      refFileByTable.set(t.name, t.file);
      const tData = allData.get(t.file);
      refRowIdsByTable.set(t.name, isDataObject(tData) ? orderedRowIds(tData) : []);
    }
    const messageFile = contentMeta.i18n?.sourceFile ?? null;
    const messageEntries = new Map<string, string>();
    if (messageFile) {
      const mData = allData.get(messageFile);
      if (isDataObject(mData)) {
        for (const [key, val] of Object.entries(mData)) {
          if (typeof val === "string") messageEntries.set(key, val);
        }
      }
    }
    return { refRowIdsByTable, refFileByTable, messageFile, messageEntries };
  }, [allData, contentMeta.i18n?.sourceFile, contentMeta.tables]);

  const cellErrors = useMemo(() => {
    const app = editor.view.state.current?.app ?? null;
    const externalIssues =
      dataRoot === undefined
        ? []
        : dataFiles
            .filter((def) => file.endsWith(def.suffix))
            .flatMap((def) => def.problems?.(file, dataRoot, app) ?? []);
    const refSets = new Map<string, ReadonlySet<string>>();
    for (const [tName, ids] of lookup.refRowIdsByTable) {
      refSets.set(tName, new Set(ids));
    }
    return detectCellErrors({
      file,
      rows: allRows,
      columns,
      refRowIdsByTable: refSets,
      messageKeys: new Set(lookup.messageEntries.keys()),
      hasI18nCatalog: lookup.messageFile !== null,
      assetNames: assetNames(editor),
      prefabNames,
      externalIssues,
    });
  }, [allRows, assets, columns, dataFiles, dataRoot, editor, file, lookup, prefabNames]);

  const errorRowIds = useMemo(() => new Set(cellErrors.keys()), [cellErrors]);

  const getRowUsage = useCallback(
    (rowId: string) => {
      const target: ContentTarget = { kind: "table", table: tableName, key: rowId };
      return contentRefs.get(target);
    },
    [contentRefs, tableName],
  );

  const unusedRowCount = useMemo(
    () => allRows.reduce((count, row) => count + (isRowUnused(getRowUsage(row.id)) ? 1 : 0), 0),
    [allRows, getRowUsage],
  );

  const coverage = tableRowCoverage(contentRefs, tableName);

  const tableUnknownReasons = useMemo(
    () =>
      contentRefs.unknownReasons.filter(
        (r) =>
          r.scope === "all" ||
          (r.scope === "table-rows" && (r.table === undefined || r.table === tableName)),
      ),
    [contentRefs.unknownReasons, tableName],
  );

  const filteredRows = useMemo(
    () =>
      filterTableRows({
        file,
        rows: allRows,
        columns,
        filter,
        activeCell,
        errorRowIds,
        getRowUsage,
      }),
    [activeCell, allRows, columns, errorRowIds, file, filter, getRowUsage],
  );

  const visibleRows = useMemo(
    () => sortTableRows(filteredRows, columns, sort),
    [columns, filteredRows, sort],
  );

  const normalizedRange = useMemo(
    () => normalizeCellRange(selection, visibleRows, dataColumns),
    [dataColumns, selection, visibleRows],
  );

  const activeRowIndex = useMemo(() => {
    if (activeCell.kind === "idle" || activeCell.file !== file) return null;
    const idx = visibleRows.findIndex((row) => row.id === activeCell.rowId);
    return idx >= 0 ? idx : null;
  }, [activeCell, file, visibleRows]);

  const rangeExtractor = useMemo(
    () => createPinnedRangeExtractor(activeRowIndex),
    [activeRowIndex],
  );

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const [headerHeight, setHeaderHeight] = useState(HEADER_HEIGHT);
  const [isScrolledX, setIsScrolledX] = useState(false);
  const dialogFieldsRef = useRef<HTMLDivElement | null>(null);
  const dialogFieldsFadeRef = useScrollFade(dialogFieldsRef, "y");
  const [dialogCanScrollDown, setDialogCanScrollDown] = useState(false);
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const sync = () => {
      const next = header.offsetHeight;
      if (next > 0) setHeaderHeight((prev) => (prev === next ? prev : next));
    };
    sync();
    const Resize = header.ownerDocument.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
    if (typeof Resize !== "function") return;
    const observer = new Resize(sync);
    observer.observe(header);
    return () => observer.disconnect();
  }, [dataColumns.length]);

  const virtualizer = useVirtualizer({
    count: visibleRows.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => ROW_HEIGHT,
    scrollMargin: headerHeight,
    scrollPaddingStart: headerHeight,
    overscan: 10,
    rangeExtractor,
  });

  const fileColumnWidths = columnWidthsByFile[file] ?? {};
  const setColumnWidth = useCallback(
    (colName: string, width: number) => {
      setColumnWidthsByFile((prev) => ({
        ...prev,
        [file]: { ...prev[file], [colName]: width },
      }));
    },
    [file],
  );
  const defaultPkWidth = useMemo(() => {
    const fit = autoFitColumnWidth(PK_COLUMN_META, allRows);
    const maxDefault = dataColumns.length <= 4 ? 320 : 240;
    return Math.min(maxDefault, Math.max(COL_PK_WIDTH, fit));
  }, [allRows, dataColumns.length]);
  const getColumnWidth = useCallback(
    (col: TableColumnMeta) =>
      col.name === "id"
        ? (fileColumnWidths["id"] ?? defaultPkWidth)
        : (fileColumnWidths[col.name] ?? widthForColumn(col)),
    [defaultPkWidth, fileColumnWidths],
  );
  const pkWidth = getColumnWidth(PK_COLUMN_META);
  const stickyLeftTotal = COL_ORDER_WIDTH + COL_REFS_WIDTH + pkWidth;

  const beginColumnResize = useCallback(
    (col: TableColumnMeta, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      resizeCleanupRef.current?.();
      if (clearSuppressHeaderTimerRef.current !== null) {
        clearTimeout(clearSuppressHeaderTimerRef.current);
        clearSuppressHeaderTimerRef.current = null;
      }
      suppressHeaderClickRef.current = true;
      const handleEl = event.currentTarget;
      const pointerId = event.pointerId;
      setResizingCol(col.name);
      const cleanup = startColumnResize({
        pointerId,
        startX: event.clientX,
        startWidth: getColumnWidth(col),
        minWidth: minWidthForColumn(col),
        onWidth: (nextWidth) => setColumnWidth(col.name, nextWidth),
        onEnd: () => {
          if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
          setResizingCol((current) => (current === col.name ? null : current));
          if (handleEl.hasPointerCapture?.(pointerId)) {
            handleEl.releasePointerCapture?.(pointerId);
          }
          clearSuppressHeaderTimerRef.current = setTimeout(() => {
            clearSuppressHeaderTimerRef.current = null;
            suppressHeaderClickRef.current = false;
          }, 0);
        },
      });
      resizeCleanupRef.current = cleanup;
    },
    [getColumnWidth, setColumnWidth],
  );

  const handleHeaderSortClick = useCallback((colName: string) => {
    if (suppressHeaderClickRef.current) {
      suppressHeaderClickRef.current = false;
      return;
    }
    setSort((prev) => cycleColumnSort(prev, colName));
  }, []);

  const columnOffsets = useMemo(() => {
    const offsets = new Map<string, { readonly left: number; readonly width: number }>();
    let cursor = stickyLeftTotal;
    for (const col of dataColumns) {
      const width = getColumnWidth(col);
      offsets.set(col.name, { left: cursor, width });
      cursor += width;
    }
    return { offsets, totalWidth: cursor };
  }, [dataColumns, getColumnWidth, stickyLeftTotal]);

  const prepareTableFocus = useCallback(
    (target: PendingFocus) => {
      const targetRowId = target.rowId;
      if (targetRowId !== undefined) {
        const targetIdx = visibleRows.findIndex((r) => r.id === targetRowId);
        if (targetIdx < 0) return { ready: false, selector: null };
        const scroller = scrollerRef.current;
        if (target.align === "center" && scroller && scroller.clientHeight > 0) {
          const measured = virtualizer.getVirtualItems().find((v) => v.index === targetIdx);
          const itemStart = measured?.start ?? headerHeight + targetIdx * ROW_HEIGHT;
          const itemSize = measured?.size ?? ROW_HEIGHT;
          const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          virtualizer.scrollToOffset(
            centeredTableScrollTop({
              itemStart,
              itemSize,
              viewportHeight: scroller.clientHeight,
              headerHeight,
              maxScrollTop,
            }),
            { align: "start" },
          );
        } else {
          virtualizer.scrollToIndex(targetIdx, { align: target.align ?? "auto" });
        }
      }

      const scroller = scrollerRef.current;
      const targetCol = target.column;
      if (scroller && targetCol) {
        const geom = columnOffsets.offsets.get(targetCol);
        if (geom) {
          const nextLeft = horizontalScrollForCell({
            cellLeft: geom.left,
            cellWidth: geom.width,
            stickyLeftWidth: stickyLeftTotal,
            scrollLeft: scroller.scrollLeft,
            clientWidth: scroller.clientWidth,
          });
          if (nextLeft !== null) scroller.scrollLeft = nextLeft;
        }
      }

      if (targetRowId === undefined) return { ready: true, selector: null };
      const rowAttr = escapeAttrValue(targetRowId);
      const colAttr = escapeAttrValue(targetCol ?? "id");
      return { ready: true, selector: `[data-row-id="${rowAttr}"][data-col="${colAttr}"]` };
    },
    [columnOffsets.offsets, headerHeight, stickyLeftTotal, virtualizer, visibleRows],
  );

  const { requestFocus, clearFocus } = useVirtualFocusTarget<PendingFocus>({
    scrollerRef,
    prepare: prepareTableFocus,
    maxAttempts: 5,
  });

  // Reset search filter and cancel any active column resize when switching to another table file.
  useEffect(() => {
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
    setResizingCol(null);
    setFilter({ query: "", status: "all" });
    setSort(NONE_TABLE_SORT);
    setSelection(null);
    setPasteError(null);
    setDialog({ kind: "closed" });
    clearFocus();
  }, [clearFocus, file]);

  // Phase 1 of cross-panel focus: validate rowId/column, clear filters if target row is hidden, then queue DOM scroll/focus.
  const lastFocusSeq = useRef<number>(0);
  useEffect(() => {
    if (!focusedCell || focusedCell.file !== file || focusedCell.seq === lastFocusSeq.current) {
      return;
    }
    const resolution = resolveTableFocusTarget(
      focusedCell,
      allRowIds,
      allRows.map((r) => r.id),
      visibleRows.map((r) => r.id),
      dataColumns,
    );
    if (!resolution) return;
    lastFocusSeq.current = focusedCell.seq;

    const target: PendingFocus = {
      ...(resolution.rowId !== undefined ? { rowId: resolution.rowId } : {}),
      column: resolution.column,
      seq: focusedCell.seq,
      align: "center",
    };
    if (resolution.rowId !== undefined) {
      const cell = { rowId: resolution.rowId, column: resolution.column };
      setSelection({ anchor: cell, focus: cell });
    }
    setHighlighted(target);
    requestFocus(target);

    if (resolution.needsClearFilter) {
      setFilter({ query: "", status: "all" });
    }
  }, [allRowIds, allRows, dataColumns, file, focusedCell, requestFocus, visibleRows]);

  // Clear highlight ring after a short visual pulse.
  useEffect(() => {
    if (!highlighted) return;
    const seq = highlighted.seq;
    const timer = setTimeout(() => {
      setHighlighted((prev) => (prev?.seq === seq ? null : prev));
    }, 1800);
    return () => clearTimeout(timer);
  }, [highlighted]);

  const focusGridCell = useCallback(
    (rowId: string, column: string, extendRange = false) => {
      setPasteError(null);
      setSelection((prev) =>
        extendRange && prev
          ? { anchor: prev.anchor, focus: { rowId, column } }
          : { anchor: { rowId, column }, focus: { rowId, column } },
      );
      requestFocus({ rowId, column, align: "auto" });
    },
    [requestFocus],
  );

  const advanceAfterCommit = useCallback(
    (rowId: string, columnName: string, advance: CellAdvance) => {
      const rowIndex = visibleRows.findIndex((r) => r.id === rowId);
      const colIndex = dataColumns.findIndex((c) => c.name === columnName);
      if (rowIndex < 0 || colIndex < 0) return;
      const key = advance === "enter" ? "ArrowDown" : "Tab";
      const next = nextGridCell(
        { rowIndex, colIndex },
        visibleRows.length,
        dataColumns.length,
        key,
        advance === "shift-tab",
      );
      if (!next) return;
      const nextRow = visibleRows[next.rowIndex];
      const nextCol = dataColumns[next.colIndex];
      if (nextRow && nextCol) {
        focusGridCell(nextRow.id, nextCol.name);
      }
    },
    [dataColumns, focusGridCell, visibleRows],
  );

  const sendConditionalWrite = useCallback(
    async (
      submittingCell: Extract<ActiveCell, { readonly kind: "submitting" }>,
      value: DataValue | undefined,
    ): Promise<boolean> => {
      const { requestId, rowId, column, advance } = submittingCell;
      const input = buildConditionalSetInput(submittingCell, value);
      try {
        await editor.connection.run("data.set", input as never);
        // Only clear/advance if this exact request is still the active submission.
        const wasActive =
          activeCellRef.current.kind === "submitting" &&
          activeCellRef.current.requestId === requestId;
        dispatchActive({ type: "submitSucceeded", requestId });
        if (wasActive && advance) advanceAfterCommit(rowId, column, advance);
        return wasActive;
      } catch (error: unknown) {
        const conflict = extractConflictActual(error);
        if (conflict) {
          dispatchActive({
            type: "submitConflict",
            requestId,
            actual: conflict.actual,
            message: conflict.message,
          });
          return false;
        }
        const message = error instanceof Error ? error.message : String(error);
        dispatchActive({ type: "submitFailed", requestId, error: message });
        return false;
      }
    },
    [advanceAfterCommit, dispatchActive, editor.connection],
  );

  const commitActiveDraft = useCallback(
    async (advance?: CellAdvance): Promise<boolean> => {
      const current = activeCellRef.current;
      if (current.kind !== "editing") return false;
      const col = dataColumns.find((c) => c.name === current.column);
      if (!col) return false;
      const parsed = parseCellDraft(col, current.draftText);
      if (!parsed.ok) {
        dispatchActive({ type: "setError", error: parsed.error });
        return false;
      }
      const requestId = ++nextRequestIdRef.current;
      const next = dispatchActive({
        type: "beginSubmit",
        requestId,
        ...(advance !== undefined ? { advance } : {}),
      });
      if (next.kind !== "submitting" || next.requestId !== requestId) return false;
      return sendConditionalWrite(next, parsed.value);
    },
    [dataColumns, dispatchActive, sendConditionalWrite],
  );

  // For Select / Choice controls inside an open editing cell: strictly uses `activeCell.baseExpected`.
  const commitActiveValue = useCallback(
    async (nextValue: DataValue | undefined): Promise<boolean> => {
      const current = activeCellRef.current;
      if (current.kind !== "editing") return false;
      const col = dataColumns.find((c) => c.name === current.column);
      if (!col) return false;
      const draftText = formatCellDraft(nextValue, col);
      dispatchActive({ type: "changeDraft", draftText });
      const requestId = ++nextRequestIdRef.current;
      const next = dispatchActive({ type: "beginSubmit", requestId });
      if (next.kind !== "submitting" || next.requestId !== requestId) return false;
      return sendConditionalWrite(next, nextValue);
    },
    [dataColumns, dispatchActive, sendConditionalWrite],
  );

  // For single-click `bool` toggle from idle state (blocked if another cell is busy/conflicted).
  const toggleBoolCell = useCallback(
    async (
      rowId: string,
      column: TableColumnMeta,
      nextValue: boolean,
      expected: ExpectedValue,
    ): Promise<boolean> => {
      const current = activeCellRef.current;
      if (current.kind === "submitting" || current.kind === "conflict") return false;
      if (current.kind === "editing") {
        const committed = await commitActiveDraft();
        if (!committed) return false;
      }
      const requestId = ++nextRequestIdRef.current;
      const next = dispatchActive({
        type: "startSubmitDirect",
        requestId,
        file,
        rowId,
        column: column.name,
        baseExpected: expected,
        draftText: formatCellDraft(nextValue, column),
      });
      if (next.kind !== "submitting" || next.requestId !== requestId) return false;
      return sendConditionalWrite(next, nextValue);
    },
    [commitActiveDraft, dispatchActive, file, sendConditionalWrite],
  );

  const overwriteConflict = useCallback(async () => {
    const current = activeCellRef.current;
    if (current.kind !== "conflict") return;
    const col = dataColumns.find((c) => c.name === current.column);
    if (!col) return;
    const parsed = parseCellDraft(col, current.draftText);
    if (!parsed.ok) {
      dispatchActive({ type: "setError", error: parsed.error });
      return;
    }
    const requestId = ++nextRequestIdRef.current;
    const next = dispatchActive({ type: "beginSubmit", requestId });
    if (next.kind !== "submitting" || next.requestId !== requestId) return;
    await sendConditionalWrite(next, parsed.value);
  }, [dataColumns, dispatchActive, sendConditionalWrite]);

  const startEditingCell = useCallback(
    async (
      rowId: string,
      col: TableColumnMeta,
      cells: Record<string, DataValue>,
      seed?: { readonly draftText: string; readonly seeded: boolean },
    ) => {
      const current = activeCellRef.current;
      if (current.kind === "submitting" || current.kind === "conflict") return;
      if (current.kind === "editing") {
        if (current.rowId === rowId && current.column === col.name) return;
        const committed = await commitActiveDraft();
        if (!committed) return;
      }
      // A focus that is still on its way to another cell would take it from the editor, and end the edit.
      clearFocus();
      setPasteError(null);
      const cell = { rowId, column: col.name };
      setSelection({ anchor: cell, focus: cell });
      dispatchActive({
        type: "start",
        file,
        rowId,
        column: col.name,
        baseExpected: cellExpectedValue(cells, col.name),
        draftText: seed ? seed.draftText : formatCellDraft(cells[col.name], col),
        ...(seed?.seeded ? { seeded: true } : {}),
      });
    },
    [clearFocus, commitActiveDraft, dispatchActive, file],
  );

  const selectCell = useCallback(
    async (rowId: string, columnName: string, shiftKey = false) => {
      const current = activeCellRef.current;
      if (current.kind === "submitting" || current.kind === "conflict") return;
      if (current.kind === "editing") {
        if (current.rowId === rowId && current.column === columnName) return;
        const committed = await commitActiveDraft();
        if (!committed) return;
      }
      clearFocus();
      setPasteError(null);
      setSelection((prev) =>
        shiftKey && prev
          ? { anchor: prev.anchor, focus: { rowId, column: columnName } }
          : { anchor: { rowId, column: columnName }, focus: { rowId, column: columnName } },
      );
    },
    [clearFocus, commitActiveDraft],
  );

  const duplicateRow = useCallback(
    async (rowId: string, columnName: string) => {
      const source = allRows.find((r) => r.id === rowId);
      if (!source) return;
      const newId = allocateDuplicateRowId(rowId, allRowIds);
      const values: Record<string, DataValue> = {};
      for (const col of dataColumns) {
        if (!Object.hasOwn(source.cells, col.name)) continue;
        const val = source.cells[col.name];
        if (val !== undefined) values[col.name] = structuredClone(val);
      }
      try {
        await editor.connection.run("table.row.insert", {
          file,
          id: newId,
          after: rowId,
          ...(Object.keys(values).length > 0 ? { values } : {}),
        } as never);
        setPasteError(null);
        focusGridCell(newId, columnName);
      } catch (error: unknown) {
        setPasteError(error instanceof Error ? error.message : String(error));
      }
    },
    [allRowIds, allRows, dataColumns, editor.connection, file, focusGridCell],
  );

  const applyTsvPaste = useCallback(
    async (tsvText: string) => {
      if (!normalizedRange) return;
      const refSets = new Map<string, ReadonlySet<string>>();
      for (const [tName, ids] of lookup.refRowIdsByTable) {
        refSets.set(tName, new Set(ids));
      }
      const plan = buildTsvPastePlan({
        file,
        tsvText,
        range: normalizedRange,
        visibleRows,
        dataColumns,
        lookup: {
          refRowIdsByTable: refSets,
          messageKeys: new Set(lookup.messageEntries.keys()),
          hasI18nCatalog: lookup.messageFile !== null,
          assetNames: assetNames(editor),
          prefabNames,
        },
      });
      if (!plan.ok) {
        setPasteError(plan.error);
        return;
      }
      setPasteError(null);
      if (plan.commands.length === 0) return;
      const ok = await editor.sendAll("table.paste", plan.commands as never);
      if (!ok) {
        setPasteError("Failed to apply pasted cells");
      }
    },
    [dataColumns, editor, file, lookup, normalizedRange, prefabNames, visibleRows],
  );

  const handleGridCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    if (activeCellRef.current.kind !== "idle" || !normalizedRange || hasNativeTextSelection()) {
      return;
    }
    const tsv = serializeSelectionToTsv(normalizedRange, visibleRows, dataColumns);
    event.preventDefault();
    event.clipboardData?.setData("text/plain", tsv);
    void navigator.clipboard?.writeText?.(tsv).catch(() => {});
  };

  const handleGridPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (activeCellRef.current.kind !== "idle" || !normalizedRange) return;
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (text === "") return;
    event.preventDefault();
    void applyTsvPaste(text);
  };

  const moveRow = useCallback(
    async (rowId: string, direction: "up" | "down") => {
      const idx = allRows.findIndex((r) => r.id === rowId);
      if (idx < 0) return;
      if (direction === "up" && idx > 0) {
        const anchor = allRows[idx - 1]!.id;
        await editor.run("table.row.move", { file, id: rowId, before: anchor } as never);
      } else if (direction === "down" && idx + 1 < allRows.length) {
        const anchor = allRows[idx + 1]!.id;
        await editor.run("table.row.move", { file, id: rowId, after: anchor } as never);
      }
    },
    [allRows, editor, file],
  );

  const handleGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as { closest?: (selector: string) => unknown } | null;
    if (
      target &&
      typeof target.closest === "function" &&
      target.closest('button, input, textarea, select, [role="separator"]')
    ) {
      return;
    }
    if (isComposing(event)) return;
    if (activeCellRef.current.kind !== "idle") return;
    if (!selected || visibleRows.length === 0 || dataColumns.length === 0) return;

    const rowIndex = visibleRows.findIndex((r) => r.id === selected.rowId);
    const colIndex = dataColumns.findIndex((c) => c.name === selected.column);
    if (rowIndex < 0 || colIndex < 0) return;

    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.altKey && !event.shiftKey) {
      const lower = event.key.toLowerCase();
      if (lower === "d") {
        event.preventDefault();
        void duplicateRow(selected.rowId, selected.column);
        return;
      }
      if (lower === "c") {
        if (normalizedRange && !hasNativeTextSelection()) {
          const tsv = serializeSelectionToTsv(normalizedRange, visibleRows, dataColumns);
          void navigator.clipboard?.writeText?.(tsv).catch(() => {});
        }
        return;
      }
      if (lower === "v") return;
    }

    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      void moveRow(selected.rowId, event.key === "ArrowUp" ? "up" : "down");
      return;
    }

    if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      const row = visibleRows[rowIndex]!;
      const col = dataColumns[colIndex]!;
      if (col.kind === "bool") {
        const current = typeof row.cells[col.name] === "boolean" ? row.cells[col.name] : false;
        void toggleBoolCell(row.id, col, !current, cellExpectedValue(row.cells, col.name));
        return;
      }
      void startEditingCell(row.id, col, row.cells);
      return;
    }

    const next = nextGridCell(
      { rowIndex, colIndex },
      visibleRows.length,
      dataColumns.length,
      event.key,
      event.shiftKey,
    );
    if (next) {
      event.preventDefault();
      const nextRow = visibleRows[next.rowIndex];
      const nextCol = dataColumns[next.colIndex];
      if (nextRow && nextCol) {
        const extendRange = event.shiftKey && event.key !== "Tab";
        focusGridCell(nextRow.id, nextCol.name, extendRange);
      }
      return;
    }

    if (
      !mod &&
      !event.altKey &&
      event.key.length === 1 &&
      event.key !== " " &&
      dialog.kind === "closed"
    ) {
      const row = visibleRows[rowIndex]!;
      const col = dataColumns[colIndex]!;
      if (TYPE_EDITABLE_KINDS.has(col.kind)) {
        event.preventDefault();
        void startEditingCell(row.id, col, row.cells, { draftText: event.key, seeded: true });
      }
    }
  };

  const requiredDataColumns = useMemo(
    () => dataColumns.filter((col) => !col.optional),
    [dataColumns],
  );
  useLayoutEffect(() => {
    const node = dialog.kind === "insert" ? dialogFieldsRef.current : null;
    if (!node) {
      setDialogCanScrollDown(false);
      return;
    }
    setDialogCanScrollDown(node.scrollHeight - node.scrollTop - node.clientHeight > 2);
  }, [dialog.kind, requiredDataColumns.length]);

  const openInsertDialog = () => {
    const drafts = defaultDraftsForNewRow(dataColumns, {
      refRowIdsByTable: lookup.refRowIdsByTable,
      messageKeys: [...lookup.messageEntries.keys()],
      firstAssetOfKind: (assetKind) => assetsOfKind(editor, assetKind)[0],
    });
    setDialog({ kind: "insert", id: "", drafts });
  };

  const submitInsertRow = async () => {
    if (dialog.kind !== "insert") return;
    const id = dialog.id.trim();
    if (id === "") {
      setDialog({ ...dialog, error: "Enter a row ID", errorField: "id" });
      return;
    }
    if (allRowIds.has(id)) {
      setDialog({ ...dialog, error: `ID "${id}" already exists`, errorField: "id" });
      return;
    }
    const values: Record<string, DataValue> = {};
    for (const col of requiredDataColumns) {
      const raw = dialog.drafts[col.name] ?? "";
      const parsed = parseCellDraft(col, raw);
      if (!parsed.ok) {
        setDialog({
          ...dialog,
          error: `${col.title ?? col.name}: ${parsed.error}`,
          errorField: col.name,
        });
        return;
      }
      if (parsed.value !== undefined) values[col.name] = parsed.value;
    }
    try {
      await editor.connection.run("table.row.insert", {
        file,
        id,
        ...(Object.keys(values).length > 0 ? { values } : {}),
      } as never);
      setDialog({ kind: "closed" });
      const cell = { rowId: id, column: dataColumns[0]?.name ?? "id" };
      setSelection({ anchor: cell, focus: cell });
    } catch (error: unknown) {
      const formatted = formatTableError(error, columns);
      setDialog({
        ...dialog,
        error: formatted.message,
        ...(formatted.field !== undefined ? { errorField: formatted.field } : {}),
      });
    }
  };

  const submitRenameRow = async () => {
    if (dialog.kind !== "rename") return;
    const to = dialog.to.trim();
    if (to === "") {
      setDialog({ ...dialog, error: "Enter a new primary key ID" });
      return;
    }
    if (to === dialog.from) {
      setDialog({ kind: "closed" });
      return;
    }
    try {
      await editor.connection.run("table.row.rename", {
        file,
        from: dialog.from,
        to,
        ...(dialog.warning !== undefined ? { allowIncompleteCoverage: true } : {}),
      } as never);
      setDialog({ kind: "closed" });
      setSelection((prev) => {
        if (!prev) return prev;
        const anchor =
          prev.anchor.rowId === dialog.from ? { ...prev.anchor, rowId: to } : prev.anchor;
        const focus = prev.focus.rowId === dialog.from ? { ...prev.focus, rowId: to } : prev.focus;
        return { anchor, focus };
      });
    } catch (error: unknown) {
      setDialog({ ...dialog, error: formatTableError(error, columns).message });
    }
  };

  const submitDeleteRow = async () => {
    if (dialog.kind !== "delete") return;
    try {
      await editor.connection.run("table.row.delete", {
        file,
        id: dialog.rowId,
        ...(dialog.warning !== undefined ? { allowIncompleteCoverage: true } : {}),
      } as never);
      setDialog({ kind: "closed" });
    } catch (error: unknown) {
      setDialog({ ...dialog, error: formatTableError(error, columns).message });
    }
  };

  if (!isDataObject(dataRoot) || !tableMeta) {
    return (
      <div {...stylex.props(styles.root)}>
        <Empty>
          {!tableMeta ? `Loading table metadata: ${file}` : `Failed to load table data: ${file}`}
        </Empty>
      </div>
    );
  }

  const filterOptions: readonly { readonly id: TableFilterStatus; readonly label: string }[] = [
    { id: "all", label: "All" },
    { id: "errors", label: "Errors" },
    { id: "unused", label: "Unused" },
  ];

  const virtualItems = virtualizer.getVirtualItems();

  return (
    <div {...stylex.props(styles.root)}>
      <PanelToolbar label={tableName} style={styles.toolbar}>
        <div {...stylex.props(styles.titleGroup)}>
          <Icon name="grid" />
          <span {...stylex.props(styles.title)}>{tableName}</span>
          <span {...stylex.props(styles.metaTag, shared.number)}>
            {visibleRows.length === allRows.length
              ? `${allRows.length} ${allRows.length === 1 ? "row" : "rows"}`
              : `${visibleRows.length} / ${allRows.length} rows`}
          </span>
          {tableMeta.subpackage && (
            <span {...stylex.props(styles.metaTag)}>Subpackage: {tableMeta.subpackage}</span>
          )}
          {tableMeta.boundToNameList && (
            <Tooltip text="Bound to component name list; edit the CSV and run takten check to rename primary keys">
              <span {...stylex.props(styles.metaTag)}>Name List</span>
            </Tooltip>
          )}
          {coverage !== "complete" && (
            <CoveragePopover
              coverage={coverage}
              reasons={tableUnknownReasons}
              label="Table code coverage"
            />
          )}
        </div>

        <SearchInput
          label="Search row ID or text"
          clearLabel="Clear search"
          placeholder="Search ID or cell values…"
          value={filter.query}
          style={styles.searchBox}
          onChange={(query) => setFilter((prev) => ({ ...prev, query }))}
        />

        <div {...stylex.props(styles.filterGroup)} role="group" aria-label="Status filter">
          {filterOptions.map((opt) => (
            <Button
              key={opt.id}
              look="quiet"
              pressed={filter.status === opt.id}
              onClick={() => setFilter((prev) => ({ ...prev, status: opt.id }))}
            >
              {opt.label}
              {opt.id === "errors" && errorRowIds.size > 0 && (
                <Badge look="subtle" tone="error">
                  {errorRowIds.size}
                </Badge>
              )}
              {opt.id === "unused" && unusedRowCount > 0 && (
                <Badge look="subtle" tone="muted">
                  {unusedRowCount}
                </Badge>
              )}
            </Button>
          ))}
        </div>

        <div {...stylex.props(styles.spacer)} />

        <Button look="primary" icon="plus" onClick={openInsertDialog}>
          New Row
        </Button>
        <IconButton
          icon="code"
          label="View Source"
          onClick={() => {
            const rowId = selected?.rowId;
            void (async () => {
              let line: number | undefined;
              let column: number | undefined;
              if (rowId) {
                try {
                  const res = (await editor.service.post("/_editor/code/read", { file })) as {
                    readonly text?: string;
                  };
                  if (typeof res.text === "string") {
                    const pos = locateCsvLineForRowId(res.text, rowId);
                    if (pos) {
                      line = pos.line;
                      column = pos.column;
                    }
                  }
                } catch {
                  // Fall back to opening file at top.
                }
              }
              openCodeLocation(editor, {
                file,
                ...(line !== undefined ? { line } : {}),
                ...(column !== undefined ? { column } : {}),
              });
            })();
          }}
        />
      </PanelToolbar>

      {filter.status === "unused" && coverage !== "complete" && (
        <div {...stylex.props(styles.warnBanner)}>
          <Icon name="problem" size={14} />
          <span data-selectable="true" {...stylex.props(styles.selectableText)}>
            Code reference coverage is incomplete ({coverageLabel(coverage)}); rows with unknown
            coverage are excluded from Unused.
          </span>
        </div>
      )}

      {pasteError !== null && (
        <div role="alert" {...stylex.props(styles.errorBanner)}>
          <span data-selectable="true" {...stylex.props(styles.selectableText)}>
            {pasteError}
          </span>
          <IconButton
            small
            icon="close"
            label="Dismiss paste error"
            onClick={() => setPasteError(null)}
          />
        </div>
      )}

      <div
        ref={scrollerRef}
        role="grid"
        aria-label={tableName}
        tabIndex={0}
        onScroll={(event) => {
          const next = event.currentTarget.scrollLeft > 1;
          setIsScrolledX((prev) => (prev === next ? prev : next));
        }}
        onKeyDown={handleGridKeyDown}
        onCopy={handleGridCopy}
        onPaste={handleGridPaste}
        {...stylex.props(styles.scroller)}
      >
        <div {...stylex.props(styles.tableCanvas)} style={{ width: columnOffsets.totalWidth }}>
          <div ref={headerRef} role="row" {...stylex.props(styles.headerRow)}>
            <div
              role="columnheader"
              {...stylex.props(styles.headerCell, styles.headerSticky)}
              style={{ width: COL_ORDER_WIDTH, left: 0 }}
            >
              #
            </div>
            <div
              role="columnheader"
              {...stylex.props(styles.headerCell, styles.headerSticky)}
              style={{ width: COL_REFS_WIDTH, left: LEFT_REFS }}
            >
              Refs
            </div>
            <div
              role="columnheader"
              {...stylex.props(
                styles.headerCell,
                styles.headerSticky,
                styles.pkStickyEdge,
                isScrolledX && styles.pkStickyShadow,
              )}
              aria-sort={
                sort.kind === "sorted" && sort.column === "id"
                  ? sort.direction === "asc"
                    ? "ascending"
                    : "descending"
                  : "none"
              }
              onClick={() => handleHeaderSortClick("id")}
              style={{ width: pkWidth, left: LEFT_PK }}
            >
              <div {...stylex.props(styles.headerMeta)}>
                <span>
                  id
                  {sort.kind === "sorted" && sort.column === "id" && (
                    <span {...stylex.props(styles.sortGlyph)}>
                      {sort.direction === "asc" ? "↑" : "↓"}
                    </span>
                  )}
                </span>
                <span {...stylex.props(styles.headerSub)}>PK</span>
              </div>
              <ColumnResizeHandle
                col={PK_COLUMN_META}
                width={pkWidth}
                active={resizingCol === "id"}
                allRows={allRows}
                onResizeStart={beginColumnResize}
                onWidthChange={setColumnWidth}
              />
            </div>
            {dataColumns.map((col) => {
              const colWidth = getColumnWidth(col);
              const colUsage = contentRefs.getColumn(tableName, col.name);
              const colComplete = colUsage.coverage === "complete";
              const colSort =
                sort.kind === "sorted" && sort.column === col.name ? sort.direction : null;
              const colTooltip = colComplete
                ? colUsage.totalCount === 0
                  ? `View column references: ${col.name} (0 code refs)`
                  : `View column references: ${col.name} (${colUsage.totalCount} code ${colUsage.totalCount === 1 ? "ref" : "refs"})`
                : `View column references: ${col.name} (coverage incomplete: ${coverageLabel(colUsage.coverage)})`;
              return (
                <div
                  key={col.name}
                  role="columnheader"
                  {...stylex.props(styles.headerCell)}
                  aria-sort={
                    colSort === "asc" ? "ascending" : colSort === "desc" ? "descending" : "none"
                  }
                  title={col.description ?? col.name}
                  onClick={() => handleHeaderSortClick(col.name)}
                  style={{ width: colWidth }}
                >
                  <div {...stylex.props(styles.headerMeta)}>
                    <span {...stylex.props(shared.ellipsis)}>
                      {col.title ?? col.name}
                      {colSort !== null && (
                        <span {...stylex.props(styles.sortGlyph)}>
                          {colSort === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </span>
                    <span {...stylex.props(styles.headerSub)}>{headerSubText(col)}</span>
                  </div>
                  <Tooltip text={colTooltip}>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        editor.openColumnUsages(tableName, col.name, `${tableName}.${col.name}`);
                      }}
                      {...stylex.props(
                        styles.colRefBtn,
                        shared.focus,
                        colComplete && colUsage.totalCount === 0 && styles.colRefDead,
                        !colComplete && styles.colRefWarn,
                      )}
                    >
                      {colComplete ? colUsage.totalCount : `${colUsage.totalCount} · ?`}
                    </button>
                  </Tooltip>
                  <ColumnResizeHandle
                    col={col}
                    width={colWidth}
                    active={resizingCol === col.name}
                    allRows={allRows}
                    onResizeStart={beginColumnResize}
                    onWidthChange={setColumnWidth}
                  />
                </div>
              );
            })}
          </div>

          {visibleRows.length === 0 ? (
            <Empty>{allRows.length === 0 ? "No rows in this table" : "No matching rows"}</Empty>
          ) : (
            <div
              {...stylex.props(styles.virtualBody)}
              style={{ height: virtualizer.getTotalSize() }}
            >
              {virtualItems.map((vRow) => {
                const row = visibleRows[vRow.index]!;
                const globalIndex = allRows.findIndex((r) => r.id === row.id);
                const usage = getRowUsage(row.id);
                const hasError = errorRowIds.has(row.id);
                const renameHardBlocked = rowRenameBlockReason(tableMeta, usage, true);
                const renameBlocked = rowRenameBlockReason(tableMeta, usage);
                const deleteHardBlocked = rowDeleteBlockReason(usage, true);
                const deleteBlocked = rowDeleteBlockReason(usage);
                const isRowHighlighted =
                  highlighted?.rowId === row.id && highlighted.column === undefined;
                const refTarget: ContentTarget = { kind: "table", table: tableName, key: row.id };

                return (
                  <div
                    key={row.id}
                    role="row"
                    aria-rowindex={vRow.index + 2}
                    {...stylex.props(styles.dataRow, hasError && styles.dataRowError)}
                    style={{
                      width: columnOffsets.totalWidth,
                      transform: `translateY(${vRow.start - headerHeight}px)`,
                    }}
                  >
                    <div
                      role="gridcell"
                      {...stylex.props(
                        styles.stickyCell,
                        hasError && styles.stickyCellError,
                        styles.orderCell,
                      )}
                      style={{ width: COL_ORDER_WIDTH, left: 0 }}
                    >
                      <span>{globalIndex + 1}</span>
                      <div {...stylex.props(styles.orderBtns)}>
                        <IconButton
                          small
                          icon={MOVE_UP_ICON}
                          label="Move row up (Alt+↑)"
                          disabled={globalIndex <= 0}
                          style={styles.orderBtn}
                          onClick={() => void moveRow(row.id, "up")}
                        />
                        <IconButton
                          small
                          icon={MOVE_DOWN_ICON}
                          label="Move row down (Alt+↓)"
                          disabled={globalIndex < 0 || globalIndex >= allRows.length - 1}
                          style={styles.orderBtn}
                          onClick={() => void moveRow(row.id, "down")}
                        />
                      </div>
                    </div>

                    <div
                      role="gridcell"
                      {...stylex.props(
                        styles.stickyCell,
                        hasError && styles.stickyCellError,
                        styles.refsCell,
                      )}
                      style={{ width: COL_REFS_WIDTH, left: LEFT_REFS }}
                    >
                      <Tooltip
                        text={
                          usage.coverage === "complete"
                            ? `View references (${usage.totalCount} total)`
                            : `View references (coverage incomplete: ${coverageLabel(usage.coverage)})`
                        }
                      >
                        <button
                          type="button"
                          onClick={() =>
                            editor.openTargetUsages(refTarget, `${tableName}.${row.id}`)
                          }
                          {...stylex.props(
                            styles.refBadgeBtn,
                            shared.focus,
                            usage.totalCount === 0 && styles.refBadgeZero,
                            usage.coverage !== "complete" && styles.refBadgeWarn,
                          )}
                        >
                          {usage.coverage === "complete"
                            ? usage.totalCount
                            : `${usage.totalCount}?`}
                        </button>
                      </Tooltip>
                    </div>

                    <div
                      role="gridcell"
                      data-row-id={row.id}
                      data-col="id"
                      tabIndex={selected?.rowId === row.id && selected.column === "id" ? 0 : -1}
                      {...stylex.props(
                        styles.stickyCell,
                        hasError && styles.stickyCellError,
                        styles.pkCell,
                        styles.pkStickyEdge,
                        isScrolledX && styles.pkStickyShadow,
                        isRowHighlighted && shared.focus,
                      )}
                      style={{ width: pkWidth, left: LEFT_PK }}
                    >
                      {hasError && (
                        <span
                          {...stylex.props(styles.pkErrorDot)}
                          title="Row has validation errors"
                        />
                      )}
                      <span data-selectable="true" {...stylex.props(styles.pkText)} title={row.id}>
                        {row.id}
                      </span>
                      <div {...stylex.props(styles.pkActions)}>
                        {(() => {
                          const renameLabel = renameBlocked ?? "Rename primary key";
                          const btn = (
                            <IconButton
                              small
                              icon="edit"
                              label={renameLabel}
                              focusableWhenDisabled={false}
                              disabled={renameHardBlocked !== null}
                              onClick={() =>
                                setDialog({
                                  kind: "rename",
                                  from: row.id,
                                  to: row.id,
                                  ...(renameBlocked !== null && renameHardBlocked === null
                                    ? { warning: renameBlocked }
                                    : {}),
                                })
                              }
                            />
                          );
                          return renameHardBlocked !== null ? (
                            <span title={renameLabel} {...stylex.props(styles.disabledActionWrap)}>
                              {btn}
                            </span>
                          ) : (
                            btn
                          );
                        })()}
                        {(() => {
                          const deleteLabel = deleteBlocked ?? "Delete row";
                          const btn = (
                            <IconButton
                              small
                              icon="trash"
                              label={deleteLabel}
                              focusableWhenDisabled={false}
                              disabled={deleteHardBlocked !== null}
                              onClick={() =>
                                setDialog({
                                  kind: "delete",
                                  rowId: row.id,
                                  ...(deleteBlocked !== null && deleteHardBlocked === null
                                    ? { warning: deleteBlocked }
                                    : {}),
                                })
                              }
                            />
                          );
                          return deleteHardBlocked !== null ? (
                            <span title={deleteLabel} {...stylex.props(styles.disabledActionWrap)}>
                              {btn}
                            </span>
                          ) : (
                            btn
                          );
                        })()}
                      </div>
                    </div>

                    {dataColumns.map((col, colIndex) => {
                      const expected = cellExpectedValue(row.cells, col.name);
                      const isCellFocused =
                        selected?.rowId === row.id && selected.column === col.name;
                      const isCellSelected =
                        isCellFocused || isCellInRange(vRow.index, colIndex, normalizedRange);
                      const isCellHighlighted =
                        highlighted?.rowId === row.id &&
                        (highlighted.column === undefined || highlighted.column === col.name);
                      const cellError = cellErrors.get(row.id)?.get(col.name);
                      return (
                        <div
                          key={col.name}
                          {...stylex.props(styles.gridCellWrap)}
                          style={{ width: getColumnWidth(col) }}
                        >
                          <TableDataCell
                            editor={editor}
                            tableMeta={tableMeta}
                            column={col}
                            rowId={row.id}
                            value={row.cells[col.name]}
                            expected={expected}
                            activeCell={activeCell}
                            isSelected={isCellSelected}
                            isFocusedCell={isCellFocused}
                            isHighlighted={isCellHighlighted}
                            cellError={cellError}
                            lookup={lookup}
                            onSelect={(shiftKey) => void selectCell(row.id, col.name, shiftKey)}
                            onStartEdit={() => void startEditingCell(row.id, col, row.cells)}
                            onChangeDraft={(draftText) =>
                              dispatchActive({ type: "changeDraft", draftText })
                            }
                            onCommitDraft={(advance) => void commitActiveDraft(advance)}
                            onCommitActiveValue={(nextVal) => void commitActiveValue(nextVal)}
                            onToggleBool={(nextVal, exp) =>
                              void toggleBoolCell(row.id, col, nextVal, exp)
                            }
                            onCancel={() => {
                              dispatchActive({ type: "cancel" });
                              focusGridCell(row.id, col.name);
                            }}
                            onKeepExternal={() => {
                              dispatchActive({ type: "keepExternal" });
                              focusGridCell(row.id, col.name);
                            }}
                            onOverwriteConflict={() => void overwriteConflict()}
                          />
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <Dialog
        titled
        label="New Row"
        open={dialog.kind === "insert"}
        onClose={() => setDialog({ kind: "closed" })}
      >
        {dialog.kind === "insert" && (
          <div {...stylex.props(styles.dialogBody)}>
            <div
              ref={dialogFieldsFadeRef}
              onScroll={(event) => {
                const el = event.currentTarget;
                setDialogCanScrollDown(el.scrollHeight - el.scrollTop - el.clientHeight > 2);
              }}
              {...stylex.props(styles.dialogFields)}
            >
              <span {...stylex.props(styles.dialogFieldLabel)}>id *</span>
              <TextInput
                label="New row primary key ID"
                placeholder="e.g. iron_sword"
                value={dialog.id}
                invalid={
                  dialog.error !== undefined &&
                  (dialog.errorField === undefined || dialog.errorField === "id")
                }
                onChange={(id) =>
                  setDialog({ ...dialog, id, error: undefined, errorField: undefined })
                }
                onKeyDown={(event) => {
                  if (!isComposing(event) && event.key === "Enter") void submitInsertRow();
                }}
              />
              {requiredDataColumns.map((col) => {
                const isInvalid = dialog.error !== undefined && dialog.errorField === col.name;
                const enumVals =
                  col.kind === "enum" && col.enumValues?.length ? col.enumValues : null;
                return (
                  <div key={col.name} style={{ display: "contents" }}>
                    <span
                      {...stylex.props(styles.dialogFieldLabel)}
                      title={col.description ?? col.name}
                    >
                      {col.title ?? col.name} *
                    </span>
                    {enumVals ? (
                      <Select
                        label={col.title ?? col.name}
                        value={dialog.drafts[col.name] ?? enumVals[0] ?? ""}
                        items={enumVals.map((v) => ({ value: v, title: v }))}
                        style={isInvalid ? styles.dialogSelectInvalid : undefined}
                        onChange={(val) =>
                          setDialog({
                            ...dialog,
                            drafts: { ...dialog.drafts, [col.name]: String(val) },
                            error: undefined,
                            errorField: undefined,
                          })
                        }
                      />
                    ) : (
                      <TextInput
                        label={col.title ?? col.name}
                        value={dialog.drafts[col.name] ?? ""}
                        invalid={isInvalid}
                        placeholder={
                          col.kind === "list"
                            ? "item1|item2"
                            : col.enumValues
                              ? col.enumValues.join(" / ")
                              : undefined
                        }
                        onChange={(val) =>
                          setDialog({
                            ...dialog,
                            drafts: { ...dialog.drafts, [col.name]: val },
                            error: undefined,
                            errorField: undefined,
                          })
                        }
                        onKeyDown={(event) => {
                          if (!isComposing(event) && event.key === "Enter") void submitInsertRow();
                        }}
                      />
                    )}
                  </div>
                );
              })}
            </div>
            {dialogCanScrollDown && (
              <span {...stylex.props(styles.dialogScrollHint)}>Scroll for more fields</span>
            )}
            {dialog.error && (
              <span role="alert" data-selectable="true" {...stylex.props(styles.dialogError)}>
                {dialog.error}
              </span>
            )}
            <div {...stylex.props(styles.dialogFooter)}>
              <Button look="quiet" onClick={() => setDialog({ kind: "closed" })}>
                Cancel
              </Button>
              <Button look="primary" onClick={() => void submitInsertRow()}>
                Create
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        titled
        label={
          dialog.kind === "rename" ? `Rename Primary Key: ${dialog.from}` : "Rename Primary Key"
        }
        open={dialog.kind === "rename"}
        onClose={() => setDialog({ kind: "closed" })}
      >
        {dialog.kind === "rename" && (
          <div {...stylex.props(styles.dialogBody)}>
            {dialog.warning && (
              <div role="status" {...stylex.props(styles.dialogWarning)}>
                <Icon name="problem" size={14} />
                <span>
                  {dialog.warning}. Dynamic code references will not be updated automatically.
                </span>
              </div>
            )}
            <TextInput
              label="New primary key ID"
              value={dialog.to}
              invalid={dialog.error !== undefined}
              onChange={(to) => setDialog({ ...dialog, to, error: undefined })}
              onKeyDown={(event) => {
                if (!isComposing(event) && event.key === "Enter") void submitRenameRow();
              }}
            />
            {dialog.error && (
              <span role="alert" data-selectable="true" {...stylex.props(styles.dialogError)}>
                {dialog.error}
              </span>
            )}
            <div {...stylex.props(styles.dialogFooter)}>
              <Button look="quiet" onClick={() => setDialog({ kind: "closed" })}>
                Cancel
              </Button>
              <Button look="primary" onClick={() => void submitRenameRow()}>
                {dialog.warning ? "Rename anyway" : "Rename"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        titled
        label={dialog.kind === "delete" ? `Delete Row: ${dialog.rowId}` : "Delete Row"}
        open={dialog.kind === "delete"}
        onClose={() => setDialog({ kind: "closed" })}
      >
        {dialog.kind === "delete" && (
          <div {...stylex.props(styles.dialogBody)}>
            {dialog.warning && (
              <div role="status" {...stylex.props(styles.dialogWarning)}>
                <Icon name="problem" size={14} />
                <span>
                  {dialog.warning}. Zero dynamic code references cannot be verified automatically.
                </span>
              </div>
            )}
            <span>
              Delete row "{dialog.rowId}" from table {tableName}? You can restore it with Undo.
            </span>
            {dialog.error && (
              <span role="alert" data-selectable="true" {...stylex.props(styles.dialogError)}>
                {dialog.error}
              </span>
            )}
            <div {...stylex.props(styles.dialogFooter)}>
              <Button look="quiet" onClick={() => setDialog({ kind: "closed" })}>
                Cancel
              </Button>
              <Button look="danger" onClick={() => void submitDeleteRow()}>
                {dialog.warning ? "Delete anyway" : "Delete"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
