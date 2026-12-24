import { v2 } from "@takten/math";
import {
  classifyClipSubtree,
  drawnHeight,
  drawnWidth,
  textLayoutOf,
  writeNodeRadii,
  type ClipRaster,
  type UiClipMode,
  type UiNode,
} from "@takten/ui";
import { Container, Graphics, Matrix, RenderLayer, type BLEND_MODES } from "pixi.js";

import type { Cut } from "./cut";
import type { MeshNode } from "./meshNode";
import type { UiBackdropBlurNode } from "./uiBackdropBlur";
import type { UiLabels } from "./uiLabels";
import { writeContentArea, type MeshPart } from "./uiMaterial";
import { createUiClipState, type UiClipState, type UiSdfNode } from "./uiSdfPipe";
import { UI_TEXT_QUAD_FLOATS, type UiTextView } from "./uiTextPipe";

export type PaintBucketKind = "sdf" | "text" | "image" | "barrier";

export interface PaintBucket {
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

export class UiScope {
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

export interface UiBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface UiClipView {
  readonly container: Container;
  clipState: UiClipState | undefined;
  revealClipState: UiClipState | undefined;
}

export interface UiCutView {
  readonly container: Container;
  reveal: Cut | undefined;
  window: Cut | undefined;
}

export class UiMask {
  readonly container = new Container({ label: "clippedContent" });
  readonly shape = this.container.addChild(new Graphics({ label: "clip" }));
  readonly scope = new UiScope();
  width = -1;
  height = -1;
  rTL = -1;
  rTR = -1;
  rBR = -1;
  rBL = -1;

  constructor() {
    this.container.mask = this.shape;
  }

