import {
  applyTypewriterReveal,
  DEFAULT_REVEAL_DURATION,
  sampleGradientColor,
  type GlyphPose,
  type TextBox,
  type TextGlyph,
  type TextLayout,
  type TextRun,
  type TypewriterRevealEffect,
} from "@takten/text";
import type { IconShape } from "@takten/ui";
import { Container, Mesh, MeshGeometry, Texture, type Shader } from "pixi.js";

import { placeBitmapGlyph } from "./bitmapGlyphs";
import type { FontPages } from "./fontPages";
import type { AtlasPage, GlyphAtlas } from "./glyphAtlas";
import { createMsdfShader, updateMsdfShader, type DistanceFieldKind } from "./msdf";

/** Default device-pixel glyph size threshold below which MSDF fonts fall back to hinted GlyphAtlas bitmaps. */
export const DEFAULT_MSDF_MIN_PX = 14;

export type TextInlineItem =
  | {
      kind: "keyBadge";
      x: number;
      y: number;
      width: number;
      height: number;
      alpha: number;
    }
  | {
      kind: "icon";
      shape: IconShape;
      x: number;
      y: number;
      size: number;
      color: number;
      alpha: number;
    };

/** How a layout is painted. Lengths are in the units of the layout. */
export interface TextPaint {
  /** 0xRRGGBB, for text without a colour of its own. */
  readonly color: number;
  readonly alpha?: number;
  /** How far the outline reaches out of the characters. `[outline]` in markup overrides it. */
  readonly outlineWidth?: number;
  readonly outlineColor?: number;
  readonly shadowX?: number;
  readonly shadowY?: number;
  readonly shadowColor?: number;
  /** 0 or absent: no shadow. */
  readonly shadowAlpha?: number;
  /** When true, composes non-overlapping glyph + shadow coverage in a single pass before applying group opacity once. */
  readonly combineShadow?: boolean;
  /** Only characters that start before this UTF-16 offset are drawn; negative or absent draws all. */
  readonly visibleCharacters?: number;
  /** Only this part of the characters is drawn, 0 to 1; absent draws all. */
  readonly visibleRatio?: number;
  readonly revealEffect?: TypewriterRevealEffect;
  readonly revealDuration?: number;
  readonly revealStarts?: ReadonlyMap<number, number>;
  readonly revealVersion?: number;
  readonly resolveIcon?: (name: string) => IconShape | number | undefined;
  readonly onInlineIcon?: (
    shape: IconShape,
    x: number,
    y: number,
    size: number,
    color: number,
    alpha: number,
  ) => void;
  readonly onKeyBadge?: (
    x: number,
    y: number,
    width: number,
    height: number,
    alpha: number,
  ) => void;
}

export interface TextNode {
  /** Put it into the scene; its origin is the top-left corner of the layout. */
  readonly container: Container;
  /**
   * Call it in every frame the text is on screen: unchanged text costs almost nothing, and text that is not drawn
   * may lose its place in the glyph atlas. `scale` is how many logical pixels one unit of the layout takes on screen
   * (1 for UI that is not zoomed) and picks the sharpness; `time` is in seconds and drives animated effects.
   */
  draw(layout: TextLayout, paint: TextPaint, scale: number, time: number): void;
  destroy(): void;
}

/** Drawn in this order, so an outline never covers the neighbouring character. Nested table cells come after `BOXES`. */
const BOXES = -1000;
const BACKGROUND = 0;
const SHADOW = 1;
const OUTLINE = 2;
const FILL = 3;

function emitSolidBar(
  receiver: TextQuadReceiver,
  pass: number,
  color: number,
  alpha: number,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  receiver.onQuad(
    pass,
    Texture.WHITE,
    undefined,
    0,
    0,
    false,
    color,
    alpha,
    0,
    x,
    y,
    width,
    height,
    0,
    0,
    1,
    0,
    false,
    0,
    0,
    1,
    1,
  );
}

interface MsdfBatchSpec {
  type: DistanceFieldKind;
  range: number;
  outlineNorm: number;
  outlineOnly: boolean;
}

interface Batch {
  pass: number;
  texture: Texture;
  color: number;
  alpha: number;
  msdf: MsdfBatchSpec | undefined;
  positions: number[];
  uvs: number[];
  active: boolean;
}

/** Quads of one look become one mesh, and Pixi merges the meshes of all texts into its sprite batches. */
class QuadBuilder {
  private readonly batches = new Map<string, Batch>();
  private readonly pool: Batch[] = [];
  private readonly activeList: Batch[] = [];

  reset(): void {
    for (const batch of this.activeList) {
      batch.positions.length = 0;
      batch.uvs.length = 0;
      batch.active = false;
      this.pool.push(batch);
    }
    this.activeList.length = 0;
    this.batches.clear();
  }

  get sorted(): readonly Batch[] {
    this.activeList.sort((a, b) => a.pass - b.pass);
    return this.activeList;
  }

  /** `corners` are x, y of top left, top right, bottom right, bottom left. */
  add(
    pass: number,
    texture: Texture,
    color: number,
    alpha: number,
    corners: readonly number[],
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    msdfType?: DistanceFieldKind,
    msdfRange = 0,
    msdfOutlineNorm = 0,
    msdfOutlineOnly = false,
  ): void {
    if (alpha <= 0) return;
    const msdfKey = msdfType
      ? `|msdf:${msdfType}:${msdfRange}:${msdfOutlineNorm}:${msdfOutlineOnly ? 1 : 0}`
      : "";
    const key = `${pass}|${texture.uid}|${color}|${alpha}${msdfKey}`;
    let batch = this.batches.get(key);
    if (!batch) {
      const reused = this.pool.pop();
      if (reused) {
        reused.pass = pass;
        reused.texture = texture;
        reused.color = color;
        reused.alpha = alpha;
        reused.active = true;
        if (msdfType) {
          if (reused.msdf) {
            reused.msdf.type = msdfType;
            reused.msdf.range = msdfRange;
            reused.msdf.outlineNorm = msdfOutlineNorm;
            reused.msdf.outlineOnly = msdfOutlineOnly;
          } else {
            reused.msdf = {
              type: msdfType,
              range: msdfRange,
              outlineNorm: msdfOutlineNorm,
              outlineOnly: msdfOutlineOnly,
            };
          }
        } else {
          reused.msdf = undefined;
        }
        batch = reused;
      } else {
        batch = {
          pass,
          texture,
          color,
          alpha,
          msdf: msdfType
            ? {
                type: msdfType,
                range: msdfRange,
                outlineNorm: msdfOutlineNorm,
                outlineOnly: msdfOutlineOnly,
              }
            : undefined,
          positions: [],
          uvs: [],
          active: true,
        };
      }
      this.batches.set(key, batch);
      this.activeList.push(batch);
    }
    batch.positions.push(
      corners[0] as number,
      corners[1] as number,
      corners[2] as number,
      corners[3] as number,
      corners[4] as number,
      corners[5] as number,
      corners[6] as number,
      corners[7] as number,
    );
    batch.uvs.push(u0, v0, u1, v0, u1, v1, u0, v1);
  }
}

