import { CurrentApp, Time, type Plugin } from "@takten/core";
import { entitySlot, Read, type EntityId, type World } from "@takten/ecs";
import { mat2d } from "@takten/math";
import type { NativeHostHandle } from "@takten/platform/native";
import { Render } from "@takten/render";
import {
  layoutText2D,
  Text,
  Text2D,
  type GlyphPose,
  type TextApi,
  type TextLayout,
} from "@takten/text";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";
import { Effect, Layer } from "effect";

import type { NativeContributor, NativeRender } from "./backend";
import {
  BUILTIN_SHADER_BATCH,
  GLYPH_ATLAS_TEX_ID,
  WHITE_TEX_ID,
  type NativeBatchBuffer,
} from "./batch";

const glyphOut = new Float32Array(8);
const scratchPose: GlyphPose = { x: 0, y: 0, rotation: 0, scale: 1, color: 0xffffff, alpha: 1 };

export interface NativeTextDrawOptions {
  /** Base straight RGBA color (0..1). */
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
  /** Straight 0xRRGGBBAA wash applied to visible text and inline content. */
  readonly wash?: number;
  /** Optional outline (in layout units). */
  readonly outlineWidth?: number;
  readonly outlineR?: number;
  readonly outlineG?: number;
  readonly outlineB?: number;
  readonly outlineA?: number;
  /** Optional drop shadow (offset in layout units). */
  readonly shadowX?: number;
  readonly shadowY?: number;
  readonly shadowR?: number;
  readonly shadowG?: number;
  readonly shadowB?: number;
  readonly shadowA?: number;
  /** Rasterization scale from layout units to physical pixels (e.g. uiScale * pixelRatio). */
  readonly rasterScale: number;
  /** Maximum visible grapheme count (-1 = all). */
  readonly visibleCharacters?: number;
  /** Elapsed time in seconds for animated text effects. */
  readonly time?: number;
}

/**
 * Draws a laid-out `@takten/text` `TextLayout` into `batch` using Rust `cosmic-text`
 * rasterized glyphs in the GPU glyph atlas (`GLYPH_ATLAS_TEX_ID = 1`), supporting
 * CJK + Latin + loaded WOFF2/TTF fonts, outlines, gradients, drop shadows, inline
 * images, and bitmap fonts.
 */
