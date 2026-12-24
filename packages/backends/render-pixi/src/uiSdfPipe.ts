import { clampCornerRadii, type IconShape, type Rgba, type UiNode } from "@takten/ui";
import {
  ExtensionType,
  extensions,
  Shader,
  State,
  UniformGroup,
  ViewContainer,
  type BLEND_MODES,
  type Instruction,
  type InstructionSet,
  type Renderer,
  type RenderPipe,
  type WebGLRenderer,
  type WebGPURenderer,
} from "pixi.js";

import { activeDiagnostic } from "./diagnostics";
import { bindQuadsAt, destroyQuads, quadInstances, type QuadInstances } from "./instances";
import {
  MAX_OUTER_CLIP_FADES,
  OUTER_FADE_VECTORS,
  UI_SDF_LAYOUT,
  UI_SDF_MAX_CHUNK_INSTANCES,
  UI_SDF_UBO_VECTORS,
  uiClipFadeUniforms,
  uiSdfAuxUniforms,
  uiSdfPrograms,
} from "./uiSdfShader";

const NAME = "uiSdf";
const FIRST_ROOM = 64;

export const UI_SDF_KIND = {
  box: 0,
  dropShadow: 1,
  insetShadow: 2,
  outline: 3,
  icon: 4,
  arc: 5,
} as const;

export type UiSdfKind = (typeof UI_SDF_KIND)[keyof typeof UI_SDF_KIND];
type ResolvedGradient = NonNullable<UiNode["gradient"]>;

type UiClipResolved = {
  x: number;
  y: number;
  w: number;
  h: number;
  rTL: number;
  rTR: number;
  rBR: number;
  rBL: number;
  fadeTop: number;
  fadeRight: number;
  fadeBottom: number;
  fadeLeft: number;
  fadeTopPos: number;
  fadeRightPos: number;
  fadeBottomPos: number;
  fadeLeftPos: number;
  outerFadeCount: number;
  readonly outerFadeBounds: Float32Array;
  readonly outerFadeWidths: Float32Array;
};

/** Active ancestor rounded clip resolved lazily per frame once Pixi updates `groupTransform`. */
export interface UiClipState {
  readonly container: {
    readonly groupTransform: { a: number; b: number; c: number; d: number; tx: number; ty: number };
  };
  x: number;
  y: number;
  width: number;
  height: number;
  rTL: number;
  rTR: number;
  rBR: number;
  rBL: number;
  fadeTop: number;
  fadeRight: number;
  fadeBottom: number;
  fadeLeft: number;
  parent: UiClipState | undefined;
  tick: number;
  readonly resolved: UiClipResolved;
}

const WHITE_RGBA: Rgba = [255, 255, 255, 1];
const MAX_GRADIENT_STOPS = 16;
const MAX_ICON_STROKES = 64;

function countIconSegments(icon: IconShape): number {
  let segs = 0;
  for (const s of icon.strokes) {
    segs += Math.max(0, Math.floor((s.length - 2) / 2));
  }
  return segs;
}

export function createUiClipState(
  container: UiClipState["container"],
  x: number,
  y: number,
  width: number,
  height: number,
  rTL: number,
  rTR: number,
  rBR: number,
  rBL: number,
  parent: UiClipState | undefined,
  fadeTop = 0,
  fadeRight = 0,
  fadeBottom = 0,
  fadeLeft = 0,
): UiClipState {
  return {
    container,
    x,
    y,
    width,
    height,
    rTL,
    rTR,
    rBR,
    rBL,
    fadeTop,
    fadeRight,
    fadeBottom,
    fadeLeft,
    parent,
    tick: -1,
    resolved: {
      x: 0,
      y: 0,
      w: 0,
      h: 0,
      rTL: 0,
      rTR: 0,
      rBR: 0,
      rBL: 0,
      fadeTop: 0,
      fadeRight: 0,
      fadeBottom: 0,
      fadeLeft: 0,
      fadeTopPos: 0,
      fadeRightPos: 0,
      fadeBottomPos: 0,
      fadeLeftPos: 0,
      outerFadeCount: 0,
      outerFadeBounds: new Float32Array(MAX_OUTER_CLIP_FADES * 4),
      outerFadeWidths: new Float32Array(MAX_OUTER_CLIP_FADES * 4),
    },
  };
}

