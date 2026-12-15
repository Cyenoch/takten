import { Assets } from "@takten/assets";
import type { App, Plugin } from "@takten/core";
import { v2 } from "@takten/math";
import {
  MeshWriter,
  Render,
  shaderParamSize,
  TextureWrap,
  uniformSlots,
  type MeshData,
  type QualityTier,
  type ShaderDef,
} from "@takten/render";
import { nineSliceMesh, SliceFill } from "@takten/sprite";
import {
  classifyClipSubtree,
  drawnHeight,
  drawnRotation,
  drawnScaleX,
  drawnScaleY,
  drawnWidth,
  icons,
  parseColor,
  screenScale,
  textLayoutOf,
  toRgbNumber,
  UiApi,
  writeNodeRadii,
  type IconName,
  type IconResolver,
  type IconShape,
  type ImageContent,
  type PaintKey,
  type Rgba,
  type UiClipMode,
  type UiNode,
} from "@takten/ui";
import type { TypewriterRevealEffect } from "@takten/text";
import {
  Container,
  Graphics,
  Matrix,
  RenderLayer,
  Texture,
  type BLEND_MODES,
  type Renderer,
  type UniformGroup,
} from "pixi.js";

import { PixiRender, type PixiSync, type PixiSyncContext } from "./backend";
import { setCut, setFlash } from "./batchNodes";
import { BLENDS } from "./blend";
import type { Cut } from "./cut";
import { activeDiagnostic } from "./diagnostics";
import { globalUboOf } from "./globalUbo";
import { CanvasGroup } from "./groupFade";
import { MeshNode, type CustomShader } from "./meshNode";
import { PixiText, type PixiTextApi } from "./text";
import { UiBackdropBlurNode } from "./uiBackdropBlur";
import "./uiClipMesh";
import { UiLabels } from "./uiLabels";
import { createUiClipState, UI_SDF_KIND, UiSdfNode, type UiClipState } from "./uiSdfPipe";
import { UI_TEXT_QUAD_FLOATS, type UiTextView } from "./uiTextPipe";

export interface PixiUiOptions {
  /** The screen layer the interface is drawn on, above everything else there. Default "ui". */
  readonly layer?: string;
  /** Z-index of the UI root container on that layer. Default `2 ** 40`. */
  readonly zIndex?: number;
}

const MESH_PARTS = ["image", "material", "drawing"] as const;
type MeshPart = (typeof MESH_PARTS)[number];

/** What moves or resizes a box while it is animated. */
const MOVING = new Set<PaintKey>(["x", "y", "dx", "dy", "dw", "dh", "shakeX", "shakeY"]);

type PaintBucketKind = "sdf" | "text" | "image" | "barrier";

interface PaintBucket {
  kind: PaintBucketKind;
  blend: BLEND_MODES;
  readonly layer: RenderLayer;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Flat [minX, minY, maxX, maxY, ...] list for exact 2D grid disjoint tests. */
  readonly rects: number[];
}

function bucketOverlaps(
  b: PaintBucket,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  if (maxX <= b.minX || minX >= b.maxX || maxY <= b.minY || minY >= b.maxY) return false;
  const r = b.rects;
  for (let i = 0; i < r.length; i += 4) {
    if (maxX > r[i]! && minX < r[i + 2]! && maxY > r[i + 1]! && minY < r[i + 3]!) {
      return true;
    }
  }
  return false;
}

class UiScope {
  readonly buckets: PaintBucket[] = [];
  private readonly pool: PaintBucket[] = [];
  minX = Infinity;
  minY = Infinity;
  maxX = -Infinity;
  maxY = -Infinity;
  maxBlurPad = 0;

  begin(): void {
    for (let i = 0; i < this.buckets.length; i++) {
      const b = this.buckets[i]!;
      b.layer.detachAll();
      b.rects.length = 0;
      this.pool.push(b);
    }
    this.buckets.length = 0;
    this.minX = Infinity;
    this.minY = Infinity;
    this.maxX = -Infinity;
    this.maxY = -Infinity;
    this.maxBlurPad = 0;
  }

  emit(
    item: Container,
    kind: PaintBucketKind,
    blend: BLEND_MODES,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
  ): void {
    if (minX < this.minX) this.minX = minX;
    if (minY < this.minY) this.minY = minY;
    if (maxX > this.maxX) this.maxX = maxX;
    if (maxY > this.maxY) this.maxY = maxY;
    const normalizedBlend: BLEND_MODES = blend === "inherit" ? "normal" : blend;
    let target: PaintBucket | undefined;
    if (kind !== "barrier") {
      for (let i = this.buckets.length - 1; i >= 0; i--) {
        const b = this.buckets[i]!;
        if (b.kind === kind && b.blend === normalizedBlend) {
          target = b;
          break;
        }
        if (bucketOverlaps(b, minX, minY, maxX, maxY)) {
          break;
        }
      }
    }
    if (!target) {
      const reused = this.pool.pop();
      if (reused) {
        reused.kind = kind;
        reused.blend = normalizedBlend;
        reused.minX = minX;
        reused.minY = minY;
        reused.maxX = maxX;
        reused.maxY = maxY;
        target = reused;
      } else {
        const layer = new RenderLayer();
        layer.label = "uiBucket";
        target = {
          kind,
          blend: normalizedBlend,
          layer,
          minX,
          minY,
          maxX,
          maxY,
          rects: [],
        };
      }
      this.buckets.push(target);
    } else {
      if (minX < target.minX) target.minX = minX;
      if (minY < target.minY) target.minY = minY;
      if (maxX > target.maxX) target.maxX = maxX;
      if (maxY > target.maxY) target.maxY = maxY;
    }
    target.rects.push(minX, minY, maxX, maxY);
    target.layer.attach(item);
  }

  destroy(): void {
    this.begin();
    for (let i = 0; i < this.pool.length; i++) {
      const layer = this.pool[i]!.layer;
      layer.detachAll();
      layer.destroy();
    }
    this.pool.length = 0;
  }
}

/** Pixi objects of one box. */
interface View {
  readonly container: Container;
  readonly dropShadows: UiSdfNode[];
  readonly insetShadows: UiSdfNode[];
  backdropBlur: UiBackdropBlurNode | undefined;
  box: UiSdfNode | undefined;
  outline: UiSdfNode | undefined;
  icon: UiSdfNode | undefined;
  readonly parts: Partial<Record<MeshPart, MeshNode>>;
  materialParams: Float32Array | undefined;
  materialSize: [number, number] | undefined;
  materialSourceRect: [number, number, number, number] | undefined;
  materialCustom:
    | {
        def: ShaderDef;
        map: Texture;
        params: Float32Array;
        time: number;
        size: [number, number];
        sourceRect: [number, number, number, number] | undefined;
        globalGroup: UniformGroup | undefined;
      }
    | undefined;
  imageBoxLocalUv: boolean;
  drawingBounds: [number, number, number, number] | undefined;
  text: UiTextView | undefined;
  readonly inlineBgSdfs: UiSdfNode[];
  readonly inlineFgSdfs: UiSdfNode[];
  textMinX: number;
  textMinY: number;
  textMaxX: number;
  textMaxY: number;
  labels: UiLabels | undefined;
  /** In use while it is partly transparent and has several parts. */
  fade: CanvasGroup | undefined;
  scope: UiScope | undefined;
  clip: Graphics | undefined;
  maskW: number;
  maskH: number;
  maskRTL: number;
  maskRTR: number;
  maskRBR: number;
  maskRBL: number;
  wasVisible: boolean;
  hasSkew: boolean;
  /** Active analytic clip state produced by this box when `overflow: "hidden"` and upright. */
  clipState: UiClipState | undefined;
  /** Active analytic clip state produced by this box when `paint.reveal < 1` and upright. */
  revealClipState: UiClipState | undefined;
  /** Effective analytic clip applied to this box's own SDF & text primitives. */
  withinClip: UiClipState | undefined;
  /** The windows it is seen through: as its parents say, its own `reveal` on top, and what it makes of its content. */
  within: Cut | undefined;
  reveal: Cut | undefined;
  window: Cut | undefined;
  children: readonly UiNode[];
}