const hasQuadBars = (run: TextRun): boolean =>
  run.background !== undefined || run.underline === true || run.strike === true;

const isDecorated = (run: TextRun): boolean => hasQuadBars(run) || run.keyHint !== undefined;

function revealProgress(
  starts: ReadonlyMap<number, number> | undefined,
  effect: TypewriterRevealEffect | undefined,
  offset: number,
  duration: number,
  time: number,
): number | undefined {
  if (!starts || !effect || effect === "none") return undefined;
  const startAt = starts.get(offset);
  if (startAt === undefined) return undefined;
  const elapsed = time - startAt;
  return duration > 0 ? elapsed / duration : elapsed >= 0 ? 1 : 0;
}

function textureUvBounds(texture: Texture): readonly [number, number, number, number] {
  const sw = texture.source.width;
  const sh = texture.source.height;
  if (!(sw > 0 && sh > 0)) return [0, 0, 1, 1];
  const f = texture.frame;
  return [f.x / sw, f.y / sh, (f.x + f.width) / sw, (f.y + f.height) / sh];
}

function writeRectangle(out: number[], x: number, y: number, w: number, h: number): void {
  out[0] = x;
  out[1] = y;
  out[2] = x + w;
  out[3] = y;
  out[4] = x + w;
  out[5] = y + h;
  out[6] = x;
  out[7] = y + h;
}

const quadIndices = new Map<number, Uint32Array>();
function indicesFor(quads: number): Uint32Array {
  let indices = quadIndices.get(quads);
  if (!indices) {
    indices = new Uint32Array(quads * 6);
    for (let i = 0; i < quads; i++) {
      const v = i * 4;
      indices.set([v, v + 1, v + 2, v, v + 2, v + 3], i * 6);
    }
    quadIndices.set(quads, indices);
  }
  return indices;
}

/** Text smaller than this part of its size is drawn at it and scaled down. */
const MIN_SHARPNESS = 1 / 8;
/** Draws with the same zoom after which it counts as still. */
const STILL_AFTER = 8;

/** Picks the scale to draw characters at: the exact one, except while the zoom changes. */
export class Sharpness {
  private zoom = 0;
  private still = STILL_AFTER;
  private drawn = 0;

  get settling(): boolean {
    return this.still < STILL_AFTER;
  }

  next(zoom: number): number {
    // The tolerance absorbs rounding in the matrices.
    if (Math.abs(zoom - this.zoom) <= this.zoom * 1e-4) this.still++;
    else {
      this.still = this.drawn === 0 ? STILL_AFTER : 0;
      this.zoom = zoom;
    }
    if (this.still >= STILL_AFTER) this.drawn = Math.max(MIN_SHARPNESS, this.zoom);
    else if (this.drawn < zoom / 1.05 || this.drawn > zoom * 1.5) {
      // New characters on every frame of a zoom would fill the atlas, so it goes in steps of half an octave.
      this.drawn = Math.max(MIN_SHARPNESS, 2 ** (Math.ceil(2 * Math.log2(zoom)) / 2));
    }
    return this.drawn;
  }
}

export interface CombinedShadowQuad {
  readonly color: number;
  readonly alpha: number;
  readonly fgU0: number;
  readonly fgV0: number;
  readonly fgU1: number;
  readonly fgV1: number;
  readonly shOffU: number;
  readonly shOffV: number;
}

/** Shared zero-allocation glyph/bar collector used by both `MeshTextNode` and `UiTextView`. */
export interface TextQuadReceiver {
  onQuad(
    pass: number,
    texture: Texture,
    msdfType: DistanceFieldKind | undefined,
    pxRange: number,
    outlineNorm: number,
    outlineOnly: boolean,
    color: number,
    alpha: number,
    outlineColor: number,
    x: number,
    y: number,
    width: number,
    height: number,
    cx: number,
    cy: number,
    cos: number,
    sin: number,
    hasTransform: boolean,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    gradColor?: number,
    gradDir?: 0 | 1 | 2,
    combinedShadow?: CombinedShadowQuad,
  ): void;
}

interface TextureDep {
  kind: 0 | 1 | 2;
  handle: number;
  filter: "nearest" | "linear" | undefined;
  texture: Texture;
}

export class TextQuadCollector {
  scale = 0;
  deviceScale = 0;
  shown = 0;
  animated = false;
  private pending: "none" | "refresh" | "glyph" = "none";
  private lastReadyScale = 0;

  get waiting(): boolean {
    return this.pending !== "none";
  }

  get missingGlyph(): boolean {
    return this.pending === "glyph";
  }

  buildingScaleDependent = false;
  usedMsdf = false;
  usedBitmapFallback = false;
  hasGlyphOverlap = false;
  hasDecorations = false;
  readonly pages = new Map<AtlasPage, number>();
  readonly inlineItems: TextInlineItem[] = [];
  inlineCount = 0;
  private readonly glyphBounds: number[] = [];
  private readonly combinedShadowScratch = {
    color: 0,
    alpha: 0,
    fgU0: 0,
    fgV0: 0,
    fgU1: 0,
    fgV1: 0,
    shOffU: 0,
    shOffV: 0,
  };
  private readonly textureDeps: TextureDep[] = [];
  private textureDepCount = 0;
  private readonly effectCtx = { index: 0, size: 0, time: 0 };
  private readonly pose: GlyphPose = {
    x: 0,
    y: 0,
    rotation: 0,
    scale: 1,
    color: 0xffffff,
    alpha: 1,
  };
  private readonly lineGlyphs: TextGlyph[] = [];
  private readonly hGradSpan = new Map<TextRun, { minX: number; maxX: number }>();
  private readonly cutOut = {
    texture: Texture.EMPTY,
    colored: false,
    msdfType: undefined as DistanceFieldKind | undefined,
    msdfRange: 0,
    outlineNorm: 0,
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    u0: 0,
    v0: 0,
    u1: 1,
    v1: 1,
  };