/** Packs outer nested clip fade layers into `[uOuterFades]` layout (`[0].x = count`, then `(bounds, widths)` pairs). */
export function writeOuterClipFades(
  c: Readonly<UiClipResolved>,
  out: Float32Array,
  offset = 0,
): void {
  const n = Math.min(c.outerFadeCount, MAX_OUTER_CLIP_FADES);
  out[offset] = n;
  out[offset + 1] = 0;
  out[offset + 2] = 0;
  out[offset + 3] = 0;
  for (let i = 0; i < n; i++) {
    const src = i * 4;
    const dstB = offset + (1 + i * 2) * 4;
    const dstW = offset + (2 + i * 2) * 4;
    out[dstB] = c.outerFadeBounds[src]!;
    out[dstB + 1] = c.outerFadeBounds[src + 1]!;
    out[dstB + 2] = c.outerFadeBounds[src + 2]!;
    out[dstB + 3] = c.outerFadeBounds[src + 3]!;
    out[dstW] = c.outerFadeWidths[src]!;
    out[dstW + 1] = c.outerFadeWidths[src + 1]!;
    out[dstW + 2] = c.outerFadeWidths[src + 2]!;
    out[dstW + 3] = c.outerFadeWidths[src + 3]!;
  }
}

interface FadeSlot {
  readonly ubo: UniformGroup;
  readonly floats: Float32Array;
}

/** Pools `uiClipFades` UBO groups per frame; index `0` is permanently zeroed so non-nested fades allocate nothing. */
export class UiClipFadePool {
  private readonly slots: FadeSlot[] = [];
  private readonly keys = new Map<string, number>();
  private frameCount = 1;

  constructor() {
    this.slots.push(this.makeSlot());
  }

  private makeSlot(): FadeSlot {
    const uniforms = uiClipFadeUniforms();
    return {
      ubo: new UniformGroup(uniforms, { ubo: true, isStatic: true }),
      floats: uniforms.uOuterFades.value,
    };
  }

  beginFrame(): void {
    this.frameCount = 1;
    this.keys.clear();
  }

  acquire(clip: UiClipState | undefined, tick: number): number {
    if (!clip) return 0;
    const c = resolveUiClip(clip, tick);
    if (c.outerFadeCount === 0) return 0;
    let key = `${c.outerFadeCount}`;
    for (let i = 0; i < c.outerFadeCount * 4; i++) {
      key += `|${Math.round((c.outerFadeBounds[i] ?? 0) * 100)}:${Math.round((c.outerFadeWidths[i] ?? 0) * 100)}`;
    }
    const existing = this.keys.get(key);
    if (existing !== undefined) return existing;
    const idx = this.frameCount++;
    while (this.slots.length <= idx) this.slots.push(this.makeSlot());
    const slot = this.slots[idx]!;
    slot.floats.fill(0, 0, OUTER_FADE_VECTORS * 4);
    writeOuterClipFades(c, slot.floats, 0);
    this.keys.set(key, idx);
    return idx;
  }

  flush(): void {
    for (let i = 1; i < this.frameCount; i++) {
      this.slots[i]!.ubo.update();
    }
  }

  at(index: number): UniformGroup {
    return this.slots[index]!.ubo;
  }

  destroy(): void {
    for (const slot of this.slots) slot.ubo.buffer?.destroy();
    this.slots.length = 0;
  }
}

function pushFadeLayer(
  bounds: Float32Array,
  widths: Float32Array,
  slot: number,
  topPos: number,
  rightPos: number,
  bottomPos: number,
  leftPos: number,
  top: number,
  right: number,
  bottom: number,
  left: number,
): void {
  const at = slot * 4;
  bounds[at] = topPos;
  bounds[at + 1] = rightPos;
  bounds[at + 2] = bottomPos;
  bounds[at + 3] = leftPos;
  widths[at] = top;
  widths[at + 1] = right;
  widths[at + 2] = bottom;
  widths[at + 3] = left;
}