/** A piece of the box, in UI units from its top-left corner. */
interface Area {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function writeContentArea(
  node: UiNode,
  out: { x: number; y: number; width: number; height: number },
): Area {
  const { padding: p, border: b } = node.layout;
  out.x = p.left + b.left;
  out.y = p.top + b.top;
  out.width = Math.max(0, drawnWidth(node) - p.left - p.right - b.left - b.right);
  out.height = Math.max(0, drawnHeight(node) - p.top - p.bottom - b.top - b.bottom);
  return out;
}

const originScratch = { x: 0, y: 0 };

function writeOriginInParent(node: UiNode, out: { x: number; y: number }): void {
  const { box, paint, parent } = node;
  out.x = box.x + paint.x + paint.dx + paint.shakeX - (parent?.scrollX ?? 0);
  out.y = box.y + paint.y + paint.dy + paint.shakeY - (parent?.scrollY ?? 0);
}

const imageRectScratch = {
  x: 0,
  y: 0,
  w: 0,
  height: 0,
  u0: 0,
  v0: 0,
  u1: 1,
  v1: 1,
};

function computeImageRect(
  image: ImageContent,
  area: Area,
  texture: Texture,
  out: typeof imageRectScratch,
): boolean {
  if (area.width <= 0 || area.height <= 0) return false;
  const { fit, imageScale, flipX, flipY } = image;
  const toAreaW = area.width / texture.width;
  const toAreaH = area.height / texture.height;
  const k =
    fit === "contain"
      ? Math.min(toAreaW, toAreaH)
      : fit === "cover"
        ? Math.max(toAreaW, toAreaH)
        : imageScale;
  const fullW = fit === "fill" ? area.width : texture.width * k;
  const fullH = fit === "fill" ? area.height : texture.height * k;
  const shownW = fit === "tile" ? area.width : Math.min(fullW, area.width);
  const partW = shownW / fullW;
  const fromW = fit === "tile" ? 0 : (1 - partW) * 0.5;
  const toW = fromW + partW;
  const atW = fit === "tile" ? 0 : (area.width - shownW) * 0.5;

  const shownH = fit === "tile" ? area.height : Math.min(fullH, area.height);
  const partH = shownH / fullH;
  const fromH = fit === "tile" ? 0 : (1 - partH) * 0.5;
  const toH = fromH + partH;
  const atH = fit === "tile" ? 0 : (area.height - shownH) * 0.5;

  const { trim, orig } = texture;
  let x = area.x + atW;
  let y = area.y + atH;
  let w = shownW;
  let height = shownH;
  let u0 = flipX ? toW : fromW;
  let u1 = flipX ? fromW : toW;
  let v0 = flipY ? toH : fromH;
  let v1 = flipY ? fromH : toH;
  if (fit !== "tile" && trim && orig.width > 0 && orig.height > 0) {
    const hSpan = toW - fromW;
    const vSpan = toH - fromH;
    if (hSpan <= 0 || vSpan <= 0) return false;
    const cx0 = Math.max(fromW, trim.x / orig.width);
    const cx1 = Math.min(toW, (trim.x + trim.width) / orig.width);
    const cy0 = Math.max(fromH, trim.y / orig.height);
    const cy1 = Math.min(toH, (trim.y + trim.height) / orig.height);
    if (cx0 >= cx1 || cy0 >= cy1) return false;
    const fx0 = (flipX ? toW - cx1 : cx0 - fromW) / hSpan;
    const fx1 = (flipX ? toW - cx0 : cx1 - fromW) / hSpan;
    const fy0 = (flipY ? toH - cy1 : cy0 - fromH) / vSpan;
    const fy1 = (flipY ? toH - cy0 : cy1 - fromH) / vSpan;
    w = shownW * (fx1 - fx0);
    height = shownH * (fy1 - fy0);
    x += shownW * fx0;
    y += shownH * fy0;
    u0 = flipX ? cx1 : cx0;
    u1 = flipX ? cx0 : cx1;
    v0 = flipY ? cy1 : cy0;
    v1 = flipY ? cy0 : cy1;
  }
  out.x = x;
  out.y = y;
  out.w = w;
  out.height = height;
  out.u0 = u0;
  out.v0 = v0;
  out.u1 = u1;
  out.v1 = v1;
  return true;
}

/** A texture fitted into an area: the rectangle it covers and the part of the texture shown there. */
export function imageMesh(
  image: ImageContent,
  area: Area,
  texture: Texture,
  boxLocalUv = false,
): MeshData | undefined {
  const { slice, imageScale } = image;
  if (slice) {
    return nineSliceMesh(
      {
        width: area.width,
        height: area.height,
        ...slice,
        scale: imageScale,
        fillX: SliceFill.Stretch,
        fillY: SliceFill.Stretch,
        drawCenter: true,
      },
      texture,
      -area.x / Math.max(1e-6, area.width),
      -area.y / Math.max(1e-6, area.height),
    );
  }
  if (!computeImageRect(image, area, texture, imageRectScratch)) return undefined;
  const { x, y, w, height, u0, v0, u1, v1 } = imageRectScratch;
  const mesh = new MeshWriter();
  if (boxLocalUv) mesh.rect(x, y, x + w, y + height, 0, 0, 1, 1);
  else mesh.rect(x, y, x + w, y + height, u0, v0, u1, v1);
  return mesh.build();
}

function writeNodeBorders(node: UiNode, out: [number, number, number, number]): void {
  const { paint, targets } = node;
  const delta =
    paint.borderTopWidth === targets.borderTopWidth && paint.borderWidth !== targets.borderWidth
      ? paint.borderWidth - targets.borderWidth
      : 0;
  out[0] = Math.max(0, paint.borderTopWidth + delta);
  out[1] = Math.max(0, paint.borderRightWidth + delta);
  out[2] = Math.max(0, paint.borderBottomWidth + delta);
  out[3] = Math.max(0, paint.borderLeftWidth + delta);
}

const hasBoxBorder = (node: UiNode): boolean =>
  (node.paint.borderTopWidth > 0 ||
    node.paint.borderRightWidth > 0 ||
    node.paint.borderBottomWidth > 0 ||
    node.paint.borderLeftWidth > 0 ||
    node.paint.borderWidth > 0) &&
  node.paint.borderColor[3] > 0;

/**
 * Pieces drawn for a box and what is in it, as far as `enough`.
 */
function countParts(node: UiNode, enough: number, tier: QualityTier): number {
  const { paint, text, image, icon, shadows, labels, drawing, material, inherited } = node;
  let n = Number(Boolean(image || material)) + Number(Boolean(icon)) + Number(Boolean(drawing));
  const hasBox = paint.background[3] > 0 || node.gradient !== undefined || hasBoxBorder(node);
  if (hasBox) n += 1;
  if (tier !== "low" && node.backdropBlur > 0) n += 1;
  if (shadows) {
    for (let i = 0; i < shadows.length; i++) {
      if (shadows[i]!.color[3] > 0) {
        n += 1;
        if (n >= enough) return n;
      }
    }
  }
  n += Number(paint.outlineWidth > 0 && paint.outlineColor[3] > 0);
  if (text) n += inherited?.shadow ? 2 : 1;
  if (labels) n += 2;
  for (const child of node.painted) {
    if (n >= enough) break;
    if (child.layout.display === "none" || child.concealed || child.paint.opacity <= 0) continue;
    if (!node.ui.shared.flying.has(child)) n += countParts(child, enough - n, tier);
  }
  return n;
}

const scopeMatrices: Matrix[] = [];
const chainScratch: Container[] = [];
const mOuterScratch = new Matrix();
const mNodeScratch = new Matrix();
const mInvScratch = new Matrix();
const localScratch = new Matrix();
const boundsScratch = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
const clipRadiiScratch: [number, number, number, number] = [0, 0, 0, 0];

function containerToRootTransform(
  from: UiClipState["container"],
  root: Container,
  out: Matrix,
): void {
  if (!(from instanceof Container)) {
    const gt = from.groupTransform;
    out.set(gt.a, gt.b, gt.c, gt.d, gt.tx, gt.ty);
    return;
  }
  chainScratch.length = 0;
  let cur: Container | null = from;
  while (cur && cur !== root) {
    chainScratch.push(cur);
    cur = cur.parent;
  }
  out.identity();
  for (let i = chainScratch.length - 1; i >= 0; i--) {
    const c = chainScratch[i]!;
    c.updateLocalTransform();
    out.append(c.localTransform);
  }
}

const MERGE_EPS = 0.05;

function cornerMergesCleanly(
  oEdgeX: number,
  oEdgeY: number,
  cEdgeX: number,
  cEdgeY: number,
  oR: number,
  cR: number,
  ix0: number,
  iy0: number,
  ix1: number,
  iy1: number,
  dirX: number,
  dirY: number,
): boolean {
  if (oR > MERGE_EPS) {
    const nearX = dirX > 0 ? ix0 - oEdgeX : oEdgeX - ix1;
    const nearY = dirY > 0 ? iy0 - oEdgeY : oEdgeY - iy1;
    if (nearX < oR - MERGE_EPS && nearY < oR - MERGE_EPS) {
      const farX = dirX > 0 ? ix1 - oEdgeX : oEdgeX - ix0;
      const farY = dirY > 0 ? iy1 - oEdgeY : oEdgeY - iy0;
      if (
        nearX > MERGE_EPS ||
        nearY > MERGE_EPS ||
        farX < oR - MERGE_EPS ||
        farY < oR - MERGE_EPS
      ) {
        return false;
      }
    }
  }
  if (cR > MERGE_EPS) {
    const nearX = dirX > 0 ? ix0 - cEdgeX : cEdgeX - ix1;
    const nearY = dirY > 0 ? iy0 - cEdgeY : cEdgeY - iy1;
    if (nearX < cR - MERGE_EPS && nearY < cR - MERGE_EPS) {
      const farX = dirX > 0 ? ix1 - cEdgeX : cEdgeX - ix0;
      const farY = dirY > 0 ? iy1 - cEdgeY : cEdgeY - iy0;
      if (
        nearX > MERGE_EPS ||
        nearY > MERGE_EPS ||
        farX < cR - MERGE_EPS ||
        farY < cR - MERGE_EPS
      ) {
        return false;
      }
    }
  }
  if (oR > MERGE_EPS && cR > MERGE_EPS) {
    if (Math.abs(oEdgeX - cEdgeX) > MERGE_EPS || Math.abs(oEdgeY - cEdgeY) > MERGE_EPS) {
      const oTouches =
        (dirX > 0 ? ix0 - oEdgeX : oEdgeX - ix1) < oR - MERGE_EPS &&
        (dirY > 0 ? iy0 - oEdgeY : oEdgeY - iy1) < oR - MERGE_EPS;
      const cTouches =
        (dirX > 0 ? ix0 - cEdgeX : cEdgeX - ix1) < cR - MERGE_EPS &&
        (dirY > 0 ? iy0 - cEdgeY : cEdgeY - iy1) < cR - MERGE_EPS;
      if (oTouches && cTouches) return false;
    } else {
      const maxR = Math.max(oR, cR);
      const farX = dirX > 0 ? ix1 - oEdgeX : oEdgeX - ix0;
      const farY = dirY > 0 ? iy1 - oEdgeY : oEdgeY - iy0;
      if (farX < maxR - MERGE_EPS || farY < maxR - MERGE_EPS) return false;
    }
  }
  return true;
}

function canMergeClip(
  nodeContainer: Container,
  rootContainer: Container,
  width: number,
  height: number,
  rTL: number,
  rTR: number,
  rBR: number,
  rBL: number,
  outerClip: UiClipState | undefined,
): boolean {
  if (!outerClip) return true;
  containerToRootTransform(nodeContainer, rootContainer, mNodeScratch);
  if (
    Math.abs(mNodeScratch.b) > 1e-4 ||
    Math.abs(mNodeScratch.c) > 1e-4 ||
    mNodeScratch.a <= 0 ||
    mNodeScratch.d <= 0
  ) {
    return false;
  }
  mInvScratch.copyFrom(mNodeScratch).invert();
  for (let cur: UiClipState | undefined = outerClip; cur; cur = cur.parent) {
    containerToRootTransform(cur.container, rootContainer, mOuterScratch);
    localScratch.copyFrom(mInvScratch).append(mOuterScratch);
    if (
      Math.abs(localScratch.b) > 1e-4 ||
      Math.abs(localScratch.c) > 1e-4 ||
      localScratch.a <= 0 ||
      localScratch.d <= 0
    ) {
      return false;
    }
    const sx = localScratch.a;
    const sy = localScratch.d;
    const oRTL = cur.rTL * sx;
    const oRTR = cur.rTR * sx;
    const oRBR = cur.rBR * sx;
    const oRBL = cur.rBL * sx;
    if (
      Math.abs(sx - sy) > 1e-4 &&
      (oRTL > 0 || oRTR > 0 || oRBR > 0 || oRBL > 0 || rTL > 0 || rTR > 0 || rBR > 0 || rBL > 0)
    ) {
      return false;
    }
    const ox0 = sx * cur.x + localScratch.tx;
    const oy0 = sy * cur.y + localScratch.ty;
    const ox1 = sx * (cur.x + cur.width) + localScratch.tx;
    const oy1 = sy * (cur.y + cur.height) + localScratch.ty;
    const ix0 = Math.max(ox0, 0);
    const iy0 = Math.max(oy0, 0);
    const ix1 = Math.min(ox1, width);
    const iy1 = Math.min(oy1, height);
    if (ix0 >= ix1 || iy0 >= iy1) continue;
    if (
      !cornerMergesCleanly(ox0, oy0, 0, 0, oRTL, rTL, ix0, iy0, ix1, iy1, 1, 1) ||
      !cornerMergesCleanly(ox1, oy0, width, 0, oRTR, rTR, ix0, iy0, ix1, iy1, -1, 1) ||
      !cornerMergesCleanly(ox1, oy1, width, height, oRBR, rBR, ix0, iy0, ix1, iy1, -1, -1) ||
      !cornerMergesCleanly(ox0, oy1, 0, height, oRBL, rBL, ix0, iy0, ix1, iy1, 1, -1)
    ) {
      return false;
    }
  }
  return true;
}

function transformedBoundsInto(
  m: Matrix,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  out: typeof boundsScratch,
): typeof boundsScratch {
  const cx = (x0 + x1) * 0.5;
  const cy = (y0 + y1) * 0.5;
  const dx = (x1 - x0) * 0.5;
  const dy = (y1 - y0) * 0.5;
  const mx = m.a * cx + m.c * cy + m.tx;
  const my = m.b * cx + m.d * cy + m.ty;
  const hx = Math.abs(m.a * dx) + Math.abs(m.c * dy);
  const hy = Math.abs(m.b * dx) + Math.abs(m.d * dy);
  out.minX = mx - hx;
  out.maxX = mx + hx;
  out.minY = my - hy;
  out.maxY = my + hy;
  return out;
}

function writeTextBounds(node: UiNode, text: UiTextView, out: typeof boundsScratch): void {
  const layout =
    node.text && node.disposed ? (node.text.layout ?? textLayoutOf(node)) : textLayoutOf(node);
  const inh = node.inherited;
  const outPad = inh?.outline ? inh.outline.width : 0;
  const shX = inh?.shadow ? inh.shadow.x : 0;
  const shY = inh?.shadow ? inh.shadow.y : 0;
  let tx0 = -outPad + Math.min(0, shX);
  let ty0 = -outPad + Math.min(0, shY);
  let tx1 = Math.max(text.boundsWidth, layout.width) + outPad + Math.max(0, shX);
  let ty1 = Math.max(text.boundsHeight, layout.height) + outPad + Math.max(0, shY);
  const segments = text.segments;
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s]!;
    const d = seg.data;
    for (let q = 0; q < seg.count; q++) {
      const at = q * UI_TEXT_QUAD_FLOATS;
      const ox = d[at]!;
      const oy = d[at + 1]!;
      const ux = d[at + 2]!;
      const uy = d[at + 3]!;
      const vx = d[at + 4]!;
      const vy = d[at + 5]!;
      const x1 = ox + ux;
      const x2 = ox + vx;
      const x3 = x1 + vx;
      const y1 = oy + uy;
      const y2 = oy + vy;
      const y3 = y1 + vy;
      const minX = Math.min(ox, x1, x2, x3);
      const maxX = Math.max(ox, x1, x2, x3);
      const minY = Math.min(oy, y1, y2, y3);
      const maxY = Math.max(oy, y1, y2, y3);
      if (minX < tx0) tx0 = minX;
      if (minY < ty0) ty0 = minY;
      if (maxX > tx1) tx1 = maxX;
      if (maxY > ty1) ty1 = maxY;
    }
  }
  out.minX = text.x + tx0;
  out.minY = text.y + ty0;
  out.maxX = text.x + tx1;
  out.maxY = text.y + ty1;
}