  constructor(
    private readonly atlas: GlyphAtlas,
    private readonly fontPages: FontPages,
    private readonly textureOf: (handle: number) => Texture | undefined,
    readonly msdfMinPx: number,
    private readonly singlePassMsdf: boolean,
  ) {}

  collect(layout: TextLayout, paint: TextPaint, time: number, receiver: TextQuadReceiver): void {
    this.pages.clear();
    this.inlineCount = 0;
    this.textureDepCount = 0;
    this.animated = false;
    this.pending = "none";
    this.buildingScaleDependent = false;
    this.usedMsdf = false;
    this.usedBitmapFallback = false;
    this.hasGlyphOverlap = false;
    this.hasDecorations = false;
    this.glyphBounds.length = 0;

    const { glyphs, boxes } = layout;
    const { pose, effectCtx, hGradSpan } = this;
    hGradSpan.clear();
    for (let index = 0; index < glyphs.length; index++) {
      const glyph = glyphs[index]!;
      const grad = glyph.run.gradient;
      if (grad && grad.direction === "horizontal") {
        let span = hGradSpan.get(glyph.run);
        const endX = glyph.x + glyph.advance;
        if (!span) {
          hGradSpan.set(glyph.run, { minX: glyph.x, maxX: endX });
        } else {
          if (glyph.x < span.minX) span.minX = glyph.x;
          if (endX > span.maxX) span.maxX = endX;
        }
      }
    }
    const revealEffect = paint.revealEffect;
    const revealStarts = revealEffect && revealEffect !== "none" ? paint.revealStarts : undefined;
    const revealDur = paint.revealDuration ?? DEFAULT_REVEAL_DURATION;
    for (let index = 0; index < glyphs.length; index++) {
      const glyph = glyphs[index]!;
      if (glyph.start >= this.shown) continue;
      const { run } = glyph;
      pose.x = 0;
      pose.y = 0;
      pose.rotation = 0;
      pose.scale = 1;
      pose.color = run.color ?? paint.color;
      pose.alpha = run.alpha ?? 1;
      for (let e = 0; e < run.effects.length; e++) {
        this.animated = true;
        const fx = run.effects[e]!;
        effectCtx.index = index;
        effectCtx.size = run.size;
        effectCtx.time = time;
        fx.apply(pose, effectCtx, fx.args);
      }
      const progress = revealProgress(revealStarts, revealEffect, glyph.start, revealDur, time);
      if (progress !== undefined && progress < 1) {
        this.animated = true;
        applyTypewriterReveal(pose, progress, revealEffect!, run.size);
      }
      let gradColor = pose.color;
      let gradDir: 0 | 1 | 2 = 0;
      if (run.gradient) {
        if (run.gradient.direction === "vertical") {
          pose.color = run.gradient.from;
          gradColor = run.gradient.to;
          gradDir = 1;
        } else {
          const span = hGradSpan.get(run);
          const spanW = span ? span.maxX - span.minX : 0;
          const t0 = spanW > 0 ? (glyph.x - span!.minX) / spanW : 0;
          const t1 = spanW > 0 ? (glyph.x + glyph.advance - span!.minX) / spanW : 1;
          pose.color = sampleGradientColor(run.gradient, t0);
          gradColor = sampleGradientColor(run.gradient, t1);
          gradDir = 2;
        }
      }
      if (run.image) {
        this.hasDecorations = true;
        this.addInlineTexture(
          receiver,
          glyph,
          pose,
          run.image.texture,
          run.image.width,
          run.image.height,
          0xffffff,
        );
      } else if (run.icon) {
        this.hasDecorations = true;
        const iconSize = run.icon.size ?? run.size;
        const iconColor = run.icon.color ?? pose.color;
        const resolved = paint.resolveIcon?.(run.icon.name);
        if (typeof resolved === "number") {
          this.addInlineTexture(receiver, glyph, pose, resolved, iconSize, iconSize, iconColor);
        } else if (resolved !== undefined && pose.alpha > 0) {
          this.pushInlineIcon(
            paint,
            resolved,
            glyph.x + pose.x,
            glyph.y - iconSize + pose.y,
            iconSize * pose.scale,
            iconColor,
            pose.alpha,
          );
        }
      } else if (run.keyHint?.icon) {
        this.hasDecorations = true;
        const boxW = run.keyHint.width ?? glyph.advance;
        const boxH = run.keyHint.height ?? run.size;
        const iconSize = Math.min(boxW, boxH);
        const resolved = paint.resolveIcon?.(run.keyHint.icon);
        if (typeof resolved === "number") {
          this.addInlineTexture(receiver, glyph, pose, resolved, boxW, boxH, pose.color);
        } else if (resolved !== undefined && pose.alpha > 0) {
          this.pushInlineIcon(
            paint,
            resolved,
            glyph.x + (boxW - iconSize) * 0.5 + pose.x,
            glyph.y - boxH + (boxH - iconSize) * 0.5 + pose.y,
            iconSize * pose.scale,
            pose.color,
            pose.alpha,
          );
        }
      } else if (glyph.inked) {
        this.addGlyph(receiver, glyph, pose, paint, gradColor, gradDir);
      }
    }
    for (let i = 0; i < boxes.length; i++) {
      this.hasDecorations = true;
      this.buildingScaleDependent = true;
      this.addBox(receiver, boxes[i]!);
    }
    this.addBars(receiver, layout, paint, time);
    if (!this.waiting) this.lastReadyScale = this.scale;
    if (this.inlineCount > 0 || this.animated) this.hasDecorations = true;
    for (let i = 0; i < glyphs.length; i++) {
      if (isDecorated(glyphs[i]!.run)) {
        this.hasDecorations = true;
        break;
      }
    }
  }

