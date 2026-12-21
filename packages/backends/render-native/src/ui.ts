import { CurrentApp, Time, type Plugin } from "@takten/core";
import { Render } from "@takten/render";
import { nineSliceMesh } from "@takten/sprite";
import { Text, type TextApi } from "@takten/text";
import {
  drawnHeight,
  drawnRotation,
  drawnScaleX,
  drawnScaleY,
  drawnWidth,
  originInParent,
  textLayoutOf,
  UiApi,
  writeNodeRadii,
  type IconShape,
  type ImageContent,
  type UiNode,
} from "@takten/ui";
import { Effect, Layer } from "effect";

import type { NativeContributor, NativeRender } from "./backend";
import { BUILTIN_SHADER_BATCH, WHITE_TEX_ID, type NativeBatchBuffer } from "./batch";
import { drawNativeTextLayout } from "./text";

export interface NativeUiOptions {
  /** Screen layer name to draw UI on. Default `"ui"`. */
  readonly layer?: string;
  /** Z-index on that screen layer. Default `2 ** 30`. */
  readonly zIndex?: number;
}

interface ScissorRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const radiiScratch: [number, number, number, number] = [0, 0, 0, 0];

function intersectScissor(a: ScissorRect | undefined, b: ScissorRect): ScissorRect {
  if (!a) return b;
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

function transformedBounds(
  mA: number,
  mB: number,
  mC: number,
  mD: number,
  mTx: number,
  mTy: number,
  w: number,
  h: number,
  pixelRatio: number,
): ScissorRect {
  const x0 = mTx;
  const y0 = mTy;
  const x1 = mA * w + mTx;
  const y1 = mB * w + mTy;
  const x2 = mA * w + mC * h + mTx;
  const y2 = mB * w + mD * h + mTy;
  const x3 = mC * h + mTx;
  const y3 = mD * h + mTy;
  const minX = Math.min(x0, x1, x2, x3) * pixelRatio;
  const minY = Math.min(y0, y1, y2, y3) * pixelRatio;
  const maxX = Math.max(x0, x1, x2, x3) * pixelRatio;
  const maxY = Math.max(y0, y1, y2, y3) * pixelRatio;
  const rx = Math.floor(minX);
  const ry = Math.floor(minY);
  return {
    x: rx,
    y: ry,
    w: Math.max(0, Math.ceil(maxX) - rx),
    h: Math.max(0, Math.ceil(maxY) - ry),
  };
}

function drawUiImage(
  batch: NativeBatchBuffer,
  render: NativeRender,
  img: ImageContent,
  w: number,
  h: number,
  mA: number,
  mB: number,
  mC: number,
  mD: number,
  mTx: number,
  mTy: number,
  tintR: number,
  tintG: number,
  tintB: number,
  alpha: number,
): void {
  if (img.texture === 0 || w <= 0 || h <= 0 || alpha <= 0) return;
  const tex = render.resolveTexture(img.texture);
  if (!tex || tex.width <= 0 || tex.height <= 0) return;

  if (img.slice) {
    const scale = img.imageScale > 0 ? img.imageScale : 1;
    const mesh = nineSliceMesh(
      {
        width: w,
        height: h,
        left: img.slice.left,
        right: img.slice.right,
        top: img.slice.top,
        bottom: img.slice.bottom,
        scale,
        fillX: 0,
        fillY: 0,
        drawCenter: true,
      },
      { width: tex.width, height: tex.height },
      0,
      0,
    );
    const uSpan = tex.u1 - tex.u0;
    const vSpan = tex.v1 - tex.v0;
    const mappedUvs = new Float32Array(mesh.uvs.length);
    for (let i = 0; i < mesh.uvs.length; i += 2) {
      const lu = img.flipX ? 1 - mesh.uvs[i]! : mesh.uvs[i]!;
      const lv = img.flipY ? 1 - mesh.uvs[i + 1]! : mesh.uvs[i + 1]!;
      mappedUvs[i] = tex.u0 + lu * uSpan;
      mappedUvs[i + 1] = tex.v0 + lv * vSpan;
    }
    batch.pushMesh(
      mesh.positions,
      mappedUvs,
      mesh.indices,
      mA,
      mB,
      mC,
      mD,
      mTx,
      mTy,
      tintR,
      tintG,
      tintB,
      alpha,
      BUILTIN_SHADER_BATCH,
      tex.texId,
      mesh.colors,
    );
    return;
  }

  let dx = 0;
  let dy = 0;
  let dw = w;
  let dh = h;
  let u0 = tex.u0;
  let v0 = tex.v0;
  let u1 = tex.u1;
  let v1 = tex.v1;

  if (img.fit === "contain") {
    const s = Math.min(w / tex.width, h / tex.height);
    dw = tex.width * s;
    dh = tex.height * s;
    dx = (w - dw) * 0.5;
    dy = (h - dh) * 0.5;
  } else if (img.fit === "cover") {
    const boxAspect = w / h;
    const texAspect = tex.width / tex.height;
    if (texAspect > boxAspect) {
      const keep = boxAspect / texAspect;
      const pad = (1 - keep) * 0.5;
      const span = u1 - u0;
      u0 = tex.u0 + pad * span;
      u1 = tex.u1 - pad * span;
    } else {
      const keep = texAspect / boxAspect;
      const pad = (1 - keep) * 0.5;
      const span = v1 - v0;
      v0 = tex.v0 + pad * span;
      v1 = tex.v1 - pad * span;
    }
  } else if (img.fit === "none") {
    const s = img.imageScale > 0 ? img.imageScale : 1;
    dw = tex.width * s;
    dh = tex.height * s;
    dx = (w - dw) * 0.5;
    dy = (h - dh) * 0.5;
  }

  const fu0 = img.flipX ? u1 : u0;
  const fu1 = img.flipX ? u0 : u1;
  const fv0 = img.flipY ? v1 : v0;
  const fv1 = img.flipY ? v0 : v1;

  const sx = dw / tex.width;
  const sy = dh / tex.height;
  const txOff = img.flipX ? tex.width - tex.trimX - tex.frameWidth : tex.trimX;
  const tyOff = img.flipY ? tex.height - tex.trimY - tex.frameHeight : tex.trimY;
  const x0 = dx + txOff * sx;
  const y0 = dy + tyOff * sy;
  const x1 = x0 + tex.frameWidth * sx;
  const y1 = y0 + tex.frameHeight * sy;

  batch.pushQuad(
    mA * x0 + mC * y0 + mTx,
    mB * x0 + mD * y0 + mTy,
    mA * x1 + mC * y0 + mTx,
    mB * x1 + mD * y0 + mTy,
    mA * x1 + mC * y1 + mTx,
    mB * x1 + mD * y1 + mTy,
    mA * x0 + mC * y1 + mTx,
    mB * x0 + mD * y1 + mTy,
    fu0,
    fv0,
    fu1,
    fv0,
    fu1,
    fv1,
    fu0,
    fv1,
    tintR,
    tintG,
    tintB,
    alpha,
    BUILTIN_SHADER_BATCH,
    tex.texId,
  );
}

function drawUiIcon(
  batch: NativeBatchBuffer,
  icon: IconShape,
  w: number,
  h: number,
  mA: number,
  mB: number,
  mC: number,
  mD: number,
  mTx: number,
  mTy: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  if (w <= 0 || h <= 0 || a <= 0) return;
  const s = Math.min(w, h) / 24;
  const ox = (w - 24 * s) * 0.5;
  const oy = (h - 24 * s) * 0.5;
  const halfW = icon.width * 0.5 * s;

  for (let si = 0; si < icon.strokes.length; si++) {
    const pts = icon.strokes[si]!;
    for (let i = 0; i + 3 < pts.length; i += 2) {
      const ax = ox + pts[i]! * s;
      const ay = oy + pts[i + 1]! * s;
      const bx = ox + pts[i + 2]! * s;
      const by = oy + pts[i + 3]! * s;
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) continue;
      const nx = (-dy / len) * halfW;
      const ny = (dx / len) * halfW;
      const x0 = ax + nx;
      const y0 = ay + ny;
      const x1 = bx + nx;
      const y1 = by + ny;
      const x2 = bx - nx;
      const y2 = by - ny;
      const x3 = ax - nx;
      const y3 = ay - ny;
      batch.pushQuad(
        mA * x0 + mC * y0 + mTx,
        mB * x0 + mD * y0 + mTy,
        mA * x1 + mC * y1 + mTx,
        mB * x1 + mD * y1 + mTy,
        mA * x2 + mC * y2 + mTx,
        mB * x2 + mD * y2 + mTy,
        mA * x3 + mC * y3 + mTx,
        mB * x3 + mD * y3 + mTy,
        0,
        0,
        1,
        0,
        1,
        1,
        0,
        1,
        r,
        g,
        b,
        a,
        BUILTIN_SHADER_BATCH,
        WHITE_TEX_ID,
      );
    }
  }
}