/** Resolves `clip` in `renderGroup` space at most once per renderer tick, intersecting any outer clip without allocating. */
export function resolveUiClip(clip: UiClipState, tick: number): Readonly<UiClipResolved> {
  if (clip.tick === tick) return clip.resolved;
  clip.tick = tick;
  const gt = clip.container.groupTransform;
  const sx = gt.a;
  const sy = gt.d;
  const ax = Math.abs(sx);
  const ay = Math.abs(sy);
  const scaleR = Math.min(ax, ay);
  const x0 = gt.tx + sx * clip.x;
  const x1 = gt.tx + sx * (clip.x + clip.width);
  const y0 = gt.ty + sy * clip.y;
  const y1 = gt.ty + sy * (clip.y + clip.height);
  let left = Math.min(x0, x1);
  let right = Math.max(x0, x1);
  let top = Math.min(y0, y1);
  let bottom = Math.max(y0, y1);
  let rTL = (sx < 0 ? (sy < 0 ? clip.rBR : clip.rTR) : sy < 0 ? clip.rBL : clip.rTL) * scaleR;
  let rTR = (sx < 0 ? (sy < 0 ? clip.rBL : clip.rTL) : sy < 0 ? clip.rBR : clip.rTR) * scaleR;
  let rBR = (sx < 0 ? (sy < 0 ? clip.rTL : clip.rBL) : sy < 0 ? clip.rTR : clip.rBR) * scaleR;
  let rBL = (sx < 0 ? (sy < 0 ? clip.rTR : clip.rBR) : sy < 0 ? clip.rTL : clip.rBL) * scaleR;
  let fadeTop = (sy < 0 ? clip.fadeBottom : clip.fadeTop) * ay;
  let fadeBottom = (sy < 0 ? clip.fadeTop : clip.fadeBottom) * ay;
  let fadeLeft = (sx < 0 ? clip.fadeRight : clip.fadeLeft) * ax;
  let fadeRight = (sx < 0 ? clip.fadeLeft : clip.fadeRight) * ax;
  let fadeTopPos = top;
  let fadeRightPos = right;
  let fadeBottomPos = bottom;
  let fadeLeftPos = left;
  const selfHasFade = fadeTop > 0 || fadeRight > 0 || fadeBottom > 0 || fadeLeft > 0;
  const res = clip.resolved;
  let outerFadeCount = 0;
  if (clip.parent) {
    const outer = resolveUiClip(clip.parent, tick);
    const oRight = outer.x + outer.w;
    const oBottom = outer.y + outer.h;
    const outerHasFade =
      outer.fadeTop > 0 || outer.fadeRight > 0 || outer.fadeBottom > 0 || outer.fadeLeft > 0;
    if (selfHasFade && outerHasFade) {
      outerFadeCount = 1 + outer.outerFadeCount;
      if (outerFadeCount > MAX_OUTER_CLIP_FADES) {
        throw new Error(
          `[render-pixi] Nested UI edgeFade depth ${1 + outerFadeCount} exceeds limit (${1 + MAX_OUTER_CLIP_FADES})`,
        );
      }
      pushFadeLayer(
        res.outerFadeBounds,
        res.outerFadeWidths,
        0,
        outer.fadeTopPos,
        outer.fadeRightPos,
        outer.fadeBottomPos,
        outer.fadeLeftPos,
        outer.fadeTop,
        outer.fadeRight,
        outer.fadeBottom,
        outer.fadeLeft,
      );
      for (let i = 0; i < outer.outerFadeCount * 4; i++) {
        res.outerFadeBounds[4 + i] = outer.outerFadeBounds[i]!;
        res.outerFadeWidths[4 + i] = outer.outerFadeWidths[i]!;
      }
    } else if (!selfHasFade && outerHasFade) {
      fadeTop = outer.fadeTop;
      fadeRight = outer.fadeRight;
      fadeBottom = outer.fadeBottom;
      fadeLeft = outer.fadeLeft;
      fadeTopPos = outer.fadeTopPos;
      fadeRightPos = outer.fadeRightPos;
      fadeBottomPos = outer.fadeBottomPos;
      fadeLeftPos = outer.fadeLeftPos;
      outerFadeCount = outer.outerFadeCount;
      for (let i = 0; i < outerFadeCount * 4; i++) {
        res.outerFadeBounds[i] = outer.outerFadeBounds[i]!;
        res.outerFadeWidths[i] = outer.outerFadeWidths[i]!;
      }
    }
    if (outer.x > left) {
      left = outer.x;
      rTL = outer.rTL;
      rBL = outer.rBL;
    } else if (outer.x === left) {
      rTL = Math.max(rTL, outer.rTL);
      rBL = Math.max(rBL, outer.rBL);
    }
    if (oRight < right) {
      right = oRight;
      rTR = outer.rTR;
      rBR = outer.rBR;
    } else if (oRight === right) {
      rTR = Math.max(rTR, outer.rTR);
      rBR = Math.max(rBR, outer.rBR);
    }
    if (outer.y > top) {
      top = outer.y;
      rTL = outer.rTL;
      rTR = outer.rTR;
    } else if (outer.y === top) {
      rTL = Math.max(rTL, outer.rTL);
      rTR = Math.max(rTR, outer.rTR);
    }
    if (oBottom < bottom) {
      bottom = oBottom;
      rBL = outer.rBL;
      rBR = outer.rBR;
    } else if (oBottom === bottom) {
      rBL = Math.max(rBL, outer.rBL);
      rBR = Math.max(rBR, outer.rBR);
    }
  }
  res.x = left;
  res.y = top;
  res.w = Math.max(0, right - left);
  res.h = Math.max(0, bottom - top);
  res.rTL = rTL;
  res.rTR = rTR;
  res.rBR = rBR;
  res.rBL = rBL;
  res.fadeTop = fadeTop;
  res.fadeRight = fadeRight;
  res.fadeBottom = fadeBottom;
  res.fadeLeft = fadeLeft;
  res.fadeTopPos = fadeTopPos;
  res.fadeRightPos = fadeRightPos;
  res.fadeBottomPos = fadeBottomPos;
  res.fadeLeftPos = fadeLeftPos;
  res.outerFadeCount = outerFadeCount;
  return res;
}