  texturesValid(): boolean {
    for (let i = 0; i < this.textureDepCount; i++) {
      const dep = this.textureDeps[i]!;
      const cur =
        dep.kind === 0
          ? this.textureOf(dep.handle)
          : dep.kind === 1
            ? this.fontPages.texture(dep.handle, dep.filter)
            : this.fontPages.distanceFieldTexture(dep.handle, dep.filter);
      if (cur !== dep.texture) return false;
    }
    return true;
  }

  private keepTexture(
    kind: 0 | 1 | 2,
    handle: number,
    filter: "nearest" | "linear" | undefined,
  ): Texture | undefined {
    const texture =
      kind === 0
        ? this.textureOf(handle)
        : kind === 1
          ? this.fontPages.texture(handle, filter)
          : this.fontPages.distanceFieldTexture(handle, filter);
    if (!texture) {
      if (!this.waiting) this.pending = "refresh";
      return undefined;
    }
    let dep = this.textureDeps[this.textureDepCount];
    if (!dep) {
      dep = { kind, handle, filter, texture };
      this.textureDeps[this.textureDepCount] = dep;
    } else {
      dep.kind = kind;
      dep.handle = handle;
      dep.filter = filter;
      dep.texture = texture;
    }
    this.textureDepCount++;
    return texture;
  }

  private pushInlineIcon(
    paint: TextPaint,
    shape: IconShape,
    x: number,
    y: number,
    size: number,
    color: number,
    alpha: number,
  ): void {
    const idx = this.inlineCount++;
    const slot = this.inlineItems[idx];
    if (slot && slot.kind === "icon") {
      slot.shape = shape;
      slot.x = x;
      slot.y = y;
      slot.size = size;
      slot.color = color;
      slot.alpha = alpha;
    } else {
      this.inlineItems[idx] = { kind: "icon", shape, x, y, size, color, alpha };
    }
    paint.onInlineIcon?.(shape, x, y, size, color, alpha);
  }

  private pushKeyBadge(
    paint: TextPaint,
    x: number,
    y: number,
    width: number,
    height: number,
    alpha: number,
  ): void {
    const idx = this.inlineCount++;
    const slot = this.inlineItems[idx];
    if (slot && slot.kind === "keyBadge") {
      slot.x = x;
      slot.y = y;
      slot.width = width;
      slot.height = height;
      slot.alpha = alpha;
    } else {
      this.inlineItems[idx] = { kind: "keyBadge", x, y, width, height, alpha };
    }
    paint.onKeyBadge?.(x, y, width, height, alpha);
  }

  private addInlineTexture(
    receiver: TextQuadReceiver,
    glyph: TextGlyph,
    pose: GlyphPose,
    textureHandle: number,
    width: number,
    height: number,
    tint: number,
  ): void {
    const texture = this.keepTexture(0, textureHandle, undefined);
    if (!texture) return;
    const [u0, v0, u1, v1] = textureUvBounds(texture);
    this.emitPosed(
      receiver,
      FILL,
      texture,
      undefined,
      0,
      0,
      false,
      tint,
      pose.alpha,
      0,
      glyph,
      pose,
      glyph.x,
      glyph.y - height,
      width,
      height,
      u0,
      v0,
      u1,
      v1,
    );
  }

  private recordGlyphInkBounds(
    pose: GlyphPose,
    left: number,
    top: number,
    right: number,
    bottom: number,
  ): void {
    // cut() already applied the glyph shift, font offsets, raster scale and snapping.
    if (pose.rotation !== 0 || pose.scale !== 1) {
      this.hasGlyphOverlap = true;
      return;
    }
    const minX = left + pose.x,
      minY = top + pose.y,
      maxX = right + pose.x,
      maxY = bottom + pose.y;
    const rects = this.glyphBounds;
    if (!this.hasGlyphOverlap) {
      for (let i = 0; i < rects.length; i += 4) {
        if (
          minX < rects[i + 2]! &&
          maxX > rects[i]! &&
          minY < rects[i + 3]! &&
          maxY > rects[i + 1]!
        ) {
          this.hasGlyphOverlap = true;
          break;
        }
      }
    }
    rects.push(minX, minY, maxX, maxY);
  }

