import { CurrentApp, Time, type Plugin } from "@takten/core";
import { mat2d, type Mat2d } from "@takten/math";
import { BlendMode, Render, TextureWrap, type ShaderDef } from "@takten/render";
import { nineSliceMesh } from "@takten/sprite";
import { Text, type TextApi } from "@takten/text";
import {
  drawnHeight,
  drawnRotation,
  drawnScaleX,
  drawnScaleY,
  drawnWidth,
  originInParent,
  resolveCanvasGroup,
  textLayoutOf,
  UiApi,
  writeNodeRadii,
  type IconShape,
  type ImageContent,
  type Rgba,
  type UiNode,
  type VectorContent,
} from "@takten/ui";
import { Effect, Layer } from "effect";

import type { NativeContributor, NativeRender } from "./backend";
import { BUILTIN_SHADER_BATCH, WHITE_TEX_ID, type NativeBatchBuffer } from "./batch";
import { drawNativeTextLayout } from "./text";
import { UI_SDF_ARC } from "./uiSdf.wgsl";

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

// Evaluate the mask in the clip owner's coordinates, independent of descendant transforms.
const clipShader: ShaderDef = {
  name: "native-ui-clip",
  uniforms: {
    clipX: "vec4",
    clipY: "vec4",
    corners: "vec4",
    windowRect: "vec4",
    fadeEdges: "vec4",
  },
  fragment: `precision highp float;
float cornerDistance(vec2 toEdge, float radius) {
  vec2 q = vec2(radius) - toEdge;
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2(0.0))) - radius;
}
vec4 effect(vec2 uv) {
  vec3 point = vec3(uv * uSize, 1.0);
  vec2 p = vec2(dot(clipX.xyz, point), dot(clipY.xyz, point));
  vec2 other = vec2(clipX.w, clipY.w) - p;
  vec2 dx = dFdx(p);
  vec2 dy = dFdy(p);
  float aa = max(sqrt(0.5 * (dot(dx, dx) + dot(dy, dy))), 1e-4);
  float d = max(
    max(cornerDistance(p, corners.x), cornerDistance(vec2(other.x, p.y), corners.y)),
    max(cornerDistance(other, corners.z), cornerDistance(vec2(p.x, other.y), corners.w))
  );
  vec2 cut = max(windowRect.xy - p, p - windowRect.zw);
  float coverage = clamp(0.5 - max(d, max(cut.x, cut.y)) / aa, 0.0, 1.0);
  vec4 edges = vec4(p.y, other.x, other.y, p.x);
  vec4 fade = max(clamp(edges / max(fadeEdges, vec4(1e-6)), 0.0, 1.0), step(fadeEdges, vec4(1e-6)));
  return source(uv) * (coverage * fade.x * fade.y * fade.z * fade.w);
}`,
};

interface UiLayer {
  readonly texId: number;
  readonly params?: Float32Array;
  readonly shaderId: number;
  width: number;
  height: number;
  rect: ScissorRect;
  frame: number;
}

function applyScissor(
  batch: NativeBatchBuffer,
  rect: ScissorRect | undefined,
  target: UiLayer | undefined,
): void {
  if (!rect) batch.clearScissor();
  else
    batch.pushScissor(
      rect.x - (target?.rect.x ?? 0),
      rect.y - (target?.rect.y ?? 0),
      rect.w,
      rect.h,
    );
}

function beginLayer(batch: NativeBatchBuffer, layer: UiLayer, pixelRatio: number): void {
  const { rect } = layer;
  batch.setRenderTarget(layer.texId);
  batch.setGlobals(
    batch.pushGlobals(layer.width / pixelRatio, layer.height / pixelRatio, {
      a: 1,
      b: 0,
      c: 0,
      d: 1,
      tx: -rect.x / pixelRatio,
      ty: -rect.y / pixelRatio,
    }),
  );
}