export function drawNativeTextLayout(
  batch: NativeBatchBuffer,
  render: NativeRender,
  host: NativeHostHandle | undefined,
  layout: TextLayout,
  mA: number,
  mB: number,
  mC: number,
  mD: number,
  mTx: number,
  mTy: number,
  opts: NativeTextDrawOptions,
): void {
  const glyphs = layout.glyphs;
  if (glyphs.length === 0 || opts.a <= 0) return;

  const scale = Math.max(0.5, Math.min(4, opts.rasterScale));
  const invScale = 1 / scale;
  const maxVisible =
    opts.visibleCharacters === undefined || opts.visibleCharacters < 0
      ? Infinity
      : Math.floor(opts.visibleCharacters);
  const time = opts.time ?? 0;
  const wash = opts.wash ?? 0;

  let visibleIndex = 0;

  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i]!;
    if (!g.mark) {
      if (visibleIndex >= maxVisible) break;
      visibleIndex++;
    }
    if (!g.inked) continue;

    const run = g.run;
    let baseR = opts.r;
    let baseG = opts.g;
    let baseB = opts.b;
    let baseA = opts.a;
    if (run.color !== undefined) {
      baseR = ((run.color >>> 16) & 0xff) / 255;
      baseG = ((run.color >>> 8) & 0xff) / 255;
      baseB = (run.color & 0xff) / 255;
    }
    if (run.alpha !== undefined) {
      baseA *= run.alpha;
    }
    if (baseA <= 0) continue;

    let gx = g.x + g.shift;
    let gy = g.y;
    let gScale = 1;
    if (run.effects.length > 0) {
      scratchPose.x = 0;
      scratchPose.y = 0;
      scratchPose.rotation = 0;
      scratchPose.scale = 1;
      scratchPose.color =
        ((Math.round(baseR * 255) << 16) |
          (Math.round(baseG * 255) << 8) |
          Math.round(baseB * 255)) >>>
        0;
      scratchPose.alpha = baseA;
      const ctx = { index: i, size: run.size, time };
      for (let ei = 0; ei < run.effects.length; ei++) {
        const eff = run.effects[ei]!;
        eff.apply(scratchPose, ctx, eff.args);
      }
      gx += scratchPose.x;
      gy += scratchPose.y;
      gScale = scratchPose.scale;
      baseR = ((scratchPose.color >>> 16) & 0xff) / 255;
      baseG = ((scratchPose.color >>> 8) & 0xff) / 255;
      baseB = (scratchPose.color & 0xff) / 255;
      baseA = scratchPose.alpha;
      if (baseA <= 0 || gScale <= 0) continue;
    }

    // Inline image
    if (run.image) {
      const tex = render.resolveTexture(run.image.texture);
      if (tex) {
        const iw = run.image.width * gScale;
        const ih = run.image.height * gScale;
        const x0 = gx;
        const y0 = gy - ih;
        const x1 = gx + iw;
        const y1 = gy;
        batch.pushQuad(
          mA * x0 + mC * y0 + mTx,
          mB * x0 + mD * y0 + mTy,
          mA * x1 + mC * y0 + mTx,
          mB * x1 + mD * y0 + mTy,
          mA * x1 + mC * y1 + mTx,
          mB * x1 + mD * y1 + mTy,
          mA * x0 + mC * y1 + mTx,
          mB * x0 + mD * y1 + mTy,
          tex.u0,
          tex.v0,
          tex.u1,
          tex.v0,
          tex.u1,
          tex.v1,
          tex.u0,
          tex.v1,
          1,
          1,
          1,
          baseA,
          BUILTIN_SHADER_BATCH,
          tex.texId,
          0,
          0,
          wash,
        );
      }
      continue;
    }

    // Optional run background highlight
    if (run.background !== undefined) {
      const bgR = ((run.background >>> 16) & 0xff) / 255;
      const bgG = ((run.background >>> 8) & 0xff) / 255;
      const bgB = (run.background & 0xff) / 255;
      const bx0 = gx;
      const by0 = gy - run.size * 0.85;
      const bx1 = gx + g.advance;
      const by1 = gy + run.size * 0.2;
      batch.pushQuad(
        mA * bx0 + mC * by0 + mTx,
        mB * bx0 + mD * by0 + mTy,
        mA * bx1 + mC * by0 + mTx,
        mB * bx1 + mD * by0 + mTy,
        mA * bx1 + mC * by1 + mTx,
        mB * bx1 + mD * by1 + mTy,
        mA * bx0 + mC * by1 + mTx,
        mB * bx0 + mD * by1 + mTy,
        0,
        0,
        1,
        0,
        1,
        1,
        0,
        1,
        bgR,
        bgG,
        bgB,
        baseA,
        BUILTIN_SHADER_BATCH,
        WHITE_TEX_ID,
        0,
        0,
        wash,
      );
    }

    // Bitmap font glyph
    if (g.face.kind === "bitmap") {
      const bm = g.face.font;
      const ch = bm.glyphs.get(g.text);
      if (!ch || ch.width <= 0 || ch.height <= 0) continue;
      const pageHandle = bm.pages[ch.page];
      const tex = pageHandle !== undefined ? render.resolveTexture(pageHandle) : undefined;
      if (!tex || tex.width <= 0 || tex.height <= 0) continue;
      const bmScale = (run.size / Math.max(1, bm.size)) * gScale;
      const x0 = gx + ch.offsetX * bmScale;
      const y0 = gy - bm.base * bmScale + ch.offsetY * bmScale;
      const x1 = x0 + ch.width * bmScale;
      const y1 = y0 + ch.height * bmScale;
      const uSpan = tex.u1 - tex.u0;
      const vSpan = tex.v1 - tex.v0;
      const u0 = tex.u0 + (ch.x / tex.width) * uSpan;
      const v0 = tex.v0 + (ch.y / tex.height) * vSpan;
      const u1 = tex.u0 + ((ch.x + ch.width) / tex.width) * uSpan;
      const v1 = tex.v0 + ((ch.y + ch.height) / tex.height) * vSpan;
      emitGlyphQuad(
        batch,
        mA,
        mB,
        mC,
        mD,
        mTx,
        mTy,
        x0,
        y0,
        x1,
        y1,
        u0,
        v0,
        u1,
        v1,
        baseR,
        baseG,
        baseB,
        baseA,
        run.gradient,
        tex.texId,
        wash,
      );
      continue;
    }

    // Scalable outline font via Rust cosmic-text glyph atlas
    if (!host) continue;
    const weight = g.face.bold ? 700 : 400;
    const italic = g.face.italic;
    const sizePx = Math.max(4, run.size * scale * gScale);

    // Outline pass (drawn behind fill)
    const outW = run.outline ? run.outline.width : (opts.outlineWidth ?? 0);
    if (outW > 0) {
      const outR = run.outline ? ((run.outline.color >>> 16) & 0xff) / 255 : (opts.outlineR ?? 0);
      const outG = run.outline ? ((run.outline.color >>> 8) & 0xff) / 255 : (opts.outlineG ?? 0);
      const outB = run.outline ? (run.outline.color & 0xff) / 255 : (opts.outlineB ?? 0);
      const outA = (run.outline ? 1 : (opts.outlineA ?? 1)) * baseA;
      if (
        outA > 0 &&
        host.rasterGlyph(g.face.family, weight, italic, sizePx, outW * scale, g.text, glyphOut) &&
        glyphOut[6]! > 0 &&
        glyphOut[7]! > 0
      ) {
        const x0 = gx + glyphOut[4]! * invScale;
        const y0 = gy - glyphOut[5]! * invScale;
        const x1 = x0 + glyphOut[6]! * invScale;
        const y1 = y0 + glyphOut[7]! * invScale;
        emitGlyphQuad(
          batch,
          mA,
          mB,
          mC,
          mD,
          mTx,
          mTy,
          x0,
          y0,
          x1,
          y1,
          glyphOut[0]!,
          glyphOut[1]!,
          glyphOut[2]!,
          glyphOut[3]!,
          outR,
          outG,
          outB,
          outA,
          undefined,
          GLYPH_ATLAS_TEX_ID,
          wash,
        );
      }
    }

    // Main fill pass (with optional drop shadow before fill)
    if (
      host.rasterGlyph(g.face.family, weight, italic, sizePx, 0, g.text, glyphOut) &&
      glyphOut[6]! > 0 &&
      glyphOut[7]! > 0
    ) {
      const x0 = gx + glyphOut[4]! * invScale;
      const y0 = gy - glyphOut[5]! * invScale;
      const x1 = x0 + glyphOut[6]! * invScale;
      const y1 = y0 + glyphOut[7]! * invScale;
      const u0 = glyphOut[0]!;
      const v0 = glyphOut[1]!;
      const u1 = glyphOut[2]!;
      const v1 = glyphOut[3]!;

      if (opts.shadowA && opts.shadowA > 0 && (opts.shadowX || opts.shadowY)) {
        const sx = opts.shadowX ?? 0;
        const sy = opts.shadowY ?? 0;
        emitGlyphQuad(
          batch,
          mA,
          mB,
          mC,
          mD,
          mTx,
          mTy,
          x0 + sx,
          y0 + sy,
          x1 + sx,
          y1 + sy,
          u0,
          v0,
          u1,
          v1,
          opts.shadowR ?? 0,
          opts.shadowG ?? 0,
          opts.shadowB ?? 0,
          opts.shadowA * baseA,
          undefined,
          GLYPH_ATLAS_TEX_ID,
          wash,
        );
      }

      emitGlyphQuad(
        batch,
        mA,
        mB,
        mC,
        mD,
        mTx,
        mTy,
        x0,
        y0,
        x1,
        y1,
        u0,
        v0,
        u1,
        v1,
        baseR,
        baseG,
        baseB,
        baseA,
        run.gradient,
        GLYPH_ATLAS_TEX_ID,
        wash,
      );
    }
  }
}