  private addGlyph(
    receiver: TextQuadReceiver,
    glyph: TextGlyph,
    pose: GlyphPose,
    paint: TextPaint,
    gradColor = pose.color,
    gradDir: 0 | 1 | 2 = 0,
  ): void {
    const outlineWidth = glyph.run.outline?.width ?? paint.outlineWidth ?? 0;
    const outlineColor = glyph.run.outline?.color ?? paint.outlineColor ?? 0;
    const shadowAlpha = (paint.shadowAlpha ?? 0) * pose.alpha;
    const isField = glyph.face.kind === "bitmap" && glyph.face.font.field !== undefined;
    const outlined = outlineWidth > 0;

    if (this.singlePassMsdf && isField) {
      if (this.cut(glyph, outlined ? outlineWidth : 0)) {
        const c = this.cutOut;
        if (c.msdfType !== undefined) {
          if (shadowAlpha > 0) {
            const { shadowColor = 0, shadowX = 0, shadowY = 0 } = paint;
            const ux0 = Math.min(c.left, c.left + shadowX);
            const uy0 = Math.min(c.top, c.top + shadowY);
            const ux1 = Math.max(c.left + c.width, c.left + shadowX + c.width);
            const uy1 = Math.max(c.top + c.height, c.top + shadowY + c.height);
            this.recordGlyphInkBounds(pose, ux0, uy0, ux1, uy1);
            if (paint.combineShadow && c.width > 0 && c.height > 0) {
              const uw = ux1 - ux0;
              const uh = uy1 - uy0;
              const du = c.u1 - c.u0;
              const dv = c.v1 - c.v0;
              const qU0 = c.u0 + ((ux0 - c.left) / c.width) * du;
              const qV0 = c.v0 + ((uy0 - c.top) / c.height) * dv;
              const qU1 = qU0 + (uw / c.width) * du;
              const qV1 = qV0 + (uh / c.height) * dv;
              const sh = this.combinedShadowScratch;
              sh.color = shadowColor;
              sh.alpha = shadowAlpha;
              sh.fgU0 = c.u0;
              sh.fgV0 = c.v0;
              sh.fgU1 = c.u1;
              sh.fgV1 = c.v1;
              sh.shOffU = (shadowX / c.width) * du;
              sh.shOffV = (shadowY / c.height) * dv;
              this.emitPosed(
                receiver,
                FILL,
                c.texture,
                c.msdfType,
                c.msdfRange,
                c.outlineNorm,
                false,
                pose.color,
                pose.alpha,
                outlineColor,
                glyph,
                pose,
                ux0,
                uy0,
                uw,
                uh,
                qU0,
                qV0,
                qU1,
                qV1,
                gradColor,
                gradDir,
                sh,
              );
              return;
            }
            this.emitPosed(
              receiver,
              SHADOW,
              c.texture,
              c.msdfType,
              c.msdfRange,
              c.outlineNorm,
              c.outlineNorm > 0,
              shadowColor,
              shadowAlpha,
              0,
              glyph,
              pose,
              c.left + shadowX,
              c.top + shadowY,
              c.width,
              c.height,
              c.u0,
              c.v0,
              c.u1,
              c.v1,
            );
          }
          this.emitPosed(
            receiver,
            FILL,
            c.texture,
            c.msdfType,
            c.msdfRange,
            c.outlineNorm,
            false,
            pose.color,
            pose.alpha,
            outlineColor,
            glyph,
            pose,
            c.left,
            c.top,
            c.width,
            c.height,
            c.u0,
            c.v0,
            c.u1,
            c.v1,
            gradColor,
            gradDir,
          );
          return;
        }
      }
    }

    if (shadowAlpha > 0 && !outlined && this.cut(glyph, 0)) {
      const c = this.cutOut;
      const { shadowColor = 0, shadowX = 0, shadowY = 0 } = paint;
      const sx = isField && !this.usedBitmapFallback ? shadowX : this.snap(shadowX);
      const sy = isField && !this.usedBitmapFallback ? shadowY : this.snap(shadowY);
      const ux0 = Math.min(c.left, c.left + sx);
      const uy0 = Math.min(c.top, c.top + sy);
      const ux1 = Math.max(c.left + c.width, c.left + sx + c.width);
      const uy1 = Math.max(c.top + c.height, c.top + sy + c.height);
      this.recordGlyphInkBounds(pose, ux0, uy0, ux1, uy1);
      if (paint.combineShadow && c.width > 0 && c.height > 0) {
        const uw = ux1 - ux0;
        const uh = uy1 - uy0;
        const du = c.u1 - c.u0;
        const dv = c.v1 - c.v0;
        const qU0 = c.u0 + ((ux0 - c.left) / c.width) * du;
        const qV0 = c.v0 + ((uy0 - c.top) / c.height) * dv;
        const qU1 = qU0 + (uw / c.width) * du;
        const qV1 = qV0 + (uh / c.height) * dv;
        const sh = this.combinedShadowScratch;
        sh.color = shadowColor;
        sh.alpha = shadowAlpha;
        sh.fgU0 = c.u0;
        sh.fgV0 = c.v0;
        sh.fgU1 = c.u1;
        sh.fgV1 = c.v1;
        sh.shOffU = (sx / c.width) * du;
        sh.shOffV = (sy / c.height) * dv;
        const tint = c.colored ? 0xffffff : pose.color;
        this.emitPosed(
          receiver,
          FILL,
          c.texture,
          c.msdfType,
          c.msdfRange,
          c.outlineNorm,
          false,
          tint,
          pose.alpha,
          0,
          glyph,
          pose,
          ux0,
          uy0,
          uw,
          uh,
          qU0,
          qV0,
          qU1,
          qV1,
          c.colored ? 0xffffff : gradColor,
          c.colored ? 0 : gradDir,
          sh,
        );
        return;
      }
    } else if (shadowAlpha > 0 && outlined) {
      // Bitmap glyph with outline + shadow requires multi-pass isolation.
      this.hasDecorations = true;
    }

    const emitPass = (
      pass: number,
      useOutline: boolean,
      color: number,
      alpha: number,
      dx = 0,
      dy = 0,
      c2 = color,
      gDir: 0 | 1 | 2 = 0,
    ) => {
      if (!this.cut(glyph, useOutline ? outlineWidth : 0)) return;
      const c = this.cutOut;
      const tint = c.colored && pass === FILL ? 0xffffff : color;
      this.emitPosed(
        receiver,
        pass,
        c.texture,
        c.msdfType,
        c.msdfRange,
        c.outlineNorm,
        c.outlineNorm > 0,
        tint,
        alpha,
        0,
        glyph,
        pose,
        c.left + dx,
        c.top + dy,
        c.width,
        c.height,
        c.u0,
        c.v0,
        c.u1,
        c.v1,
        c.colored && pass === FILL ? 0xffffff : c2,
        c.colored && pass === FILL ? 0 : gDir,
      );
    };

    if (shadowAlpha > 0) {
      const { shadowColor = 0, shadowX = 0, shadowY = 0 } = paint;
      const sx = isField && !this.usedBitmapFallback ? shadowX : this.snap(shadowX);
      const sy = isField && !this.usedBitmapFallback ? shadowY : this.snap(shadowY);
      emitPass(SHADOW, outlined, shadowColor, shadowAlpha, sx, sy);
    }
    if (outlined) emitPass(OUTLINE, true, outlineColor, pose.alpha);
    emitPass(FILL, false, pose.color, pose.alpha, 0, 0, gradColor, gradDir);
  }

