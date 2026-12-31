import type { ShaderDef } from "@takten/render";
import {
  Mesh,
  Sprite,
  Texture,
  type BLEND_MODES,
  type Container,
  type InstructionSet,
  type MeshGeometry,
  type Renderer,
  type RenderLayer,
  type RenderPipe,
  type Shader,
} from "pixi.js";

/** Takes uvs that leave the picture back into it, by a `TextureWrap` per axis in `uWrap`. */
export const WRAP_CODE = `
vec2 wrapped(vec2 p) {
  vec2 uv = mix(p, fract(p), vec2(equal(uWrap, vec2(1.0))));
  return mix(uv, 1.0 - abs(mod(p, 2.0) - 1.0), vec2(equal(uWrap, vec2(2.0))));
}`;

/** Encodes trimmed-side UV cutoffs (`[left, top, right, bottom]`); untrimmed sides stay `±1e9` so clamping is preserved. */
export function writeTrimBounds(texture: Texture, out: Float32Array, offset = 0): void {
  const { trim, orig } = texture;
  const w = orig.width;
  const h = orig.height;
  if (!trim || w <= 0 || h <= 0) {
    out[offset] = -1e9;
    out[offset + 1] = -1e9;
    out[offset + 2] = 1e9;
    out[offset + 3] = 1e9;
    return;
  }
  out[offset] = trim.x > 0 ? trim.x / w : -1e9;
  out[offset + 1] = trim.y > 0 ? trim.y / h : -1e9;
  out[offset + 2] = trim.x + trim.width < w ? (trim.x + trim.width) / w : 1e9;
  out[offset + 3] = trim.y + trim.height < h ? (trim.y + trim.height) / h : 1e9;
}

import type { Cut } from "./cut";

/** 0xRRGGBBAA to the 0xAABBGGRR of Pixi's vertex colours, which are not premultiplied, and back. */
export const swapBytes = (c: number): number =>
  ((c << 24) | ((c & 0xff00) << 8) | ((c >>> 8) & 0xff00) | (c >>> 24)) >>> 0;

/** What an object can tell the batcher besides its colour. */
export interface BatchEffects {
  /** 0xAABBGGRR. Its alpha is how much of the picture's colour it replaces. */
  flash: number;
  /** Adds to what is behind it without a blend mode of its own, so the batch goes on. */
  additive: boolean;
  /** Sample the sprite's outline at the pixel centre after rasterization. */
  spriteOutline?: boolean;
  /** Only for meshes of upright quads. */
  cut?: Cut | undefined;
}

export const NO_EFFECTS: Readonly<BatchEffects> = { flash: 0, additive: false };

type BatchNode = Container & BatchEffects;

/** What can flash: batched objects, and meshes whose own shader reads it. */
export type FlashingNode = Container & Pick<BatchEffects, "flash">;

export const canFlash = (node: Container): node is FlashingNode => "flash" in node;

/** Pixi packs the vertices of an object again after `_onUpdate`. */
export function setFlash(node: FlashingNode, flash: number): void {
  if (node.flash === flash) return;
  node.flash = flash;
  node._onUpdate();
}

/** For any batched mesh. Call it with `changed` when the window itself is another size. */
export function setCut(node: Container, cut: Cut | undefined, changed = false): void {
  const target = node as Container & Partial<BatchEffects>;
  if (target.cut === cut && !changed) return;
  target.cut = cut;
  target.flash ??= 0;
  target.additive ??= false;
  node._onUpdate();
}

function setAdditive(node: BatchNode, additive: boolean): void {
  if (node.additive === additive) return;
  node.additive = additive;
  node._onUpdate();
}

export class BatchSprite extends Sprite implements BatchEffects {
  flash = 0;
  additive = false;
  private blend: BLEND_MODES = "inherit";

  override get blendMode(): BLEND_MODES {
    return this.blend;
  }

  override set blendMode(value: BLEND_MODES) {
    // Syncs write it every frame, and writing a property of `super` is slow.
    if (value === this.blend) return;
    this.blend = value;
    setAdditive(this, value === "add");
    super.blendMode = this.additive ? "normal" : value;
  }
}

/** A mesh that can have a colour per vertex and is batched like any other. Set its blend mode after its shader. */
export class ColorMesh extends Mesh<MeshGeometry, Shader> implements BatchEffects {
  override renderPipeId: string = "mesh";
  spriteOutline = false;
  flash = 0;
  additive = false;
  /** `TextureWrap`s. Other than 0, it shows its texture more than once, which only its own shader can. */
  wrapX = 0;
  wrapY = 0;
  /** Entity ID and custom shader metadata for on-demand frame diagnostics (zero allocation in steady state). */
  ownerEntity = 0;
  ownerWorld?: "game" | "presentation";
  textureHandle?: number;
  customShaderDef: ShaderDef | undefined;
  /** Runs during `UiClipMeshPipe.execute` after `updateRenderGroupTransforms`, keeping clip uniforms frame-accurate. */
  onUiClipExecute: ((tick: number) => void) | undefined;
  /** 0xAABBGGRR. */
  private abgr: Uint32Array | undefined;
  private blend: BLEND_MODES = "inherit";

  override get blendMode(): BLEND_MODES {
    return this.blend;
  }

  override set blendMode(value: BLEND_MODES) {
    const additive = value === "add" && this.batched;
    if (value === this.blend && additive === this.additive) return;
    this.blend = value;
    setAdditive(this, additive);
    super.blendMode = this.additive ? "normal" : value;
  }

  /**
   * Pixi skips `validateRenderables` when `structureDidChange` is already set (e.g. `visible: false -> true`).
   * Sync any drifted `meshData.batched` entry before instruction collection so shader/pipe transitions never
   * reuse a stale cached batch classification.
   */
  override collectRenderablesSimple(
    instructionSet: InstructionSet,
    renderer: Renderer,
    currentLayer: RenderLayer,
  ): void {
    const gpuEntry = (
      this as unknown as {
        readonly _gpuData?: Record<number, { readonly meshData?: { batched: boolean } }>;
      }
    )._gpuData?.[renderer.uid];
    if (gpuEntry?.meshData && gpuEntry.meshData.batched !== this.batched) {
      const meshPipe = (
        renderer.renderPipes as unknown as { readonly mesh?: RenderPipe<Mesh> } | undefined
      )?.mesh;
      meshPipe?.validateRenderable?.(this as unknown as Mesh);
    }
    super.collectRenderablesSimple(instructionSet, renderer, currentLayer);
  }

  /** 0xRRGGBBAA per vertex. */
  setVertexColors(colors: Uint32Array | undefined): void {
    if (!colors) {
      this.abgr = undefined;
      return;
    }
    if (this.abgr?.length !== colors.length) this.abgr = new Uint32Array(colors.length);
    for (let i = 0; i < colors.length; i++) this.abgr[i] = swapBytes(colors[i] as number);
  }

  static colorsOf(element: object): Uint32Array | undefined {
    const { renderable } = element as { renderable?: unknown };
    return renderable instanceof ColorMesh ? renderable.abgr : undefined;
  }
}