/**
 * Determines how a clipping box clips its subtree without allocating Matrices on hot scroll frames:
 * - `"sdf"`: analytic rounded/rect clipping in `UiSdfPipe` / `UiTextPipe` (zero stencil masks); images are cut as in `"cut"`
 * - `"cut"`: zero-mask quad cutting for upright images
 * - `"mask"`: stencil mask strictly for rotated clip boxes, `<Drawing>`, tiled/corner-intruding images, or `labels`
 */
function clipping(
  node: UiNode,
  selfRotated: boolean,
  nodeContainer: Container,
  rootContainer: Container,
  outerClip: UiClipState | undefined,
): "nothing" | "cut" | "sdf" | "mask" {
  if (node.labels || selfRotated) return "mask";
  const width = drawnWidth(node);
  const height = drawnHeight(node);
  writeNodeRadii(node, width, height, clipRadiiScratch);
  const rTL = clipRadiiScratch[0];
  const rTR = clipRadiiScratch[1];
  const rBR = clipRadiiScratch[2];
  const rBL = clipRadiiScratch[3];
  if (!canMergeClip(nodeContainer, rootContainer, width, height, rTL, rTR, rBR, rBL, outerClip)) {
    return "mask";
  }
  return classifyClipSubtree(node, width, height, rTL, rTR, rBR, rBL);
}

const IMAGE_FITS = ["fill", "contain", "cover", "none", "tile"] as const;

const cachedShaderMeta = new WeakMap<
  ShaderDef,
  { readonly size: number; readonly slots: ReturnType<typeof uniformSlots> }
>();

function materialShaderMeta(def: ShaderDef): {
  readonly size: number;
  readonly slots: ReturnType<typeof uniformSlots>;
} {
  let meta = cachedShaderMeta.get(def);
  if (!meta) {
    meta = {
      size: shaderParamSize(def),
      slots: uniformSlots(def.uniforms, def.name),
    };
    cachedShaderMeta.set(def, meta);
  }
  return meta;
}

function packMaterialParams(
  slots: ReturnType<typeof uniformSlots>,
  values: Readonly<Record<string, number | readonly number[]>> | undefined,
  out: Float32Array,
): void {
  out.fill(0);
  if (!values) return;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    const v = values[slot.name];
    if (v === undefined) continue;
    if (typeof v === "number") {
      out[slot.offset] = v;
    } else {
      const limit = Math.min(slot.size, v.length);
      for (let k = 0; k < limit; k++) out[slot.offset + k] = v[k] as number;
    }
  }
}

function resolveBlendMode(blend: NonNullable<UiNode["material"]>["blend"]): BLEND_MODES {
  if (blend === undefined) return "normal";
  if (typeof blend === "string") return blend;
  return BLENDS[blend] ?? "normal";
}

function resolveIconSource(
  node: UiNode,
  resolve: IconResolver | undefined,
  name: string,
): IconShape | number | undefined {
  const custom = resolve?.(name);
  if (typeof custom === "string") return node.ui.services.texture(custom);
  return custom;
}

interface ShownImage {
  readonly texture: Texture | undefined;
  readonly width: number;
  readonly height: number;
  readonly version: number;
}

class UiSync implements PixiSync {
  private readonly root = new Container({ label: "ui" });
  private readonly views = new Map<UiNode, View>();
  private readonly textNodes = new Set<UiNode>();
  private readonly dirtyTexts = new Set<UiNode>();
  private readonly animatedTexts = new Set<UiNode>();
  private readonly activeMaterials = new Set<UiNode>();
  private readonly dirtyScopes = new Set<UiNode>();
  /**
   * Nodes with a texture, also hidden ones, and what they were painted with: nothing while it loads. What is not asked for
   * in a frame may be freed.
   */
  private readonly images = new Map<UiNode, ShownImage>();
  /** Nodes that are lit up, and those that were a moment ago. */
  private readonly flashing = new Set<UiNode>();
  /** Above everything: elements on their way from one screen to another, each in a holder that stands in for its parents. */
  private readonly air = new Container({ label: "shared" });
  private readonly holders = new Map<UiNode, Container>();
  private readonly resizedScratch: UiNode[] = [];
  private readonly liftMatrix = new Matrix();
  private readonly radiiScratch: [number, number, number, number] = [0, 0, 0, 0];
  private readonly bordersScratch: [number, number, number, number] = [0, 0, 0, 0];
  private readonly areaScratch = { x: 0, y: 0, width: 0, height: 0 };
  private readonly imageKeyScratch: number[] = [];
  private readonly orderScratch: Container[] = [];
  private readonly textBoundsScratch = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  private resolvedBlend: BLEND_MODES = "normal";
  private readonly textPaintScratch: {
    color: number;
    alpha: number;
    visibleCharacters: number;
    outlineWidth: number | undefined;
    outlineColor: number | undefined;
    shadowX: number | undefined;
    shadowY: number | undefined;
    shadowColor: number | undefined;
    shadowAlpha: number | undefined;
    revealEffect: TypewriterRevealEffect | undefined;
    revealDuration: number | undefined;
    revealStarts: ReadonlyMap<number, number> | undefined;
    revealVersion: number | undefined;
    resolveIcon: ((name: string) => IconShape | number | undefined) | undefined;
  } = {
    color: 0xffffff,
    alpha: 1,
    visibleCharacters: -1,
    outlineWidth: undefined,
    outlineColor: undefined,
    shadowX: undefined,
    shadowY: undefined,
    shadowColor: undefined,
    shadowAlpha: undefined,
    revealEffect: undefined,
    revealDuration: undefined,
    revealStarts: undefined,
    revealVersion: undefined,
    resolveIcon: undefined,
  };
  private activeTextNode: UiNode | undefined;
  private readonly textIconResolver = (name: string): IconShape | number | undefined => {
    const node = this.activeTextNode;
    if (!node) return undefined;
    return (
      resolveIconSource(node, node.text?.resolveIcon, name) ??
      resolveIconSource(node, node.ui.resolveIcon, name) ??
      (Object.hasOwn(icons, name) ? icons[name as IconName] : undefined)
    );
  };
  private readonly unregisterKeepalive: (() => void) | undefined;
  private density = 0;
  private lastTier: QualityTier | undefined;
  private fontVersion = -1;
  private activeBackdropBlurs = 0;
  private cutChanged = false;
  private boxClipFadeChanged = false;
  lastPlacements = 0;
  lastSyncMs = 0;

  constructor(
    private readonly app: App,
    layer: Container,
    private readonly textureOf: PixiSyncContext["textureOf"],
    private readonly textureVersion: (handle: number) => number,
    private readonly shaderOf: PixiSyncContext["shaderOf"],
    private readonly rendererOf: () => Renderer | undefined,
    private readonly text: PixiTextApi,
    zIndex = 2 ** 40,
  ) {
    // Above the sprites and labels a game may have on the same layer.
    this.root.zIndex = zIndex;
    layer.addChild(this.root);
    this.unregisterKeepalive = text.registerKeepalive?.(() => {
      for (const node of this.textNodes) {
        const view = this.views.get(node);
        const tv = view?.text;
        if (!tv || !view.wasVisible) continue;
        if (!tv.retainAtlasResources()) {
          this.dirtyTexts.add(node);
        }
      }
    });
  }

  needsBackdropTarget(): boolean {
    return this.activeBackdropBlurs > 0;
  }

  onCanvasResize(): void {
    this.update();
  }

  update(): void {
    const renderer = this.rendererOf();
    const diag = renderer ? activeDiagnostic(renderer) : undefined;
    const syncStart = diag ? performance.now() : 0;
    const ui = this.app.get(UiApi);
    ui.renderSynced = true;
    const render = this.app.get(Render);
    const { scale } = ui.viewport();
    const density = scale * render.size.pixelRatio;
    const tier = render.quality;
    const everything = density !== this.density || tier !== this.lastTier;
    this.density = density;
    this.lastTier = tier;
    this.root.scale.set(scale);

    const fontChanged = ui.text.version !== this.fontVersion;
    this.fontVersion = ui.text.version;

    const resized = this.resizedScratch;
    resized.length = 0;
    for (const [node, shown] of this.images) {
      const { image } = node;
      if (!image || image.texture === 0) {
        this.images.delete(node);
        continue;
      }
      const current = this.textureOf(image.texture);
      const width = current?.width ?? 0;
      const height = current?.height ?? 0;
      const version = this.textureVersion(image.texture);
      const sizeChanged =
        current !== undefined && (image.width !== width || image.height !== height);
      if (
        current === shown.texture &&
        width === shown.width &&
        height === shown.height &&
        version === shown.version &&
        !sizeChanged
      ) {
        continue;
      }
      if (sizeChanged) resized.push(node);
      node.paintDirty = true;
      for (let p = node.parent; p; p = p.parent) p.childPaintDirty = true;
    }
    if (resized.length > 0) ui.refreshImages(resized);

    this.dirtyScopes.clear();
    this.visit(
      ui.root,
      everything,
      undefined,
      false,
      undefined,
      false,
      false,
      ui.root,
      false,
      false,
    );

    const { container } = this.viewOf(ui.root);
    if (container.parent !== this.root) this.root.addChild(container, this.air);
    this.lift(ui.shared.flying);

    if (everything || fontChanged) {
      for (const node of this.textNodes) this.dirtyTexts.add(node);
    }
    for (const node of this.animatedTexts) this.dirtyTexts.add(node);

    for (const node of this.dirtyTexts) {
      const view = this.views.get(node);
      if (!view) {
        this.dirtyTexts.delete(node);
        this.animatedTexts.delete(node);
        continue;
      }
      if (!view.wasVisible) {
        this.dirtyTexts.delete(node);
        continue;
      }
      // Not styled yet (made in a subtree already on its way out, which styling skips): nothing to lay it out
      // with, so it stays dirty until it has a style or its view goes.
      if (!node.styled || !node.inherited) continue;
      const { text, labels } = view;
      if (labels && node.labels) {
        labels.update(node.labels, scale, density, ui.text.version);
      }
      if (text && node.text) {
        const hadSegments = text.segments.length > 0;
        const prevAnimated = text.animated;
        const inlineChanged = this.drawText(node, view, text, scale * screenScale(node), ui.time);
        text.activeClip = view.withinClip;
        if (text.animated) this.animatedTexts.add(node);
        else this.animatedTexts.delete(node);
        if (text.ready && !text.settling) this.dirtyTexts.delete(node);
        writeTextBounds(node, text, this.textBoundsScratch);
        const tb = this.textBoundsScratch;
        if (
          inlineChanged ||
          tb.minX !== view.textMinX ||
          tb.minY !== view.textMinY ||
          tb.maxX !== view.textMaxX ||
          tb.maxY !== view.textMaxY ||
          text.segments.length > 0 !== hadSegments ||
          text.animated !== prevAnimated
        ) {
          view.textMinX = tb.minX;
          view.textMinY = tb.minY;
          view.textMaxX = tb.maxX;
          view.textMaxY = tb.maxY;
          this.markEnclosingScopeDirty(node, ui.shared.flying);
        }
      } else if (!node.labels) {
        this.dirtyTexts.delete(node);
      }
    }

    for (const node of this.activeMaterials) {
      const view = this.views.get(node);
      if (!view || !node.material) {
        this.activeMaterials.delete(node);
        continue;
      }
      if (!view.wasVisible) continue;
      if (node.image) this.refreshImageMaterial(node, view, ui.shared.flying);
      else this.refreshBoxMaterial(node, view, ui.shared.flying);
    }

    while (this.dirtyScopes.size > 0) {
      const next = this.dirtyScopes.values().next().value;
      if (!next) break;
      this.bucketScope(next, ui.shared.flying);
    }

    for (const node of this.flashing) {
      const { flash } = node.paint;
      this.light(node, toAbgr(flash));
      if (flash[3] <= 0) this.flashing.delete(node);
    }

    this.lastPlacements = ui.lastPlacements;
    if (diag) {
      const syncMs = Math.max(0, performance.now() - syncStart);
      this.lastSyncMs = syncMs;
      diag.onUiSync(ui.lastPlacements, syncMs);
    } else {
      this.lastSyncMs = 0;
    }
  }

