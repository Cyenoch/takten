import {
  isSpatialDisplayPass,
  planPost,
  postChain,
  qualityRenderProfile,
  resolveSpatialAA,
  worldOfCamera,
  type QualityTier,
  type RenderGraphBuilder,
  type View3D,
} from "@takten/render";
import { BufferImageSource, TextureSource, type Renderer, type Texture } from "pixi.js";

import {
  fxaaFragment,
  smaaBlendFragment,
  smaaEdgesFragment,
  smaaWeightsFragment,
} from "./aaShaders";
import type { PixiRenderOptions, SpatialAA } from "./backend";
import { spatialBatchDrawables } from "./batcher";
import type { CompositorOptions } from "./compositor";
import type { PostRenderer } from "./post";
import type { Drawable } from "./device";
import { FullscreenPass } from "./pass";
import type { TargetPool } from "./pool";
import { AREA, SEARCH } from "@takten/render/aa";

// The game build derives both flags from the configured renderer.
declare const ENGINE_FXAA: boolean | undefined;
declare const ENGINE_SMAA: boolean | undefined;

export type AAMode = "fxaa" | "smaa";

// The spatial renderer has already resolved geometry before Pixi copies the
// image. Only an additional scene feature can still rasterize into this target.
export function spatialPictureAA(options: CompositorOptions, view: View3D, tier: QualityTier) {
  return (
    options.antialias &&
    !!options
      .features?.()
      .some(
        (feature) => feature.hook !== "afterUI" && feature.isActive(view, options.app.world, tier),
      )
  );
}

function lookup(encoded: string, width: number, height: number, format: "rg8unorm" | "r8unorm") {
  const decoded = atob(encoded);
  const resource = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) resource[i] = decoded.charCodeAt(i);
  return new BufferImageSource({
    width,
    height,
    format,
    resource,
    alphaMode: "no-premultiply-alpha",
    scaleMode: "linear",
    addressMode: "clamp-to-edge",
    autoGarbageCollect: false,
  });
}

function fxaa() {
  return new FullscreenPass(
    { gl: fxaaFragment(), wgsl: (code) => code.aa!.FXAA_WGSL },
    { uDither: { value: 0, type: "f32" } },
    ["uTexture"],
  );
}

function smaa() {
  return {
    edges: new FullscreenPass(
      { gl: smaaEdgesFragment(), wgsl: (code) => code.aa!.SMAA_EDGES_WGSL },
      {},
      ["uTexture"],
    ),
    weights: new FullscreenPass(
      { gl: smaaWeightsFragment(), wgsl: (code) => code.aa!.SMAA_WEIGHTS_WGSL },
      { uHigh: { value: 0, type: "f32" } },
      ["uTexture", "uArea", "uSearch"],
    ),
    blend: new FullscreenPass(
      { gl: smaaBlendFragment(), wgsl: (code) => code.aa!.SMAA_BLEND_WGSL },
      { uDither: { value: 0, type: "f32" } },
      ["uTexture", "uWeights"],
    ),
  };
}

/** One set of programs and immutable tables per device. Graph attachments are shared between views. */
export class SpatialFilter {
  private fast?: ReturnType<typeof fxaa>;
  private morphological?: ReturnType<typeof smaa>;
  private tables?: { area: BufferImageSource; search: BufferImageSource };
  private areaId?: number;
  private searchId?: number;

  constructor(
    private readonly policy: NonNullable<PixiRenderOptions["aa"]>,
    private readonly renderer: Renderer,
    private readonly pool: TargetPool,
    private readonly options: CompositorOptions,
    private readonly post: PostRenderer,
    private readonly backdropCopy: FullscreenPass,
  ) {}

  mode(view: View3D, destination?: number): SpatialAA {
    return typeof this.policy === "function" ? this.policy(view, destination) : this.policy;
  }

  select(mode: SpatialAA, tier: QualityTier, samples: number): AAMode | undefined {
    const selected = resolveSpatialAA(mode, tier, samples);
    if (!selected) return;
    if ((typeof ENGINE_FXAA === "undefined" || ENGINE_FXAA) && selected === "fxaa") {
      this.fast ??= fxaa();
      return selected;
    }
    if ((typeof ENGINE_SMAA === "undefined" || ENGINE_SMAA) && selected === "smaa") {
      this.morphological ??= smaa();
      if (!this.tables) {
        this.tables = {
          area: lookup(AREA, 160, 80, "rg8unorm"),
          search: lookup(SEARCH, 64, 16, "r8unorm"),
        };
        this.backfill();
      }
      return selected;
    }
    throw new Error(`[render-pixi] unavailable spatial AA mode ${selected}`);
  }

