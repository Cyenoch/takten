import type { Rect } from "@takten/math";
import { untrack } from "@takten/signals";

import {
  clampCornerRadii,
  drawnHeight,
  drawnRotation,
  drawnScaleX,
  drawnScaleY,
  drawnWidth,
  hitTest,
  intersect,
  reacts,
  screenRect,
  writeLocalAffine,
} from "./geometry";
import type { HitMode, Paint, UiClipMode, UiNode, DebugSignalBinding } from "./node";
import type { Style } from "./style";
import { textLayoutOf } from "./text";
import { frameX, frameY } from "./layout/sizing";
import type { UiDiagnostics } from "./ui";
import { inspectVectorGeometry, type InspectedVectorGeometry } from "./vector";

export { clearDebugStyleOverride, setDebugStyleOverride } from "./restyle";

export interface InspectedEdges {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface InspectedBoxModel {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly margin: InspectedEdges;
  readonly border: InspectedEdges;
  readonly padding: InspectedEdges;
}

export interface InspectedTrack {
  readonly key: string;
  readonly elapsed: number;
  readonly duration: number;
  readonly kind: string;
}

export interface InspectedSignal {
  readonly name?: string;
  readonly value: unknown;
}

/** One box as the editor, tests and assistive technology see it. Plain data. */
export interface InspectedNode {
  readonly id: number;
  readonly sourceId?: string;
  readonly focusId?: string;
  readonly name: string;
  /** On the screen, in UI units. */
  readonly rect: Rect;
  readonly boxModel: InspectedBoxModel;
  readonly style: Style;
  readonly paint: Paint;
  readonly targets: Paint;
  readonly tracks: readonly InspectedTrack[];
  readonly clipMode: UiClipMode;
  readonly canvasGroup: boolean;
  readonly focusable: boolean;
  readonly focused: boolean;
  readonly hit: HitMode;
  readonly text?: string;
  /** Rehearsal findings use this node's source location, focus ID and screen rect. */
  readonly issues?: readonly string[];
  readonly role?: string;
  readonly label?: string;
  readonly value?: string;
  readonly disabled?: true;
  readonly debugSource?: { readonly file: string; readonly line: number; readonly column: number };
  readonly signals?: readonly InspectedSignal[];
  readonly vector?: InspectedVectorGeometry;
  readonly diagnostics?: UiDiagnostics;
  readonly children: readonly InspectedNode[];
}

const EMPTY_TRACKS: readonly InspectedTrack[] = [];

const edgeNum = (v: number | "auto"): number => (v === "auto" ? 0 : v);

function countPartsHeadless(node: UiNode, limit: number): number {
  if (
    node.layout.display === "none" ||
    node.concealed ||
    node.paint.opacity <= 0 ||
    drawnScaleX(node) === 0 ||
    drawnScaleY(node) === 0
  ) {
    return 0;
  }
  const { paint } = node;
  const hasBorder =
    (paint.borderTopWidth > 0 ||
      paint.borderRightWidth > 0 ||
      paint.borderBottomWidth > 0 ||
      paint.borderLeftWidth > 0) &&
    paint.borderColor[3] > 0;
  let parts = 0;
  if (node.shadow) parts++;
  if (node.backdropBlur > 0) parts++;
  if (paint.background[3] > 0 || node.gradient !== undefined) parts++;
  if (hasBorder) parts++;
  if (node.image && node.image.texture !== 0) parts++;
  if (node.text && node.text.value !== "") {
    const sh = node.inherited?.shadow;
    const hasShadow = Boolean(sh && sh.color[3] > 0);
    const hasOverlapRisk =
      hasShadow &&
      (node.text.options.markup === true ||
        (node.inherited?.text.letterSpacing ?? 0) < 0 ||
        (node.inherited?.text.lineHeight ?? 1.25) < 1 ||
        Math.abs(sh!.x) > node.inherited!.text.size * 0.45);
    parts += hasOverlapRisk ? 2 : 1;
  }
  if (node.icon !== undefined) parts++;
  if (node.drawing?.mesh !== undefined) parts++;
  if (node.vector !== undefined) parts++;
  if (node.material !== undefined) parts++;
  if (parts >= limit) return parts;
  for (let i = 0; i < node.painted.length; i++) {
    parts += countPartsHeadless(node.painted[i]!, limit - parts);
    if (parts >= limit) return parts;
  }
  return parts;
}

/** Resolves whether `node` uses a `CanvasGroup` offscreen render target for opacity fading. */
export function resolveCanvasGroup(node: UiNode): boolean {
  if (node.ui.renderSynced) return node.canvasGroup;
  const opacity = node.paint.opacity;
  if (
    node.opacityMode === "cascade" ||
    !(opacity > 0 && opacity < 1) ||
    node.layout.display === "none" ||
    node.concealed ||
    drawnScaleX(node) === 0 ||
    drawnScaleY(node) === 0
  ) {
    return false;
  }
  return countPartsHeadless(node, 2) > 1;
}

const IDENTITY_AFFINE = new Float64Array([1, 0, 0, 1, 0, 0]);
const clipAffineStack: Float64Array[] = [];
const localAffineScratch = new Float64Array(6);
const clipBoundsScratch = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
const headlessRadiiScratch: [number, number, number, number] = [0, 0, 0, 0];
const childClipRadiiScratch: [number, number, number, number] = [0, 0, 0, 0];
let clipResultMode: UiClipMode = "nothing";

const hasBoxBorder = (node: UiNode): boolean =>
  (node.paint.borderTopWidth > 0 ||
    node.paint.borderRightWidth > 0 ||
    node.paint.borderBottomWidth > 0 ||
    node.paint.borderLeftWidth > 0 ||
    node.paint.borderWidth > 0) &&
  node.paint.borderColor[3] > 0;

const drawsNode = (node: UiNode): boolean =>
  Boolean(
    node.text ??
    node.image ??
    node.icon ??
    node.drawing ??
    node.vector ??
    node.shadows ??
    node.material,
  ) ||
  node.backdropBlur > 0 ||
  node.paint.background[3] > 0 ||
  hasBoxBorder(node);

/** Whether a rounded corner starting at `(x, y)` from the corner of a box with `radius` stays inside. */
const inClipCorner = (x: number, y: number, own: number, radius: number): boolean => {
  const dx = Math.max(0, radius - x - own);
  const dy = Math.max(0, radius - y - own);
  return (dx === 0 && dy === 0) || Math.hypot(dx, dy) + own <= radius;
};

// A local-space tolerance would grow with every enclosing scale.
const insideClipBounds = (bounds: typeof clipBoundsScratch, width: number, height: number) =>
  bounds.minX >= 0 && bounds.minY >= 0 && bounds.maxX <= width && bounds.maxY <= height;

const cornerFitsClip = (
  cx: number,
  cy: number,
  own: number,
  sticksRaw: boolean,
  cornerRadius: number,
): boolean =>
  inClipCorner(cx, cy, cx === 0 || cy === 0 ? (sticksRaw ? 0 : own) : own, cornerRadius);

/** Computes clamped CSS corner radii for `node`, accounting for active transition deltas. */
export function writeNodeRadii(
  node: UiNode,
  width: number,
  height: number,
  out: [number, number, number, number],
): void {
  const { paint, targets } = node;
  const delta =
    paint.radiusTopLeft === targets.radiusTopLeft && paint.radius !== targets.radius
      ? paint.radius - targets.radius
      : 0;
  const clamped = clampCornerRadii(
    width,
    height,
    paint.radiusTopLeft + delta,
    paint.radiusTopRight + delta,
    paint.radiusBottomRight + delta,
    paint.radiusBottomLeft + delta,
  );
  out[0] = clamped[0];
  out[1] = clamped[1];
  out[2] = clamped[2];
  out[3] = clamped[3];
}

/** Only axis-aligned uniform scale preserves circular corners. Mirrors swap their positions. */
function childClipRadii(child: UiNode, w: number, h: number, m: Float64Array, useRadius: boolean) {
  const radii = childClipRadiiScratch;
  const sx = m[0]!;
  const sy = m[3]!;
  const scale = Math.abs(sx);
  if (!useRadius || m[1] !== 0 || m[2] !== 0 || scale !== Math.abs(sy)) {
    return radii.fill(0);
  }
  writeNodeRadii(child, w, h, radii);
  const topLeft = sy < 0 ? radii[3] : radii[0];
  const topRight = sy < 0 ? radii[2] : radii[1];
  const bottomRight = sy < 0 ? radii[1] : radii[2];
  const bottomLeft = sy < 0 ? radii[0] : radii[3];
  radii[0] = (sx < 0 ? topRight : topLeft) * scale;
  radii[1] = (sx < 0 ? topLeft : topRight) * scale;
  radii[2] = (sx < 0 ? bottomLeft : bottomRight) * scale;
  radii[3] = (sx < 0 ? bottomRight : bottomLeft) * scale;
  return radii;
}

function concatAffineInto(parent: Float64Array, local: Float64Array, out: Float64Array): void {
  const pa = parent[0]!;
  const pb = parent[1]!;
  const pc = parent[2]!;
  const pd = parent[3]!;
  const ptx = parent[4]!;
  const pty = parent[5]!;
  const la = local[0]!;
  const lb = local[1]!;
  const lc = local[2]!;
  const ld = local[3]!;
  const ltx = local[4]!;
  const lty = local[5]!;
  out[0] = pa * la + pc * lb;
  out[1] = pb * la + pd * lb;
  out[2] = pa * lc + pc * ld;
  out[3] = pb * lc + pd * ld;
  out[4] = pa * ltx + pc * lty + ptx;
  out[5] = pb * ltx + pd * lty + pty;
}

function transformedAffineBoundsInto(
  m: Float64Array,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  out: typeof clipBoundsScratch,
): typeof clipBoundsScratch {
  const cx = (x0 + x1) * 0.5;
  const cy = (y0 + y1) * 0.5;
  const dx = (x1 - x0) * 0.5;
  const dy = (y1 - y0) * 0.5;
  const a = m[0]!;
  const b = m[1]!;
  const c = m[2]!;
  const d = m[3]!;
  const tx = m[4]!;
  const ty = m[5]!;
  const mx = a * cx + c * cy + tx;
  const my = b * cx + d * cy + ty;
  const hx = Math.abs(a * dx) + Math.abs(c * dy);
  const hy = Math.abs(b * dx) + Math.abs(d * dy);
  out.minX = mx - hx;
  out.maxX = mx + hx;
  out.minY = my - hy;
  out.maxY = my + hy;
  return out;
}

export interface ClipRaster {
  readonly snap: (v: number) => number;
  readonly moving: (node: UiNode) => boolean;
  readonly drawingOutset: number;
}

function visitClipSubtree(
  parent: UiNode,
  parentToClip: Float64Array,
  depth: number,
  width: number,
  height: number,
  rTL: number,
  rTR: number,
  rBR: number,
  rBL: number,
  maxRadius: number,
  raster: ClipRaster | undefined,
): boolean {
  for (let i = 0; i < parent.painted.length; i++) {
    const child = parent.painted[i]!;
    if (child.layout.display === "none" || child.concealed || !child.styled || !child.inherited) {
      continue;
    }
    if (child.labels) return true;
    const sx = drawnScaleX(child);
    const sy = drawnScaleY(child);
    if (sx === 0 || sy === 0) continue;
    let m = clipAffineStack[depth];
    if (!m) {
      m = new Float64Array(6);
      clipAffineStack[depth] = m;
    }
    writeLocalAffine(
      child,
      localAffineScratch,
      raster && !raster.moving(child) ? raster.snap : undefined,
    );
    concatAffineInto(parentToClip, localAffineScratch, m);
    const w = drawnWidth(child);
    const h = drawnHeight(child);
    const rotatedOrSkewed = Math.abs(m[1]!) > 1e-4 || Math.abs(m[2]!) > 1e-4;

    if (drawsNode(child)) {
      const inked = child.text ? Math.max(w, textLayoutOf(child).width) : w;
      let shadowPad = 0;
      if (child.shadows) {
        for (let s = 0; s < child.shadows.length; s++) {
          const sh = child.shadows[s]!;
          if (!sh.inset) {
            shadowPad = Math.max(
              shadowPad,
              sh.blur + sh.spread + Math.max(Math.abs(sh.x), Math.abs(sh.y)),
            );
          }
        }
      }
      const { paint } = child;
      const pad = Math.max(
        shadowPad,
        paint.outlineColor[3] > 0 ? paint.outlineWidth + paint.outlineOffset : 0,
      );
      // Drawing and Vector coordinates are local to the box and may extend through any edge.
      const ink = child.drawing?.bounds ?? child.vector?.bounds;
      const rim = raster?.drawingOutset ?? 0;
      const left = ink ? Math.min(0, ink[0] - rim) : 0;
      const top = ink ? Math.min(0, ink[1] - rim) : 0;
      const right = ink ? Math.max(inked, ink[2] + rim) : inked;
      const bottom = ink ? Math.max(h, ink[3] + rim) : h;
      const padded = transformedAffineBoundsInto(
        m,
        left - pad,
        top - pad,
        right + pad,
        bottom + pad,
        clipBoundsScratch,
      );
      const hasMeshVector =
        child.vector !== undefined &&
        (child.vector.kind === "path" || child.vector.kind === "polyline");
      const hasMeshContent = Boolean(
        child.image || child.drawing || hasMeshVector || child.material,
      );
      if (!insideClipBounds(padded, width, height)) {
        if (child.drawing || hasMeshVector || child.material) return true;
        if (hasMeshContent && (rotatedOrSkewed || child.image?.fit === "tile")) return true;
        if (hasMeshContent && clipResultMode === "nothing") clipResultMode = "cut";
        else if (!hasMeshContent) clipResultMode = "sdf";
      }
      if (maxRadius > 0 && hasMeshContent) {
        const raw = transformedAffineBoundsInto(m, left, top, right, bottom, clipBoundsScratch);
        const sticksRaw = !insideClipBounds(raw, width, height);
        const x0 = Math.max(0, raw.minX);
        const y0 = Math.max(0, raw.minY);
        const x1 = Math.max(0, width - raw.maxX);
        const y1 = Math.max(0, height - raw.maxY);
        const [ownTL, ownTR, ownBR, ownBL] = childClipRadii(child, w, h, m, !ink);
        const visible = raw.minX < width && raw.minY < height && raw.maxX > 0 && raw.maxY > 0;
        if (visible) {
          if (!(
            cornerFitsClip(x0, y0, ownTL, sticksRaw, rTL) &&
            cornerFitsClip(x1, y0, ownTR, sticksRaw, rTR) &&
            cornerFitsClip(x0, y1, ownBL, sticksRaw, rBL) &&
            cornerFitsClip(x1, y1, ownBR, sticksRaw, rBR)
          )) {
            return true;
          }
        }
      }
    }

    if (child.clip) {
      const clipWidth = raster ? raster.snap(w) : w;
      const clipHeight = raster ? raster.snap(h) : h;
      const boxBounds = transformedAffineBoundsInto(
        m,
        0,
        0,
        clipWidth,
        clipHeight,
        clipBoundsScratch,
      );
      let inside = insideClipBounds(boxBounds, width, height);
      if (inside && maxRadius > 0) {
        const [ownTL, ownTR, ownBR, ownBL] = childClipRadii(child, clipWidth, clipHeight, m, true);
        const x0 = Math.max(0, boxBounds.minX);
        const y0 = Math.max(0, boxBounds.minY);
        const x1 = Math.max(0, width - boxBounds.maxX);
        const y1 = Math.max(0, height - boxBounds.maxY);
        inside =
          inClipCorner(x0, y0, ownTL, rTL) &&
          inClipCorner(x1, y0, ownTR, rTR) &&
          inClipCorner(x0, y1, ownBL, rBL) &&
          inClipCorner(x1, y1, ownBR, rBR);
      }
      if (inside) continue;
    }
    if (
      visitClipSubtree(child, m, depth + 1, width, height, rTL, rTR, rBR, rBL, maxRadius, raster)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Classifies an unrotated clipping box's subtree into `"nothing"`, `"cut"`, `"sdf"`, or `"mask"`.
 * Shared between headless `resolveClipMode` and `render-pixi`'s `clipping()`.
 */
export function classifyClipSubtree(
  node: UiNode,
  width: number,
  height: number,
  rTL: number,
  rTR: number,
  rBR: number,
  rBL: number,
  raster?: ClipRaster,
): UiClipMode {
  const maxRadius = Math.max(rTL, rTR, rBR, rBL);
  clipResultMode = maxRadius > 0 ? "sdf" : "nothing";
  return visitClipSubtree(
    node,
    IDENTITY_AFFINE,
    0,
    width,
    height,
    rTL,
    rTR,
    rBR,
    rBL,
    maxRadius,
    raster,
  )
    ? "mask"
    : clipResultMode;
}

function hasRotatedTransform(node: UiNode): boolean {
  for (let n: UiNode | null = node; n; n = n.parent) {
    if (Math.abs(drawnRotation(n)) > 1e-4 || Math.abs(n.paint.skewX) > 1e-4) return true;
  }
  return false;
}

/** Resolves the effective clipping mode for `node` (`render-pixi` truth when synced, headless fallback otherwise). */
export function resolveClipMode(node: UiNode): UiClipMode {
  if (node.ui.renderSynced) return node.clipMode;
  if (
    !node.clip ||
    node.layout.display === "none" ||
    node.concealed ||
    node.paint.opacity <= 0 ||
    drawnScaleX(node) === 0 ||
    drawnScaleY(node) === 0
  ) {
    return "nothing";
  }
  if (node.labels || hasRotatedTransform(node)) {
    return "mask";
  }
  const width = drawnWidth(node);
  const height = drawnHeight(node);
  writeNodeRadii(node, width, height, headlessRadiiScratch);
  return classifyClipSubtree(
    node,
    width,
    height,
    headlessRadiiScratch[0],
    headlessRadiiScratch[1],
    headlessRadiiScratch[2],
    headlessRadiiScratch[3],
  );
}

function inspectIssues(node: UiNode, rect: Rect): readonly string[] {
  const issues: string[] = [];
  if (!node.styled || node.concealed || node.paint.opacity <= 0) return issues;
  if (node.text && node.inherited) {
    const layout = textLayoutOf(node);
    if (
      layout.truncated ||
      layout.width > node.box.width - frameX(node.layout) + 0.01 ||
      layout.height > node.box.height - frameY(node.layout) + 0.01
    )
      issues.push("text-overflow");
    const fallback = new Set<string>();
    for (const glyph of layout.glyphs) {
      if (glyph.inked && glyph.face.fallback && !glyph.run.image && !glyph.run.icon) {
        fallback.add(glyph.face.fallback + " " + glyph.text);
      }
    }
    issues.push(...fallback);
  }
  if (node.hit !== "ignoreAll" && node.hit !== "ignoreSelf" && reacts(node)) {
    const { width, height, safeArea, occluded } = node.ui.viewport.peek();
    if (
      rect.x < safeArea.left ||
      rect.y < safeArea.top ||
      rect.x + rect.width > width - safeArea.right ||
      rect.y + rect.height > height - safeArea.bottom
    )
      issues.push("outside-safe-area");
    if (occluded.some((area) => intersect(rect, area))) issues.push("host-overlap");
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (parent.hit === "ignoreAll") return [];
      if (!parent.clip) continue;
      const visible = intersect(rect, screenRect(parent));
      if (!visible && parent.scroller && !node.focused) return [];
      if (!visible || visible.width < rect.width - 0.01 || visible.height < rect.height - 0.01) {
        issues.push("clipped-target");
        break;
      }
    }
  }
  return issues;
}

export function inspect(node: UiNode): InspectedNode {
  const { box, layout, tracks, signals, signalBindings } = node;
  const rect = screenRect(node);
  const issues = inspectIssues(node, rect);
  const { margin, border, padding } = layout;
  const children: InspectedNode[] = [];
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i]!;
    if (child.layout.display !== "none") children.push(inspect(child));
  }
  let inspectedTracks = EMPTY_TRACKS;
  if (tracks.length > 0) {
    const list: InspectedTrack[] = [];
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i]!;
      list.push({
        key: t.key,
        elapsed: t.poolTime,
        duration: t.motion.duration,
        kind: t.isSpring ? "spring" : "tween",
      });
    }
    inspectedTracks = list;
  }
  let inspectedSignals: InspectedSignal[] | undefined;
  if ((signals && signals.length > 0) || (signalBindings && signalBindings.size > 0)) {
    const seenPeeks = new Set<() => unknown>();
    const list: InspectedSignal[] = [];
    const pushBinding = (s: DebugSignalBinding) => {
      if (seenPeeks.has(s.peek)) return;
      seenPeeks.add(s.peek);
      list.push(
        s.name !== undefined
          ? { name: s.name, value: untrack(s.peek) }
          : { value: untrack(s.peek) },
      );
    };
    if (signals) {
      for (let i = 0; i < signals.length; i++) pushBinding(signals[i]!);
    }
    if (signalBindings) {
      for (const bound of signalBindings.values()) {
        for (let i = 0; i < bound.length; i++) pushBinding(bound[i]!);
      }
    }
    if (list.length > 0) inspectedSignals = list;
  }
  return {
    id: node.id,
    ...(node.sourceId !== undefined && { sourceId: node.sourceId }),
    ...(node.focusId !== undefined && { focusId: node.focusId }),
    name: node.name,
    rect,
    ...(issues.length && { issues }),
    boxModel: {
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      margin: {
        top: edgeNum(margin.top),
        right: edgeNum(margin.right),
        bottom: edgeNum(margin.bottom),
        left: edgeNum(margin.left),
      },
      border: {
        top: border.top,
        right: border.right,
        bottom: border.bottom,
        left: border.left,
      },
      padding: {
        top: padding.top,
        right: padding.right,
        bottom: padding.bottom,
        left: padding.left,
      },
    },
    style: { ...node.resolved },
    paint: { ...node.paint },
    targets: { ...node.targets },
    tracks: inspectedTracks,
    clipMode: resolveClipMode(node),
    canvasGroup: resolveCanvasGroup(node),
    focusable: node.focusable !== false,
    focused: node.focused,
    hit: node.hit,
    ...(node.text && { text: node.text.value }),
    ...(node.role !== undefined && { role: node.role }),
    ...(node.label !== undefined && { label: node.label }),
    ...(node.valueText && { value: node.valueText() }),
    ...(node.disabled && { disabled: true }),
    ...(node.debugSource !== undefined && { debugSource: node.debugSource }),
    ...(inspectedSignals !== undefined && { signals: inspectedSignals }),
    ...(node.vector !== undefined &&
      process.env.NODE_ENV !== "production" && { vector: inspectVectorGeometry(node) }),
    ...(node.parent === null && { diagnostics: node.ui.diagnostics }),
    children,
  };
}

/** Cover the whole screen without being part of anyone's view. */
const LAYERS = new Set(["Root", "Content", "Overlays", "View"]);

/** The frontmost box at a position, whether it reacts to touches or not. */
export const nodeAt = (root: UiNode, x: number, y: number): UiNode | undefined =>
  hitTest(root, x, y, (node) => !LAYERS.has(node.name));