function compositeLayer(
  batch: NativeBatchBuffer,
  render: NativeRender,
  layer: UiLayer,
  opacity: number,
  target: UiLayer | undefined,
  scissor: ScissorRect | undefined,
  globals: number,
  pixelRatio: number,
): void {
  batch.setRenderTarget(target?.texId ?? 0, 0, false);
  batch.setGlobals(globals);
  if (scissor) applyScissor(batch, scissor, target);
  const { rect } = layer;
  const left = rect.x / pixelRatio;
  const top = rect.y / pixelRatio;
  const right = (rect.x + rect.w) / pixelRatio;
  const bottom = (rect.y + rect.h) / pixelRatio;
  const u = rect.w / layer.width;
  const v = rect.h / layer.height;
  if (layer.params) {
    // A target is a full, untrimmed page. Its device ID can overlap an asset handle.
    render.bindCustomMaterial(
      batch,
      undefined,
      undefined,
      TextureWrap.Clamp,
      TextureWrap.Clamp,
      0,
      layer.width / pixelRatio,
      layer.height / pixelRatio,
      0,
      layer.params,
      layer.params.length,
    );
  }
  batch.pushQuad(
    left,
    top,
    right,
    top,
    right,
    bottom,
    left,
    bottom,
    0,
    0,
    u,
    0,
    u,
    v,
    0,
    v,
    1,
    1,
    1,
    opacity,
    layer.shaderId,
    layer.texId,
  );
}

function intersectScissor(a: ScissorRect, b: ScissorRect): ScissorRect {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

function writeTransform(out: Mat2d, parent: Mat2d, node: UiNode): void {
  const origin = originInParent(node);
  const sx = drawnScaleX(node);
  const sy = drawnScaleY(node);
  const rot = drawnRotation(node);
  const skew = node.paint.skewX;
  if (sx === 1 && sy === 1 && rot === 0 && skew === 0) {
    out.a = parent.a;
    out.b = parent.b;
    out.c = parent.c;
    out.d = parent.d;
    out.tx = parent.a * origin.x + parent.c * origin.y + parent.tx;
    out.ty = parent.b * origin.x + parent.d * origin.y + parent.ty;
    return;
  }
  const cx = drawnWidth(node) * 0.5;
  const cy = drawnHeight(node) * 0.5;
  const cos = rot === 0 ? 1 : Math.cos(rot);
  const sin = rot === 0 ? 0 : Math.sin(rot);
  out.a = sx * cos;
  out.b = sx * sin;
  out.c = -sy * (skew === 0 ? sin : Math.sin(rot - skew));
  out.d = sy * (skew === 0 ? cos : Math.cos(rot - skew));
  out.tx = origin.x + cx - (out.a * cx + out.c * cy);
  out.ty = origin.y + cy - (out.b * cx + out.d * cy);
  mat2d.multiply(out, parent, out);
}

function transformedBounds(
  transform: Mat2d,
  x: number,
  y: number,
  w: number,
  h: number,
  pixelRatio: number,
): ScissorRect {
  const { a, b, c, d, tx, ty } = transform;
  const x0 = a * x + c * y + tx;
  const y0 = b * x + d * y + ty;
  const minX = Math.floor((x0 + Math.min(0, a * w) + Math.min(0, c * h)) * pixelRatio);
  const minY = Math.floor((y0 + Math.min(0, b * w) + Math.min(0, d * h)) * pixelRatio);
  const maxX = Math.ceil((x0 + Math.max(0, a * w) + Math.max(0, c * h)) * pixelRatio);
  const maxY = Math.ceil((y0 + Math.max(0, b * w) + Math.max(0, d * h)) * pixelRatio);
  return {
    x: minX,
    y: minY,
    w: maxX - minX,
    h: maxY - minY,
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
  mode: number,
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
    mode,
  );
}

function colorChannel(value: number, channel: 0 | 1 | 2, wash: Rgba | undefined): number {
  return (wash ? value + (wash[channel] - value) * wash[3] : value) / 255;
}

function drawUiVector(
  batch: NativeBatchBuffer,
  vector: VectorContent,
  transform: Mat2d,
  opacity: number,
  pixelRatio: number,
  wash: Rgba | undefined,
): void {
  const { a: mA, b: mB, c: mC, d: mD, tx: mTx, ty: mTy } = transform;
  const red = colorChannel((vector.rgb >>> 16) & 0xff, 0, wash);
  const green = colorChannel((vector.rgb >>> 8) & 0xff, 1, wash);
  const blue = colorChannel(vector.rgb & 0xff, 2, wash);
  const alpha = vector.alpha * opacity;
  if (vector.kind === "path" || vector.kind === "polyline") {
    for (const mesh of vector.chunks) {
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
        red,
        green,
        blue,
        alpha,
        BUILTIN_SHADER_BATCH,
        WHITE_TEX_ID,
      );
    }
    return;
  }

  const { cx, cy, inner, outer, start, sweep, strokeWidth, dash, dashOffset } = vector;
  if (Math.abs(sweep) <= 1e-6) return;
  const mid = (inner + outer) * 0.5;
  const rIn = strokeWidth > 0 ? Math.max(0, mid - strokeWidth * 0.5) : inner;
  const rOut = strokeWidth > 0 ? mid + strokeWidth * 0.5 : outer;
  // The shader measures a physical pixel in local units using both inverse transform axes.
  const determinant = Math.abs(mA * mD - mB * mC);
  const pad = Math.sqrt(0.5 * (mA * mA + mB * mB + mC * mC + mD * mD)) / (determinant * pixelRatio);
  emitSdfRect(
    batch,
    mA,
    mB,
    mC,
    mD,
    mTx,
    mTy,
    cx,
    cy,
    rOut,
    rOut,
    pad,
    pad,
    rIn,
    rOut,
    start,
    sweep,
    dash?.[0] ?? 0,
    dash?.[1] ?? 0,
    dashOffset,
    0,
    red,
    green,
    blue,
    alpha,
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
    UI_SDF_ARC,
  );
}