  dispose(): void {
    this.unregisterKeepalive?.();
    for (const node of this.views.keys()) this.remove(node);
    this.root.destroy();
    this.dirtyTexts.clear();
    this.animatedTexts.clear();
    this.textNodes.clear();
    this.activeMaterials.clear();
    this.dirtyScopes.clear();
    this.activeBackdropBlurs = 0;
  }

  private viewOf(node: UiNode): View {
    let view = this.views.get(node);
    if (!view) {
      view = {
        container: new Container({ label: node.name }),
        dropShadows: [],
        insetShadows: [],
        backdropBlur: undefined,
        box: undefined,
        outline: undefined,
        icon: undefined,
        parts: {},
        materialParams: undefined,
        materialSize: undefined,
        materialSourceRect: undefined,
        materialCustom: undefined,
        imageBoxLocalUv: false,
        drawingBounds: undefined,
        text: undefined,
        inlineBgSdfs: [],
        inlineFgSdfs: [],
        textMinX: Number.NaN,
        textMinY: Number.NaN,
        textMaxX: Number.NaN,
        textMaxY: Number.NaN,
        labels: undefined,
        fade: undefined,
        scope: undefined,
        clip: undefined,
        maskW: -1,
        maskH: -1,
        maskRTL: -1,
        maskRTR: -1,
        maskRBR: -1,
        maskRBL: -1,
        wasVisible: false,
        hasSkew: false,
        clipState: undefined,
        revealClipState: undefined,
        withinClip: undefined,
        within: undefined,
        reveal: undefined,
        window: undefined,
        children: [],
      };
      this.views.set(node, view);
    }
    return view;
  }

  private markEnclosingScopeDirty(node: UiNode, flying: ReadonlySet<UiNode>): void {
    let cur: UiNode | null = node;
    while (cur) {
      if (cur.parent === null || flying.has(cur) || this.views.get(cur)?.scope) {
        this.dirtyScopes.add(cur);
      }
      if (flying.has(cur)) return;
      cur = cur.parent;
    }
  }

  /** Only goes where something changed. */
  private visit(
    node: UiNode,
    everything: boolean,
    outerCut: Cut | undefined,
    recut: boolean,
    outerClip: UiClipState | undefined,
    reclip: boolean,
    ancestorRotated: boolean,
    currentScopeNode: UiNode,
    reLayer: boolean,
    hiddenAncestor: boolean,
  ): void {
    const known = this.views.has(node);
    if (!node.styled || !node.inherited) {
      if (known) {
        const view = this.views.get(node)!;
        const wasVisible = view.wasVisible;
        if (view.backdropBlur?.visible) {
          view.backdropBlur.visible = false;
          this.activeBackdropBlurs = Math.max(0, this.activeBackdropBlurs - 1);
        }
        view.container.visible = false;
        view.wasVisible = false;
        if (wasVisible) {
          this.markEnclosingScopeDirty(currentScopeNode, node.ui.shared.flying);
        }
      }
      this.dirtyTexts.delete(node);
      return;
    }
    const view = this.viewOf(node);
    const { container } = view;
    const prevContainerVisible = container.visible;
    const prevWasVisible = view.wasVisible;
    const dirty = everything || node.paintDirty || !known;
    const below = everything || node.childPaintDirty || !known;
    node.paintDirty = false;
    node.childPaintDirty = false;

    const prevScaleX = container.scale.x;
    const prevScaleY = container.scale.y;
    const prevFade = view.fade;
    const prevClip = view.clip;
    const prevBlur = view.backdropBlur?.visible ?? false;
    const selfRotated =
      ancestorRotated || Math.abs(drawnRotation(node)) > 1e-4 || Math.abs(node.paint.skewX) > 1e-4;
    if (dirty) this.paint(node, view);
    const scaleChanged =
      everything ||
      Math.abs(container.scale.x - prevScaleX) > 1e-5 ||
      Math.abs(container.scale.y - prevScaleY) > 1e-5;
    const visibilityChanged = container.visible !== prevContainerVisible;

    const withinCut = this.updateCut(node, view, "reveal", node.paint.reveal < 1, outerCut);
    const revealCutChanged = this.cutChanged;
    const cut = recut || revealCutChanged || withinCut !== view.within;
    view.within = withinCut;

    const revealClip = this.revealClipOf(node, view, selfRotated, outerClip);
    const withinClip = revealClip ?? outerClip;
    const clipChanged = reclip || withinClip !== view.withinClip;
    view.withinClip = withinClip;

    if (dirty || cut) {
      for (const name of MESH_PARTS) {
        const part = view.parts[name];
        if (part && name !== "drawing") setCut(part.mesh, withinCut, cut);
      }
    }
    if (dirty || clipChanged) {
      this.applyClipToView(view, withinClip);
    }

    const nodeVisible = !hiddenAncestor && container.visible;
    view.wasVisible = nodeVisible;
    const becameVisible = nodeVisible && !prevWasVisible;

    if ((dirty || scaleChanged || becameVisible) && (node.text || node.labels)) {
      this.dirtyTexts.add(node);
    }

    const clips =
      node.clip && container.visible
        ? clipping(node, selfRotated, container, this.root, withinClip)
        : "nothing";
    node.clipMode = clips;
    // Images are cut to the window in both modes: in "sdf" only boxes and text clip analytically, and a mesh sticking
    // out next to such a box would otherwise be drawn whole
    const insideCut = this.updateCut(
      node,
      view,
      "window",
      clips === "cut" || clips === "sdf",
      withinCut,
    );
    const insideCutChanged = this.cutChanged;
    const { clip: insideSdfClip, fadeChanged: childClipFadeChanged } = this.resolveClipOwnership(
      node,
      view,
      selfRotated,
      clips,
      container.visible,
      withinClip,
    );
    const childReclip = clipChanged || childClipFadeChanged;

    if (dirty || below) this.fade(node, view);
    this.updateMask(node, view, clips === "mask");

    const { flying } = node.ui.shared;
    const isScopeRoot =
      node.parent === null ||
      flying.has(node) ||
      view.fade !== undefined ||
      view.clip !== undefined;
    const hadScope = view.scope !== undefined;
    if (isScopeRoot) {
      view.scope ??= new UiScope();
    } else if (view.scope) {
      view.scope.destroy();
      view.scope = undefined;
    }
    const scopeNode = isScopeRoot ? node : currentScopeNode;
    const scopeToggled = hadScope !== (view.scope !== undefined);

    const structureToggled =
      scopeToggled ||
      prevFade !== view.fade ||
      prevClip !== view.clip ||
      prevBlur !== (view.backdropBlur?.visible ?? false);

    if (
      dirty ||
      below ||
      cut ||
      insideCutChanged ||
      clipChanged ||
      childReclip ||
      scaleChanged ||
      structureToggled ||
      visibilityChanged ||
      nodeVisible !== prevWasVisible ||
      reLayer ||
      reclip
    ) {
      for (let i = 0; i < node.painted.length; i++) {
        const child = node.painted[i]!;
        const isFlying = flying.has(child);
        if (!isFlying && child.styled && child.inherited) {
          const childView = this.viewOf(child);
          if (childView.container.parent !== view.container) {
            view.container.addChild(childView.container);
          }
        }
        const childCut = isFlying ? undefined : insideCut;
        const childClip = isFlying ? undefined : insideSdfClip;
        this.visit(
          child,
          everything || scaleChanged,
          childCut,
          cut || insideCutChanged,
          childClip,
          childReclip,
          selfRotated,
          isFlying ? child : scopeNode,
          reLayer || scopeToggled,
          !nodeVisible && !isFlying,
        );
      }
    }
    if (dirty || structureToggled) this.arrange(node, view);
    if (
      dirty ||
      structureToggled ||
      visibilityChanged ||
      nodeVisible !== prevWasVisible ||
      clipChanged ||
      becameVisible ||
      scaleChanged
    ) {
      this.markEnclosingScopeDirty(scopeNode, flying);
      if (isScopeRoot && currentScopeNode !== node) {
        this.markEnclosingScopeDirty(currentScopeNode, flying);
      }
    }
  }

  private resolveClipOwnership(
    node: UiNode,
    view: View,
    selfRotated: boolean,
    clips: UiClipMode,
    containerVisible: boolean,
    outerClip: UiClipState | undefined,
  ): { readonly clip: UiClipState | undefined; readonly fadeChanged: boolean } {
    if (!node.clip || !containerVisible || selfRotated || (clips === "mask" && !node.clipFade)) {
      const had = view.clipState !== undefined;
      view.clipState = undefined;
      return { clip: outerClip, fadeChanged: had };
    }
    const clip = this.boxClipOf(node, view, outerClip);
    return { clip, fadeChanged: this.boxClipFadeChanged };
  }

  private applyClipToView(view: View, clip: UiClipState | undefined): void {
    for (let i = 0; i < view.dropShadows.length; i++) view.dropShadows[i]!.activeClip = clip;
    for (let i = 0; i < view.insetShadows.length; i++) view.insetShadows[i]!.activeClip = clip;
    if (view.backdropBlur) view.backdropBlur.activeClip = clip;
    if (view.box) view.box.activeClip = clip;
    if (view.icon) view.icon.activeClip = clip;
    if (view.outline) view.outline.activeClip = clip;
    if (view.text) view.text.activeClip = clip;
    for (let i = 0; i < view.inlineBgSdfs.length; i++) view.inlineBgSdfs[i]!.activeClip = clip;
    for (let i = 0; i < view.inlineFgSdfs.length; i++) view.inlineFgSdfs[i]!.activeClip = clip;
    for (let i = 0; i < MESH_PARTS.length; i++) {
      view.parts[MESH_PARTS[i]!]?.setUiClip(clip);
    }
  }

  private boxClipOf(node: UiNode, view: View, parent: UiClipState | undefined): UiClipState {
    const width = this.snap(drawnWidth(node));
    const height = this.snap(drawnHeight(node));
    writeNodeRadii(node, width, height, this.radiiScratch);
    const rTL = this.radiiScratch[0];
    const rTR = this.radiiScratch[1];
    const rBR = this.radiiScratch[2];
    const rBL = this.radiiScratch[3];
    const fadeTop = node.clipFade?.top ?? 0;
    const fadeRight = node.clipFade?.right ?? 0;
    const fadeBottom = node.clipFade?.bottom ?? 0;
    const fadeLeft = node.clipFade?.left ?? 0;
    let state = view.clipState;
    if (!state) {
      state = createUiClipState(
        view.container,
        0,
        0,
        width,
        height,
        rTL,
        rTR,
        rBR,
        rBL,
        parent,
        fadeTop,
        fadeRight,
        fadeBottom,
        fadeLeft,
      );
      view.clipState = state;
      this.boxClipFadeChanged = fadeTop > 0 || fadeRight > 0 || fadeBottom > 0 || fadeLeft > 0;
    } else {
      this.boxClipFadeChanged =
        state.fadeTop !== fadeTop ||
        state.fadeRight !== fadeRight ||
        state.fadeBottom !== fadeBottom ||
        state.fadeLeft !== fadeLeft;
      state.x = 0;
      state.y = 0;
      state.width = width;
      state.height = height;
      state.rTL = rTL;
      state.rTR = rTR;
      state.rBR = rBR;
      state.rBL = rBL;
      state.fadeTop = fadeTop;
      state.fadeRight = fadeRight;
      state.fadeBottom = fadeBottom;
      state.fadeLeft = fadeLeft;
      state.parent = parent;
      state.tick = -1;
    }
    return state;
  }

