import type { Rect } from "@takten/math";
import type { DebugDraw, DebugLayer } from "@takten/render";

import { centerOf, drawnHeight, drawnWidth, screenRect, screenScale } from "./geometry";
import { resolveCanvasGroup, resolveClipMode } from "./inspect";
import { UiApi } from "./layer";
import type { Direction, UiNode } from "./node";
import type { Ui } from "./ui";

export type UiDebugOverlay = "boxModel" | "flexGrid" | "focusGraph" | "safeArea" | "perfWarnings";

export interface UiDebugOptions {
  readonly boxModel?: boolean;
  readonly flexGrid?: boolean;
  readonly focusGraph?: boolean;
  readonly safeArea?: boolean;
  readonly perfWarnings?: boolean;
  readonly selected?: UiNode | undefined;
  readonly hovered?: UiNode | undefined;
}

export interface UiDebugController {
  readonly layer: DebugLayer;
  readonly overlays: Record<UiDebugOverlay, boolean>;
  selected: UiNode | undefined;
  hovered: UiNode | undefined;
  setOverlay(overlay: UiDebugOverlay, enabled: boolean): void;
  toggle(overlay: UiDebugOverlay): boolean;
  setTarget(selected: UiNode | undefined, hovered?: UiNode | undefined): void;
  draw(ui: Ui, out: DebugDraw): void;
}

const LAYER_NODES = new Set(["Root", "Content", "Overlays", "View"]);
const DIRECTIONS: readonly Direction[] = ["up", "down", "left", "right"];

const COLOR_MARGIN = 0xffa94d;
const COLOR_BORDER = 0xffd166;
const COLOR_PADDING = 0x5fe08c;
const COLOR_CONTENT = 0x4da6ff;
const COLOR_FLEX = 0x4de8ff;
const COLOR_GRID = 0xb48cff;
const COLOR_FOCUS_ARROW = 0xffe066;
const COLOR_FOCUS_SCOPE = 0xb48cff;
const COLOR_FOCUSED = 0x5fe08c;
const COLOR_SAFE_AREA = 0x35c4c4;
const COLOR_OCCLUDED = 0xff9f43;
const COLOR_PERF_WARN = 0xff4d4f;

const edgeNum = (v: number | "auto"): number => (v === "auto" ? 0 : v);

function drawBandStrips(
  out: DebugDraw,
  outerX: number,
  outerY: number,
  outerW: number,
  outerH: number,
  top: number,
  right: number,
  bottom: number,
  left: number,
  color: number,
  alpha: number,
): void {
  if (outerW <= 0 || outerH <= 0) return;
  const t = Math.max(0, Math.min(top, outerH));
  const b = Math.max(0, Math.min(bottom, outerH - t));
  const l = Math.max(0, Math.min(left, outerW));
  const r = Math.max(0, Math.min(right, outerW - l));
  const midH = Math.max(0, outerH - t - b);
  if (t > 0) out.rect(outerX, outerY, outerW, t, { color, alpha, fill: true, screen: true });
  if (b > 0) {
    out.rect(outerX, outerY + outerH - b, outerW, b, { color, alpha, fill: true, screen: true });
  }
  if (l > 0 && midH > 0) {
    out.rect(outerX, outerY + t, l, midH, { color, alpha, fill: true, screen: true });
  }
  if (r > 0 && midH > 0) {
    out.rect(outerX + outerW - r, outerY + t, r, midH, { color, alpha, fill: true, screen: true });
  }
}

function isNodeVisible(node: UiNode): boolean {
  for (let n: UiNode | null = node; n; n = n.parent) {
    if (n.disposed || n.layout.display === "none" || n.concealed) return false;
    if (n === node.ui.root) return true;
  }
  return false;
}