  destroy(): void {
    this.container.mask = null;
    this.shape.destroy();
    this.scope.destroy();
    this.container.destroy();
  }
}

export interface UiBucketView {
  readonly container: Container;
  clip: UiMask | undefined;
  readonly dropShadows: UiSdfNode[];
  readonly insetShadows: UiSdfNode[];
  backdropBlur: UiBackdropBlurNode | undefined;
  box: UiSdfNode | undefined;
  outline: UiSdfNode | undefined;
  icon: UiSdfNode | undefined;
  vectorSdf: UiSdfNode | undefined;
  readonly parts: Partial<Record<MeshPart, MeshNode>>;
  readonly vectorMeshes: MeshNode[];
  text: UiTextView | undefined;
  readonly inlineBgSdfs: UiSdfNode[];
  readonly inlineFgSdfs: UiSdfNode[];
  labels: UiLabels | undefined;
  scope: UiScope | undefined;
  wasVisible: boolean;
}

const scopeMatrices: Matrix[] = [];
const chainScratch: Container[] = [];
const mOuterScratch = new Matrix();
const mNodeScratch = new Matrix();
const mInvScratch = new Matrix();
const localScratch = new Matrix();
const boundsScratch: UiBounds = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
const bucketTextBoundsScratch: UiBounds = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
const bucketAreaScratch = { x: 0, y: 0, width: 0, height: 0 };
const clipRadiiScratch: [number, number, number, number] = [0, 0, 0, 0];

const MERGE_EPS = 0.05;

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

export function transformedBoundsInto(
  m: Matrix,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  out: UiBounds,
): UiBounds {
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

export function writeTextBounds(node: UiNode, text: UiTextView, out: UiBounds): void {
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
export function clipping(
  node: UiNode,
  selfRotated: boolean,
  nodeContainer: Container,
  rootContainer: Container,
  outerClip: UiClipState | undefined,
  raster: ClipRaster,
): "nothing" | "cut" | "sdf" | "mask" {
  if (node.labels || selfRotated) return "mask";
  const width = raster.snap(drawnWidth(node));
  const height = raster.snap(drawnHeight(node));
  writeNodeRadii(node, width, height, clipRadiiScratch);
  const rTL = clipRadiiScratch[0];
  const rTR = clipRadiiScratch[1];
  const rBR = clipRadiiScratch[2];
  const rBL = clipRadiiScratch[3];
  if (!canMergeClip(nodeContainer, rootContainer, width, height, rTL, rTR, rBR, rBL, outerClip)) {
    return "mask";
  }
  return classifyClipSubtree(node, width, height, rTL, rTR, rBR, rBL, raster);
}

export interface ClipOwnershipResult {
  clip: UiClipState | undefined;
  fadeChanged: boolean;
}

const clipOwnershipScratch: ClipOwnershipResult = { clip: undefined, fadeChanged: false };

export function resolveClipOwnership(
  node: UiNode,
  view: UiClipView,
  selfRotated: boolean,
  clips: UiClipMode,
  containerVisible: boolean,
  outerClip: UiClipState | undefined,
  snap: (v: number) => number,
): ClipOwnershipResult {
  if (!node.clip || !containerVisible || selfRotated || (clips === "mask" && !node.clipFade)) {
    const had = view.clipState !== undefined;
    view.clipState = undefined;
    clipOwnershipScratch.clip = outerClip;
    clipOwnershipScratch.fadeChanged = had;
    return clipOwnershipScratch;
  }
  const width = snap(drawnWidth(node));
  const height = snap(drawnHeight(node));
  writeNodeRadii(node, width, height, clipRadiiScratch);
  const rTL = clipRadiiScratch[0];
  const rTR = clipRadiiScratch[1];
  const rBR = clipRadiiScratch[2];
  const rBL = clipRadiiScratch[3];
  const fadeTop = node.clipFade?.top ?? 0;
  const fadeRight = node.clipFade?.right ?? 0;
  const fadeBottom = node.clipFade?.bottom ?? 0;
  const fadeLeft = node.clipFade?.left ?? 0;
  let state = view.clipState;
  let fadeChanged: boolean;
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
      outerClip,
      fadeTop,
      fadeRight,
      fadeBottom,
      fadeLeft,
    );
    view.clipState = state;
    fadeChanged = fadeTop > 0 || fadeRight > 0 || fadeBottom > 0 || fadeLeft > 0;
  } else {
    fadeChanged =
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
    state.parent = outerClip;
    state.tick = -1;
  }
  clipOwnershipScratch.clip = state;
  clipOwnershipScratch.fadeChanged = fadeChanged;
  return clipOwnershipScratch;
}

export function updateRevealClip(
  node: UiNode,
  view: UiClipView,
  selfRotated: boolean,
  parent: UiClipState | undefined,
  snap: (v: number) => number,
): UiClipState | undefined {
  if (node.paint.reveal >= 1 || selfRotated) {
    view.revealClipState = undefined;
    return undefined;
  }
  const width = snap(drawnWidth(node));
  const height = snap(drawnHeight(node));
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

export interface CutUpdateResult {
  cut: Cut | undefined;
  changed: boolean;
}

const cutUpdateScratch: CutUpdateResult = { cut: undefined, changed: false };

/** Makes, moves or drops one of the two windows a box can have. Zero allocations on steady frames. */
export function updateCut(
  node: UiNode,
  view: UiCutView,
  kind: "reveal" | "window",
  wanted: boolean,
  outer: Cut | undefined,
  snap: (v: number) => number,
): CutUpdateResult {
  const known = view[kind];
  if (!wanted) {
    view[kind] = undefined;
    cutUpdateScratch.cut = outer;
    cutUpdateScratch.changed = known !== undefined;
    return cutUpdateScratch;
  }
  const width = snap(drawnWidth(node));
  const height = snap(drawnHeight(node));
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
    cutUpdateScratch.cut = created;
    cutUpdateScratch.changed = true;
    return cutUpdateScratch;
  }
  cutUpdateScratch.changed =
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
  cutUpdateScratch.cut = known;
  return cutUpdateScratch;
}

export function updateMask(
  node: UiNode,
  view: Pick<UiBucketView, "clip">,
  needed: boolean,
  snap: (v: number) => number,
): void {
  if (!needed) {
    view.clip?.destroy();
    view.clip = undefined;
    return;
  }
  const width = snap(drawnWidth(node));
  const height = snap(drawnHeight(node));
  writeNodeRadii(node, width, height, clipRadiiScratch);
  const rTL = clipRadiiScratch[0];
  const rTR = clipRadiiScratch[1];
  const rBR = clipRadiiScratch[2];
  const rBL = clipRadiiScratch[3];
  const clip = (view.clip ??= new UiMask());
  if (
    clip.width === width &&
    clip.height === height &&
    clip.rTL === rTL &&
    clip.rTR === rTR &&
    clip.rBR === rBR &&
    clip.rBL === rBL
  ) {
    return;
  }
  clip.width = width;
  clip.height = height;
  clip.rTL = rTL;
  clip.rTR = rTR;
  clip.rBR = rBR;
  clip.rBL = rBL;
  const g = clip.shape;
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

export function markEnclosingScopeDirty(
  node: UiNode,
  flying: ReadonlySet<UiNode>,
  views: ReadonlyMap<UiNode, Pick<UiBucketView, "scope">>,
  dirtyScopes: Set<UiNode>,
): void {
  let cur: UiNode | null = node;
  while (cur) {
    if (cur.parent === null || flying.has(cur) || views.get(cur)?.scope) {
      dirtyScopes.add(cur);
    }
    if (flying.has(cur)) return;
    cur = cur.parent;
  }
}

export function syncScopeChildren(view: Pick<UiBucketView, "container" | "scope">): void {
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
}

export function bucketScope(
  scopeNode: UiNode,
  flying: ReadonlySet<UiNode>,
  views: ReadonlyMap<UiNode, UiBucketView>,
  dirtyScopes: Set<UiNode>,
  base = 0,
): void {
  dirtyScopes.delete(scopeNode);
  const view = views.get(scopeNode);
  const scope = view?.scope;
  if (!view || !scope) return;
  scope.begin();
  if (!view.wasVisible || !view.container.visible) {
    syncScopeChildren(view);
    return;
  }
  let rootMat = scopeMatrices[base];
  if (!rootMat) {
    rootMat = new Matrix();
    scopeMatrices[base] = rootMat;
  }
  rootMat.identity();
  bucketTraverse(scopeNode, scope, flying, views, dirtyScopes, base, true);
  syncScopeChildren(view);
}

function bucketTraverse(
  node: UiNode,
  scope: UiScope,
  flying: ReadonlySet<UiNode>,
  views: ReadonlyMap<UiNode, UiBucketView>,
  dirtyScopes: Set<UiNode>,
  depth: number,
  isEntry: boolean,
): void {
  const view = views.get(node);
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
      if (dirtyScopes.has(node)) {
        bucketScope(node, flying, views, dirtyScopes, depth + 1);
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
    const area = writeContentArea(node, bucketAreaScratch);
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
    const b = transformedBoundsInto(mat, 0, 0, drawnWidth(node), drawnHeight(node), boundsScratch);
    scope.emit(matPart.mesh, "barrier", matPart.mesh.blendMode, b.minX, b.minY, b.maxX, b.maxY);
  }

  const drawPart = view.parts.drawing;
  if (drawPart?.mesh.visible) {
    const db = node.drawing?.bounds;
    const pad = drawPart.rimOutset;
    const b = db
      ? transformedBoundsInto(
          mat,
          db[0] - pad,
          db[1] - pad,
          db[2] + pad,
          db[3] + pad,
          boundsScratch,
        )
      : transformedBoundsInto(mat, 0, 0, drawnWidth(node), drawnHeight(node), boundsScratch);
    // Plain drawings and sprites use Pixi's same color/texture batch. Only cross
    // disjoint bounds when the drawing supplied its actual painted extent.
    const kind = db && drawPart.mesh.batched ? "image" : "barrier";
    scope.emit(drawPart.mesh, kind, drawPart.mesh.blendMode, b.minX, b.minY, b.maxX, b.maxY);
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

  const vectorSdf = view.vectorSdf;
  if (vectorSdf?.visible) {
    const b = transformedBoundsInto(
      mat,
      vectorSdf.quadX,
      vectorSdf.quadY,
      vectorSdf.quadX + vectorSdf.quadW,
      vectorSdf.quadY + vectorSdf.quadH,
      boundsScratch,
    );
    scope.emit(vectorSdf, "sdf", "normal", b.minX, b.minY, b.maxX, b.maxY);
  }

  if (view.vectorMeshes.length > 0) {
    const vb = node.vector?.bounds;
    for (let i = 0; i < view.vectorMeshes.length; i++) {
      const part = view.vectorMeshes[i]!;
      if (!part.mesh.visible) continue;
      const pad = part.rimOutset;
      const b = vb
        ? transformedBoundsInto(
            mat,
            vb[0] - pad,
            vb[1] - pad,
            vb[2] + pad,
            vb[3] + pad,
            boundsScratch,
          )
        : transformedBoundsInto(mat, 0, 0, drawnWidth(node), drawnHeight(node), boundsScratch);
      const kind = vb && part.mesh.batched ? "image" : "barrier";
      scope.emit(part.mesh, kind, part.mesh.blendMode, b.minX, b.minY, b.maxX, b.maxY);
    }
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
    writeTextBounds(node, text, bucketTextBoundsScratch);
    const tb = bucketTextBoundsScratch;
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

  // RenderLayers draw at their own position. Only descendant layers belong inside the stencil.
  const content = view.clip?.scope ?? scope;
  if (view.clip) content.begin();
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
    content.emit(labels.container, "barrier", "normal", b.minX, b.minY, b.maxX, b.maxY);
  }

  for (let i = 0; i < node.painted.length; i++) {
    const child = node.painted[i]!;
    if (!flying.has(child))
      bucketTraverse(child, content, flying, views, dirtyScopes, depth + 1, false);
  }
  if (view.clip) {
    syncScopeChildren(view.clip);
    if (content.maxX > content.minX) {
      const pad = content.maxBlurPad;
      scope.emit(
        view.clip.container,
        "barrier",
        "normal",
        content.minX - pad,
        content.minY - pad,
        content.maxX + pad,
        content.maxY + pad,
      );
    }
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