  private revealClipOf(
    node: UiNode,
    view: View,
    selfRotated: boolean,
    parent: UiClipState | undefined,
  ): UiClipState | undefined {
    if (node.paint.reveal >= 1 || selfRotated) {
      view.revealClipState = undefined;
      return undefined;
    }
    const width = this.snap(drawnWidth(node));
    const height = this.snap(drawnHeight(node));
    const share = v2.clamp(node.paint.reveal, 0, 1);
    let rx = 0;
    let ry = 0;
    let rw = width;
    let rh = height;
    const from = node.revealFrom;
    if (from === "left" || from === "right") rw *= share;
    else rh *= share;
    if (from === "right") rx = width - rw;
    if (from === "bottom") ry = height - rh;
    let state = view.revealClipState;
    if (!state) {
      state = createUiClipState(view.container, rx, ry, rw, rh, 0, 0, 0, 0, parent);
      view.revealClipState = state;
    } else {
      state.x = rx;
      state.y = ry;
      state.width = rw;
      state.height = rh;
      state.parent = parent;
      state.tick = -1;
    }
    return state;
  }

  /** Makes, moves or drops one of the two windows a box can have. Zero allocations on steady frames. */
  private updateCut(
    node: UiNode,
    view: View,
    kind: "reveal" | "window",
    wanted: boolean,
    outer: Cut | undefined,
  ): Cut | undefined {
    const known = view[kind];
    if (!wanted) {
      view[kind] = undefined;
      this.cutChanged = known !== undefined;
      return outer;
    }
    const width = this.snap(drawnWidth(node));
    const height = this.snap(drawnHeight(node));
    let nx = 0;
    let ny = 0;
    let nw = width;
    let nh = height;
    if (kind === "reveal") {
      const { revealFrom: from, paint } = node;
      const share = v2.clamp(paint.reveal, 0, 1);
      if (from === "left" || from === "right") nw *= share;
      else nh *= share;
      if (from === "right") nx = width - nw;
      if (from === "bottom") ny = height - nh;
    }
    if (!known) {
      const created: Cut = {
        container: view.container,
        x: nx,
        y: ny,
        width: nw,
        height: nh,
        outer,
      };
      view[kind] = created;
      this.cutChanged = true;
      return created;
    }
    this.cutChanged =
      known.x !== nx ||
      known.y !== ny ||
      known.width !== nw ||
      known.height !== nh ||
      known.outer !== outer;
    known.x = nx;
    known.y = ny;
    known.width = nw;
    known.height = nh;
    known.outer = outer;
    return known;
  }

  /** They neither fade nor are cut off with the screen they belong to, but move as it does. */
  private lift(flying: ReadonlySet<UiNode>): void {
    for (const [node, holder] of this.holders) {
      if (flying.has(node)) continue;
      this.holders.delete(node);
      holder.destroy();
    }
    for (const node of flying) {
      const matrix = this.liftMatrix.identity();
      for (let n = node.parent; n; n = n.parent) {
        const { container } = this.viewOf(n);
        container.updateLocalTransform();
        matrix.prepend(container.localTransform);
      }
      let holder = this.holders.get(node);
      if (!holder) {
        holder = this.air.addChild(new Container());
        holder.addChild(this.viewOf(node).container);
        this.holders.set(node, holder);
        this.dirtyScopes.add(node);
      }
      holder.setFromMatrix(matrix);
    }
  }

  private light(node: UiNode, flash: number): void {
    const view = this.views.get(node);
    if (!view) return;
    if (view.box) view.box.flash = flash;
    for (let i = 0; i < view.insetShadows.length; i++) view.insetShadows[i]!.flash = flash;
    if (view.icon) view.icon.flash = flash;
    if (view.outline) view.outline.flash = flash;
    for (const part of MESH_PARTS) {
      const drawn = view.parts[part];
      if (!drawn || drawn.mesh.flash === flash) continue;
      setFlash(drawn.mesh, flash);
      if (part === "image") this.paintImage(node, view);
      if (part === "material") this.paintMaterial(node, view);
      if (part === "drawing") this.paintDrawing(node, view);
    }
    if (view.text) view.text.flash = flash;
    for (let i = 0; i < view.inlineBgSdfs.length; i++) view.inlineBgSdfs[i]!.flash = flash;
    for (let i = 0; i < view.inlineFgSdfs.length; i++) view.inlineFgSdfs[i]!.flash = flash;
    for (const child of node.painted) {
      if (child.paint.flash[3] <= 0) this.light(child, flash);
    }
  }

  private remove(node: UiNode): void {
    const view = this.views.get(node);
    if (!view) return;
    this.views.delete(node);
    this.images.delete(node);
    this.flashing.delete(node);
    this.textNodes.delete(node);
    this.dirtyTexts.delete(node);
    this.animatedTexts.delete(node);
    this.activeMaterials.delete(node);
    this.dirtyScopes.delete(node);
    if (view.backdropBlur?.visible)
      this.activeBackdropBlurs = Math.max(0, this.activeBackdropBlurs - 1);
    for (const child of view.children) this.remove(child);
    for (const s of view.dropShadows) s.destroy();
    for (const s of view.insetShadows) s.destroy();
    for (const s of view.inlineBgSdfs) s.destroy();
    for (const s of view.inlineFgSdfs) s.destroy();
    view.backdropBlur?.destroy();
    view.box?.destroy();
    view.outline?.destroy();
    view.icon?.destroy();
    for (const name of MESH_PARTS) {
      view.parts[name]?.destroy();
    }
    if (view.text?.parentRenderLayer) view.text.parentRenderLayer.detach(view.text);
    view.text?.destroy();
    if (view.scope) {
      view.scope.destroy();
      view.scope = undefined;
    }
    view.labels?.destroy();
    view.container.mask = null;
    view.clip?.destroy();
    if (view.fade) {
      view.container.removeEffect(view.fade);
      view.fade.destroy();
      view.fade = undefined;
    }
    view.container.destroy();
  }

  private readonly snap = (v: number): number => Math.round(v * this.density) / this.density;

  private paint(node: UiNode, view: View): void {
    const { paint } = node;
    const { container } = view;
    const sx = drawnScaleX(node);
    const sy = drawnScaleY(node);
    const wasBlurActive = view.backdropBlur?.visible ?? false;
    container.visible =
      node.layout.display !== "none" &&
      !node.concealed &&
      paint.opacity > 0 &&
      sx !== 0 &&
      sy !== 0;
    if (paint.flash[3] > 0) this.flashing.add(node);
    writeOriginInParent(node, originScratch);
    const ox = originScratch.x;
    const oy = originScratch.y;
    let moving = node.drifting;
    if (!moving) {
      for (let i = 0; i < node.tracks.length; i++) {
        if (MOVING.has(node.tracks[i]!.key)) {
          moving = true;
          break;
        }
      }
    }
    const x = moving ? ox : this.snap(ox);
    const y = moving ? oy : this.snap(oy);
    const width = moving ? drawnWidth(node) : this.snap(ox + drawnWidth(node)) - x;
    const height = moving ? drawnHeight(node) : this.snap(oy + drawnHeight(node)) - y;
    container.pivot.set(width / 2, height / 2);
    container.position.set(x + width / 2, y + height / 2);
    container.scale.set(sx, sy);
    container.rotation = drawnRotation(node);
    if (paint.skewX !== 0 || view.hasSkew) {
      container.skew.set(paint.skewX, 0);
      view.hasSkew = paint.skewX !== 0;
    }
    if (!container.visible) {
      if (wasBlurActive && view.backdropBlur) {
        view.backdropBlur.visible = false;
        this.activeBackdropBlurs = Math.max(0, this.activeBackdropBlurs - 1);
      }
      return;
    }

    writeNodeRadii(node, width, height, this.radiiScratch);
    const rTL = this.radiiScratch[0];
    const rTR = this.radiiScratch[1];
    const rBR = this.radiiScratch[2];
    const rBL = this.radiiScratch[3];
    writeNodeBorders(node, this.bordersScratch);
    const bTop = this.bordersScratch[0];
    const bRight = this.bordersScratch[1];
    const bBottom = this.bordersScratch[2];
    const bLeft = this.bordersScratch[3];
    const tier = this.app.get(Render).quality;

    // 1. Drop & inset analytic Gaussian erf shadows.
    const shadows = node.shadows;
    let dropCount = 0;
    let insetCount = 0;
    if (shadows) {
      for (let i = 0; i < shadows.length; i++) {
        const sh = shadows[i]!;
        if (sh.color[3] <= 0) continue;
        if (!sh.inset) {
          let sdf = view.dropShadows[dropCount];
          if (!sdf) {
            sdf = new UiSdfNode("shadow");
            view.dropShadows.push(sdf);
          }
          const pad = Math.ceil(sh.blur * 1.5) + Math.max(0, sh.spread) + 2;
          sdf.kind = UI_SDF_KIND.dropShadow;
          sdf.quadX = Math.min(0, sh.x - pad);
          sdf.quadY = Math.min(0, sh.y - pad);
          sdf.quadW = Math.max(width, width + sh.x + pad) - sdf.quadX;
          sdf.quadH = Math.max(height, height + sh.y + pad) - sdf.quadY;
          sdf.boxW = width;
          sdf.boxH = height;
          sdf.rTL = rTL;
          sdf.rTR = rTR;
          sdf.rBR = rBR;
          sdf.rBL = rBL;
          sdf.borderColor = sh.color;
          sdf.param1 = sh.blur;
          sdf.param2 = sh.spread;
          sdf.extra0 = sh.x;
          sdf.extra1 = sh.y;
          sdf.visible = width > 0 && height > 0;
          dropCount++;
        } else {
          let sdf = view.insetShadows[insetCount];
          if (!sdf) {
            sdf = new UiSdfNode("insetShadow");
            view.insetShadows.push(sdf);
          }
          sdf.kind = UI_SDF_KIND.insetShadow;
          sdf.quadX = 0;
          sdf.quadY = 0;
          sdf.quadW = width;
          sdf.quadH = height;
          sdf.boxW = width;
          sdf.boxH = height;
          sdf.rTL = rTL;
          sdf.rTR = rTR;
          sdf.rBR = rBR;
          sdf.rBL = rBL;
          sdf.bTop = bTop;
          sdf.bRight = bRight;
          sdf.bBottom = bBottom;
          sdf.bLeft = bLeft;
          sdf.borderColor = sh.color;
          sdf.param1 = sh.blur;
          sdf.param2 = sh.spread;
          sdf.extra0 = sh.x;
          sdf.extra1 = sh.y;
          sdf.visible = width > 0 && height > 0;
          insetCount++;
        }
      }
    }
    for (let i = dropCount; i < view.dropShadows.length; i++) view.dropShadows[i]!.visible = false;
    for (let i = insetCount; i < view.insetShadows.length; i++)
      view.insetShadows[i]!.visible = false;

    // 2. Backdrop blur (QualityTier-gated; low tier disables and falls back to backdropFallback tint).
    const wantBlur = node.backdropBlur > 0 && tier !== "low" && width > 0 && height > 0;
    if (wantBlur) {
      const blurNode = (view.backdropBlur ??= new UiBackdropBlurNode("backdropBlur"));
      blurNode.boxW = width;
      blurNode.boxH = height;
      blurNode.rTL = rTL;
      blurNode.rTR = rTR;
      blurNode.rBR = rBR;
      blurNode.rBL = rBL;
      blurNode.blurRadius = node.backdropBlur;
      blurNode.visible = true;
      if (!wasBlurActive) this.activeBackdropBlurs++;
    } else if (view.backdropBlur) {
      if (wasBlurActive) this.activeBackdropBlurs = Math.max(0, this.activeBackdropBlurs - 1);
      view.backdropBlur.visible = false;
    }

    // 3. Combined analytic SDF Box (fill / gradient + per-corner radii + per-side borders).
    const useFallbackFill =
      node.backdropBlur > 0 && tier === "low" && node.backdropFallback !== undefined;
    const fill = useFallbackFill ? (node.backdropFallback as Rgba) : paint.background;
    const grad = useFallbackFill ? undefined : node.gradient;
    const hasBorder =
      (bTop > 0 || bRight > 0 || bBottom > 0 || bLeft > 0) && paint.borderColor[3] > 0;
    const hasCustomBoxMaterial = Boolean(node.material && !node.image);
    const showBox = !hasCustomBoxMaterial && (fill[3] > 0 || Boolean(grad) || hasBorder);
    if (showBox && width > 0 && height > 0) {
      const box = (view.box ??= new UiSdfNode("box"));
      box.kind = UI_SDF_KIND.box;
      box.quadX = 0;
      box.quadY = 0;
      box.quadW = width;
      box.quadH = height;
      box.boxW = width;
      box.boxH = height;
      box.rTL = rTL;
      box.rTR = rTR;
      box.rBR = rBR;
      box.rBL = rBL;
      box.bTop = bTop;
      box.bRight = bRight;
      box.bBottom = bBottom;
      box.bLeft = bLeft;
      box.fillColor = fill;
      box.borderColor = hasBorder ? paint.borderColor : [0, 0, 0, 0];
      box.gradient = grad;
      box.visible = true;
    } else if (view.box) {
      view.box.visible = false;
    }

    // 4. Outer focus / outline ring.
    if (paint.outlineWidth > 0 && paint.outlineColor[3] > 0 && width > 0 && height > 0) {
      const outline = (view.outline ??= new UiSdfNode("outline"));
      const expand = paint.outlineOffset + paint.outlineWidth + 1;
      outline.kind = UI_SDF_KIND.outline;
      outline.quadX = -expand;
      outline.quadY = -expand;
      outline.quadW = width + 2 * expand;
      outline.quadH = height + 2 * expand;
      outline.boxW = width;
      outline.boxH = height;
      outline.rTL = rTL;
      outline.rTR = rTR;
      outline.rBR = rBR;
      outline.rBL = rBL;
      outline.borderColor = paint.outlineColor;
      outline.param1 = paint.outlineWidth;
      outline.param2 = paint.outlineOffset;
      outline.visible = true;
    } else if (view.outline) {
      view.outline.visible = false;
    }

    // 5. Analytic SDF vector stroke icon.
    if (node.icon && paint.color[3] > 0) {
      const area = writeContentArea(node, this.areaScratch);
      const size = Math.min(area.width, area.height);
      if (size > 0) {
        const iconNode = (view.icon ??= new UiSdfNode("icon"));
        const ix = this.snap(area.x + (area.width - size) / 2);
        const iy = this.snap(area.y + (area.height - size) / 2);
        const pad = (node.icon.width * size) / 24 + 2;
        iconNode.kind = UI_SDF_KIND.icon;
        iconNode.quadX = ix - pad;
        iconNode.quadY = iy - pad;
        iconNode.quadW = size + 2 * pad;
        iconNode.quadH = size + 2 * pad;
        iconNode.boxW = width;
        iconNode.boxH = height;
        iconNode.borderColor = paint.color;
        iconNode.icon = node.icon;
        iconNode.extra0 = ix;
        iconNode.extra1 = iy;
        iconNode.extra2 = size;
        iconNode.visible = true;
      } else if (view.icon) {
        view.icon.visible = false;
      }
    } else if (view.icon) {
      view.icon.visible = false;
    }

    this.paintImage(node, view);
    this.paintMaterial(node, view, width, height);
    this.paintDrawing(node, view);
    if (node.text) {
      if (!view.text) view.text = this.text.createUiNode();
      this.textNodes.add(node);
      this.dirtyTexts.add(node);
    }
    if (node.labels) {
      view.labels ??= new UiLabels(this.text);
      this.textNodes.add(node);
      this.dirtyTexts.add(node);
      this.animatedTexts.add(node);
    }
  }