  private emitPosed(
    receiver: TextQuadReceiver,
    pass: number,
    texture: Texture,
    msdfType: DistanceFieldKind | undefined,
    pxRange: number,
    outlineNorm: number,
    outlineOnly: boolean,
    color: number,
    alpha: number,
    outlineColor: number,
    glyph: TextGlyph,
    pose: GlyphPose,
    left: number,
    top: number,
    width: number,
    height: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
    gradColor = color,
    gradDir: 0 | 1 | 2 = 0,
    combinedShadow?: CombinedShadowQuad,
  ): void {
    const hasTransform = pose.x !== 0 || pose.y !== 0 || pose.rotation !== 0 || pose.scale !== 1;
    if (!hasTransform) {
      receiver.onQuad(
        pass,
        texture,
        msdfType,
        pxRange,
        outlineNorm,
        outlineOnly,
        color,
        alpha,
        outlineColor,
        left,
        top,
        width,
        height,
        0,
        0,
        1,
        0,
        false,
        u0,
        v0,
        u1,
        v1,
        gradColor,
        gradDir,
        combinedShadow,
      );
      return;
    }
    const cx = glyph.x + glyph.advance / 2;
    const cy = glyph.y - glyph.run.size * 0.35;
    const cos = Math.cos(pose.rotation) * pose.scale;
    const sin = Math.sin(pose.rotation) * pose.scale;
    receiver.onQuad(
      pass,
      texture,
      msdfType,
      pxRange,
      outlineNorm,
      outlineOnly,
      color,
      alpha,
      outlineColor,
      left + pose.x,
      top + pose.y,
      width,
      height,
      cx + pose.x,
      cy + pose.y,
      cos,
      sin,
      true,
      u0,
      v0,
      u1,
      v1,
      gradColor,
      gradDir,
      combinedShadow,
    );
  }

  msdfThresholdChanged(
    layout: TextLayout,
    prevDeviceScale: number,
    nextDeviceScale: number,
  ): boolean {
    for (let i = 0; i < layout.glyphs.length; i++) {
      const { face, run } = layout.glyphs[i]!;
      if (face.kind !== "bitmap" || !face.font.field) continue;
      const wasMsdf = run.size * prevDeviceScale >= this.msdfMinPx;
      const nowMsdf = run.size * nextDeviceScale >= this.msdfMinPx;
      if (wasMsdf !== nowMsdf) return true;
    }
    return false;
  }

  private readonly snap = (v: number): number => Math.round(v * this.scale) / this.scale;

  private cut(glyph: TextGlyph, outline: number): boolean {
    const { face, run, text } = glyph;
    const out = this.cutOut;
    if (face.kind === "bitmap") {
      const { font } = face;
      const g = font.glyphs.get(text);
      if (!g || g.width === 0 || g.height === 0) return false;
      if (font.field) {
        const devicePx = run.size * this.deviceScale;
        if (devicePx >= this.msdfMinPx) {
          this.usedMsdf = true;
          const field = font.field as { readonly type: DistanceFieldKind; readonly range: number };
          const page = font.pages[g.page] as number;
          const texture = this.keepTexture(2, page, font.filter);
          if (!texture) return false;
          const at = placeBitmapGlyph(font, g, run.size);
          const res = texture.source.resolution || 1;
          const srcW = texture.source.pixelWidth || texture.width;
          const srcH = texture.source.pixelHeight || texture.height;
          const fx = texture.frame.x * res;
          const fy = texture.frame.y * res;
          const unitTexels = run.size / font.size;
          const maxOutline = Math.max(0, (field.range / 2) * unitTexels);
          out.texture = texture;
          out.colored = false;
          out.msdfType = field.type;
          out.msdfRange = field.range;
          out.outlineNorm =
            outline > 0 ? Math.min(outline, maxOutline) / (field.range * unitTexels) : 0;
          out.left = glyph.x + glyph.shift + at.left;
          out.top = glyph.y + at.top;
          out.width = at.width;
          out.height = at.height;
          out.u0 = (fx + g.x) / srcW;
          out.v0 = (fy + g.y) / srcH;
          out.u1 = (fx + g.x + g.width) / srcW;
          out.v1 = (fy + g.y + g.height) / srcH;
          return true;
        }
        this.usedBitmapFallback = true;
      }
      if (outline === 0 && !font.field) {
        this.buildingScaleDependent = true;
        const x = this.snap(glyph.x + glyph.shift);
        const y = this.snap(glyph.y);
        const page = font.pages[g.page] as number;
        const texture = this.keepTexture(1, page, font.filter);
        if (!texture) return false;
        const at = placeBitmapGlyph(font, g, run.size);
        const { width: w, height: h } = texture;
        out.texture = texture;
        out.colored = false;
        out.msdfType = undefined;
        out.msdfRange = 0;
        out.outlineNorm = 0;
        out.left = x + at.left;
        out.top = y + at.top;
        out.width = at.width;
        out.height = at.height;
        out.u0 = g.x / w;
        out.v0 = g.y / h;
        out.u1 = (g.x + g.width) / w;
        out.v1 = (g.y + g.height) / h;
        return true;
      }
    }
    this.buildingScaleDependent = true;
    const x = this.snap(glyph.x + glyph.shift);
    const y = this.snap(glyph.y);
    let scale = this.scale;
    let pixels = Math.max(1, quarterPixels(run.size, scale));
    let a = this.atlas.get(face, text, pixels, quarterPixels(outline, scale));
    if (!a && this.atlas.behind && this.lastReadyScale > 0 && this.lastReadyScale !== scale) {
      // With the frame budget spent, the atlas can only return a cached match.
      // Use the current face and character even when the label itself changed.
      scale = this.lastReadyScale;
      pixels = Math.max(1, quarterPixels(run.size, scale));
      a = this.atlas.get(face, text, pixels, quarterPixels(outline, scale));
      if (!this.waiting) this.pending = "refresh";
    }
    if (!a) {
      this.pending = "glyph";
      return false;
    }
    this.pages.set(a.page, a.page.generation);
    const size = pixels / scale;
    out.texture = a.page.texture;
    out.colored = a.colored;
    out.msdfType = undefined;
    out.msdfRange = 0;
    out.outlineNorm = 0;
    out.left = x + a.left * size;
    out.top = y + a.top * size;
    out.width = a.width * size;
    out.height = a.height * size;
    out.u0 = a.u0;
    out.v0 = a.v0;
    out.u1 = a.u1;
    out.v1 = a.v1;
    return true;
  }

