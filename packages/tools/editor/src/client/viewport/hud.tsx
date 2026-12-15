import type { Vec2 } from "@takten/math";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useLayoutEffect, useRef } from "react";

import { Icon, shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { countActiveErrors, type ConsoleLog } from "../console/log";
import { useDocument, useUi } from "../hooks";
import { focusPanel } from "../layout/actions";
import { useStore, Store, type Observable } from "../store";
import { entityName } from "../tree";
import type { EditCamera } from "./camera";
import type { EditView } from "./editView";
import {
  dragHudStoreFor,
  EMPTY_DRAG_HUD,
  type DragHudInfo,
  type ViewportCursorState,
} from "./gestures";
import type { Viewport } from "./types";

export {
  clearDragHud,
  readDragHud,
  setDragHud,
  type DragHudInfo,
  type ViewportCursorState,
} from "./gestures";

const PILL_EDGE = 8;
const PILL_OFFSET: Vec2 = { x: 14, y: 18 };

/** Reads the currently published drag HUD payload, or null when idle. */
export function useDragHud(viewport: Viewport): DragHudInfo | null {
  return useStore(dragHudStoreFor(viewport), (state) => state.info);
}

function formatNumber(value: number, decimals = 1): string {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  const clean = Object.is(rounded, -0) ? 0 : rounded;
  return Number.isInteger(clean) ? String(clean) : clean.toFixed(decimals);
}

function formatSigned(value: number, decimals = 1): string {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  const clean = Object.is(rounded, -0) ? 0 : rounded;
  const body = Number.isInteger(clean) ? String(clean) : clean.toFixed(decimals);
  return clean > 0 ? `+${body}` : body;
}

/** Formats live drag metrics for the non-blocking drag HUD pill. */
export function formatDragHud(info: DragHudInfo): string {
  switch (info.kind) {
    case "move":
      return `ΔX ${formatSigned(info.dx)}  ΔY ${formatSigned(info.dy)}`;
    case "rotate":
      return `Δ ${formatSigned(info.degrees)}°`;
    case "resize":
      return `${formatNumber(info.width)} × ${formatNumber(info.height)}`;
    case "scale": {
      const sx = info.scaleX.toFixed(2);
      const sy = info.scaleY.toFixed(2);
      return Math.abs(info.scaleX - info.scaleY) < 1e-4 ? `${sx}×` : `${sx}× , ${sy}×`;
    }
  }
}

/** Formats world cursor coordinates at zoom-appropriate precision. */
export function formatWorldCoord(value: number, pixel: number): string {
  return pixel <= 0.2 ? formatNumber(value, 1) : String(Math.round(value));
}

/** Clamps a floating drag HUD pill inside the viewport container bounds. */
export function clampPillPosition(
  at: Vec2,
  pill: { readonly width: number; readonly height: number },
  view: { readonly width: number; readonly height: number },
  offset: Vec2 = PILL_OFFSET,
  edge = PILL_EDGE,
): { readonly left: number; readonly top: number } {
  const maxLeft = Math.max(edge, view.width - edge - pill.width);
  const maxTop = Math.max(edge, view.height - edge - pill.height);
  let left = at.x + offset.x;
  if (left > maxLeft) left = at.x - offset.x - pill.width;
  let top = at.y + offset.y;
  if (top > maxTop) top = at.y - offset.y - pill.height;
  return {
    left: Math.round(Math.min(Math.max(left, edge), maxLeft)),
    top: Math.round(Math.min(Math.max(top, edge), maxTop)),
  };
}

const styles = stylex.create({
  dragPill: {
    position: "absolute",
    top: 0,
    left: 0,
    zIndex: 5,
    paddingInline: space.m,
    paddingBlock: space.xs,
    borderRadius: radius.panel,
    backgroundColor: color.raised,
    boxShadow: color.shadow,
    color: color.ink,
    fontSize: size.small,
    fontWeight: font.strong,
    lineHeight: "18px",
    whiteSpace: "nowrap",
    pointerEvents: "none",
    userSelect: "none",
  },
  statusBar: {
    position: "absolute",
    bottom: space.l,
    zIndex: 2,
    display: "flex",
    alignItems: "center",
    gap: space.m,
    height: 24,
    paddingInline: space.l,
    borderRadius: radius.panel,
    backgroundColor: color.panel,
    boxShadow: color.shadow,
    color: color.inkSecondary,
    fontSize: size.small,
    whiteSpace: "nowrap",
    overflow: "hidden",
    pointerEvents: "none",
    userSelect: "none",
  },
  statusBounds: (left: number, right: number) => ({
    insetInlineEnd: right,
    maxWidth: `calc(100% - ${left + right}px)`,
  }),
  segment: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
  },
  divider: {
    flexShrink: 0,
    width: 1,
    height: 12,
    backgroundColor: color.line,
  },
  snapDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    flexShrink: 0,
    backgroundColor: color.muted,
  },
  snapDotOn: {
    backgroundColor: color.accent,
  },
  selectionLabel: {
    maxWidth: 160,
  },
  errorBadge: {
    pointerEvents: "auto",
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    height: 18,
    paddingInline: space.s,
    borderWidth: 0,
    borderRadius: radius.control,
    backgroundColor: { default: color.errorSoft, ":hover": color.pressed },
    color: color.error,
    fontSize: size.small,
    fontWeight: font.strong,
    lineHeight: 1,
    cursor: "pointer",
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
});