function emitGlyphQuad(
  batch: NativeBatchBuffer,
  mA: number,
  mB: number,
  mC: number,
  mD: number,
  mTx: number,
  mTy: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  r: number,
  g: number,
  b: number,
  a: number,
  gradient:
    | { readonly from: number; readonly to: number; readonly direction: "vertical" | "horizontal" }
    | undefined,
  texId: number,
  wash: number,
): void {
  const px0 = mA * x0 + mC * y0 + mTx;
  const py0 = mB * x0 + mD * y0 + mTy;
  const px1 = mA * x1 + mC * y0 + mTx;
  const py1 = mB * x1 + mD * y0 + mTy;
  const px2 = mA * x1 + mC * y1 + mTx;
  const py2 = mB * x1 + mD * y1 + mTy;
  const px3 = mA * x0 + mC * y1 + mTx;
  const py3 = mB * x0 + mD * y1 + mTy;

  if (!gradient) {
    batch.pushQuad(
      px0,
      py0,
      px1,
      py1,
      px2,
      py2,
      px3,
      py3,
      u0,
      v0,
      u1,
      v0,
      u1,
      v1,
      u0,
      v1,
      r,
      g,
      b,
      a,
      BUILTIN_SHADER_BATCH,
      texId,
      0,
      0,
      wash,
    );
    return;
  }

  const r1 = ((gradient.from >>> 16) & 0xff) / 255;
  const g1 = ((gradient.from >>> 8) & 0xff) / 255;
  const b1 = (gradient.from & 0xff) / 255;
  const r2 = ((gradient.to >>> 16) & 0xff) / 255;
  const g2 = ((gradient.to >>> 8) & 0xff) / 255;
  const b2 = (gradient.to & 0xff) / 255;

  if (gradient.direction === "horizontal") {
    batch.pushColoredQuad(
      px0,
      py0,
      px1,
      py1,
      px2,
      py2,
      px3,
      py3,
      u0,
      v0,
      u1,
      v0,
      u1,
      v1,
      u0,
      v1,
      r1,
      g1,
      b1,
      a,
      r2,
      g2,
      b2,
      a,
      r2,
      g2,
      b2,
      a,
      r1,
      g1,
      b1,
      a,
      BUILTIN_SHADER_BATCH,
      texId,
      0,
      0,
      wash,
    );
  } else {
    batch.pushColoredQuad(
      px0,
      py0,
      px1,
      py1,
      px2,
      py2,
      px3,
      py3,
      u0,
      v0,
      u1,
      v0,
      u1,
      v1,
      u0,
      v1,
      r1,
      g1,
      b1,
      a,
      r1,
      g1,
      b1,
      a,
      r2,
      g2,
      b2,
      a,
      r2,
      g2,
      b2,
      a,
      BUILTIN_SHADER_BATCH,
      texId,
      0,
      0,
      wash,
    );
  }
}