  private addBox(receiver: TextQuadReceiver, box: TextBox): void {
    const { depth, background, border } = box;
    const x = this.snap(box.x);
    const y = this.snap(box.y);
    const width = this.snap(box.x + box.width) - x;
    const height = this.snap(box.y + box.height) - y;
    const pass = BOXES + 2 * depth;
    if (background !== undefined) emitSolidBar(receiver, pass, background, 1, x, y, width, height);
    if (border === undefined) return;
    const line = Math.max(1, Math.round(this.scale)) / this.scale;
    emitSolidBar(receiver, pass + 1, border, 1, x, y, width, line);
    emitSolidBar(receiver, pass + 1, border, 1, x, y + height - line, width, line);
    emitSolidBar(receiver, pass + 1, border, 1, x, y, line, height);
    emitSolidBar(receiver, pass + 1, border, 1, x + width - line, y, line, height);
  }

  private addBars(
    receiver: TextQuadReceiver,
    layout: TextLayout,
    paint: TextPaint,
    time: number,
  ): void {
    const { lines, glyphs: allGlyphs } = layout;
    const { lineGlyphs } = this;
    const revealEffect = paint.revealEffect;
    const revealStarts = revealEffect && revealEffect !== "none" ? paint.revealStarts : undefined;
    const revealDur = paint.revealDuration ?? DEFAULT_REVEAL_DURATION;
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]!;
      let hasDecor = false;
      for (let g = line.firstGlyph; g < line.endGlyph; g++) {
        if (isDecorated(allGlyphs[g]!.run)) {
          hasDecor = true;
          break;
        }
      }
      if (!hasDecor) continue;
      lineGlyphs.length = 0;
      for (let g = line.firstGlyph; g < line.endGlyph; g++) lineGlyphs.push(allGlyphs[g]!);
      lineGlyphs.sort((a, b) => a.x - b.x);
      for (let i = 0; i < lineGlyphs.length;) {
        const first = lineGlyphs[i] as TextGlyph;
        const { run } = first;
        let last = first;
        const shown = first.start < this.shown;
        while (
          lineGlyphs[i]?.run === run &&
          (lineGlyphs[i] as TextGlyph).start < this.shown === shown
        ) {
          last = lineGlyphs[i++] as TextGlyph;
        }
        if (!shown || !isDecorated(run)) continue;
        const x = this.snap(first.x);
        const width = this.snap(last.x + last.advance) - x;
        let alpha = run.alpha ?? 1;
        const progress = revealProgress(revealStarts, revealEffect, first.start, revealDur, time);
        if (progress !== undefined && progress < 1) {
          alpha *= Math.max(0, progress);
        }
        if (run.keyHint !== undefined && alpha > 0) {
          const top = this.snap(line.y);
          const height = this.snap(line.y + line.height) - top;
          this.pushKeyBadge(paint, x, top, width, height, alpha);
        }
        if (!hasQuadBars(run)) continue;
        this.buildingScaleDependent = true;
        if (run.background !== undefined) {
          const top = this.snap(line.y);
          const height = this.snap(line.y + line.height) - top;
          emitSolidBar(receiver, BACKGROUND, run.background, alpha, x, top, width, height);
        }
        if (run.image) continue;
        const thickness = Math.max(1, Math.round((run.size / 16) * this.scale)) / this.scale;
        const color = run.color ?? paint.color;
        if (run.underline) {
          const y = this.snap(first.y + run.size * 0.12);
          emitSolidBar(receiver, FILL, color, alpha, x, y, width, thickness);
        }
        if (run.strike) {
          const y = this.snap(first.y - run.size * 0.3);
          emitSolidBar(receiver, FILL, color, alpha, x, y, width, thickness);
        }
      }
    }
  }
}

function quarterPixels(size: number, scale: number) {
  return Math.round(size * scale * 4) / 4;
}

/** The fields a change of which needs new meshes. */
const LOOK = [
  "color",
  "outlineWidth",
  "outlineColor",
  "shadowX",
  "shadowY",
  "shadowColor",
  "shadowAlpha",
] as const satisfies readonly (keyof TextPaint)[];

export class MeshTextNode implements TextNode, TextQuadReceiver {
  readonly container = new Container({ label: "text" });
  private readonly meshes: Mesh<MeshGeometry, Shader>[] = [];
  private readonly posBackings: Float32Array[] = [];
  private readonly uvBackings: Float32Array[] = [];
  private readonly msdfShaders: (Shader | undefined)[] = [];
  private readonly quads = new QuadBuilder();
  private readonly corners: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
  private readonly collector: TextQuadCollector;
  private layout: TextLayout | undefined;
  /** Values of `LOOK`. The paint itself may be an ECS cursor, which changes under us. */
  private readonly look: (number | undefined)[] = Array.from({ length: LOOK.length });
  private shown = 0;
  /** Device pixels per unit of the layout that characters are drawn at. */
  private scale = 0;
  private lastDeviceScale = 0;
  private scaleIndependent = false;
  private readonly sharpness = new Sharpness();

  /** Every character of the last draw is in the atlas, and every picture has loaded. */
  get ready(): boolean {
    return !this.collector.waiting;
  }

  constructor(
    private readonly atlas: GlyphAtlas,
    fontPages: FontPages,
    textureOf: (handle: number) => Texture | undefined,
    private readonly pixelRatio: () => number,
    msdfMinPx = DEFAULT_MSDF_MIN_PX,
  ) {
    this.collector = new TextQuadCollector(atlas, fontPages, textureOf, msdfMinPx, false);
  }