  private resolvedShaderDef(node: UiNode): ShaderDef | undefined {
    const mat = node.material;
    if (!mat) return undefined;
    return typeof mat.shader === "string"
      ? this.shaderOf(this.app.get(Assets).asset("shader", mat.shader))
      : mat.shader;
  }

  private resolveMaterial(
    node: UiNode,
    view: View,
    width: number,
    height: number,
    useSourceRect: boolean,
  ): CustomShader | undefined {
    const mat = node.material;
    if (!mat) return undefined;
    const def = this.resolvedShaderDef(node);
    if (!def) return undefined;
    const meta = materialShaderMeta(def);
    if (!view.materialParams || view.materialParams.length < meta.size) {
      view.materialParams = new Float32Array(Math.max(16, meta.size));
    }
    packMaterialParams(meta.slots, mat.params, view.materialParams);
    let mapTex: Texture = Texture.WHITE;
    if (mat.map !== undefined) {
      const handle = typeof mat.map === "string" ? this.app.get(Assets).texture(mat.map) : mat.map;
      mapTex = (handle !== 0 ? this.textureOf(handle) : undefined) ?? Texture.WHITE;
    }
    const renderer = this.rendererOf();
    const globalGroup =
      def.globals && renderer ? globalUboOf(renderer)?.groupFor(def.globals) : undefined;
    let size = view.materialSize;
    if (!size) {
      size = [width, height];
      view.materialSize = size;
    } else {
      size[0] = width;
      size[1] = height;
    }
    const sourceRect = useSourceRect ? view.materialSourceRect : undefined;
    let custom = view.materialCustom;
    if (!custom) {
      custom = {
        def,
        map: mapTex,
        params: view.materialParams,
        time: node.ui.time,
        size,
        sourceRect,
        globalGroup,
      };
      view.materialCustom = custom;
    } else {
      custom.def = def;
      custom.map = mapTex;
      custom.params = view.materialParams;
      custom.time = node.ui.time;
      custom.size = size;
      custom.sourceRect = sourceRect;
      custom.globalGroup = globalGroup;
    }
    this.resolvedBlend = resolveBlendMode(mat.blend);
    return custom;
  }

  private paintMaterial(
    node: UiNode,
    view: View,
    width = drawnWidth(node),
    height = drawnHeight(node),
  ): void {
    const existing = view.parts.material;
    if (!node.material || node.image) {
      if (existing) existing.mesh.visible = false;
      if (!node.material) this.activeMaterials.delete(node);
      return;
    }
    this.activeMaterials.add(node);
    const custom = this.resolveMaterial(node, view, width, height, false);
    if (!custom) {
      if (existing) existing.mesh.visible = false;
      return;
    }
    const part = (view.parts.material ??= new MeshNode());
    part.mesh.visible = part.update([0, 0, width, height], () => {
      if (width <= 0 || height <= 0) return undefined;
      const writer = new MeshWriter();
      writer.rect(0, 0, width, height, 0, 0, 1, 1);
      return writer.build();
    });
    if (!part.mesh.visible) return;
    const { resolved: s } = node;
    const tintColor =
      s.background !== undefined
        ? node.paint.background
        : s.color !== undefined
          ? node.paint.color
          : undefined;
    const tint = tintColor ? toRgbNumber(tintColor) : 0xffffff;
    const alpha = tintColor ? tintColor[3] : 1;
    part.draw(Texture.WHITE, TextureWrap.Clamp, TextureWrap.Clamp, tint, alpha, custom);
    part.mesh.blendMode = this.resolvedBlend;
  }

  private refreshBoxMaterial(node: UiNode, view: View, flying: ReadonlySet<UiNode>): void {
    const width = drawnWidth(node);
    const height = drawnHeight(node);
    const existing = view.parts.material;
    const wasCreated = existing === undefined;
    const wasVisible = existing?.mesh.visible ?? false;
    this.paintMaterial(node, view, width, height);
    const part = view.parts.material;
    const nowVisible = part?.mesh.visible ?? false;
    if ((wasCreated && part !== undefined) || nowVisible !== wasVisible) {
      this.arrange(node, view);
      this.markEnclosingScopeDirty(node, flying);
    }
  }

  private writeImageSourceRect(
    image: ImageContent,
    area: Area,
    texture: Texture,
    view: View,
  ): boolean {
    if (image.slice || !computeImageRect(image, area, texture, imageRectScratch)) return false;
    let sr = view.materialSourceRect;
    if (!sr) {
      sr = [0, 0, 1, 1];
      view.materialSourceRect = sr;
    }
    sr[0] = imageRectScratch.u0;
    sr[1] = imageRectScratch.v0;
    sr[2] = imageRectScratch.u1 - imageRectScratch.u0;
    sr[3] = imageRectScratch.v1 - imageRectScratch.v0;
    return true;
  }

  private refreshImageMaterial(node: UiNode, view: View, flying: ReadonlySet<UiNode>): void {
    const { image, paint } = node;
    if (!image) return;
    const texture = image.texture === 0 ? undefined : this.textureOf(image.texture);
    const part = view.parts.image;
    if (!texture || !part || !part.mesh.visible) return;
    const shaderResolved = this.resolvedShaderDef(node) !== undefined;
    const wantBoxLocal = shaderResolved && !image.slice;
    if (wantBoxLocal !== view.imageBoxLocalUv) {
      this.paintImage(node, view);
      this.markEnclosingScopeDirty(node, flying);
      return;
    }
    const area = writeContentArea(node, this.areaScratch);
    const hasSourceRect = shaderResolved && this.writeImageSourceRect(image, area, texture, view);
    const custom = this.resolveMaterial(node, view, area.width, area.height, hasSourceRect);
    const wrap = image.fit === "tile" ? TextureWrap.Repeat : TextureWrap.Clamp;
    const prevBlend = part.mesh.blendMode;
    part.draw(texture, wrap, wrap, toRgbNumber(paint.color), paint.color[3], custom);
    part.mesh.blendMode = custom ? this.resolvedBlend : "normal";
    if (part.mesh.blendMode !== prevBlend) {
      this.markEnclosingScopeDirty(node, flying);
    }
  }

  private paintImage(node: UiNode, view: View): void {
    const { image, paint } = node;
    if (!image) return;
    if (node.material) this.activeMaterials.add(node);
    else this.activeMaterials.delete(node);
    const texture = image.texture === 0 ? undefined : this.textureOf(image.texture);
    if (image.texture !== 0) {
      this.images.set(node, {
        texture,
        width: texture?.width ?? 0,
        height: texture?.height ?? 0,
        version: this.textureVersion(image.texture),
      });
    }
    const existing = view.parts.image;
    if (!texture) {
      if (existing) existing.mesh.visible = false;
      return;
    }
    const part = (view.parts.image ??= new MeshNode());
    const area = writeContentArea(node, this.areaScratch);
    const { slice } = image;
    const shaderResolved = this.resolvedShaderDef(node) !== undefined;
    const boxLocalUv = shaderResolved && !slice;
    view.imageBoxLocalUv = boxLocalUv;
    const key = this.imageKeyScratch;
    key.length = 0;
    key.push(
      area.x,
      area.y,
      area.width,
      area.height,
      texture.width,
      texture.height,
      texture.trim?.x ?? 0,
      texture.trim?.y ?? 0,
      texture.trim?.width ?? texture.width,
      texture.trim?.height ?? texture.height,
      image.imageScale,
      IMAGE_FITS.indexOf(image.fit),
      Number(image.flipX),
      Number(image.flipY),
      Number(boxLocalUv),
    );
    if (slice) key.push(slice.top, slice.right, slice.bottom, slice.left);
    const drawable = part.update(key, () => imageMesh(image, area, texture, boxLocalUv));
    part.mesh.visible = drawable;
    const wrap = image.fit === "tile" ? TextureWrap.Repeat : TextureWrap.Clamp;
    if (!drawable) return;
    const hasSourceRect = boxLocalUv && this.writeImageSourceRect(image, area, texture, view);
    const custom = this.resolveMaterial(node, view, area.width, area.height, hasSourceRect);
    part.draw(texture, wrap, wrap, toRgbNumber(paint.color), paint.color[3], custom);
    part.mesh.blendMode = custom ? this.resolvedBlend : "normal";
  }

