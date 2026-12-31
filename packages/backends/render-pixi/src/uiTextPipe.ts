import type { TextLayout, TypewriterRevealEffect } from "@takten/text";
import {
  ExtensionType,
  extensions,
  Shader,
  State,
  Texture,
  ViewContainer,
  type BLEND_MODES,
  type Instruction,
  type InstructionSet,
  type Renderer,
  type RenderPipe,
  type TextureSource,
  type WebGLRenderer,
  type WebGPURenderer,
} from "pixi.js";

import { activeDiagnostic } from "./diagnostics";
import type { FontPages } from "./fontPages";
import type { GlyphAtlas } from "./glyphAtlas";
import { bindQuadsAt, destroyQuads, quadInstances, type QuadInstances } from "./instances";
import { MSDF_MODE_VALUE, type DistanceFieldKind } from "./msdf";
import {
  DEFAULT_MSDF_MIN_PX,
  Sharpness,
  TextQuadCollector,
  type CombinedShadowQuad,
  type TextInlineItem,
  type TextNode,
  type TextPaint,
  type TextQuadReceiver,
} from "./textNode";
import { UiClipFadePool, writeUiClipAttributes, type UiClipState } from "./uiSdfPipe";
import { UI_TEXT_LAYOUT, uiTextPrograms } from "./uiTextShader";

const NAME = "uiText";
const FIRST_ROOM = 128;

/** Per-quad floats stored in local text space on a `UiTextView` segment. */
// Layout of UI_TEXT_QUAD_FLOATS floats:
// 0..5: ox, oy, ux, uy, vx, vy
// 6..9: u0, v0, du, dv
// 10..11: color (0xRRGGBB), alpha (0..1)
// 12..13: outlineColor (0xRRGGBB), pxRange
// 14..16: outlineNorm, mode, flags (outlineOnly + gradDir * 2)
// 17: gradColor (0xRRGGBB)
// 18..26: shadowColor, shadowAlpha, fgU0, fgV0, fgU1, fgV1, shOffU, shOffV, combinedFlag
export const UI_TEXT_QUAD_FLOATS = 27;

interface UiTextSegment {
  pass: number;
  texture: Texture;
  count: number;
  data: Float32Array;
}

const LOOK: readonly (keyof TextPaint)[] = [
  "color",
  "outlineWidth",
  "outlineColor",
  "shadowX",
  "shadowY",
  "shadowColor",
  "shadowAlpha",
  "combineShadow",
  "revealDuration",
  "revealVersion",
];

