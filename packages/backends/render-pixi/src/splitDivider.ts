import {
  validateSplitDividerConfig,
  type RenderFeature,
  type SplitDividerConfig,
  type SplitDividerSegment,
} from "@takten/render";
import { Container, Sprite, Texture, type Renderer } from "pixi.js";

const DEFAULT_THICKNESS = 2;
const DEFAULT_COLOR = 0x000000;
const DEFAULT_ALPHA = 1;

export interface SplitDividerQuad {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  readonly anchorY: number;
  readonly color: number;
  readonly alpha: number;
}

export interface SplitDividerFeature extends RenderFeature {
  destroy(): void;
}

/** Makes Pixi collect draw calls again when a container is drawn onto a new renderer. */
export function forgetDrawCalls(c: Container): void {
  if (c.renderGroup) c.renderGroup.structureDidChange = true;
  for (const child of c.children) forgetDrawCalls(child);
}

function clampInt(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function toEndpoints(seg: SplitDividerSegment): {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
} {
  if ("orientation" in seg) {
    const start = seg.start ?? 0;
    const end = seg.end ?? 1;
    return seg.orientation === "vertical"
      ? { x1: seg.position, y1: start, x2: seg.position, y2: end }
      : { x1: start, y1: seg.position, x2: end, y2: seg.position };
  }
  return seg;
}

function pushAxisAlignedQuad(
  out: SplitDividerQuad[],
  vertical: boolean,
  normPos: number,
  normSpanA: number,
  normSpanB: number,
  targetW: number,
  targetH: number,
  thickPx: number,
  halfBefore: number,
  pixelRatio: number,
  color: number,
  alpha: number,
): void {
  const posTarget = vertical ? targetW : targetH;
  const spanTarget = vertical ? targetH : targetW;
  const centerPx = Math.round(normPos * posTarget);
  const rawPos0 = centerPx - halfBefore;
  const pos0 = clampInt(rawPos0, 0, posTarget);
  const pos1 = clampInt(rawPos0 + thickPx, 0, posTarget);
  const span0 = clampInt(Math.round(Math.min(normSpanA, normSpanB) * spanTarget), 0, spanTarget);
  const span1 = clampInt(Math.round(Math.max(normSpanA, normSpanB) * spanTarget), 0, spanTarget);
  if (pos1 <= pos0 || span1 <= span0) return;

  const px0 = vertical ? pos0 : span0;
  const py0 = vertical ? span0 : pos0;
  const pxW = vertical ? pos1 - pos0 : span1 - span0;
  const pyH = vertical ? span1 - span0 : pos1 - pos0;
  out.push({
    x: px0 / pixelRatio || 0,
    y: py0 / pixelRatio || 0,
    width: pxW / pixelRatio || 0,
    height: pyH / pixelRatio || 0,
    rotation: 0,
    anchorY: 0,
    color,
    alpha,
  });
}

/**
 * Computes physical-pixel-aligned screen-space divider quads in logical canvas coordinates
 * without allocating any RenderTextures.
 */
export function computeSplitDividerQuads(
  config: SplitDividerConfig,
  canvasWidth: number,
  canvasHeight: number,
  pixelRatio: number,
  out: SplitDividerQuad[] = [],
): SplitDividerQuad[] {
  out.length = 0;
  validateSplitDividerConfig(config);
  if (!Number.isFinite(canvasWidth) || !(canvasWidth > 0)) {
    throw new Error(`[render-pixi] splitDividers canvasWidth must be > 0, got ${canvasWidth}`);
  }
  if (!Number.isFinite(canvasHeight) || !(canvasHeight > 0)) {
    throw new Error(`[render-pixi] splitDividers canvasHeight must be > 0, got ${canvasHeight}`);
  }
  if (!Number.isFinite(pixelRatio) || !(pixelRatio > 0)) {
    throw new Error(`[render-pixi] splitDividers pixelRatio must be > 0, got ${pixelRatio}`);
  }

  const thickness = config.thickness ?? DEFAULT_THICKNESS;
  const unit = config.unit ?? "logical";
  const color = config.color ?? DEFAULT_COLOR;
  const alpha = config.alpha ?? DEFAULT_ALPHA;
  if (thickness <= 0 || alpha <= 0 || config.segments.length === 0) return out;

  const targetW = Math.max(1, Math.round(canvasWidth * pixelRatio));
  const targetH = Math.max(1, Math.round(canvasHeight * pixelRatio));
  const rawThickPx = unit === "physical" ? thickness : thickness * pixelRatio;
  const thickPx = Math.max(1, Math.round(rawThickPx));
  const halfBefore = Math.floor(thickPx / 2);

  for (let i = 0; i < config.segments.length; i++) {
    const { x1, y1, x2, y2 } = toEndpoints(config.segments[i]!);
    if (x1 === x2 && y1 === y2) continue;

    if (x1 === x2) {
      pushAxisAlignedQuad(
        out,
        true,
        x1,
        y1,
        y2,
        targetW,
        targetH,
        thickPx,
        halfBefore,
        pixelRatio,
        color,
        alpha,
      );
      continue;
    }

    if (y1 === y2) {
      pushAxisAlignedQuad(
        out,
        false,
        y1,
        x1,
        x2,
        targetW,
        targetH,
        thickPx,
        halfBefore,
        pixelRatio,
        color,
        alpha,
      );
      continue;
    }

    const p1x = x1 * targetW;
    const p1y = y1 * targetH;
    const dx = x2 * targetW - p1x;
    const dy = y2 * targetH - p1y;
    const lenPx = Math.hypot(dx, dy);
    if (!(lenPx > 0)) continue;
    out.push({
      x: p1x / pixelRatio || 0,
      y: p1y / pixelRatio || 0,
      width: lenPx / pixelRatio || 0,
      height: thickPx / pixelRatio || 0,
      rotation: Math.atan2(dy, dx) || 0,
      anchorY: 0.5,
      color,
      alpha,
    });
  }

  return out;
}

/**
 * Lightweight screen-space split-screen divider overlay backed by pooled `Texture.WHITE` sprites.
 * Uses zero extra RenderTextures and zero steady-state allocations.
 */
export class SplitDividerOverlay {
  readonly container = new Container({ label: "splitDividers" });
  private readonly sprites: Sprite[] = [];
  private readonly quadsScratch: SplitDividerQuad[] = [];
  private lastRenderer: Renderer | undefined;

  update(
    config: SplitDividerConfig | undefined,
    canvasWidth: number,
    canvasHeight: number,
    pixelRatio: number,
  ): boolean {
    if (!config) {
      this.hideAll();
      return false;
    }
    const quads = computeSplitDividerQuads(
      config,
      canvasWidth,
      canvasHeight,
      pixelRatio,
      this.quadsScratch,
    );
    for (let i = 0; i < quads.length; i++) {
      const quad = quads[i]!;
      let sprite = this.sprites[i];
      if (!sprite) {
        sprite = new Sprite(Texture.WHITE);
        this.sprites.push(sprite);
        this.container.addChild(sprite);
      }
      sprite.visible = true;
      sprite.anchor.set(0, quad.anchorY);
      sprite.position.set(quad.x, quad.y);
      sprite.rotation = quad.rotation;
      sprite.setSize(quad.width, quad.height);
      sprite.tint = quad.color;
      sprite.alpha = quad.alpha;
    }
    for (let i = quads.length; i < this.sprites.length; i++) {
      this.sprites[i]!.visible = false;
    }
    return quads.length > 0;
  }

  draw(renderer: Renderer, target?: Texture): void {
    if (this.lastRenderer !== undefined && this.lastRenderer !== renderer) {
      forgetDrawCalls(this.container);
    }
    this.lastRenderer = renderer;
    renderer.render({
      container: this.container,
      clear: false,
      ...(target ? { target } : {}),
    });
  }

  private hideAll(): void {
    for (let i = 0; i < this.sprites.length; i++) {
      this.sprites[i]!.visible = false;
    }
  }

  destroy(): void {
    this.container.destroy({ children: true });
    this.sprites.length = 0;
    this.lastRenderer = undefined;
  }
}

/**
 * Creates a screen-scoped `afterUI` `RenderFeature` that renders split-screen dividers
 * directly onto the output target without allocating any full-resolution RenderTextures.
 */
export function createSplitDividerFeature(
  rendererOrGetter: Renderer | (() => Renderer | undefined),
  configOrGetter: SplitDividerConfig | (() => SplitDividerConfig | undefined),
  id = "split-divider",
): SplitDividerFeature {
  if (typeof configOrGetter !== "function") {
    validateSplitDividerConfig(configOrGetter);
  }
  const resolveRenderer =
    typeof rendererOrGetter === "function" ? rendererOrGetter : () => rendererOrGetter;
  const resolveConfig =
    typeof configOrGetter === "function" ? configOrGetter : () => configOrGetter;
  let overlay: SplitDividerOverlay | undefined;

  const destroy = () => {
    overlay?.destroy();
    overlay = undefined;
  };

  return {
    id,
    hook: "afterUI",
    postScope: "screen",
    isActive() {
      const cfg = resolveConfig();
      if (!cfg) return false;
      validateSplitDividerConfig(cfg);
      const thickness = cfg.thickness ?? DEFAULT_THICKNESS;
      const alpha = cfg.alpha ?? DEFAULT_ALPHA;
      return cfg.segments.length > 0 && thickness > 0 && alpha > 0;
    },
    record(builder, ctx) {
      builder.declarePass({
        name: "splitDividers",
        reads: [ctx.outputTarget],
        writes: [ctx.outputTarget],
        execute(passCtx) {
          const renderer = resolveRenderer();
          const cfg = resolveConfig();
          if (!renderer || !cfg) return;
          overlay ??= new SplitDividerOverlay();
          if (!overlay.update(cfg, ctx.width, ctx.height, ctx.pixelRatio)) return;
          overlay.draw(renderer, passCtx.texture<Texture>(ctx.outputTarget));
        },
      });
    },
    dispose: destroy,
    destroy,
  };
}
