import { qualityRenderProfile, type PostPass, type QualityTier } from "@takten/render";
import type { Renderer, RenderTexture, Texture, TEXTURE_FORMATS } from "pixi.js";

import type { Drawable } from "./device";
import { FullscreenPass } from "./pass";
import type { TargetPool } from "./pool";
import { BLOOM_DOWN, BLOOM_PREFILTER, BLOOM_UP } from "./postShaders";

/** Size of the first level relative to the physical pixels, and how many levels. Each halves the one before. */
const TIERS: Record<QualityTier, { readonly scale: number; readonly levels: number }> = {
  low: { scale: 1 / 4, levels: 3 },
  medium: { scale: 1 / 4, levels: 4 },
  high: { scale: 1 / 2, levels: 6 },
};

const texel = () => ({ value: new Float32Array(2), type: "vec2<f32>" }) as const;

export interface BloomLevelDesc {
  width: number;
  height: number;
  format: "rgba8unorm" | "rgba16float";
}

export type BloomInputMode = 0 | 1 | 2;

export class BloomPass {
  private readonly prefilter = new FullscreenPass(
    { gl: BLOOM_PREFILTER, wgsl: (code) => code.BLOOM_PREFILTER_WGSL },
    {
      uTexel: texel(),
      uThreshold: { value: new Float32Array(2), type: "vec2<f32>" },
      uInputMode: { value: 0, type: "f32" },
    },
    ["uTexture"],
  );
  private readonly down = new FullscreenPass(
    { gl: BLOOM_DOWN, wgsl: (code) => code.BLOOM_DOWN_WGSL },
    { uTexel: texel() },
    ["uTexture"],
  );
  private readonly up = new FullscreenPass(
    { gl: BLOOM_UP, wgsl: (code) => code.BLOOM_UP_WGSL },
    { uTexel: texel(), uGain: { value: 1, type: "f32" } },
    ["uTexture"],
    "add",
  );
  private readonly chain: RenderTexture[] = [];
  private readonly levelsScratch: BloomLevelDesc[] = [];

  constructor(
    private readonly targets: TargetPool,
    private readonly halfFloat: boolean,
  ) {}

  /** Computes the mip-chain dimensions & format for `tier`, reusing objects in `out`. */
  planLevels(
    pixelWidth: number,
    pixelHeight: number,
    tier: QualityTier,
    out: BloomLevelDesc[] = this.levelsScratch,
  ): number {
    const { scale, levels } = TIERS[tier];
    const format = this.formatFor(tier);
    let count = 0;
    for (let i = 0, s = scale; i < levels; i++, s /= 2) {
      const width = Math.max(1, Math.round(pixelWidth * s));
      const height = Math.max(1, Math.round(pixelHeight * s));
      if (i > 0 && Math.min(width, height) < 4) break;
      let slot = out[count];
      if (!slot) {
        slot = { width, height, format };
        out[count] = slot;
      } else {
        slot.width = width;
        slot.height = height;
        slot.format = format;
      }
      count++;
    }
    return count;
  }

  runPrefilter(
    renderer: Renderer,
    from: Texture,
    first: Texture,
    settings: PostPass<"bloom">,
    inputMode: BloomInputMode,
  ): void {
    this.prefilter.uniforms.uThreshold[0] = settings.threshold;
    this.prefilter.uniforms.uThreshold[1] = settings.knee;
    this.prefilter.uniforms.uInputMode = inputMode;
    this.prefilter.uniforms.uTexel[0] = 1 / first.width;
    this.prefilter.uniforms.uTexel[1] = 1 / first.height;
    this.prefilter.draw(renderer, { uTexture: from.source }, first);
  }

  runDown(renderer: Renderer, from: Texture, to: Texture): void {
    this.down.uniforms.uTexel[0] = 1 / from.width;
    this.down.uniforms.uTexel[1] = 1 / from.height;
    this.down.draw(renderer, { uTexture: from.source }, to);
  }

  runUp(renderer: Renderer, from: Texture, to: Texture, settings: PostPass<"bloom">): void {
    // Every level is added to the finer one: the glow at the edge stays, and spread adds wider and fainter ones.
    this.up.uniforms.uTexel[0] = 1 / from.width;
    this.up.uniforms.uTexel[1] = 1 / from.height;
    this.up.uniforms.uGain = 0.3 + 0.7 * settings.spread;
    this.up.draw(renderer, { uTexture: from.source }, to);
  }

  /** Returns the blurred bright parts of `picture`. Valid until the next call. */
  render(
    renderer: Renderer,
    picture: Texture,
    settings: PostPass<"bloom">,
    tier: QualityTier,
    inputMode: BloomInputMode = 0,
  ): Texture {
    const { pixelWidth, pixelHeight } = picture.source;
    const count = this.planLevels(pixelWidth, pixelHeight, tier, this.levelsScratch);
    const { chain } = this;
    chain.length = 0;
    for (let i = 0; i < count; i++) {
      const { width, height, format } = this.levelsScratch[i]!;
      chain.push(this.targets.get(`bloom${i}`, { width, height, format }));
    }
    const first = chain[0] as RenderTexture;
    this.runPrefilter(renderer, picture, first, settings, inputMode);
    for (let i = 1; i < chain.length; i++) {
      this.runDown(renderer, chain[i - 1] as RenderTexture, chain[i] as RenderTexture);
    }
    for (let i = chain.length - 1; i > 0; i--) {
      this.runUp(renderer, chain[i] as RenderTexture, chain[i - 1] as RenderTexture, settings);
    }
    chain.length = 0;
    return first;
  }

  drawables(tier: QualityTier = "high"): Drawable[] {
    const target = this.targets.get("bloom", {
      width: 1,
      height: 1,
      format: this.formatFor(tier),
    });
    return [this.prefilter, this.down, this.up].map((pass) => pass.into(target));
  }

  private formatFor(tier: QualityTier): TEXTURE_FORMATS & ("rgba8unorm" | "rgba16float") {
    return qualityRenderProfile(tier, this.halfFloat).bloomFormat;
  }

  destroy(): void {
    this.prefilter.destroy();
    this.down.destroy();
    this.up.destroy();
  }
}