function packRgbAlphaWithGroup(
  rgb: number,
  alpha: number,
  groupColorAlpha: number,
  applyGroupAlpha = true,
): number {
  const ga = applyGroupAlpha ? ((groupColorAlpha >>> 24) & 0xff) / 255 : 1;
  const gb = ((groupColorAlpha >>> 16) & 0xff) / 255;
  const gg = ((groupColorAlpha >>> 8) & 0xff) / 255;
  const gr = (groupColorAlpha & 0xff) / 255;
  const r = Math.max(0, Math.min(255, Math.round(((rgb >>> 16) & 0xff) * gr)));
  const g = Math.max(0, Math.min(255, Math.round(((rgb >>> 8) & 0xff) * gg)));
  const b = Math.max(0, Math.min(255, Math.round((rgb & 0xff) * gb)));
  const a = Math.max(0, Math.min(255, Math.round(alpha * ga * 255)));
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

/** Batched UI text view rendered by `UiTextPipe` in a single pass per atlas texture. */
export class UiTextView extends ViewContainer implements TextNode, TextQuadReceiver {
  override readonly renderPipeId = NAME;
  readonly batched = false;
  readonly container: this = this;
  readonly segments: UiTextSegment[] = [];
  private readonly segmentPool: UiTextSegment[] = [];
  private readonly collector: TextQuadCollector;
  private readonly sharpness = new Sharpness();
  private readonly look: (number | undefined)[] = Array.from({ length: LOOK.length });
  private revealEffect: TypewriterRevealEffect | undefined;
  private layout: TextLayout | undefined;
  private shown = 0;
  private textScale = 0;
  private lastDeviceScale = 0;
  private scaleIndependent = false;

  flash = 0;
  activeClip: UiClipState | undefined;
  run: UiTextRun | undefined;
  boundsWidth = 0;
  boundsHeight = 0;
  buildCount = 0;

  get ready(): boolean {
    return !this.collector.waiting;
  }

  get settling(): boolean {
    return this.sharpness.settling;
  }

  get animated(): boolean {
    return this.collector.animated;
  }

  get inlineItems(): readonly TextInlineItem[] {
    return this.collector.inlineItems;
  }

  get inlineCount(): number {
    return this.collector.missingGlyph ? 0 : this.collector.inlineCount;
  }

  get hasGlyphOverlap(): boolean {
    return this.collector.hasGlyphOverlap;
  }

  get hasDecorations(): boolean {
    return this.collector.hasDecorations;
  }

  retainAtlasResources(): boolean {
    let valid = !this.collector.waiting;
    for (const [page, generation] of this.collector.pages) {
      if (page.generation === generation) this.atlas.touch(page);
      else valid = false;
    }
    if (!this.collector.texturesValid()) valid = false;
    return valid;
  }

  constructor(
    private readonly atlas: GlyphAtlas,
    fontPages: FontPages,
    textureOf: (handle: number) => Texture | undefined,
    private readonly pixelRatio: () => number,
    msdfMinPx = DEFAULT_MSDF_MIN_PX,
  ) {
    super({ label: "uiText" });
    this.collector = new TextQuadCollector(atlas, fontPages, textureOf, msdfMinPx, true);
  }

  draw(layout: TextLayout, paint: TextPaint, zoom: number, time: number): void {
    const dpr = this.pixelRatio();
    const deviceScale = zoom * dpr;
    const scale = this.scaleIndependent ? this.textScale : this.sharpness.next(zoom) * dpr;
    this.alpha = paint.alpha ?? 1;
    this.boundsWidth = layout.boxWidth;
    this.boundsHeight = layout.height;
    this._boundsDirty = true;

    const visible = paint.visibleCharacters ?? -1;
    const ratio = paint.visibleRatio ?? 1;
    const shown = Math.min(
      visible < 0 ? Infinity : Math.ceil(visible),
      ratio < 1 ? Math.ceil(Math.max(0, ratio) * layout.text.length) : Infinity,
    );
    const msdfScaleChanged =
      (this.collector.usedMsdf || this.collector.usedBitmapFallback) &&
      deviceScale !== this.lastDeviceScale;
    let current =
      !this.collector.animated &&
      !this.collector.waiting &&
      !msdfScaleChanged &&
      layout === this.layout &&
      shown === this.shown &&
      paint.revealEffect === this.revealEffect &&
      (this.scaleIndependent || scale === this.textScale);
    if (current) {
      for (let i = 0; i < LOOK.length; i++) {
        if (paint[LOOK[i]!] !== this.look[i]) {
          current = false;
          break;
        }
      }
    }
    if (current && !this.retainAtlasResources()) {
      current = false;
    }
    if (current) return;

    const nextScale = this.scaleIndependent ? this.sharpness.next(zoom) * dpr : scale;
    this.layout = layout;
    this.revealEffect = paint.revealEffect;
    for (let i = 0; i < LOOK.length; i++) this.look[i] = paint[LOOK[i]!] as number | undefined;
    this.shown = shown;
    this.textScale = nextScale;
    this.lastDeviceScale = deviceScale;
    this.collector.deviceScale = deviceScale;
    this.rebuild(layout, paint, time);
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
    gradColor = color,
    gradDir: 0 | 1 | 2 = 0,
    combinedShadow?: CombinedShadowQuad,
  ): void {
    if (alpha <= 0) return;
    const uid = texture.source.uid;
    let seg: UiTextSegment | undefined;
    for (let i = 0; i < this.segments.length; i++) {
      const candidate = this.segments[i]!;
      if (candidate.pass === pass && candidate.texture.source.uid === uid) {
        seg = candidate;
        break;
      }
    }
    if (!seg) {
      const reused = this.segmentPool.pop();
      if (reused) {
        reused.pass = pass;
        reused.texture = texture;
        reused.count = 0;
        seg = reused;
      } else {
        seg = {
          pass,
          texture,
          count: 0,
          data: new Float32Array(32 * UI_TEXT_QUAD_FLOATS),
        };
      }
      this.segments.push(seg);
    }

    const needed = (seg.count + 1) * UI_TEXT_QUAD_FLOATS;
    if (needed > seg.data.length) {
      const grown = new Float32Array(Math.max(needed, seg.data.length * 2));
      grown.set(seg.data);
      seg.data = grown;
    }

    const at = seg.count * UI_TEXT_QUAD_FLOATS;
    const d = seg.data;
    if (hasTransform) {
      const dx = x - cx;
      const dy = y - cy;
      d[at] = cx + dx * cos - dy * sin;
      d[at + 1] = cy + dx * sin + dy * cos;
      d[at + 2] = width * cos;
      d[at + 3] = width * sin;
      d[at + 4] = -height * sin;
      d[at + 5] = height * cos;
    } else {
      d[at] = x;
      d[at + 1] = y;
      d[at + 2] = width;
      d[at + 3] = 0;
      d[at + 4] = 0;
      d[at + 5] = height;
    }
    d[at + 6] = u0;
    d[at + 7] = v0;
    d[at + 8] = u1 - u0;
    d[at + 9] = v1 - v0;
    d[at + 10] = color;
    d[at + 11] = alpha;
    d[at + 12] = outlineColor;
    d[at + 13] = pxRange;
    d[at + 14] = outlineNorm;
    d[at + 15] = msdfType !== undefined ? MSDF_MODE_VALUE[msdfType] : 3;
    d[at + 16] = (outlineOnly ? 1 : 0) + gradDir * 2;
    d[at + 17] = gradColor;
    if (combinedShadow) {
      d[at + 18] = combinedShadow.color;
      d[at + 19] = combinedShadow.alpha;
      d[at + 20] = combinedShadow.fgU0;
      d[at + 21] = combinedShadow.fgV0;
      d[at + 22] = combinedShadow.fgU1;
      d[at + 23] = combinedShadow.fgV1;
      d[at + 24] = combinedShadow.shOffU;
      d[at + 25] = combinedShadow.shOffV;
      d[at + 26] = 1;
    } else {
      d[at + 18] = 0;
      d[at + 19] = 0;
      d[at + 20] = 0;
      d[at + 21] = 0;
      d[at + 22] = 1;
      d[at + 23] = 1;
      d[at + 24] = 0;
      d[at + 25] = 0;
      d[at + 26] = 0;
    }
    seg.count++;
  }

  protected override updateBounds(): void {
    this._bounds.set(0, 0, this.boundsWidth, this.boundsHeight);
  }

  override destroy(): void {
    this.segments.length = 0;
    this.segmentPool.length = 0;
    super.destroy();
  }

  private recycleSegments(): void {
    for (let i = 0; i < this.segments.length; i++) {
      const seg = this.segments[i]!;
      seg.count = 0;
      this.segmentPool.push(seg);
    }
    this.segments.length = 0;
  }

  private rebuild(layout: TextLayout, paint: TextPaint, time: number): void {
    this.buildCount++;
    this.recycleSegments();
    this.collector.scale = this.textScale;
    this.collector.shown = this.shown;
    this.collector.collect(layout, paint, time, this);
    if (this.collector.missingGlyph) {
      // Publish the label and its inline decorations together on a later frame.
      this.recycleSegments();
    }
    for (let i = 1; i < this.segments.length; i++) {
      const cur = this.segments[i]!;
      let j = i - 1;
      while (j >= 0 && this.segments[j]!.pass > cur.pass) {
        this.segments[j + 1] = this.segments[j]!;
        j--;
      }
      this.segments[j + 1] = cur;
    }
    this.scaleIndependent =
      !this.collector.waiting &&
      !this.collector.buildingScaleDependent &&
      !this.collector.usedMsdf &&
      !this.collector.usedBitmapFallback;
  }
}

interface TextBatchSlice {
  source: TextureSource;
  start: number;
  count: number;
  fadeIndex: number;
}

class UiTextRun implements Instruction {
  readonly renderPipeId = NAME;
  readonly canBundle = false;
  readonly views: UiTextView[] = [];
  readonly slices: TextBatchSlice[] = [];
  private readonly slicePool: TextBatchSlice[] = [];
  groupBlendMode: BLEND_MODES = "normal";

  constructor(readonly list: InstructionSet) {}

  begin(view: UiTextView): void {
    this.views.length = 0;
    this.recycleSlices();
    this.groupBlendMode = view.groupBlendMode;
  }

  recycleSlices(): void {
    for (let i = 0; i < this.slices.length; i++) {
      this.slicePool.push(this.slices[i]!);
    }
    this.slices.length = 0;
  }

  pushSlice(source: TextureSource, start: number, count: number, fadeIndex: number): void {
    const reused = this.slicePool.pop();
    if (reused) {
      reused.source = source;
      reused.start = start;
      reused.count = count;
      reused.fadeIndex = fadeIndex;
      this.slices.push(reused);
    } else {
      this.slices.push({ source, start, count, fadeIndex });
    }
  }

  takes(view: UiTextView): boolean {
    return view.groupBlendMode === this.groupBlendMode;
  }

  add(view: UiTextView): void {
    this.views.push(view);
    view.run = this;
  }
}

/** Instanced single-pass MSDF + hybrid bitmap text pipe with analytic rounded-corner clipping. */
export class UiTextPipe implements RenderPipe<UiTextView> {
  static extension = {
    type: [ExtensionType.WebGLPipes, ExtensionType.WebGPUPipes],
    name: NAME,
  } as const;

  private readonly state = State.for2d();
  private readonly quads: QuadInstances;
  private readonly fades = new UiClipFadePool();
  private readonly shader: Shader;
  private floats = new Float32Array(0);
  private colors = new Uint32Array(0);
  private count = 0;
  private preparedTick = -1;
  private preparedList: InstructionSet | undefined;

  constructor(private readonly renderer: Renderer) {
    this.quads = quadInstances(UI_TEXT_LAYOUT);
    this.shader = new Shader({
      ...uiTextPrograms(),
      resources: {
        uTexture: Texture.EMPTY.source,
        uTextureSampler: Texture.EMPTY.source.style,
        uiClipFades: this.fades.at(0),
      },
    });
    renderer.runners.renderEnd.add(this);
  }

  renderEnd(): void {
    this.count = 0;
    this.preparedTick = -1;
    this.preparedList = undefined;
    this.shader.resources.uTexture = Texture.EMPTY.source;
    this.shader.resources.uTextureSampler = Texture.EMPTY.source.style;
  }

  addRenderable(view: UiTextView, instructions: InstructionSet): void {
    if (view.segments.length === 0) return;
    this.renderer.renderPipes.batch.break(instructions);
    const at = instructions.instructionSize;
    const last = at > 0 ? instructions.instructions[at - 1] : undefined;
    if (last instanceof UiTextRun && last.takes(view)) {
      last.add(view);
      return;
    }
    const old = instructions.instructions[at];
    const run = old instanceof UiTextRun ? old : new UiTextRun(instructions);
    run.begin(view);
    run.add(view);
    instructions.add(run);
  }

  updateRenderable(): void {}

  validateRenderable(view: UiTextView): boolean {
    return view.run?.takes(view) !== true;
  }

  execute(run: UiTextRun): void {
    const { renderer } = this;
    if (this.preparedTick !== renderer.tick || this.preparedList !== run.list) {
      this.preparedTick = renderer.tick;
      this.preparedList = run.list;
      this.prepare(run.list);
    }
    if (run.slices.length === 0) return;
    const { shader, state, quads } = this;
    const { geometry } = quads;
    state.blendMode = run.groupBlendMode === "inherit" ? "normal" : run.groupBlendMode;
    const { bindGroup } = renderer.globalUniforms;
    const diag = activeDiagnostic(renderer);

    if (renderer.name === "webgpu") {
      for (const slice of run.slices) {
        shader.resources.uTexture = slice.source;
        shader.resources.uTextureSampler = slice.source.style;
        shader.resources.uiClipFades = this.fades.at(slice.fadeIndex);
        shader.groups[0] = bindGroup;
        diag?.onUiTextExecute(slice.count, state.blendMode);
        (renderer as WebGPURenderer).encoder.draw({
          geometry,
          shader,
          state,
          instanceCount: slice.count,
          firstInstance: slice.start,
        });
      }
      return;
    }

    const webgl = renderer as WebGLRenderer;
    shader.groups[100] = bindGroup;
    for (const slice of run.slices) {
      shader.resources.uTexture = slice.source;
      shader.resources.uTextureSampler = slice.source.style;
      shader.resources.uiClipFades = this.fades.at(slice.fadeIndex);
      diag?.onUiTextExecute(slice.count, state.blendMode);
      webgl.shader.bind(shader);
      bindQuadsAt(webgl, quads, shader, slice.start);
      webgl.state.set(state);
      webgl.geometry.draw(geometry.topology, undefined, undefined, slice.count);
    }
  }

  destroyInstructionSet(): void {}

  destroy(): void {
    destroyQuads(this.quads);
    this.shader.destroy();
    this.fades.destroy();
  }

  private ensureCapacity(totalQuads: number): void {
    const needed = totalQuads * this.quads.words;
    if (needed <= this.floats.length) return;
    this.floats = new Float32Array(Math.max(needed, FIRST_ROOM * this.quads.words) * 2);
    this.colors = new Uint32Array(this.floats.buffer);
    this.quads.buffer.data = this.floats;
  }

  private prepare({ instructions, instructionSize }: InstructionSet): void {
    this.count = 0;
    this.fades.beginFrame();
    let total = 0;
    for (let i = 0; i < instructionSize; i++) {
      const run = instructions[i];
      if (!(run instanceof UiTextRun)) continue;
      for (let v = 0; v < run.views.length; v++) {
        const view = run.views[v]!;
        for (let s = 0; s < view.segments.length; s++) {
          total += view.segments[s]!.count;
        }
      }
    }
    if (total === 0) return;
    this.ensureCapacity(total);
    const tick = this.renderer.tick;

    for (let i = 0; i < instructionSize; i++) {
      const run = instructions[i];
      if (!(run instanceof UiTextRun)) continue;
      run.recycleSlices();
      let currentSource: TextureSource | undefined;
      let currentFadeIndex = 0;
      let sliceStart = this.count;
      let sliceCount = 0;

      for (let v = 0; v < run.views.length; v++) {
        const view = run.views[v]!;
        const fadeIndex = this.fades.acquire(view.activeClip, tick);
        for (let s = 0; s < view.segments.length; s++) {
          const seg = view.segments[s]!;
          if (seg.count === 0) continue;
          const source = seg.texture.source;
          if (currentSource && (currentSource !== source || fadeIndex !== currentFadeIndex)) {
            run.pushSlice(currentSource, sliceStart, sliceCount, currentFadeIndex);
            sliceStart = this.count;
            sliceCount = 0;
          }
          currentSource = source;
          currentFadeIndex = fadeIndex;
          this.writeSegment(view, seg, tick);
          sliceCount += seg.count;
        }
      }
      if (currentSource && sliceCount > 0) {
        run.pushSlice(currentSource, sliceStart, sliceCount, currentFadeIndex);
      }
    }

    this.quads.buffer.update(this.count * this.quads.words * 4);
    this.fades.flush();
  }

  private writeSegment(view: UiTextView, seg: UiTextSegment, tick: number): void {
    const { floats, colors } = this;
    const words = this.quads.words;
    const gt = view.groupTransform;
    const gca = view.groupColorAlpha;
    const flash = view.flash;
    const src = seg.data;
    for (let q = 0; q < seg.count; q++) {
      const sAt = q * UI_TEXT_QUAD_FLOATS;
      const at = this.count * words;
      const ox = src[sAt] as number;
      const oy = src[sAt + 1] as number;
      const ux = src[sAt + 2] as number;
      const uy = src[sAt + 3] as number;
      const vx = src[sAt + 4] as number;
      const vy = src[sAt + 5] as number;

      floats[at] = gt.a * ux + gt.c * uy;
      floats[at + 1] = gt.b * ux + gt.d * uy;
      floats[at + 2] = gt.a * vx + gt.c * vy;
      floats[at + 3] = gt.b * vx + gt.d * vy;
      floats[at + 4] = gt.tx + gt.a * ox + gt.c * oy;
      floats[at + 5] = gt.ty + gt.b * ox + gt.d * oy;

      floats[at + 6] = src[sAt + 6] as number;
      floats[at + 7] = src[sAt + 7] as number;
      floats[at + 8] = src[sAt + 8] as number;
      floats[at + 9] = src[sAt + 9] as number;

      const alpha = src[sAt + 11] as number;
      const combined = (src[sAt + 26] as number) > 0.5;
      const applyGca = !combined;
      colors[at + 10] = packRgbAlphaWithGroup(src[sAt + 10] as number, alpha, gca, applyGca);
      colors[at + 11] = packRgbAlphaWithGroup(src[sAt + 12] as number, alpha, gca, applyGca);
      colors[at + 12] = flash;
      colors[at + 13] = packRgbAlphaWithGroup(src[sAt + 17] as number, alpha, gca, applyGca);

      floats[at + 14] = src[sAt + 13] as number;
      floats[at + 15] = src[sAt + 14] as number;
      floats[at + 16] = src[sAt + 15] as number;
      floats[at + 17] = src[sAt + 16] as number;

      writeUiClipAttributes(view.activeClip, tick, floats, at + 18, at + 26, at + 30);

      colors[at + 34] = combined
        ? packRgbAlphaWithGroup(src[sAt + 18] as number, src[sAt + 19] as number, gca, false)
        : 0;
      floats[at + 35] = src[sAt + 20] as number;
      floats[at + 36] = src[sAt + 21] as number;
      floats[at + 37] = src[sAt + 22] as number;
      floats[at + 38] = src[sAt + 23] as number;
      floats[at + 39] = src[sAt + 24] as number;
      floats[at + 40] = src[sAt + 25] as number;
      floats[at + 41] = combined ? ((gca >>> 24) & 0xff) / 255 : 1;
      floats[at + 42] = combined ? 1 : 0;

      this.count++;
    }
  }
}

extensions.add(UiTextPipe);