function drawBoxModelFor(node: UiNode, out: DebugDraw, vpScale: number, alphaScale: number): void {
  if (!isNodeVisible(node)) return;
  const r = screenRect(node);
  const s = screenScale(node) * vpScale;
  const bx = r.x * vpScale;
  const by = r.y * vpScale;
  const bw = r.width * vpScale;
  const bh = r.height * vpScale;

  const { margin, border, padding } = node.layout;
  const mt = edgeNum(margin.top) * s;
  const mr = edgeNum(margin.right) * s;
  const mb = edgeNum(margin.bottom) * s;
  const ml = edgeNum(margin.left) * s;
  const bt = border.top * s;
  const br = border.right * s;
  const bb = border.bottom * s;
  const bl = border.left * s;
  const pt = padding.top * s;
  const pr = padding.right * s;
  const pb = padding.bottom * s;
  const pl = padding.left * s;

  if (mt > 0 || mr > 0 || mb > 0 || ml > 0) {
    drawBandStrips(
      out,
      bx - ml,
      by - mt,
      bw + ml + mr,
      bh + mt + mb,
      mt,
      mr,
      mb,
      ml,
      COLOR_MARGIN,
      0.28 * alphaScale,
    );
    out.rect(bx - ml, by - mt, bw + ml + mr, bh + mt + mb, {
      color: COLOR_MARGIN,
      alpha: 0.7 * alphaScale,
      width: 1,
      screen: true,
    });
  }

  if (bt > 0 || br > 0 || bb > 0 || bl > 0) {
    drawBandStrips(out, bx, by, bw, bh, bt, br, bb, bl, COLOR_BORDER, 0.35 * alphaScale);
  }

  const px = bx + bl;
  const py = by + bt;
  const pw = Math.max(0, bw - bl - br);
  const ph = Math.max(0, bh - bt - bb);
  if (pt > 0 || pr > 0 || pb > 0 || pl > 0) {
    drawBandStrips(out, px, py, pw, ph, pt, pr, pb, pl, COLOR_PADDING, 0.3 * alphaScale);
  }

  const cx = px + pl;
  const cy = py + pt;
  const cw = Math.max(0, pw - pl - pr);
  const ch = Math.max(0, ph - pt - pb);
  if (cw > 0 && ch > 0) {
    out.rect(cx, cy, cw, ch, {
      color: COLOR_CONTENT,
      alpha: 0.25 * alphaScale,
      fill: true,
      screen: true,
    });
  }
  out.rect(bx, by, bw, bh, {
    color: COLOR_BORDER,
    alpha: 0.85 * alphaScale,
    width: 1,
    screen: true,
  });
}

function drawBoxModel(
  controller: UiDebugController,
  ui: Ui,
  out: DebugDraw,
  vpScale: number,
): void {
  const selected =
    controller.selected && !controller.selected.disposed ? controller.selected : undefined;
  const hoveredCandidate = controller.hovered ?? ui.pointer.hoveredNode;
  const hovered =
    hoveredCandidate && !hoveredCandidate.disposed && hoveredCandidate !== selected
      ? hoveredCandidate
      : undefined;
  if (hovered) drawBoxModelFor(hovered, out, vpScale, 0.75);
  if (selected) drawBoxModelFor(selected, out, vpScale, 1);
}