/**
 * Non-blocking floating pill showing live deltas during move, resize, scale, and rotate drags
 * for both single and multi-select, disappearing immediately on release or cancel.
 */
export function DragHudPill({
  view,
  cursor = view.cursor,
}: {
  readonly view: EditView;
  readonly cursor?: Observable<ViewportCursorState>;
}) {
  const store = dragHudStoreFor(view);
  const dragging = useStore(view.values, (state) => state.dragging);
  const hudState = useStore(store, (state) => state);
  const screenAt = useStore(cursor, (state) => state.screen);
  const pillRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!dragging) store.set(EMPTY_DRAG_HUD);
  }, [dragging, store]);

  const info = dragging ? hudState.info : null;

  useLayoutEffect(() => {
    const pill = pillRef.current;
    if (!pill || !info) return;
    const anchor = screenAt ?? (info.at ? view.onCanvas(info.at) : null);
    if (!anchor) return;
    const parent = pill.offsetParent as HTMLElement | null;
    const viewSize = parent
      ? { width: parent.clientWidth, height: parent.clientHeight }
      : { width: window.innerWidth, height: window.innerHeight };
    const { left, top } = clampPillPosition(
      anchor,
      { width: pill.offsetWidth, height: pill.offsetHeight },
      viewSize,
    );
    pill.style.translate = `${left}px ${top}px`;
  }, [info, screenAt, view]);

  if (!info) return null;

  return (
    <div
      ref={pillRef}
      role="status"
      aria-live="off"
      data-viewport-drag-hud
      {...stylex.props(styles.dragPill, shared.number)}
    >
      {formatDragHud(info)}
    </div>
  );
}

const EMPTY_LOG_STORE = new Store<{ readonly entries: readonly never[] }>({ entries: [] });

/**
 * Subtle bottom-edge viewport status bar displaying live world cursor coordinates,
 * snap state & grid size, active entity or selection count, zoom percentage, and a
 * clickable console error indicator when runtime or document problems occur.
 */
export function ViewportStatusHud({
  view,
  camera,
  log,
  cursor = view.cursor,
  left,
  right,
}: {
  readonly view: EditView;
  readonly camera: EditCamera;
  readonly log?: ConsoleLog;
  readonly cursor?: Observable<ViewportCursorState>;
  readonly left: number;
  readonly right: number;
}) {
  const open = useDocument();
  const selection = useUi((state) => state.selection);
  const { snap, gridSize } = useStore(view.editor.viewport, (state) => state);
  const zoom = useStore(camera, (state) => state.zoom);
  const worldCursor = useStore(cursor, (state) => state.world);
  const problem = useStore(view.problem, (state) => state.document ?? state.frame);
  const logErrors = useStore(log?.state ?? EMPTY_LOG_STORE, (state) =>
    countActiveErrors(state.entries),
  );

  const pixel = 1 / zoom;
  const cursorText = worldCursor
    ? `X ${formatWorldCoord(worldCursor.x, pixel)}  Y ${formatWorldCoord(worldCursor.y, pixel)}`
    : "X —  Y —";
  const snapText = snap ? `Snap ${gridSize}px` : `Snap Off · ${gridSize}px`;
  const selectionText =
    selection.length === 0
      ? "No selection"
      : selection.length === 1
        ? open.kind === "ok"
          ? entityName(open.resolved, selection[0]!)
          : selection[0]!
        : `${selection.length} selected`;
  const zoomText = `${Math.round(zoom * 100)}%`;
  const errorLabel =
    logErrors > 0
      ? `${logErrors} ${logErrors === 1 ? "error" : "errors"}`
      : problem !== null
        ? "Scene error"
        : null;

  return (
    <div
      data-viewport-status-hud
      {...stylex.props(styles.statusBar, styles.statusBounds(left, right), shared.number)}
    >
      <span {...stylex.props(styles.segment)}>{cursorText}</span>
      <span aria-hidden="true" {...stylex.props(styles.divider)} />
      <span {...stylex.props(styles.segment)}>
        <span aria-hidden="true" {...stylex.props(styles.snapDot, snap && styles.snapDotOn)} />
        <span>{snapText}</span>
      </span>
      <span aria-hidden="true" {...stylex.props(styles.divider)} />
      <span {...stylex.props(styles.segment, styles.selectionLabel, shared.ellipsis)}>
        {selectionText}
      </span>
      <span aria-hidden="true" {...stylex.props(styles.divider)} />
      <span {...stylex.props(styles.segment)}>{zoomText}</span>
      {errorLabel !== null && (
        <>
          <span aria-hidden="true" {...stylex.props(styles.divider)} />
          <button
            type="button"
            data-viewport-error-badge=""
            title={problem ?? "Open Console to inspect errors"}
            aria-label={`${errorLabel} — Open Console`}
            onClick={() => {
              view.editor.showPanel("console");
              focusPanel(view.editor.workspace, "console");
            }}
            {...stylex.props(styles.errorBadge)}
          >
            <Icon name="problem" size={12} />
            <span>{errorLabel}</span>
          </button>
        </>
      )}
    </div>
  );
}