  draw(layout: TextLayout, paint: TextPaint, zoom: number, time: number): void {
    const dpr = this.pixelRatio();
    const deviceScale = zoom * dpr;
    const scale = this.scaleIndependent ? this.scale : this.sharpness.next(zoom) * dpr;
    this.container.alpha = paint.alpha ?? 1;
    const visible = paint.visibleCharacters ?? -1;
    const ratio = paint.visibleRatio ?? 1;
    const shown = Math.min(
      visible < 0 ? Infinity : Math.ceil(visible),
      ratio < 1 ? Math.ceil(Math.max(0, ratio) * layout.text.length) : Infinity,
    );
    const thresholdChanged = this.collector.msdfThresholdChanged(
      layout,
      this.lastDeviceScale,
      deviceScale,
    );
    let current =
      !this.collector.animated &&
      !this.collector.waiting &&
      !thresholdChanged &&
      layout === this.layout &&
      shown === this.shown &&
      (this.scaleIndependent || scale === this.scale);
    if (current) {
      for (let i = 0; i < LOOK.length; i++) {
        if (paint[LOOK[i]!] !== this.look[i]) {
          current = false;
          break;
        }
      }
    }
    if (current) {
      for (const [page, generation] of this.collector.pages) {
        if (page.generation === generation) this.atlas.touch(page);
        else {
          current = false;
          break;
        }
      }
    }
    if (current && !this.collector.texturesValid()) current = false;
    if (current) return;
    const nextScale = this.scaleIndependent ? this.sharpness.next(zoom) * dpr : scale;
    this.layout = layout;
    for (let i = 0; i < LOOK.length; i++) this.look[i] = paint[LOOK[i]!];
    this.shown = shown;
    this.scale = nextScale;
    this.lastDeviceScale = deviceScale;
    this.collector.scale = nextScale;
    this.collector.deviceScale = deviceScale;
    this.build(layout, paint, time);
  }

  destroy(): void {
    for (const shader of this.msdfShaders) shader?.destroy();
    this.msdfShaders.length = 0;
    for (const mesh of this.meshes) {
      const { geometry } = mesh;
      mesh.destroy();
      geometry.destroy(true);
    }
    this.posBackings.length = 0;
    this.uvBackings.length = 0;
    this.container.destroy();
  }

  onQuad(
    pass: number,
    texture: Texture,
    msdfType: DistanceFieldKind | undefined,
    pxRange: number,
    outlineNorm: number,
    outlineOnly: boolean,
    color: number,
    alpha: number,
    _outlineColor: number,
    x: number,
    y: number,
    width: number,
    height: number,
    cx: number,
    cy: number,
    cos: number,
    sin: number,
    hasTransform: boolean,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
  ): void {
    const { corners } = this;
    writeRectangle(corners, x, y, width, height);
    if (hasTransform) {
      for (let i = 0; i < 8; i += 2) {
        const dx = (corners[i] as number) - cx;
        const dy = (corners[i + 1] as number) - cy;
        corners[i] = cx + dx * cos - dy * sin;
        corners[i + 1] = cy + dx * sin + dy * cos;
      }
    }
    this.quads.add(
      pass,
      texture,
      color,
      alpha,
      corners,
      u0,
      v0,
      u1,
      v1,
      msdfType,
      pxRange,
      outlineNorm,
      outlineOnly,
    );
  }

  private build(layout: TextLayout, paint: TextPaint, time: number): void {
    this.quads.reset();
    this.collector.scale = this.scale;
    this.collector.shown = this.shown;
    this.collector.collect(layout, paint, time, this);
    // Keep scaleDependent true when an MSDF font fell back below msdfMinPx or could cross it on zoom.
    this.scaleIndependent =
      !this.collector.waiting &&
      !this.collector.buildingScaleDependent &&
      !this.collector.usedMsdf &&
      !this.collector.usedBitmapFallback;
    this.apply(this.quads.sorted);
  }

  private apply(batches: readonly Batch[]): void {
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]!;
      let mesh = this.meshes[i];
      if (!mesh) {
        const geometry = new MeshGeometry({
          positions: new Float32Array(0),
          uvs: new Float32Array(0),
          indices: new Uint32Array(0),
        });
        // "auto" would give every text above 25 characters a draw call of its own.
        geometry.batchMode = "batch";
        mesh = new Mesh<MeshGeometry, Shader>({
          geometry,
          texture: batch.msdf ? Texture.WHITE : batch.texture,
        });
        this.meshes.push(mesh);
        this.container.addChild(mesh);
      }
      const { geometry } = mesh;
      const needed = batch.positions.length;
      const quads = needed / 8;
      const curPos = geometry.positions;
      const curUv = geometry.uvs;
      if (curPos.length === needed && curUv.length === needed) {
        for (let k = 0; k < needed; k++) {
          curPos[k] = batch.positions[k] as number;
          curUv[k] = batch.uvs[k] as number;
        }
        geometry.getBuffer("aPosition").update();
        geometry.getBuffer("aUV").update();
      } else {
        let posBuf = this.posBackings[i];
        let uvBuf = this.uvBackings[i];
        if (!posBuf || posBuf.length < needed) {
          const cap = Math.max(needed, 64);
          posBuf = new Float32Array(cap);
          uvBuf = new Float32Array(cap);
          this.posBackings[i] = posBuf;
          this.uvBackings[i] = uvBuf;
        }
        const posView = posBuf.length === needed ? posBuf : posBuf.subarray(0, needed);
        const uvView = uvBuf!.length === needed ? uvBuf! : uvBuf!.subarray(0, needed);
        for (let k = 0; k < needed; k++) {
          posView[k] = batch.positions[k] as number;
          uvView[k] = batch.uvs[k] as number;
        }
        geometry.positions = posView;
        geometry.uvs = uvView;
      }
      if (geometry.indices.length !== quads * 6) geometry.indices = indicesFor(quads);
      // Keep premultiplied Texture.WHITE on MSDF meshes so MeshPipe stays on "normal" blend mode instead of "normal-npm".
      mesh.texture = batch.msdf ? Texture.WHITE : batch.texture;
      mesh.tint = batch.color;
      mesh.alpha = batch.alpha;
      if (batch.msdf) {
        let shader = this.msdfShaders[i];
        if (!shader) {
          shader = createMsdfShader({
            texture: batch.texture,
            mode: batch.msdf.type,
            pxRange: batch.msdf.range,
            outlineNorm: batch.msdf.outlineNorm,
            outlineOnly: batch.msdf.outlineOnly,
          });
          this.msdfShaders[i] = shader;
        } else {
          updateMsdfShader(shader, {
            texture: batch.texture,
            mode: batch.msdf.type,
            pxRange: batch.msdf.range,
            outlineNorm: batch.msdf.outlineNorm,
            outlineOnly: batch.msdf.outlineOnly,
          });
        }
        mesh.shader = shader;
      } else {
        mesh.shader = null;
      }
      mesh.visible = true;
    }
    for (let i = batches.length; i < this.meshes.length; i++) {
      (this.meshes[i] as Mesh<MeshGeometry, Shader>).visible = false;
    }
  }
}