function createWorldTextContributor(
  render: NativeRender,
  textApi: TextApi,
  world: World,
  isPresentation: boolean,
  getTime: () => number,
): NativeContributor {
  const q = world.query(Read(Text2D), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const [t, global, prev] = q.cursors;
  const drawn = new DrawnTransforms(world);
  const m = mat2d.identity();
  const visKind = isPresentation ? ("presentation" as const) : undefined;
  const tieOffset = isPresentation ? 0x380000 : 0x180000;

  return {
    collect(alpha, _realDt, emit) {
      const now = getTime();
      for (let i = 0, n = q.count(); i < n; i++) {
        const entity: EntityId = q.seek(i);
        if (!render.isEntityVisible(entity, visKind)) continue;
        if (!t.visible || t.alpha <= 0) continue;

        const layout = layoutText2D(textApi, world, t);
        if (!layout || layout.glyphs.length === 0) continue;

        drawn.between(m, entity, prev, global, alpha);
        const ox = -t.anchorX * layout.width;
        const oy = -t.anchorY * layout.height;
        const mA = m.a;
        const mB = m.b;
        const mC = m.c;
        const mD = m.d;
        const mTx = m.a * ox + m.c * oy + m.tx;
        const mTy = m.b * ox + m.d * oy + m.ty;

        const r = ((t.color >>> 16) & 0xff) / 255;
        const g = ((t.color >>> 8) & 0xff) / 255;
        const b = (t.color & 0xff) / 255;
        const a = t.alpha;
        const outlineWidth = t.outlineWidth;
        const outR = ((t.outlineColor >>> 16) & 0xff) / 255;
        const outG = ((t.outlineColor >>> 8) & 0xff) / 255;
        const outB = (t.outlineColor & 0xff) / 255;
        const visibleCharacters = t.visibleCharacters;
        const layer = t.layer;
        const zIndex = t.zIndex;
        const scale = Math.max(Math.hypot(mA, mB), Math.hypot(mC, mD)) * render.size.pixelRatio;

        emit({
          layer,
          zIndex,
          ySort: render.layers.defs[layer]?.sort === "y" ? m.ty : 0,
          tie: tieOffset + entitySlot(entity),
          emit: (batch) => {
            drawNativeTextLayout(batch, render, render.host, layout, mA, mB, mC, mD, mTx, mTy, {
              r,
              g,
              b,
              a,
              outlineWidth,
              outlineR: outR,
              outlineG: outG,
              outlineB: outB,
              outlineA: 1,
              rasterScale: scale,
              visibleCharacters,
              time: now,
            });
          },
        });
      }
    },
  };
}

/** Draws `@takten/text` `Text2D` entities on `@takten/render-native` via Rust `cosmic-text`. */
export function nativeText(): Plugin<never, Render | Text> {
  return {
    name: "render-native.text",
    requires: ["render", "text"],
    build(b) {
      b.layer(
        Layer.effectDiscard(
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const render = (yield* Render) as NativeRender;
            const textApi = yield* Text;
            const getTime = () => app.world.resource(Time).elapsed;
            const disposers: (() => void)[] = [];
            disposers.push(
              render.addContributor(
                createWorldTextContributor(render, textApi, app.world, false, getTime),
              ),
            );
            if (app.hasPresentation) {
              disposers.push(
                render.addContributor(
                  createWorldTextContributor(render, textApi, app.presentation, true, getTime),
                ),
              );
            }
            yield* Effect.addFinalizer(() => Effect.sync(() => disposers.forEach((d) => d())));
          }),
        ),
      );
    },
  };
}