function emitSdfRect(
  batch: NativeBatchBuffer,
  mA: number,
  mB: number,
  mC: number,
  mD: number,
  mTx: number,
  mTy: number,
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  padX: number,
  padY: number,
  rTL: number,
  rTR: number,
  rBR: number,
  rBL: number,
  bT: number,
  bR: number,
  bB: number,
  bL: number,
  fillR: number,
  fillG: number,
  fillB: number,
  fillA: number,
  fill2R: number,
  fill2G: number,
  fill2B: number,
  fill2A: number,
  borderR: number,
  borderG: number,
  borderB: number,
  borderA: number,
  gradCos: number,
  gradSin: number,
  shadowBlur: number,
  gradEnabled: number,
): void {
  const ex = halfW + padX;
  const ey = halfH + padY;
  const qx0 = cx - ex;
  const qy0 = cy - ey;
  const qx1 = cx + ex;
  const qy1 = cy + ey;

  batch.pushSdfQuad(
    mA * qx0 + mC * qy0 + mTx,
    mB * qx0 + mD * qy0 + mTy,
    mA * qx1 + mC * qy0 + mTx,
    mB * qx1 + mD * qy0 + mTy,
    mA * qx1 + mC * qy1 + mTx,
    mB * qx1 + mD * qy1 + mTy,
    mA * qx0 + mC * qy1 + mTx,
    mB * qx0 + mD * qy1 + mTy,
    -ex,
    -ey,
    ex,
    -ey,
    ex,
    ey,
    -ex,
    ey,
    halfW,
    halfH,
    rTL,
    rTR,
    rBR,
    rBL,
    bT,
    bR,
    bB,
    bL,
    fillR,
    fillG,
    fillB,
    fillA,
    fill2R,
    fill2G,
    fill2B,
    fill2A,
    borderR,
    borderG,
    borderB,
    borderA,
    gradCos,
    gradSin,
    shadowBlur,
    gradEnabled,
  );
}