function drawFlexGridNode(node: UiNode, out: DebugDraw, vpScale: number): void {
  const { display } = node.layout;
  if (display !== "flex" && display !== "grid") return;
  const children: UiNode[] = [];
  for (let i = 0; i < node.children.length; i++) {
    const c = node.children[i]!;
    if (c.layout.display !== "none" && !c.layout.absolute) children.push(c);
  }
  if (children.length === 0) return;

  const rect = screenRect(node);
  const sx = rect.x * vpScale;
  const sy = rect.y * vpScale;
  const sw = rect.width * vpScale;
  const sh = rect.height * vpScale;
  const nodeScale = screenScale(node) * vpScale;

  if (display === "grid") {
    out.rect(sx, sy, sw, sh, { color: COLOR_GRID, alpha: 0.65, width: 1, screen: true });
    const xStarts: number[] = [];
    const xEnds: number[] = [];
    const yStarts: number[] = [];
    const yEnds: number[] = [];
    for (let i = 0; i < children.length; i++) {
      const cr = screenRect(children[i]!);
      const x0 = cr.x * vpScale;
      const y0 = cr.y * vpScale;
      const x1 = (cr.x + cr.width) * vpScale;
      const y1 = (cr.y + cr.height) * vpScale;
      xStarts.push(x0);
      xEnds.push(x1);
      yStarts.push(y0);
      yEnds.push(y1);
    }
    xStarts.sort((a, b) => a - b);
    xEnds.sort((a, b) => a - b);
    yStarts.sort((a, b) => a - b);
    yEnds.sort((a, b) => a - b);

    const drawTracks = (starts: number[], ends: number[], vertical: boolean) => {
      let lastEnd = -Infinity;
      for (let i = 0; i < starts.length; i++) {
        const st = starts[i]!;
        const en = ends[i]!;
        if (lastEnd > -Infinity && st - lastEnd > 0.5) {
          if (vertical) {
            out.rect(lastEnd, sy, st - lastEnd, sh, {
              color: COLOR_GRID,
              alpha: 0.16,
              fill: true,
              screen: true,
            });
          } else {
            out.rect(sx, lastEnd, sw, st - lastEnd, {
              color: COLOR_GRID,
              alpha: 0.16,
              fill: true,
              screen: true,
            });
          }
        }
        if (vertical) {
          out.line(st, sy, st, sy + sh, { color: COLOR_GRID, alpha: 0.5, width: 1, screen: true });
          out.line(en, sy, en, sy + sh, { color: COLOR_GRID, alpha: 0.5, width: 1, screen: true });
        } else {
          out.line(sx, st, sx + sw, st, { color: COLOR_GRID, alpha: 0.5, width: 1, screen: true });
          out.line(sx, en, sx + sw, en, { color: COLOR_GRID, alpha: 0.5, width: 1, screen: true });
        }
        if (en > lastEnd) lastEnd = en;
      }
    };
    drawTracks(xStarts, xEnds, true);
    drawTracks(yStarts, yEnds, false);
    return;
  }

  out.rect(sx, sy, sw, sh, { color: COLOR_FLEX, alpha: 0.55, width: 1, screen: true });
  const isColumn = node.layout.column;
  const mainGap = (isColumn ? node.layout.rowGap : node.layout.columnGap) * nodeScale;

  let prevChildRect: Rect | undefined;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const cr = screenRect(child);
    const cx = cr.x * vpScale;
    const cy = cr.y * vpScale;
    const cw = cr.width * vpScale;
    const ch = cr.height * vpScale;

    if (prevChildRect && mainGap > 0.5) {
      const px = prevChildRect.x * vpScale;
      const py = prevChildRect.y * vpScale;
      const pw = prevChildRect.width * vpScale;
      const ph = prevChildRect.height * vpScale;
      if (!isColumn && cx >= px + pw - 0.5) {
        const gapW = cx - (px + pw);
        if (gapW > 0.5) {
          out.rect(px + pw, Math.min(py, cy), gapW, Math.max(ph, ch), {
            color: COLOR_FLEX,
            alpha: 0.16,
            fill: true,
            screen: true,
          });
        }
      } else if (isColumn && cy >= py + ph - 0.5) {
        const gapH = cy - (py + ph);
        if (gapH > 0.5) {
          out.rect(Math.min(px, cx), py + ph, Math.max(pw, cw), gapH, {
            color: COLOR_FLEX,
            alpha: 0.16,
            fill: true,
            screen: true,
          });
        }
      }
    }
    prevChildRect = cr;

    const { grow, shrink } = child.layout;
    if (grow > 0 || shrink !== 1) {
      const label =
        grow > 0 && shrink !== 1 ? `G:${grow} S:${shrink}` : grow > 0 ? `G:${grow}` : `S:${shrink}`;
      out.line(cx + 2, cy + 2, cx + Math.min(cw - 2, 16), cy + 2, {
        color: COLOR_FLEX,
        alpha: 0.9,
        width: 2,
        screen: true,
      });
      out.text(cx + 2, cy + 4, label, { color: COLOR_FLEX, alpha: 0.9, size: 10, screen: true });
    }
  }
}

