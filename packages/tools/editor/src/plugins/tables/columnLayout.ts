import type { TableColumnMeta } from "../../contentTypes";
import { formatCellDisplay, type TableRowEntry } from "./tableState";

export const COL_PK_WIDTH = 176;
const MIN_COLUMN_WIDTH = 72;
const MIN_PK_WIDTH = 120;
const MAX_DEFAULT_COLUMN_WIDTH = 360;
export const MAX_COLUMN_WIDTH = 640;

export const PK_COLUMN_META: TableColumnMeta = { name: "id", kind: "id", optional: false };

function estimateTextWidth(text: string, asciiPx: number, widePx: number): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code >= 0x2e80 ? widePx : asciiPx;
  }
  return width;
}

export function headerSubText(col: TableColumnMeta): string {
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