  private paintDrawing({ drawing, paint }: UiNode, view: View): void {
    if (!drawing) return;
    const part = (view.parts.drawing ??= new MeshNode());
    part.mesh.visible = part.update([drawing.version], () => drawing.mesh);
    if (drawing.mesh) {
      const pos = drawing.mesh.positions;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < pos.length; i += 2) {
        const px = pos[i]!;
        const py = pos[i + 1]!;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      if (maxX > minX && maxY > minY) {
        const b = view.drawingBounds;
        if (b) {
          b[0] = minX;
          b[1] = minY;
          b[2] = maxX;
          b[3] = maxY;
        } else {
          view.drawingBounds = [minX, minY, maxX, maxY];
        }
      } else {
        view.drawingBounds = undefined;
      }
    }
    if (!part.mesh.visible) return;
    part.smooth(this.density, this.density);
    const { Clamp } = TextureWrap;
    part.draw(undefined, Clamp, Clamp, toRgbNumber(paint.color), paint.color[3]);
  }

  /** Puts scene-graph parts and scope bucket layers in clean order. */
  private arrange(node: UiNode, view: View): void {
    const { container, parts, text, labels } = view;
    for (let i = 0; i < view.children.length; i++) {
      const child = view.children[i]!;
      if (!node.painted.includes(child)) this.remove(child);
    }
    view.children = node.painted;
    const order = this.orderScratch;
    order.length = 0;
    for (let i = 0; i < view.dropShadows.length; i++) {
      const s = view.dropShadows[i]!;
      if (s.visible) order.push(s);
    }
    if (view.backdropBlur?.visible) order.push(view.backdropBlur);
    if (view.box?.visible) order.push(view.box);
    for (let i = 0; i < view.insetShadows.length; i++) {
      const s = view.insetShadows[i]!;
      if (s.visible) order.push(s);
    }
    for (let i = 0; i < MESH_PARTS.length; i++) {
      const mesh = parts[MESH_PARTS[i]!]?.mesh;
      if (mesh) order.push(mesh);
    }
    if (view.icon?.visible) order.push(view.icon);
    for (let i = 0; i < view.inlineBgSdfs.length; i++) {
      const s = view.inlineBgSdfs[i]!;
      if (s.visible) order.push(s);
    }
    if (text) order.push(text);
    for (let i = 0; i < view.inlineFgSdfs.length; i++) {
      const s = view.inlineFgSdfs[i]!;
      if (s.visible) order.push(s);
    }
    if (labels) order.push(labels.container);
    const { flying } = node.ui.shared;
    for (let i = 0; i < node.painted.length; i++) {
      const child = node.painted[i]!;
      if (!flying.has(child)) {
        const childView = this.viewOf(child);
        if (!child.styled || !child.inherited) childView.container.visible = false;
        order.push(childView.container);
      }
    }
    if (view.outline?.visible) order.push(view.outline);
    if (view.clip) order.push(view.clip);
    if (view.scope) {
      const { buckets } = view.scope;
      for (let i = 0; i < buckets.length; i++) {
        order.push(buckets[i]!.layer);
      }
    }
    const { children } = container;
    if (children.length === order.length) {
      let same = true;
      for (let i = 0; i < order.length; i++) {
        if (children[i] !== order[i]) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    container.removeChildren();
    if (order.length > 0) container.addChild(...order);
  }

  private syncScopeChildren(scopeNode: UiNode, view: View): void {
    const scope = view.scope;
    if (!scope) return;
    const { container } = view;
    const { children } = container;
    let base = children.length;
    while (base > 0 && children[base - 1] instanceof RenderLayer) {
      base--;
    }
    const { buckets } = scope;
    if (children.length - base === buckets.length) {
      let same = true;
      for (let i = 0; i < buckets.length; i++) {
        if (children[base + i] !== buckets[i]!.layer) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    if (children.length > base) {
      container.removeChildren(base);
    }
    for (let i = 0; i < buckets.length; i++) {
      container.addChild(buckets[i]!.layer);
    }
    void scopeNode;
  }

  private bucketScope(scopeNode: UiNode, flying: ReadonlySet<UiNode>, base = 0): void {
    this.dirtyScopes.delete(scopeNode);
    const view = this.views.get(scopeNode);
    const scope = view?.scope;
    if (!view || !scope) return;
    scope.begin();
    if (!view.wasVisible || !view.container.visible) {
      this.syncScopeChildren(scopeNode, view);
      return;
    }
    let rootMat = scopeMatrices[base];
    if (!rootMat) {
      rootMat = new Matrix();
      scopeMatrices[base] = rootMat;
    }
    rootMat.identity();
    this.bucketTraverse(scopeNode, scope, flying, base, true);
    this.syncScopeChildren(scopeNode, view);
  }

  private bucketTraverse(
    node: UiNode,
    scope: UiScope,
    flying: ReadonlySet<UiNode>,
    depth: number,
    isEntry: boolean,
  ): void {
    const view = this.views.get(node);
    if (!view || !view.wasVisible || !view.container.visible) return;
    let mat = scopeMatrices[depth];
    if (!mat) {
      mat = new Matrix();
      scopeMatrices[depth] = mat;
    }
    if (!isEntry) {
      view.container.updateLocalTransform();
      mat.copyFrom(scopeMatrices[depth - 1]!).append(view.container.localTransform);
      if (view.scope) {
        if (this.dirtyScopes.has(node)) {
          this.bucketScope(node, flying, depth + 1);
        }
        if (view.scope.maxX > view.scope.minX) {
          const pad = view.scope.maxBlurPad;
          const b = transformedBoundsInto(
            mat,
            view.scope.minX - pad,
            view.scope.minY - pad,
            view.scope.maxX + pad,
            view.scope.maxY + pad,
            boundsScratch,
          );
          scope.emit(view.container, "barrier", "normal", b.minX, b.minY, b.maxX, b.maxY);
        }
        return;
      }
    }

    for (let i = 0; i < view.dropShadows.length; i++) {
      const s = view.dropShadows[i]!;
      if (!s.visible) continue;
      const b = transformedBoundsInto(
        mat,
        s.quadX,
        s.quadY,
        s.quadX + s.quadW,
        s.quadY + s.quadH,
        boundsScratch,
      );
      scope.emit(s, "sdf", "normal", b.minX, b.minY, b.maxX, b.maxY);
    }

    const blur = view.backdropBlur;
    if (blur?.visible) {
      const pad = Math.ceil(blur.blurRadius * 2);
      if (pad > scope.maxBlurPad) scope.maxBlurPad = pad;
      const b = transformedBoundsInto(
        mat,
        -pad,
        -pad,
        blur.boxW + pad,
        blur.boxH + pad,
        boundsScratch,
      );
      scope.emit(blur, "barrier", "normal", b.minX, b.minY, b.maxX, b.maxY);
    }

    const box = view.box;
    if (box?.visible) {
      const b = transformedBoundsInto(
        mat,
        box.quadX,
        box.quadY,
        box.quadX + box.quadW,
        box.quadY + box.quadH,
        boundsScratch,
      );
      scope.emit(box, "sdf", "normal", b.minX, b.minY, b.maxX, b.maxY);
    }

    for (let i = 0; i < view.insetShadows.length; i++) {
      const s = view.insetShadows[i]!;
      if (!s.visible) continue;
      const b = transformedBoundsInto(
        mat,
        s.quadX,
        s.quadY,
        s.quadX + s.quadW,
        s.quadY + s.quadH,
        boundsScratch,
      );
      scope.emit(s, "sdf", "normal", b.minX, b.minY, b.maxX, b.maxY);
    }

    const imagePart = view.parts.image;
    if (imagePart?.mesh.visible) {
      const area = writeContentArea(node, this.areaScratch);
      const nw = drawnWidth(node);
      const nh = drawnHeight(node);
      const b = transformedBoundsInto(
        mat,
        Math.min(0, area.x),
        Math.min(0, area.y),
        Math.max(nw, area.x + area.width),
        Math.max(nh, area.y + area.height),
        boundsScratch,
      );
      scope.emit(
        imagePart.mesh,
        node.material ? "barrier" : "image",
        imagePart.mesh.blendMode,
        b.minX,
        b.minY,
        b.maxX,
        b.maxY,
      );
    }

    const matPart = view.parts.material;
    if (matPart?.mesh.visible) {
      const b = transformedBoundsInto(
        mat,
        0,
        0,
        drawnWidth(node),
        drawnHeight(node),
        boundsScratch,
      );
      scope.emit(matPart.mesh, "barrier", matPart.mesh.blendMode, b.minX, b.minY, b.maxX, b.maxY);
    }

    const drawPart = view.parts.drawing;
    if (drawPart?.mesh.visible) {
      const db = view.drawingBounds;
      const b = db
        ? transformedBoundsInto(mat, db[0], db[1], db[2], db[3], boundsScratch)
        : transformedBoundsInto(mat, 0, 0, drawnWidth(node), drawnHeight(node), boundsScratch);
      scope.emit(drawPart.mesh, "barrier", drawPart.mesh.blendMode, b.minX, b.minY, b.maxX, b.maxY);
    }

    const icon = view.icon;
    if (icon?.visible) {
      const b = transformedBoundsInto(
        mat,
        icon.quadX,
        icon.quadY,
        icon.quadX + icon.quadW,
        icon.quadY + icon.quadH,
        boundsScratch,
      );
      scope.emit(icon, "sdf", "normal", b.minX, b.minY, b.maxX, b.maxY);
    }

    for (let i = 0; i < view.inlineBgSdfs.length; i++) {
      const s = view.inlineBgSdfs[i]!;
      if (!s.visible) continue;
      const b = transformedBoundsInto(
        mat,
        s.quadX,
        s.quadY,
        s.quadX + s.quadW,
        s.quadY + s.quadH,
        boundsScratch,
      );
      scope.emit(s, "sdf", "normal", b.minX, b.minY, b.maxX, b.maxY);
    }

    const text = view.text;
    // Unstyled text (see the dirty-text pass) is not drawn until it has a style.
    if (
      text &&
      text.visible &&
      text.segments.length > 0 &&
      node.text &&
      node.styled &&
      node.inherited
    ) {
      writeTextBounds(node, text, this.textBoundsScratch);
      const tb = this.textBoundsScratch;
      const b = transformedBoundsInto(mat, tb.minX, tb.minY, tb.maxX, tb.maxY, boundsScratch);
      scope.emit(
        text,
        text.animated ? "barrier" : "text",
        text.groupBlendMode,
        b.minX,
        b.minY,
        b.maxX,
        b.maxY,
      );
    }

    for (let i = 0; i < view.inlineFgSdfs.length; i++) {
      const s = view.inlineFgSdfs[i]!;
      if (!s.visible) continue;
      const b = transformedBoundsInto(
        mat,
        s.quadX,
        s.quadY,
        s.quadX + s.quadW,
        s.quadY + s.quadH,
        boundsScratch,
      );
      scope.emit(s, "sdf", "normal", b.minX, b.minY, b.maxX, b.maxY);
    }

    const labels = view.labels;
    if (labels && node.labels) {
      let lx0 = 0;
      let ly0 = 0;
      let lx1 = drawnWidth(node);
      let ly1 = drawnHeight(node);
      const items = node.labels.items;
      const fonts = node.labels.fonts;
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        if (!it.visible) continue;
        const fontSize = (fonts[it.font]?.style.size ?? 16) * Math.max(1, it.scale);
        const estW = Math.max(fontSize, it.text.length * fontSize);
        if (it.x - fontSize < lx0) lx0 = it.x - fontSize;
        if (it.y - fontSize < ly0) ly0 = it.y - fontSize;
        if (it.x + estW + fontSize > lx1) lx1 = it.x + estW + fontSize;
        if (it.y + fontSize * 2 > ly1) ly1 = it.y + fontSize * 2;
      }
      const b = transformedBoundsInto(mat, lx0, ly0, lx1, ly1, boundsScratch);
      scope.emit(labels.container, "barrier", "normal", b.minX, b.minY, b.maxX, b.maxY);
    }

    for (let i = 0; i < node.painted.length; i++) {
      const child = node.painted[i]!;
      if (!flying.has(child)) this.bucketTraverse(child, scope, flying, depth + 1, false);
    }

    const outline = view.outline;
    if (outline?.visible) {
      const b = transformedBoundsInto(
        mat,
        outline.quadX,
        outline.quadY,
        outline.quadX + outline.quadW,
        outline.quadY + outline.quadH,
        boundsScratch,
      );
      scope.emit(outline, "sdf", "normal", b.minX, b.minY, b.maxX, b.maxY);
    }
  }

  /** What overlaps must not show through, unless `opacityMode === "cascade"` opts into zero-RT alpha multiplication. */
  private fade(node: UiNode, view: View): void {
    const { container } = view;
    const opacity = v2.clamp(node.paint.opacity, 0, 1);
    const tier = this.app.get(Render).quality;
    const asOne =
      node.opacityMode !== "cascade" &&
      opacity > 0 &&
      opacity < 1 &&
      container.visible &&
      countParts(node, 2, tier) > 1;
    container.alpha = asOne ? 1 : opacity;
    node.canvasGroup = asOne;
    if (asOne) {
      if (!view.fade) {
        view.fade = new CanvasGroup(opacity);
        container.addEffect(view.fade);
      } else {
        view.fade.alpha = opacity;
      }
    } else if (view.fade) {
      container.removeEffect(view.fade);
      view.fade.destroy();
      view.fade = undefined;
    }
  }

  private updateMask(node: UiNode, view: View, needed: boolean): void {
    const { container } = view;
    if (!needed) {
      if (!view.clip) return;
      container.mask = null;
      view.clip.destroy();
      view.clip = undefined;
      view.maskW = -1;
      view.maskH = -1;
      return;
    }
    const width = this.snap(drawnWidth(node));
    const height = this.snap(drawnHeight(node));
    writeNodeRadii(node, width, height, this.radiiScratch);
    const rTL = this.radiiScratch[0];
    const rTR = this.radiiScratch[1];
    const rBR = this.radiiScratch[2];
    const rBL = this.radiiScratch[3];
    if (
      view.maskW === width &&
      view.maskH === height &&
      view.maskRTL === rTL &&
      view.maskRTR === rTR &&
      view.maskRBR === rBR &&
      view.maskRBL === rBL
    ) {
      return;
    }
    view.maskW = width;
    view.maskH = height;
    view.maskRTL = rTL;
    view.maskRTR = rTR;
    view.maskRBR = rBR;
    view.maskRBL = rBL;
    if (!view.clip) {
      view.clip = new Graphics({ label: "clip" });
      container.addChild(view.clip);
      container.mask = view.clip;
    }
    const g = view.clip;
    g.clear();
    if (rTL > 0 || rTR > 0 || rBR > 0 || rBL > 0) {
      g.moveTo(rTL, 0);
      g.lineTo(width - rTR, 0);
      if (rTR > 0) g.arcTo(width, 0, width, rTR, rTR);
      else g.lineTo(width, 0);
      g.lineTo(width, height - rBR);
      if (rBR > 0) g.arcTo(width, height, width - rBR, height, rBR);
      else g.lineTo(width, height);
      g.lineTo(rBL, height);
      if (rBL > 0) g.arcTo(0, height, 0, height - rBL, rBL);
      else g.lineTo(0, height);
      g.lineTo(0, rTL);
      if (rTL > 0) g.arcTo(0, 0, rTL, 0, rTL);
      else g.lineTo(0, 0);
      g.closePath().fill(0xffffff);
    } else {
      g.rect(0, 0, width, height).fill(0xffffff);
    }
  }

  private syncInlineSdfs(
    node: UiNode,
    view: View,
    text: UiTextView,
    padX: number,
    padY: number,
  ): boolean {
    const items = text.inlineItems;
    const count = text.inlineCount;
    let prevBg = 0;
    for (let i = 0; i < view.inlineBgSdfs.length; i++) {
      if (view.inlineBgSdfs[i]!.visible) prevBg++;
    }
    let prevFg = 0;
    for (let i = 0; i < view.inlineFgSdfs.length; i++) {
      if (view.inlineFgSdfs[i]!.visible) prevFg++;
    }

    let bgCount = 0;
    let fgCount = 0;
    const nodeAlpha = node.paint.color[3];
    let badgeFill: Rgba | undefined;
    let badgeBorder: Rgba | undefined;

    for (let i = 0; i < count; i++) {
      const item = items[i]!;
      if (item.kind === "keyBadge") {
        let sdf = view.inlineBgSdfs[bgCount];
        if (!sdf) {
          sdf = new UiSdfNode("keyBadge");
          view.inlineBgSdfs.push(sdf);
        }
        if (!badgeFill || !badgeBorder) {
          const colors = node.theme.current().colors;
          badgeFill = parseColor(colors.neutral);
          badgeBorder = parseColor(colors.borderStrong);
        }
        const a = item.alpha * nodeAlpha;
        const rx = padX + item.x - 2;
        const ry = padY + item.y + 1;
        const rw = Math.max(1, item.width + 4);
        const rh = Math.max(1, item.height - 2);
        const rad = Math.min(4, rh * 0.25);
        sdf.kind = UI_SDF_KIND.box;
        sdf.quadX = rx;
        sdf.quadY = ry;
        sdf.quadW = rw;
        sdf.quadH = rh;
        sdf.boxW = rw;
        sdf.boxH = rh;
        sdf.rTL = rad;
        sdf.rTR = rad;
        sdf.rBR = rad;
        sdf.rBL = rad;
        sdf.bTop = 1;
        sdf.bRight = 1;
        sdf.bBottom = 1;
        sdf.bLeft = 1;
        sdf.fillColor = [badgeFill[0], badgeFill[1], badgeFill[2], badgeFill[3] * a];
        sdf.borderColor = [badgeBorder[0], badgeBorder[1], badgeBorder[2], badgeBorder[3] * a];
        sdf.gradient = undefined;
        sdf.activeClip = view.withinClip;
        sdf.flash = text.flash;
        sdf.visible = rw > 0 && rh > 0 && a > 0;
        bgCount++;
      } else {
        if (!(item.size > 0) || item.alpha <= 0) continue;
        let sdf = view.inlineFgSdfs[fgCount];
        if (!sdf) {
          sdf = new UiSdfNode("inlineIcon");
          view.inlineFgSdfs.push(sdf);
        }
        const ix = padX + item.x;
        const iy = padY + item.y;
        const pad = (item.shape.width * item.size) / 24 + 2;
        sdf.kind = UI_SDF_KIND.icon;
        sdf.quadX = ix - pad;
        sdf.quadY = iy - pad;
        sdf.quadW = item.size + 2 * pad;
        sdf.quadH = item.size + 2 * pad;
        sdf.boxW = item.size;
        sdf.boxH = item.size;
        sdf.icon = item.shape;
        sdf.borderColor = [
          (item.color >>> 16) & 0xff,
          (item.color >>> 8) & 0xff,
          item.color & 0xff,
          item.alpha * nodeAlpha,
        ];
        sdf.extra0 = ix;
        sdf.extra1 = iy;
        sdf.extra2 = item.size;
        sdf.activeClip = view.withinClip;
        sdf.flash = text.flash;
        sdf.visible = true;
        fgCount++;
      }
    }
    for (let i = bgCount; i < view.inlineBgSdfs.length; i++) {
      view.inlineBgSdfs[i]!.visible = false;
    }
    for (let i = fgCount; i < view.inlineFgSdfs.length; i++) {
      view.inlineFgSdfs[i]!.visible = false;
    }
    let curBg = 0;
    for (let i = 0; i < bgCount; i++) if (view.inlineBgSdfs[i]!.visible) curBg++;
    let curFg = 0;
    for (let i = 0; i < fgCount; i++) if (view.inlineFgSdfs[i]!.visible) curFg++;
    if (curBg !== prevBg || curFg !== prevFg) this.arrange(node, view);
    return curBg > 0 || curFg > 0 || prevBg > 0 || prevFg > 0;
  }

  private drawText(
    node: UiNode,
    view: View,
    text: UiTextView,
    scale: number,
    time: number,
  ): boolean {
    const { paint } = node;
    // The caller only draws styled nodes.
    const inherited = node.inherited!;
    if (!node.text) return false;
    const layout = node.disposed ? (node.text.layout ?? textLayoutOf(node)) : textLayoutOf(node);
    const { outline, shadow } = inherited;
    const { layout: s } = node;
    const padX = this.snap(s.padding.left + s.border.left);
    const padY = this.snap(s.padding.top + s.border.top);
    text.position.set(padX, padY);
    const p = this.textPaintScratch;
    p.color = toRgbNumber(paint.color);
    p.alpha = paint.color[3];
    p.visibleCharacters = node.text.visibleCharacters;
    p.outlineWidth = outline?.width;
    p.outlineColor = outline ? toRgbNumber(outline.color) : undefined;
    p.shadowX = shadow?.x;
    p.shadowY = shadow?.y;
    p.shadowColor = shadow ? toRgbNumber(shadow.color) : undefined;
    p.shadowAlpha = shadow?.color[3];
    p.revealEffect = node.text.revealEffect;
    p.revealDuration = node.text.revealDuration;
    p.revealStarts = node.text.revealStarts;
    p.revealVersion = node.text.revealVersion;
    p.resolveIcon = this.textIconResolver;

    const prevBuild = text.buildCount;
    this.activeTextNode = node;
    text.draw(layout, p, scale, time);
    this.activeTextNode = undefined;
    if (text.buildCount === prevBuild) return false;
    return this.syncInlineSdfs(node, view, text, padX, padY);
  }
}

/** As the batcher wants it. */
const toAbgr = ([r, g, b, a]: Rgba): number =>
  ((Math.round(Math.min(1, a) * 255) << 24) |
    (Math.round(b) << 16) |
    (Math.round(g) << 8) |
    Math.round(r)) >>>
  0;

/** Draws the interface of `uiPlugin`. Add it after `pixiText`. */
export function pixiUi(options: PixiUiOptions = {}): Plugin {
  return {
    name: "render-pixi.ui",
    requires: ["render", "render-pixi.text", "ui"],
    build(b) {
      b.startup((app) => {
        const render = app.get(Render);
        if (!(render instanceof PixiRender)) {
          throw new Error("[render-pixi] pixiUi() needs pixiRender() as the render backend");
        }
        const index = render.layers.index(options.layer ?? "ui");
        if (render.layers.defs[index]?.space !== "screen") {
          throw new Error(`[render-pixi] pixiUi: layer "${options.layer}" must be a screen layer`);
        }
        const text = app.get(PixiText);
        render.addSync(
          (ctx) =>
            new UiSync(
              app,
              ctx.layers[index] as Container,
              ctx.textureOf,
              ctx.textureVersion ?? (() => 0),
              ctx.shaderOf,
              ctx.renderer,
              text,
              options.zIndex,
            ),
        );
      });
    },
  };
}