function drawArrow(
  out: DebugDraw,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: number,
): void {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1) return;
  const ux = dx / len;
  const uy = dy / len;
  const tipX = x2 - ux * 4;
  const tipY = y2 - uy * 4;
  out.line(x1, y1, tipX, tipY, { color, alpha: 0.85, width: 1.5, screen: true });
  const head = 6;
  const nx = -uy * head * 0.5;
  const ny = ux * head * 0.5;
  out.line(tipX, tipY, tipX - ux * head + nx, tipY - uy * head + ny, {
    color,
    alpha: 0.85,
    width: 1.5,
    screen: true,
  });
  out.line(tipX, tipY, tipX - ux * head - nx, tipY - uy * head - ny, {
    color,
    alpha: 0.85,
    width: 1.5,
    screen: true,
  });
}

function drawFocusGraph(ui: Ui, out: DebugDraw, vpScale: number): void {
  const activeScope = ui.focus.scope;
  if (activeScope && isNodeVisible(activeScope.node)) {
    const sr = screenRect(activeScope.node);
    out.rect(sr.x * vpScale, sr.y * vpScale, sr.width * vpScale, sr.height * vpScale, {
      color: COLOR_FOCUS_SCOPE,
      alpha: 0.9,
      width: 2,
      screen: true,
    });
  }

  const candidates = ui.focus.debugCandidates();
  for (let i = 0; i < candidates.length; i++) {
    const node = candidates[i]!;
    if (!isNodeVisible(node)) continue;
    const fromRect = screenRect(node);
    const fromCenter = centerOf(fromRect);
    const fx = fromCenter.x * vpScale;
    const fy = fromCenter.y * vpScale;
    if (node === ui.focus.focused) {
      out.rect(
        fromRect.x * vpScale,
        fromRect.y * vpScale,
        fromRect.width * vpScale,
        fromRect.height * vpScale,
        { color: COLOR_FOCUSED, alpha: 0.95, width: 2, screen: true },
      );
    }
    for (let d = 0; d < DIRECTIONS.length; d++) {
      const next = ui.focus.debugNeighbor(node, DIRECTIONS[d]!);
      if (!next || next === node || !isNodeVisible(next)) continue;
      const toCenter = centerOf(screenRect(next));
      drawArrow(out, fx, fy, toCenter.x * vpScale, toCenter.y * vpScale, COLOR_FOCUS_ARROW);
    }
  }
}

function drawSafeArea(ui: Ui, out: DebugDraw, vpScale: number): void {
  const vp = ui.viewport.peek();
  const w = vp.width * vpScale;
  const h = vp.height * vpScale;
  const top = vp.safeArea.top * vpScale;
  const right = vp.safeArea.right * vpScale;
  const bottom = vp.safeArea.bottom * vpScale;
  const left = vp.safeArea.left * vpScale;

  if (top > 0 || right > 0 || bottom > 0 || left > 0) {
    drawBandStrips(out, 0, 0, w, h, top, right, bottom, left, COLOR_SAFE_AREA, 0.16);
    out.rect(left, top, Math.max(0, w - left - right), Math.max(0, h - top - bottom), {
      color: COLOR_SAFE_AREA,
      alpha: 0.85,
      width: 1.5,
      screen: true,
    });
  }

  for (let i = 0; i < vp.occluded.length; i++) {
    const r = vp.occluded[i]!;
    const ox = r.x * vpScale;
    const oy = r.y * vpScale;
    const ow = r.width * vpScale;
    const oh = r.height * vpScale;
    out.rect(ox, oy, ow, oh, { color: COLOR_OCCLUDED, alpha: 0.25, fill: true, screen: true });
    out.rect(ox, oy, ow, oh, { color: COLOR_OCCLUDED, alpha: 0.9, width: 1.5, screen: true });
  }
}