/** Writes resolved clip rect/radii (`rectAt..+7`), edge fades (`fadeAt..+3`), and optional fade anchors (`fadeBoundsAt..+3`). */
export function writeUiClipAttributes(
  activeClip: UiClipState | undefined,
  tick: number,
  floats: Float32Array,
  rectAt: number,
  fadeAt: number,
  fadeBoundsAt?: number,
): void {
  if (activeClip) {
    const c = resolveUiClip(activeClip, tick);
    floats[rectAt] = c.x;
    floats[rectAt + 1] = c.y;
    floats[rectAt + 2] = c.w;
    floats[rectAt + 3] = c.h;
    floats[rectAt + 4] = c.rTL;
    floats[rectAt + 5] = c.rTR;
    floats[rectAt + 6] = c.rBR;
    floats[rectAt + 7] = c.rBL;
    floats[fadeAt] = c.fadeTop;
    floats[fadeAt + 1] = c.fadeRight;
    floats[fadeAt + 2] = c.fadeBottom;
    floats[fadeAt + 3] = c.fadeLeft;
    if (fadeBoundsAt !== undefined) {
      floats[fadeBoundsAt] = c.fadeTopPos;
      floats[fadeBoundsAt + 1] = c.fadeRightPos;
      floats[fadeBoundsAt + 2] = c.fadeBottomPos;
      floats[fadeBoundsAt + 3] = c.fadeLeftPos;
    }
  } else {
    floats[rectAt] = -1e6;
    floats[rectAt + 1] = -1e6;
    floats[rectAt + 2] = 2e6;
    floats[rectAt + 3] = 2e6;
    floats[rectAt + 4] = 0;
    floats[rectAt + 5] = 0;
    floats[rectAt + 6] = 0;
    floats[rectAt + 7] = 0;
    floats[fadeAt] = 0;
    floats[fadeAt + 1] = 0;
    floats[fadeAt + 2] = 0;
    floats[fadeAt + 3] = 0;
    if (fadeBoundsAt !== undefined) {
      floats[fadeBoundsAt] = -1e6;
      floats[fadeBoundsAt + 1] = 1e6;
      floats[fadeBoundsAt + 2] = 1e6;
      floats[fadeBoundsAt + 3] = -1e6;
    }
  }
}

/** Packs straight `[r, g, b, a]` (`0..255`, `0..1`) multiplied by `groupColorAlpha` (`0xAABBGGRR`) into `0xAABBGGRR`. */
export function packColorWithGroup(rgba: Rgba, groupColorAlpha: number): number {
  const ga = ((groupColorAlpha >>> 24) & 0xff) / 255;
  const gb = ((groupColorAlpha >>> 16) & 0xff) / 255;
  const gg = ((groupColorAlpha >>> 8) & 0xff) / 255;
  const gr = (groupColorAlpha & 0xff) / 255;
  const r = Math.max(0, Math.min(255, Math.round(rgba[0] * gr)));
  const g = Math.max(0, Math.min(255, Math.round(rgba[1] * gg)));
  const b = Math.max(0, Math.min(255, Math.round(rgba[2] * gb)));
  const a = Math.max(0, Math.min(255, Math.round(rgba[3] * ga * 255)));
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

export { clampCornerRadii };

const srgbToLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;

/** Converts sRGB `[0..255, 0..1]` to premultiplied Oklab `(L*a, A*a, B*a, a)` for band-free interpolation. */
export function srgbToOklabPremul(rgba: Rgba): readonly [number, number, number, number] {
  const a = Math.max(0, Math.min(1, rgba[3]));
  if (a === 0) return [0, 0, 0, 0];
  const r = srgbToLinear(Math.max(0, Math.min(1, rgba[0] / 255)));
  const g = srgbToLinear(Math.max(0, Math.min(1, rgba[1] / 255)));
  const b = srgbToLinear(Math.max(0, Math.min(1, rgba[2] / 255)));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L * a, A * a, B * a, a];
}