/** Draws `@takten/ui` retained layout trees on `@takten/render-native` with analytical SDF boxes and Rust `cosmic-text`. */
export function nativeUi(options: NativeUiOptions = {}): Plugin<never, Render | UiApi> {
  const layerName = options.layer ?? "ui";
  const rootZIndex = options.zIndex ?? 0x40000000;

  return {
    name: "render-native.ui",
    requires: ["render", "ui"],
    build(b) {
      b.layer(
        Layer.effectDiscard(
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const render = (yield* Render) as NativeRender;
            const ui = yield* UiApi;
            const textApi: TextApi | undefined = app.tryGet(Text);
            const getTime = () => app.world.resource(Time).elapsed;

            const layerIdx = render.layers.defs.findIndex((d) => d.name === layerName);
            const resolvedLayer =
              layerIdx >= 0 ? layerIdx : Math.max(0, render.layers.defs.length - 1);

            const drawNode = (
              batch: NativeBatchBuffer,
              node: UiNode,
              pA: number,
              pB: number,
              pC: number,
              pD: number,
              pTx: number,
              pTy: number,
              parentAlpha: number,
              activeScissor: ScissorRect | undefined,
              pixelRatio: number,
              now: number,
            ): void => {
              node.paintDirty = false;
              node.childPaintDirty = false;
              if (node.concealed) return;
              const alpha = parentAlpha * node.paint.opacity;
              if (alpha <= 0.001) return;

              const w = drawnWidth(node);
              const h = drawnHeight(node);
              const o = originInParent(node);
              const sx = drawnScaleX(node);
              const sy = drawnScaleY(node);
              const rot = drawnRotation(node);
              const skew = node.paint.skewX;

              let lA = sx;
              let lB = 0;
              let lC = 0;
              let lD = sy;
              let lTx = o.x;
              let lTy = o.y;
              if (sx !== 1 || sy !== 1 || rot !== 0 || skew !== 0) {
                const cx = w * 0.5;
                const cy = h * 0.5;
                const cos = rot === 0 ? 1 : Math.cos(rot);
                const sin = rot === 0 ? 0 : Math.sin(rot);
                const cCos = skew === 0 ? cos : Math.cos(rot - skew);
                const cSin = skew === 0 ? sin : Math.sin(rot - skew);
                lA = sx * cos;
                lB = sx * sin;
                lC = -sy * cSin;
                lD = sy * cCos;
                lTx = o.x + cx - (lA * cx + lC * cy);
                lTy = o.y + cy - (lB * cx + lD * cy);
              }

              const mA = pA * lA + pC * lB;
              const mB = pB * lA + pD * lB;
              const mC = pA * lC + pC * lD;
              const mD = pB * lC + pD * lD;
              const mTx = pA * lTx + pC * lTy + pTx;
              const mTy = pB * lTx + pD * lTy + pTy;

              writeNodeRadii(node, w, h, radiiScratch);
              const rTL = radiiScratch[0]!;
              const rTR = radiiScratch[1]!;
              const rBR = radiiScratch[2]!;
              const rBL = radiiScratch[3]!;

              const paint = node.paint;
              const halfW = w * 0.5;
              const halfH = h * 0.5;

              // 1. Drop shadows (drawn behind the box)
              if (w > 0 && h > 0 && node.shadows && node.shadows.length > 0) {
                for (let si = 0; si < node.shadows.length; si++) {
                  const sh = node.shadows[si]!;
                  if (sh.inset || sh.color[3] <= 0) continue;
                  const blur = Math.max(0.5, sh.blur);
                  const spread = sh.spread;
                  const sHW = Math.max(0, halfW + spread);
                  const sHH = Math.max(0, halfH + spread);
                  const pad = blur * 1.5 + 1;
                  emitSdfRect(
                    batch,
                    mA,
                    mB,
                    mC,
                    mD,
                    mTx,
                    mTy,
                    halfW + sh.x,
                    halfH + sh.y,
                    sHW,
                    sHH,
                    pad,
                    pad,
                    Math.max(0, rTL + spread),
                    Math.max(0, rTR + spread),
                    Math.max(0, rBR + spread),
                    Math.max(0, rBL + spread),
                    0,
                    0,
                    0,
                    0,
                    sh.color[0] / 255,
                    sh.color[1] / 255,
                    sh.color[2] / 255,
                    sh.color[3] * alpha,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    blur,
                    0,
                  );
                }
              }

              // 2. Box background / gradient + border
              const grad = node.gradient;
              const hasGrad = grad !== undefined && grad.stops.length >= 2;
              const bg = paint.background;
              const bT = paint.borderTopWidth > 0 ? paint.borderTopWidth : paint.borderWidth;
              const bR = paint.borderRightWidth > 0 ? paint.borderRightWidth : paint.borderWidth;
              const bB = paint.borderBottomWidth > 0 ? paint.borderBottomWidth : paint.borderWidth;
              const bL = paint.borderLeftWidth > 0 ? paint.borderLeftWidth : paint.borderWidth;
              const hasBorder = (bT > 0 || bR > 0 || bB > 0 || bL > 0) && paint.borderColor[3] > 0;

              if (w > 0 && h > 0 && (bg[3] > 0 || hasGrad || hasBorder)) {
                let fillR = bg[0] / 255;
                let fillG = bg[1] / 255;
                let fillB = bg[2] / 255;
                let fillA = bg[3] * alpha;
                let fill2R = fillR;
                let fill2G = fillG;
                let fill2B = fillB;
                let fill2A = fillA;
                let gradCos = 0;
                let gradSin = 1;
                let gradEnabled = 0;
                if (hasGrad && grad) {
                  const s0 = grad.stops[0]!.color;
                  const s1 = grad.stops[grad.stops.length - 1]!.color;
                  fillR = s0[0] / 255;
                  fillG = s0[1] / 255;
                  fillB = s0[2] / 255;
                  fillA = s0[3] * alpha;
                  fill2R = s1[0] / 255;
                  fill2G = s1[1] / 255;
                  fill2B = s1[2] / 255;
                  fill2A = s1[3] * alpha;
                  // CSS gradient angle: 0 = up, PI/2 = right, PI = down -> dir = (sin(a), -cos(a))
                  gradCos = Math.sin(grad.angle);
                  gradSin = -Math.cos(grad.angle);
                  gradEnabled = 1;
                }
                emitSdfRect(
                  batch,
                  mA,
                  mB,
                  mC,
                  mD,
                  mTx,
                  mTy,
                  halfW,
                  halfH,
                  halfW,
                  halfH,
                  1,
                  1,
                  rTL,
                  rTR,
                  rBR,
                  rBL,
                  bT,
                  bR,
                  bB,
                  bL,
                  fillR,
                  fillG,
                  fillB,
                  fillA,
                  fill2R,
                  fill2G,
                  fill2B,
                  fill2A,
                  paint.borderColor[0] / 255,
                  paint.borderColor[1] / 255,
                  paint.borderColor[2] / 255,
                  paint.borderColor[3] * alpha,
                  gradCos,
                  gradSin,
                  0,
                  gradEnabled,
                );
              }

              // 3. Outer focus/selection outline
              if (w > 0 && h > 0 && paint.outlineWidth > 0 && paint.outlineColor[3] > 0) {
                const ow = paint.outlineWidth;
                const off = paint.outlineOffset + ow;
                emitSdfRect(
                  batch,
                  mA,
                  mB,
                  mC,
                  mD,
                  mTx,
                  mTy,
                  halfW,
                  halfH,
                  halfW + off,
                  halfH + off,
                  1,
                  1,
                  rTL + off,
                  rTR + off,
                  rBR + off,
                  rBL + off,
                  ow,
                  ow,
                  ow,
                  ow,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  paint.outlineColor[0] / 255,
                  paint.outlineColor[1] / 255,
                  paint.outlineColor[2] / 255,
                  paint.outlineColor[3] * alpha,
                  0,
                  0,
                  0,
                  0,
                );
              }

              // 4. Optional scissor clipping for content & children
              let nextScissor = activeScissor;
              let pushedScissor = false;
              if (node.clip && w > 0 && h > 0) {
                const localScissor = transformedBounds(mA, mB, mC, mD, mTx, mTy, w, h, pixelRatio);
                nextScissor = intersectScissor(activeScissor, localScissor);
                batch.pushScissor(nextScissor.x, nextScissor.y, nextScissor.w, nextScissor.h);
                pushedScissor = true;
              }

              // 5. Image content
              if (node.image) {
                const hasTint = paint.color[3] > 0;
                drawUiImage(
                  batch,
                  render,
                  node.image,
                  w,
                  h,
                  mA,
                  mB,
                  mC,
                  mD,
                  mTx,
                  mTy,
                  hasTint ? paint.color[0] / 255 : 1,
                  hasTint ? paint.color[1] / 255 : 1,
                  hasTint ? paint.color[2] / 255 : 1,
                  alpha * (hasTint ? paint.color[3] : 1),
                );
              }

              // 6. Vector icon content
              if (node.icon) {
                drawUiIcon(
                  batch,
                  node.icon,
                  w,
                  h,
                  mA,
                  mB,
                  mC,
                  mD,
                  mTx,
                  mTy,
                  paint.color[0] / 255,
                  paint.color[1] / 255,
                  paint.color[2] / 255,
                  paint.color[3] * alpha,
                );
              }

              // 7. Custom MeshData drawing
              if (node.drawing?.mesh && node.drawing.mesh.indices.length > 0) {
                const mesh = node.drawing.mesh;
                const mc = mesh.color >>> 0;
                const hasCol = paint.color[3] > 0;
                const cr = (hasCol ? paint.color[0] / 255 : 1) * (((mc >>> 24) & 0xff) / 255);
                const cg = (hasCol ? paint.color[1] / 255 : 1) * (((mc >>> 16) & 0xff) / 255);
                const cb = (hasCol ? paint.color[2] / 255 : 1) * (((mc >>> 8) & 0xff) / 255);
                const ca = alpha * (hasCol ? paint.color[3] : 1) * ((mc & 0xff) / 255);
                batch.pushMesh(
                  mesh.positions,
                  mesh.uvs,
                  mesh.indices,
                  mA,
                  mB,
                  mC,
                  mD,
                  mTx,
                  mTy,
                  cr,
                  cg,
                  cb,
                  ca,
                  BUILTIN_SHADER_BATCH,
                  WHITE_TEX_ID,
                  mesh.colors,
                );
              }

              // 8. Text content
              if (node.text) {
                const layout = textLayoutOf(node);
                if (layout && layout.glyphs.length > 0) {
                  const inh = node.inherited;
                  const col = paint.color[3] > 0 ? paint.color : inh?.color;
                  const tr = col ? col[0] / 255 : 1;
                  const tg = col ? col[1] / 255 : 1;
                  const tb = col ? col[2] / 255 : 1;
                  const ta = (col ? col[3] : 1) * alpha;
                  const padX = node.layout.padding.left + node.layout.border.left;
                  const padY = node.layout.padding.top + node.layout.border.top;
                  const textTx = mA * padX + mC * padY + mTx;
                  const textTy = mB * padX + mD * padY + mTy;
                  const scale = Math.max(Math.hypot(mA, mB), Math.hypot(mC, mD)) * pixelRatio;
                  drawNativeTextLayout(
                    batch,
                    render,
                    render.host,
                    layout,
                    mA,
                    mB,
                    mC,
                    mD,
                    textTx,
                    textTy,
                    {
                      r: tr,
                      g: tg,
                      b: tb,
                      a: ta,
                      ...(inh?.outline && {
                        outlineWidth: inh.outline.width,
                        outlineR: inh.outline.color[0] / 255,
                        outlineG: inh.outline.color[1] / 255,
                        outlineB: inh.outline.color[2] / 255,
                        outlineA: inh.outline.color[3],
                      }),
                      ...(inh?.shadow && {
                        shadowX: inh.shadow.x,
                        shadowY: inh.shadow.y,
                        shadowR: inh.shadow.color[0] / 255,
                        shadowG: inh.shadow.color[1] / 255,
                        shadowB: inh.shadow.color[2] / 255,
                        shadowA: inh.shadow.color[3],
                      }),
                      rasterScale: scale,
                      visibleCharacters: node.text.visibleCharacters,
                      time: now,
                    },
                  );
                }
              }

              // 9. High-frequency floating labels (e.g. damage numbers)
              if (node.labels && textApi && node.labels.items.length > 0) {
                const { items, fonts } = node.labels;
                const baseScale = Math.max(Math.hypot(mA, mB), Math.hypot(mC, mD)) * pixelRatio;
                for (let li = 0; li < items.length; li++) {
                  const lbl = items[li]!;
                  if (!lbl.visible || lbl.alpha <= 0 || !lbl.text) continue;
                  const fontDef = fonts[lbl.font] ?? fonts[0];
                  if (!fontDef) continue;
                  const layout = textApi.layout(lbl.text, fontDef.style);
                  const ls = lbl.scale;
                  const ox = lbl.x - layout.width * 0.5 * ls;
                  const oy = lbl.y - layout.height * 0.5 * ls;
                  drawNativeTextLayout(
                    batch,
                    render,
                    render.host,
                    layout,
                    mA * ls,
                    mB * ls,
                    mC * ls,
                    mD * ls,
                    mA * ox + mC * oy + mTx,
                    mB * ox + mD * oy + mTy,
                    {
                      r: ((lbl.color >>> 16) & 0xff) / 255,
                      g: ((lbl.color >>> 8) & 0xff) / 255,
                      b: (lbl.color & 0xff) / 255,
                      a: lbl.alpha * alpha,
                      outlineWidth: fontDef.outlineWidth,
                      outlineR: ((fontDef.outlineColor >>> 16) & 0xff) / 255,
                      outlineG: ((fontDef.outlineColor >>> 8) & 0xff) / 255,
                      outlineB: (fontDef.outlineColor & 0xff) / 255,
                      outlineA: 1,
                      rasterScale: baseScale * ls,
                      time: now,
                    },
                  );
                }
              }

              // 10. Children (in exact painted z-order)
              const kids = node.painted;
              for (let i = 0; i < kids.length; i++) {
                drawNode(
                  batch,
                  kids[i]!,
                  mA,
                  mB,
                  mC,
                  mD,
                  mTx,
                  mTy,
                  alpha,
                  nextScissor,
                  pixelRatio,
                  now,
                );
              }

              // 11. Flash tint overlay
              if (w > 0 && h > 0 && paint.flash[3] > 0) {
                emitSdfRect(
                  batch,
                  mA,
                  mB,
                  mC,
                  mD,
                  mTx,
                  mTy,
                  halfW,
                  halfH,
                  halfW,
                  halfH,
                  1,
                  1,
                  rTL,
                  rTR,
                  rBR,
                  rBL,
                  0,
                  0,
                  0,
                  0,
                  paint.flash[0] / 255,
                  paint.flash[1] / 255,
                  paint.flash[2] / 255,
                  paint.flash[3] * alpha,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                  0,
                );
              }

              if (pushedScissor) {
                if (activeScissor) {
                  batch.pushScissor(
                    activeScissor.x,
                    activeScissor.y,
                    activeScissor.w,
                    activeScissor.h,
                  );
                } else {
                  batch.clearScissor();
                }
              }
            };

            const contributor: NativeContributor = {
              collect(_alpha, _realDt, emit) {
                const now = getTime();
                emit({
                  layer: resolvedLayer,
                  zIndex: rootZIndex,
                  ySort: 0,
                  tie: 0x700000,
                  emit: (batch) => {
                    const s = ui.viewport().scale;
                    drawNode(
                      batch,
                      ui.root,
                      s,
                      0,
                      0,
                      s,
                      0,
                      0,
                      1,
                      undefined,
                      render.size.pixelRatio,
                      now,
                    );
                  },
                });
              },
            };

            const dispose = render.addContributor(contributor);
            yield* Effect.addFinalizer(() => Effect.sync(dispose));
          }),
        ),
      );
    },
  };
}