/** Draws retained UI trees with mesh paths, analytic boxes and arcs, and Rust `cosmic-text`. */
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

            // Surface readback replays only surface draws, so sibling masks need distinct pages.
            const masks = new Map<UiNode, UiLayer>();
            const groups = new Map<UiNode, UiLayer>();
            const transforms = [mat2d.identity()];
            const inverse = mat2d.identity();
            const viewport = { x: 0, y: 0, w: 0, h: 0 };
            let frame = 0;

            function layerFor(node: UiNode, rect: ScissorRect, kind: "mask" | "group"): UiLayer {
              const cache = kind === "mask" ? masks : groups;
              let layer = cache.get(node);
              if (!layer) {
                const shaderId =
                  kind === "mask"
                    ? render.compileCustomShader(clipShader, BlendMode.Normal)
                    : BUILTIN_SHADER_BATCH;
                if (!shaderId) throw new Error("[render-native] failed to compile native-ui-clip");
                layer = {
                  texId: render.createRenderTarget(rect.w, rect.h),
                  params: kind === "mask" ? new Float32Array(20) : undefined,
                  shaderId,
                  width: rect.w,
                  height: rect.h,
                  rect,
                  frame,
                };
                cache.set(node, layer);
              } else if (rect.w > layer.width || rect.h > layer.height) {
                const width = Math.max(rect.w, layer.width);
                const height = Math.max(rect.h, layer.height);
                render.ensureRenderTarget(layer.texId, width, height);
                layer.width = width;
                layer.height = height;
              }
              layer.rect = rect;
              layer.frame = frame;
              return layer;
            }

            function releaseLayers(cache: Map<UiNode, UiLayer>, all = false): void {
              for (const [owner, layer] of cache) {
                if (!all && layer.frame === frame) continue;
                render.destroyTexture(layer.texId);
                cache.delete(owner);
              }
            }

            function transformAt(node: UiNode, depth: number): Mat2d {
              const out = (transforms[depth] ??= mat2d.identity());
              writeTransform(out, transforms[depth - 1]!, node);
              return out;
            }

            // Only a fading group with several parts needs an extra pass. Include retained ink
            // outside the layout rectangle; looking at the box alone loses zero-size overlays.
            function groupBounds(node: UiNode, depth: number, pixelRatio: number): ScissorRect {
              const paint = node.paint;
              const ink = node.vector?.bounds ?? node.drawing?.bounds;
              const w = drawnWidth(node);
              const h = drawnHeight(node);
              const text = node.text ? textLayoutOf(node) : undefined;
              const left = Math.min(0, ink?.[0] ?? 0);
              const top = Math.min(0, ink?.[1] ?? 0);
              const right = Math.max(w, ink?.[2] ?? 0, text?.width ?? 0);
              const bottom = Math.max(h, ink?.[3] ?? 0, text?.height ?? 0);
              let pad = Math.max(0, paint.outlineWidth + paint.outlineOffset);
              if (node.shadows) {
                for (const shadow of node.shadows) {
                  pad = Math.max(
                    pad,
                    shadow.blur * 1.5 +
                      shadow.spread +
                      Math.max(Math.abs(shadow.x), Math.abs(shadow.y)),
                  );
                }
              }
              const box = transformedBounds(
                transforms[depth]!,
                left - pad,
                top - pad,
                right - left + 2 * pad,
                bottom - top + 2 * pad,
                pixelRatio,
              );
              if (node.clip || paint.reveal < 1) return box;
              if (node.labels) return viewport;
              let minX = box.x - 1;
              let minY = box.y - 1;
              let maxX = box.x + box.w + 1;
              let maxY = box.y + box.h + 1;
              for (const child of node.painted) {
                if (child.concealed || child.layout.display === "none" || child.paint.opacity <= 0)
                  continue;
                transformAt(child, depth + 1);
                const childBox = groupBounds(child, depth + 1, pixelRatio);
                minX = Math.min(minX, childBox.x);
                minY = Math.min(minY, childBox.y);
                maxX = Math.max(maxX, childBox.x + childBox.w);
                maxY = Math.max(maxY, childBox.y + childBox.h);
              }
              return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
            }

            function prepareMask(
              node: UiNode,
              rect: ScissorRect,
              transform: Mat2d,
              pixelRatio: number,
              w: number,
              h: number,
              rx: number,
              ry: number,
              rw: number,
              rh: number,
            ): UiLayer {
              const mask = layerFor(node, rect, "mask");
              const inv = mat2d.invert(inverse, transform);
              inv.tx += (rect.x * inv.a + rect.y * inv.c) / pixelRatio;
              inv.ty += (rect.x * inv.b + rect.y * inv.d) / pixelRatio;
              const out = mask.params!;
              out[0] = inv.a;
              out[1] = inv.c;
              out[2] = inv.tx;
              out[3] = w;
              out[4] = inv.b;
              out[5] = inv.d;
              out[6] = inv.ty;
              out[7] = h;
              if (node.clip) out.set(radiiScratch, 8);
              else out.fill(0, 8, 12);
              out[12] = rx;
              out[13] = ry;
              out[14] = rx + rw;
              out[15] = ry + rh;
              // Scroll's soft edges are defined only for upright windows.
              const fade = transform.b === 0 && transform.c === 0 ? node.clipFade : undefined;
              out[16] = fade?.top ?? 0;
              out[17] = fade?.right ?? 0;
              out[18] = fade?.bottom ?? 0;
              out[19] = fade?.left ?? 0;
              return mask;
            }

            const drawNode = (
              batch: NativeBatchBuffer,
              node: UiNode,
              depth: number,
              parentAlpha: number,
              inheritedWash: Rgba | undefined,
              activeScissor: ScissorRect | undefined,
              target: UiLayer | undefined,
              pixelRatio: number,
              now: number,
            ): void => {
              node.paintDirty = false;
              node.childPaintDirty = false;
              const paint = node.paint;
              const opacity = parentAlpha * Math.min(1, paint.opacity);
              if (
                node.concealed ||
                node.layout.display === "none" ||
                opacity <= 0 ||
                paint.reveal <= 0
              )
                return;

              const w = drawnWidth(node);
              const h = drawnHeight(node);
              if ((node.clip || paint.reveal < 1) && (w <= 0 || h <= 0)) return;
              const transform = transformAt(node, depth);
              if (mat2d.isFlat(transform)) return;
              const { a: mA, b: mB, c: mC, d: mD, tx: mTx, ty: mTy } = transform;

              let group: UiLayer | undefined;
              if (paint.opacity < 1 && resolveCanvasGroup(node)) {
                const bounds = intersectScissor(
                  activeScissor ?? viewport,
                  groupBounds(node, depth, pixelRatio),
                );
                if (!bounds.w || !bounds.h) return;
                group = layerFor(node, bounds, "group");
              }
              const alpha = group ? 1 : opacity;
              const wash = paint.flash[3] > 0 ? paint.flash : inheritedWash;
              const contentTarget = group ?? target;
              const outerClip = group?.rect ?? activeScissor;
              writeNodeRadii(node, w, h, radiiScratch);
              const rTL = radiiScratch[0]!;
              const rTR = radiiScratch[1]!;
              const rBR = radiiScratch[2]!;
              const rBL = radiiScratch[3]!;

              const halfW = w * 0.5;
              const halfH = h * 0.5;

              // A reveal masks the entire box. Overflow starts after its own decorations.
              let nextScissor = outerClip;
              let mask: UiLayer | undefined;
              if (node.clip || paint.reveal < 1) {
                const from = node.revealFrom;
                const share = Math.min(1, paint.reveal);
                const rw = from === "left" || from === "right" ? w * share : w;
                const rh = from === "top" || from === "bottom" ? h * share : h;
                const x = from === "right" ? w - rw : 0;
                const y = from === "bottom" ? h - rh : 0;
                const bounds = transformedBounds(transform, x, y, rw, rh, pixelRatio);
                nextScissor = intersectScissor(outerClip ?? viewport, bounds);
                if (nextScissor.w === 0 || nextScissor.h === 0) return;
                const rounded = node.clip && (rTL > 0 || rTR > 0 || rBR > 0 || rBL > 0);
                const fade = node.clipFade;
                const fading =
                  fade && (fade.top > 0 || fade.right > 0 || fade.bottom > 0 || fade.left > 0);
                if (rounded || fading || mB !== 0 || mC !== 0) {
                  mask = prepareMask(node, nextScissor, transform, pixelRatio, w, h, x, y, rw, rh);
                }
              }

              const parentGlobals = batch.globalsOffset;
              if (group) beginLayer(batch, group, pixelRatio);
              const globals = batch.globalsOffset;
              if (paint.reveal < 1) {
                if (mask) beginLayer(batch, mask, pixelRatio);
                else applyScissor(batch, nextScissor, contentTarget);
              }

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
                const start = hasGrad ? grad.stops[0]!.color : bg;
                const end = hasGrad ? grad.stops[grad.stops.length - 1]!.color : bg;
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
                  colorChannel(start[0], 0, wash),
                  colorChannel(start[1], 1, wash),
                  colorChannel(start[2], 2, wash),
                  start[3] * alpha,
                  colorChannel(end[0], 0, wash),
                  colorChannel(end[1], 1, wash),
                  colorChannel(end[2], 2, wash),
                  end[3] * alpha,
                  colorChannel(paint.borderColor[0], 0, wash),
                  colorChannel(paint.borderColor[1], 1, wash),
                  colorChannel(paint.borderColor[2], 2, wash),
                  paint.borderColor[3] * alpha,
                  // CSS gradient angle: 0 is up and PI/2 is right.
                  hasGrad ? Math.sin(grad.angle) : 0,
                  hasGrad ? -Math.cos(grad.angle) : 1,
                  0,
                  hasGrad ? 1 : 0,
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
                  colorChannel(paint.outlineColor[0], 0, wash),
                  colorChannel(paint.outlineColor[1], 1, wash),
                  colorChannel(paint.outlineColor[2], 2, wash),
                  paint.outlineColor[3] * alpha,
                  0,
                  0,
                  0,
                  0,
                );
              }

              // 4. Optional scissor clipping for content & children
              if (node.clip && paint.reveal >= 1 && nextScissor) {
                if (mask) beginLayer(batch, mask, pixelRatio);
                else applyScissor(batch, nextScissor, contentTarget);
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

              // Overlay vectors use local path coordinates even when their layout box is empty.
              if (node.vector) drawUiVector(batch, node.vector, transform, alpha, pixelRatio, wash);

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

              // Apply the existing content overlay before children inherit their own wash.
              if (
                wash &&
                w > 0 &&
                h > 0 &&
                (node.image || node.icon || node.drawing || node.text || node.labels)
              ) {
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
                  wash[0] / 255,
                  wash[1] / 255,
                  wash[2] / 255,
                  wash[3] * alpha,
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

              // 10. Children in painted z-order.
              for (const child of node.painted) {
                drawNode(
                  batch,
                  child,
                  depth + 1,
                  alpha,
                  wash,
                  nextScissor,
                  mask ?? contentTarget,
                  pixelRatio,
                  now,
                );
              }

              if (mask) {
                compositeLayer(
                  batch,
                  render,
                  mask,
                  1,
                  contentTarget,
                  outerClip,
                  globals,
                  pixelRatio,
                );
              } else if (nextScissor !== outerClip) {
                applyScissor(batch, outerClip, contentTarget);
              }
              if (group)
                compositeLayer(
                  batch,
                  render,
                  group,
                  opacity,
                  target,
                  activeScissor,
                  parentGlobals,
                  pixelRatio,
                );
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
                    frame++;
                    const { width, height, pixelRatio } = render.size;
                    viewport.w = Math.round(width * pixelRatio);
                    viewport.h = Math.round(height * pixelRatio);
                    transforms[0]!.a = transforms[0]!.d = ui.viewport().scale;
                    drawNode(
                      batch,
                      ui.root,
                      1,
                      1,
                      undefined,
                      undefined,
                      undefined,
                      pixelRatio,
                      now,
                    );
                    releaseLayers(masks);
                    releaseLayers(groups);
                  },
                });
              },
            };

            const dispose = render.addContributor(contributor);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                dispose();
                releaseLayers(masks, true);
                releaseLayers(groups, true);
              }),
            );
          }),
        ),
      );
    },
  };
}