/** One instanced analytic SDF primitive in the UI tree. */
export class UiSdfNode extends ViewContainer {
  override readonly renderPipeId = NAME;
  readonly batched = false;
  kind: UiSdfKind = UI_SDF_KIND.box;
  flash = 0;
  quadX = 0;
  quadY = 0;
  quadW = 0;
  quadH = 0;
  boxW = 0;
  boxH = 0;
  rTL = 0;
  rTR = 0;
  rBR = 0;
  rBL = 0;
  bTop = 0;
  bRight = 0;
  bBottom = 0;
  bLeft = 0;
  fillColor: Rgba = [0, 0, 0, 0];
  borderColor: Rgba = [0, 0, 0, 0];
  gradient: ResolvedGradient | undefined;
  icon: IconShape | undefined;
  /** Shadow / outline / icon scalar params. */
  param0 = 0;
  param1 = 0;
  param2 = 0;
  param3 = 0;
  extra0 = 0;
  extra1 = 0;
  extra2 = 0;
  extra3 = 0;
  activeClip: UiClipState | undefined;
  run: UiSdfRun | undefined;

  constructor(label = "sdf") {
    super({ label });
  }

  setQuadBounds(x: number, y: number, width: number, height: number): boolean {
    if (x === this.quadX && y === this.quadY && width === this.quadW && height === this.quadH)
      return false;
    this.quadX = x;
    this.quadY = y;
    this.quadW = width;
    this.quadH = height;
    this.onViewUpdate();
    return true;
  }

  protected override updateBounds(): void {
    this._bounds.set(this.quadX, this.quadY, this.quadX + this.quadW, this.quadY + this.quadH);
  }
}

interface UiSdfSlice {
  start: number;
  count: number;
  chunkIndex: number;
  fadeIndex: number;
}

class UiSdfRun implements Instruction {
  readonly renderPipeId = NAME;
  readonly canBundle = false;
  readonly nodes: UiSdfNode[] = [];
  groupBlendMode: BLEND_MODES = "normal";
  first = 0;
  /** Chunk range in `auxData` & instance buffer populated by `prepare()`. */
  readonly slices: UiSdfSlice[] = [];
  sliceCount = 0;

  constructor(readonly list: InstructionSet) {}

  begin(node: UiSdfNode): void {
    this.nodes.length = 0;
    this.sliceCount = 0;
    this.groupBlendMode = node.groupBlendMode;
  }

  pushSlice(start: number, count: number, chunkIndex: number, fadeIndex: number): void {
    const slot = this.slices[this.sliceCount];
    if (slot) {
      slot.start = start;
      slot.count = count;
      slot.chunkIndex = chunkIndex;
      slot.fadeIndex = fadeIndex;
    } else {
      this.slices.push({ start, count, chunkIndex, fadeIndex });
    }
    this.sliceCount++;
  }

  takes(node: UiSdfNode): boolean {
    return node.groupBlendMode === this.groupBlendMode;
  }

  add(node: UiSdfNode): void {
    this.nodes.push(node);
    node.run = this;
  }
}

interface AuxChunk {
  readonly ubo: UniformGroup;
  readonly auxFloats: Float32Array;
  auxCursor: number;
  readonly gradMap: Map<ResolvedGradient, number>;
  readonly iconMap: Map<IconShape, number>;
}

/** Instanced GPU analytic SDF pipe replacing `ShapeAtlas` box/ring/shadow/icon rasterization. */
export class UiSdfPipe implements RenderPipe<UiSdfNode> {
  static extension = {
    type: [ExtensionType.WebGLPipes, ExtensionType.WebGPUPipes],
    name: NAME,
  } as const;

  private readonly state = State.for2d();
  private readonly quads: QuadInstances;
  private readonly chunks: AuxChunk[] = [];
  private readonly fades = new UiClipFadePool();
  private readonly shader: Shader;
  private floats = new Float32Array(0);
  private colors = new Uint32Array(0);
  private count = 0;
  private preparedTick = -1;
  private preparedList: InstructionSet | undefined;

  constructor(private readonly renderer: Renderer) {
    this.quads = quadInstances(UI_SDF_LAYOUT);
    const aux0 = this.createChunk();
    this.chunks.push(aux0);
    this.shader = new Shader({
      ...uiSdfPrograms(),
      resources: {
        uiSdfAux: aux0.ubo,
        uiClipFades: this.fades.at(0),
      },
    });
    renderer.runners.renderEnd.add(this);
  }