  async prepare(
    view: View3D,
    destination: number | undefined,
    tier: QualityTier,
    samples: number,
    canUseBackdrop: boolean,
    signal: AbortSignal,
    compile: (what: Drawable, signal: AbortSignal) => Promise<void>,
  ) {
    const mode = this.select(this.mode(view, destination), tier, samples);
    if (!mode) return;
    const size = { width: 1, height: 1 };
    const { app, halfFloat } = this.options;
    const chain = postChain(worldOfCamera(view, app.world), view.camera, tier).filter(
      isSpatialDisplayPass,
    );
    const profile = qualityRenderProfile(tier, halfFloat, view.kind);
    const rgba = this.pool.get("aa.rgba", size);
    const gpu = this.renderer.name === "webgpu";
    let output: Texture = this.renderer.view.texture;
    if (gpu && destination !== undefined) {
      // A target can be replaced while WebGPU compiles. Keep only its pipeline settings.
      // Unloaded targets inherit Pixi's defaults when the texture loader creates them.
      const source = this.options.textureOf(destination)?.source ?? TextureSource.defaultOptions;
      output = this.pool.get("aa.output", {
        ...size,
        format: source.format,
        antialias: source.antialias,
      });
    }
    // A UI backdrop may become visible after preparation. Its scene has a different
    // WebGPU pipeline key than the canvas, even when the camera has no post effects.
    const backdrop = destination === undefined && tier !== "low" && canUseBackdrop;
    const outputs = backdrop && gpu ? [output, rgba] : [output];
    const drawables: Drawable[] = [];
    if ((typeof ENGINE_SMAA === "undefined" || ENGINE_SMAA) && mode === "smaa") {
      const { edges, weights, blend } = this.morphological!;
      this.renderer.texture.initSource(this.tables!.area);
      this.renderer.texture.initSource(this.tables!.search);
      drawables.push(
        edges.into(this.pool.get("aa.edges", { ...size, format: "rg8unorm" })),
        weights.into(rgba),
        ...outputs.map((target) => blend.into(target)),
      );
    } else if (typeof ENGINE_FXAA === "undefined" || ENGINE_FXAA) {
      drawables.push(...outputs.map((target) => this.fast!.into(target)));
    }
    // The last post stage normally targets the canvas (often BGRA or 4x).
    // With AA it writes a single-sample RGBA texture instead.
    if (chain.length) {
      const display =
        profile.dither && halfFloat
          ? this.pool.get("aa.display", { ...size, format: "rgba16float" })
          : rgba;
      drawables.push(...this.post.drawables(planPost(chain), display, tier, true));
    }
    if (backdrop) drawables.push(this.backdropCopy.into(output));
    if (gpu) {
      const target = chain.length
        ? this.pool.get("picture", {
            ...size,
            resolution: 1,
            format: profile.hdrFormat,
            antialias: spatialPictureAA(this.options, view, tier),
          })
        : rgba;
      drawables.push(...spatialBatchDrawables(this.renderer, target, backdrop ? rgba : undefined));
    }
    const release = gpu ? this.pool.retainForWarmup(drawables, signal) : undefined;
    try {
      for (const drawable of drawables) await compile(drawable, signal);
    } finally {
      release?.();
    }
  }

  record(
    graph: RenderGraphBuilder,
    mode: AAMode,
    size: { width: number; height: number; resolution: number },
    input: number,
    output: number,
    dither: boolean,
    tier: QualityTier,
  ) {
    const renderer = this.renderer;
    if ((typeof ENGINE_FXAA === "undefined" || ENGINE_FXAA) && mode === "fxaa") {
      const pass = this.fast!;
      graph.declarePass({
        name: "fxaa",
        reads: [input],
        writes: [output],
        execute(ctx) {
          pass.uniforms.uDither = dither ? 1 / 255 : 0;
          pass.draw(
            renderer,
            { uTexture: ctx.texture<Texture>(input).source },
            ctx.texture<Texture>(output),
          );
        },
      });
      return;
    }
    if (typeof ENGINE_SMAA !== "undefined" && !ENGINE_SMAA) return;
    const { edges, weights, blend } = this.morphological!;
    const edgeMap = graph.createTexture("smaa.edges", {
      ...size,
      format: "rg8unorm",
      encoding: "data",
      alpha: "none",
    });
    const weightMap = graph.createTexture("smaa.weights", {
      ...size,
      format: "rgba8unorm",
      encoding: "data",
      alpha: "none",
    });
    graph.declarePass({
      name: "smaaEdges",
      reads: [input],
      writes: [edgeMap],
      execute(ctx) {
        edges.draw(
          renderer,
          { uTexture: ctx.texture<Texture>(input).source },
          ctx.texture<Texture>(edgeMap),
        );
      },
    });
    graph.declarePass({
      name: "smaaWeights",
      reads: [edgeMap],
      writes: [weightMap],
      execute: (ctx) => {
        weights.uniforms.uHigh = tier === "high" ? 1 : 0;
        weights.draw(
          renderer,
          {
            uTexture: ctx.texture<Texture>(edgeMap).source,
            uArea: this.tables!.area,
            uSearch: this.tables!.search,
          },
          ctx.texture<Texture>(weightMap),
        );
      },
    });
    graph.declarePass({
      name: "smaaBlend",
      reads: [input, weightMap],
      writes: [output],
      execute(ctx) {
        blend.uniforms.uDither = dither ? 1 / 255 : 0;
        blend.draw(
          renderer,
          {
            uTexture: ctx.texture<Texture>(input).source,
            uWeights: ctx.texture<Texture>(weightMap).source,
          },
          ctx.texture<Texture>(output),
        );
      },
    });
  }

  backfill() {
    const { ledger } = this.options;
    if (!this.tables || !ledger?.tracking) return;
    if (!ledger.isLive(this.areaId))
      this.areaId = ledger.create({
        resourceClass: "texture",
        owner: "smaa.area",
        bytes: this.tables.area.resource.byteLength,
      });
    if (!ledger.isLive(this.searchId))
      this.searchId = ledger.create({
        resourceClass: "texture",
        owner: "smaa.search",
        bytes: this.tables.search.resource.byteLength,
      });
  }

  dispose() {
    this.fast?.destroy();
    this.morphological?.edges.destroy();
    this.morphological?.weights.destroy();
    this.morphological?.blend.destroy();
    this.tables?.area.destroy();
    this.tables?.search.destroy();
    if (this.areaId !== undefined) this.options.ledger?.release(this.areaId);
    if (this.searchId !== undefined) this.options.ledger?.release(this.searchId);
  }
}