function drawPerfWarningsForNode(node: UiNode, out: DebugDraw, vpScale: number): void {
  const isMask = resolveClipMode(node) === "mask";
  const isCg = resolveCanvasGroup(node);
  if (!isMask && !isCg) return;
  const r = screenRect(node);
  const x = r.x * vpScale;
  const y = r.y * vpScale;
  const w = Math.max(drawnWidth(node) > 0 ? r.width * vpScale : 0, 1);
  const h = Math.max(drawnHeight(node) > 0 ? r.height * vpScale : 0, 1);
  out.rect(x, y, w, h, { color: COLOR_PERF_WARN, alpha: 0.95, width: 2, screen: true });
  const tag = isMask && isCg ? "MASK+RT" : isMask ? "MASK" : "RT";
  const badgeW = tag.length * 7 + 8;
  out.rect(x, Math.max(0, y - 14), badgeW, 14, {
    color: COLOR_PERF_WARN,
    alpha: 0.95,
    fill: true,
    screen: true,
  });
  out.text(x + 4, Math.max(1, y - 12), tag, {
    color: 0xffffff,
    alpha: 1,
    size: 10,
    screen: true,
  });
}

function walkVisible(node: UiNode, visit: (node: UiNode) => void): void {
  if (node.layout.display === "none" || node.concealed) return;
  if (!LAYER_NODES.has(node.name)) visit(node);
  for (let i = 0; i < node.children.length; i++) {
    walkVisible(node.children[i]!, visit);
  }
}

function resolveLiveNode(ref: WeakRef<UiNode> | undefined, clear: () => void): UiNode | undefined {
  if (!ref) return undefined;
  const node = ref.deref();
  if (!node || node.disposed) {
    clear();
    return undefined;
  }
  return node;
}

/** Creates a configurable UI debug overlay controller and matching `DebugLayer` for `debugPlugin`. */
export function createUiDebug(options: UiDebugOptions = {}): UiDebugController {
  const overlays: Record<UiDebugOverlay, boolean> = {
    boxModel: options.boxModel ?? true,
    flexGrid: options.flexGrid ?? true,
    focusGraph: options.focusGraph ?? true,
    safeArea: options.safeArea ?? true,
    perfWarnings: options.perfWarnings ?? true,
  };
  let selectedRef: WeakRef<UiNode> | undefined = options.selected
    ? new WeakRef(options.selected)
    : undefined;
  let hoveredRef: WeakRef<UiNode> | undefined = options.hovered
    ? new WeakRef(options.hovered)
    : undefined;

  const controller: UiDebugController = {
    overlays,
    get selected() {
      return resolveLiveNode(selectedRef, () => {
        selectedRef = undefined;
      });
    },
    set selected(value) {
      selectedRef = value && !value.disposed ? new WeakRef(value) : undefined;
    },
    get hovered() {
      return resolveLiveNode(hoveredRef, () => {
        hoveredRef = undefined;
      });
    },
    set hovered(value) {
      hoveredRef = value && !value.disposed ? new WeakRef(value) : undefined;
    },
    setOverlay(overlay, enabled) {
      overlays[overlay] = enabled;
    },
    toggle(overlay) {
      const next = !overlays[overlay];
      overlays[overlay] = next;
      return next;
    },
    setTarget(selected, hovered) {
      controller.selected = selected;
      controller.hovered = hovered;
    },
    draw(ui, out) {
      void controller.selected;
      void controller.hovered;
      const vpScale = ui.viewport.peek().scale;
      if (overlays.safeArea) drawSafeArea(ui, out, vpScale);
      if (overlays.flexGrid || overlays.perfWarnings) {
        walkVisible(ui.root, (node) => {
          if (overlays.flexGrid) drawFlexGridNode(node, out, vpScale);
          if (overlays.perfWarnings) drawPerfWarningsForNode(node, out, vpScale);
        });
      }
      if (overlays.focusGraph) drawFocusGraph(ui, out, vpScale);
      if (overlays.boxModel) drawBoxModel(controller, ui, out, vpScale);
    },
    layer: {
      name: "ui",
      create(app) {
        const ui = app.tryGet(UiApi);
        return (
          ui && {
            draw(out) {
              controller.draw(ui, out);
            },
          }
        );
      },
    },
  };

  return controller;
}

/** Default UI debug layer for `debugPlugin({ layers: [uiDebug] })`. */
export const uiDebug: DebugLayer = createUiDebug().layer;