  renderEnd(): void {
    this.count = 0;
    this.preparedTick = -1;
    this.preparedList = undefined;
    for (const chunk of this.chunks) {
      chunk.auxCursor = 0;
      chunk.gradMap.clear();
      chunk.iconMap.clear();
    }
  }

  addRenderable(node: UiSdfNode, instructions: InstructionSet): void {
    if (node.quadW <= 0 || node.quadH <= 0) return;
    this.renderer.renderPipes.batch.break(instructions);
    const at = instructions.instructionSize;
    const last = at > 0 ? instructions.instructions[at - 1] : undefined;
    if (last instanceof UiSdfRun && last.takes(node)) {
      last.add(node);
      return;
    }
    const old = instructions.instructions[at];
    const run = old instanceof UiSdfRun ? old : new UiSdfRun(instructions);
    run.begin(node);
    run.add(node);
    instructions.add(run);
  }

  updateRenderable(): void {}

  validateRenderable(node: UiSdfNode): boolean {
    return node.run?.takes(node) !== true;
  }

  execute(run: UiSdfRun): void {
    const { renderer } = this;
    if (this.preparedTick !== renderer.tick || this.preparedList !== run.list) {
      this.preparedTick = renderer.tick;
      this.preparedList = run.list;
      this.prepare(run.list);
    }
    if (run.nodes.length === 0) return;
    const { shader, state, quads } = this;
    const { geometry } = quads;
    state.blendMode = run.groupBlendMode === "inherit" ? "normal" : run.groupBlendMode;
    const { bindGroup } = renderer.globalUniforms;
    const diag = activeDiagnostic(renderer);

    if (renderer.name === "webgpu") {
      for (let i = 0; i < run.sliceCount; i++) {
        const slice = run.slices[i]!;
        const chunk = this.chunks[slice.chunkIndex]!;
        shader.resources.uiSdfAux = chunk.ubo;
        shader.resources.uiClipFades = this.fades.at(slice.fadeIndex);
        shader.groups[0] = bindGroup;
        diag?.onUiSdfExecute(slice.count, state.blendMode);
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
    for (let i = 0; i < run.sliceCount; i++) {
      const slice = run.slices[i]!;
      const chunk = this.chunks[slice.chunkIndex]!;
      shader.resources.uiSdfAux = chunk.ubo;
      shader.resources.uiClipFades = this.fades.at(slice.fadeIndex);
      diag?.onUiSdfExecute(slice.count, state.blendMode);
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
    for (const chunk of this.chunks) chunk.ubo.buffer?.destroy();
    this.chunks.length = 0;
    this.fades.destroy();
  }

  private createChunk(): AuxChunk {
    const ubo = new UniformGroup(uiSdfAuxUniforms(), { ubo: true, isStatic: true });
    return {
      ubo,
      auxFloats: ubo.uniforms.uAuxData as Float32Array,
      auxCursor: 0,
      gradMap: new Map(),
      iconMap: new Map(),
    };
  }

  private chunkAt(index: number): AuxChunk {
    while (this.chunks.length <= index) this.chunks.push(this.createChunk());
    return this.chunks[index]!;
  }

  private ensureCapacity(totalInstances: number): void {
    const needed = totalInstances * this.quads.words;
    if (needed <= this.floats.length) return;
    this.floats = new Float32Array(Math.max(needed, FIRST_ROOM * this.quads.words) * 2);
    this.colors = new Uint32Array(this.floats.buffer);
    this.quads.buffer.data = this.floats;
  }

  private prepare({ instructions, instructionSize }: InstructionSet): void {
    this.count = 0;
    this.fades.beginFrame();
    for (const chunk of this.chunks) {
      chunk.auxCursor = 0;
      chunk.gradMap.clear();
      chunk.iconMap.clear();
    }
    let total = 0;
    for (let i = 0; i < instructionSize; i++) {
      const run = instructions[i];
      if (run instanceof UiSdfRun) total += run.nodes.length;
    }
    if (total === 0) return;
    this.ensureCapacity(total);

    let chunkIndex = 0;
    let chunkInstances = 0;
    let chunk = this.chunkAt(0);
    const tick = this.renderer.tick;

    for (let i = 0; i < instructionSize; i++) {
      const run = instructions[i];
      if (!(run instanceof UiSdfRun)) continue;
      run.sliceCount = 0;
      run.first = this.count;
      let sliceStart = this.count;
      let sliceCount = 0;
      let currentFadeIndex = 0;

      for (let j = 0; j < run.nodes.length; j++) {
        const node = run.nodes[j]!;
        const nextFadeIndex = this.fades.acquire(node.activeClip, tick);
        const iconSegs =
          node.kind === UI_SDF_KIND.icon && node.icon ? countIconSegments(node.icon) : 0;
        const neededAux = this.auxVectorsFor(node, chunk, iconSegs);
        const chunkOverflow =
          chunkInstances >= UI_SDF_MAX_CHUNK_INSTANCES ||
          (neededAux > 0 && chunk.auxCursor + neededAux > UI_SDF_UBO_VECTORS);
        if (chunkOverflow || (sliceCount > 0 && nextFadeIndex !== currentFadeIndex)) {
          if (sliceCount > 0) {
            run.pushSlice(sliceStart, sliceCount, chunkIndex, currentFadeIndex);
          }
          if (chunkOverflow) {
            chunkIndex++;
            chunkInstances = 0;
            chunk = this.chunkAt(chunkIndex);
          }
          sliceStart = this.count;
          sliceCount = 0;
        }
        currentFadeIndex = nextFadeIndex;
        const auxOffset = this.writeAux(node, chunk);
        this.writeInstance(node, this.count, auxOffset, tick, iconSegs);
        this.count++;
        chunkInstances++;
        sliceCount++;
      }
      if (sliceCount > 0) {
        run.pushSlice(sliceStart, sliceCount, chunkIndex, currentFadeIndex);
      }
    }

    this.quads.buffer.update(this.count * this.quads.words * 4);
    this.fades.flush();
    for (let c = 0; c <= chunkIndex; c++) {
      const ch = this.chunks[c]!;
      if (ch.auxCursor > 0) ch.ubo.update();
    }
  }

  private auxVectorsFor(node: UiSdfNode, chunk: AuxChunk, iconSegs: number): number {
    if (node.kind === UI_SDF_KIND.box && node.gradient) {
      if (node.gradient.stops.length > MAX_GRADIENT_STOPS) {
        throw new Error(
          `[render-pixi] UiSdfPipe gradient supports at most ${MAX_GRADIENT_STOPS} stops, got ${node.gradient.stops.length}`,
        );
      }
      if (chunk.gradMap.has(node.gradient)) return 0;
      return node.gradient.stops.length * 2;
    }
    if (node.kind === UI_SDF_KIND.icon && node.icon) {
      if (iconSegs > MAX_ICON_STROKES) {
        throw new Error(
          `[render-pixi] UiSdfPipe icon supports at most ${MAX_ICON_STROKES} stroke segments, got ${iconSegs}`,
        );
      }
      if (chunk.iconMap.has(node.icon)) return 0;
      return iconSegs;
    }
    return 0;
  }

  private writeAux(node: UiSdfNode, chunk: AuxChunk): number {
    if (node.kind === UI_SDF_KIND.box && node.gradient) {
      const grad = node.gradient;
      const existing = chunk.gradMap.get(grad);
      if (existing !== undefined) return existing;
      const offset = chunk.auxCursor;
      const count = grad.stops.length;
      const isOklab = grad.space === "oklab";
      for (let i = 0; i < count; i++) {
        const stop = grad.stops[i]!;
        const fAt = (offset + i * 2) * 4;
        if (isOklab) {
          const [L, A, B, a] = srgbToOklabPremul(stop.color);
          chunk.auxFloats[fAt] = L;
          chunk.auxFloats[fAt + 1] = A;
          chunk.auxFloats[fAt + 2] = B;
          chunk.auxFloats[fAt + 3] = a;
        } else {
          const a = Math.max(0, Math.min(1, stop.color[3]));
          chunk.auxFloats[fAt] = (stop.color[0] / 255) * a;
          chunk.auxFloats[fAt + 1] = (stop.color[1] / 255) * a;
          chunk.auxFloats[fAt + 2] = (stop.color[2] / 255) * a;
          chunk.auxFloats[fAt + 3] = a;
        }
        chunk.auxFloats[fAt + 4] = stop.at;
        chunk.auxFloats[fAt + 5] = 0;
        chunk.auxFloats[fAt + 6] = 0;
        chunk.auxFloats[fAt + 7] = 0;
      }
      chunk.auxCursor += count * 2;
      chunk.gradMap.set(grad, offset);
      return offset;
    }
    if (node.kind === UI_SDF_KIND.icon && node.icon) {
      const existing = chunk.iconMap.get(node.icon);
      if (existing !== undefined) return existing;
      const offset = chunk.auxCursor;
      let segs = 0;
      for (const s of node.icon.strokes) {
        for (let i = 0; i + 3 < s.length; i += 2) {
          const fAt = (offset + segs) * 4;
          chunk.auxFloats[fAt] = s[i] as number;
          chunk.auxFloats[fAt + 1] = s[i + 1] as number;
          chunk.auxFloats[fAt + 2] = s[i + 2] as number;
          chunk.auxFloats[fAt + 3] = s[i + 3] as number;
          segs++;
        }
      }
      chunk.auxCursor += segs;
      chunk.iconMap.set(node.icon, offset);
      return offset;
    }
    return -1;
  }

  private writeInstance(
    node: UiSdfNode,
    index: number,
    auxOffset: number,
    tick: number,
    iconSegs: number,
  ): void {
    const { floats, colors } = this;
    const at = index * this.quads.words;
    const gt = node.groupTransform;
    const { quadX, quadY, quadW, quadH } = node;
    floats[at] = gt.a * quadW;
    floats[at + 1] = gt.b * quadW;
    floats[at + 2] = gt.c * quadH;
    floats[at + 3] = gt.d * quadH;
    floats[at + 4] = gt.tx + gt.a * quadX + gt.c * quadY;
    floats[at + 5] = gt.ty + gt.b * quadX + gt.d * quadY;
    floats[at + 6] = quadX;
    floats[at + 7] = quadY;
    floats[at + 8] = quadW;
    floats[at + 9] = quadH;
    floats[at + 10] = node.boxW;
    floats[at + 11] = node.boxH;
    floats[at + 12] = node.rTL;
    floats[at + 13] = node.rTR;
    floats[at + 14] = node.rBR;
    floats[at + 15] = node.rBL;
    floats[at + 16] = node.bTop;
    floats[at + 17] = node.bRight;
    floats[at + 18] = node.bBottom;
    floats[at + 19] = node.bLeft;

    const gca = node.groupColorAlpha;
    colors[at + 20] =
      node.kind === UI_SDF_KIND.box && node.gradient
        ? packColorWithGroup(WHITE_RGBA, gca)
        : packColorWithGroup(node.fillColor, gca);
    colors[at + 21] = packColorWithGroup(node.borderColor, gca);
    colors[at + 22] = node.flash;

    writeUiClipAttributes(node.activeClip, tick, floats, at + 23, at + 39, at + 43);

    floats[at + 31] = node.kind;
    if (node.kind === UI_SDF_KIND.box) {
      const grad = node.gradient;
      if (grad && grad.stops.length > 0 && auxOffset >= 0) {
        const gKind = grad.kind === "linear" ? 0 : grad.kind === "radial" ? 1 : 2;
        const gSpace = grad.space === "oklab" ? 0 : 1;
        floats[at + 32] = auxOffset;
        floats[at + 33] = grad.stops.length;
        floats[at + 34] = gKind | (gSpace << 2);
        if (grad.kind === "linear") {
          floats[at + 35] = Math.sin(grad.angle);
          floats[at + 36] = -Math.cos(grad.angle);
          floats[at + 37] = 0;
          floats[at + 38] = 0;
        } else if (grad.kind === "radial") {
          floats[at + 35] = grad.centerX;
          floats[at + 36] = grad.centerY;
          floats[at + 37] = grad.radiusX;
          floats[at + 38] = grad.radiusY;
        } else {
          floats[at + 35] = grad.centerX;
          floats[at + 36] = grad.centerY;
          floats[at + 37] = grad.angle;
          floats[at + 38] = 0;
        }
      } else {
        floats[at + 32] = -1;
        floats[at + 33] = 0;
        floats[at + 34] = 0;
        floats[at + 35] = 0;
        floats[at + 36] = 0;
        floats[at + 37] = 0;
        floats[at + 38] = 0;
      }
    } else if (node.kind === UI_SDF_KIND.icon) {
      floats[at + 32] = auxOffset;
      floats[at + 33] = iconSegs;
      floats[at + 34] = node.icon?.width ?? 2.5;
      floats[at + 35] = node.extra0;
      floats[at + 36] = node.extra1;
      floats[at + 37] = node.extra2;
      floats[at + 38] = 0;
    } else {
      floats[at + 32] = node.param1;
      floats[at + 33] = node.param2;
      floats[at + 34] = node.param3;
      floats[at + 35] = node.extra0;
      floats[at + 36] = node.extra1;
      floats[at + 37] = node.extra2;
      floats[at + 38] = node.extra3;
    }
  }
}

extensions.add(UiSdfPipe);
