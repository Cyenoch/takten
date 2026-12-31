import type { EntityId, World } from "@takten/ecs";
import {
  isIdlePostEffect,
  isSpatialDisplayPass,
  postEffects,
  PostShader,
  qualityLevel,
  qualityRenderProfile,
  readShaderParamsInto,
  type GlobalShaderParamsDef,
  type PostPass,
  type PostStage,
  type QualityTier,
  type ShaderDef,
} from "@takten/render";
import {
  Matrix,
  Texture,
  type Renderer,
  TextureSource,
  type UniformData,
  type UniformGroup,
} from "pixi.js";

import { BloomPass } from "./bloom";
import { paramUniformName, paramVectorCount } from "./customUniforms";
import type { Drawable } from "./device";
import { FullscreenPass } from "./pass";
import type { TargetPool } from "./pool";
import { stageFragment, stageKey, type StageColorSpace } from "./postShaders";

const float = (): UniformData => ({ value: 0, type: "f32" });
const vec = (n: 2 | 3 | 4): UniformData => ({ value: new Float32Array(n), type: `vec${n}<f32>` });

/** Uniforms and textures of each effect, under the names its shader uses. */
const INPUTS: Record<
  PostPass["kind"],
  {
    readonly uniforms: (custom?: ShaderDef) => Record<string, UniformData>;
    readonly textures: readonly string[];
  }
> = {
  pixelate: { uniforms: () => ({ uPixelSize: float() }), textures: [] },
  aberration: { uniforms: () => ({ uAberration: float() }), textures: [] },
  bloom: {
    uniforms: () => ({ uBloomIntensity: float(), uBloomTint: vec(3) }),
    textures: ["uBloom"],
  },
  color: {
    uniforms: () => ({
      uGrade: vec(4),
      uGradeTint: vec(3),
      uLutInfo: vec(2),
      uLutFrame: vec(4),
      uLutStep: vec(2),
    }),
    textures: ["uLut"],
  },
  vignette: { uniforms: () => ({ uVignette: vec(4), uVignetteRadius: float() }), textures: [] },
  crt: { uniforms: () => ({ uCrt: vec(4) }), textures: [] },
  shader: {
    uniforms: (custom) => {
      const vectors = paramVectorCount(custom);
      return {
        [paramUniformName(custom)]: {
          value: new Float32Array(vectors * 4),
          type: "vec4<f32>",
          size: vectors,
        },
        uMapMatrix: { value: new Matrix(), type: "mat3x3<f32>" },
        uMapClamp: vec(4),
      };
    },
    textures: ["uMap"],
  },
};

function writeChannels(dst: Float32Array, c: number, colorSpace: StageColorSpace): void {
  for (let i = 0; i < 3; i++) {
    const v = ((c >> (16 - 8 * i)) & 0xff) / 255;
    dst[i] = colorSpace === "ldr" ? v : v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }
}

function bindLut(
  u: Record<string, unknown>,
  lut: Texture,
  camera: EntityId | undefined,
  handle: number,
) {
  const { source, uvs, trim } = lut;
  const n = Math.round(lut.height * source.resolution);
  const width = Math.round(lut.width * source.resolution);
  if (
    n < 2 ||
    width !== n * n ||
    (trim && (trim.width !== lut.width || trim.height !== lut.height))
  ) {
    throw new Error(
      `[render-pixi] camera ${camera}: ColorAdjust.lut texture ${handle} must be an untrimmed n*n x n colour table (n >= 2), got ${width}x${n}`,
    );
  }
  // Unit directions in physical texels also handle rotated and mirrored atlas entries.
  const frame = u["uLutFrame"] as Float32Array;
  const step = u["uLutStep"] as Float32Array;
  const dx = Math.round(((uvs.x1 - uvs.x0) * source.pixelWidth) / width);
  const dy = Math.round(((uvs.y1 - uvs.y0) * source.pixelHeight) / width);
  const sx = Math.round(((uvs.x3 - uvs.x0) * source.pixelWidth) / n);
  const sy = Math.round(((uvs.y3 - uvs.y0) * source.pixelHeight) / n);
  frame[0] = Math.floor(uvs.x0 * source.pixelWidth + (dx + sx) * 0.5);
  frame[1] = Math.floor(uvs.y0 * source.pixelHeight + (dy + sy) * 0.5);
  frame[2] = dx;
  frame[3] = dy;
  step[0] = sx;
  step[1] = sy;
  return n;
}

export function stageColorSpace(
  linearHdr: boolean,
  stageIndex: number,
  stageCount: number,
  linearInput = false,
): StageColorSpace {
  if (linearInput) return stageIndex === stageCount - 1 ? "spatial-out" : "spatial-mid";
  if (!linearHdr) return "ldr";
  if (stageCount <= 1) return "hdr-io";
  if (stageIndex === 0) return "hdr-in";
  if (stageIndex === stageCount - 1) return "hdr-out";
  return "hdr-mid";
}

export interface PostView {
  /** Logical pixels. */
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
  /** Simulated seconds. */
  readonly time: number;
  readonly tier: QualityTier;
  /** Camera entity that owns these post effects (needed for extended `PostShader` uniform buffers). */
  readonly camera?: EntityId;
  /** The World of `camera`, where that is not the one of the game. */
  readonly cameraWorld?: World | undefined;
}

const EMPTY_STAGE: PostStage = { reader: undefined, colors: [] };

/** Only a custom reader depends on a loaded program. Color operations remain executable. */
export function postPassReady(loaded: (shader: number) => boolean) {
  return (pass: PostPass | undefined) =>
    pass?.kind !== "shader" || (pass.shader !== 0 && loaded(pass.shader));
}

/** Neutral ColorAdjust can enter the display chain as soon as contrast, tint or the LUT changes. */
export function canUseSpatialDisplay(pass: PostPass): boolean {
  return pass.kind === "color" || isSpatialDisplayPass(pass);
}

/** Prepare the current chain, all enabled, and all including currently neutral parameters. */
export function postVariants(world: World, camera: EntityId, tier: QualityTier, spatial: boolean) {
  const level = qualityLevel(tier);
  const possible = postEffects(world, camera).filter(
    (pass) =>
      pass.minQuality <= level &&
      (pass.kind !== "shader" || pass.shader !== 0) &&
      (!spatial || canUseSpatialDisplay(pass)),
  );
  const enabled = possible.filter(
    (pass) => !isIdlePostEffect(pass) && (!spatial || isSpatialDisplayPass(pass)),
  );
  const current = enabled.filter((pass) => pass.enabled);
  const variants = [current];
  if (enabled.length > current.length) variants.push(enabled);
  if (possible.length > enabled.length) variants.push(possible);
  return variants;
}

/** Runs the stages of one view, from its finished picture to where it belongs. */
export class PostRenderer {
  private readonly programs = new Map<string, FullscreenPass>();
  readonly bloom: BloomPass;
  private readonly stageTextures: Record<string, TextureSource> = {};
  private readonly isReady = postPassReady((handle) => this.shaderOf(handle) !== undefined);
  private readonly readyScratch: PostStage[] = [];

  constructor(
    private readonly targets: TargetPool,
    private readonly textureOf: (handle: number) => Texture | undefined,
    private readonly shaderOf: (handle: number) => ShaderDef | undefined,
    private readonly halfFloat: () => boolean,
    private readonly world?: World,
    private readonly globalGroup?: (def: GlobalShaderParamsDef) => UniformGroup,
    private readonly postInputs?: (world: World, entity: EntityId) => Float32Array | undefined,
  ) {
    this.bloom = new BloomPass(targets, halfFloat);
  }

  /** Keep only the attachment settings across async compilation, even if the named target is replaced. */
  warmupNamedTarget(destination?: number): Texture {
    const source = destination === undefined ? undefined : this.textureOf(destination)?.source;
    const { format, antialias } = source ?? TextureSource.defaultOptions;
    return this.targets.get("aa.output", { width: 1, height: 1, format, antialias });
  }

  /** Resolve before choosing intermediate and final color spaces. Returns whether a shader is missing. */
  resolveStages(stages: readonly PostStage[], ready: PostStage[], spatial = false): boolean {
    ready.length = 0;
    let missingShader = false;
    for (const stage of stages) {
      if (this.isReady(stage.reader)) {
        ready.push(stage);
      } else {
        missingShader = true;
        if (stage.colors.length) ready.push({ reader: undefined, colors: stage.colors });
      }
    }
    const last = ready.at(-1)?.reader;
    // A reduced display stage still needs one full-size transfer after linear interpolation.
    if (spatial && last?.kind === "shader" && last.scale < 1) ready.push(EMPTY_STAGE);
    return missingShader;
  }

  run(
    renderer: Renderer,
    stages: readonly PostStage[],
    picture: Texture,
    target: Texture,
    view: PostView,
    linearInput = false,
    dither = true,
  ): void {
    const profile = qualityRenderProfile(view.tier, this.halfFloat(), linearInput ? "3d" : "2d");
    const ready = this.readyScratch;
    this.resolveStages(stages, ready, linearInput);
    const readyCount = ready.length;
    if (readyCount === 0) {
      this.stage(
        renderer,
        EMPTY_STAGE,
        picture,
        target,
        undefined,
        view,
        "ldr",
        dither && profile.dither,
      );
      return;
    }
    let from = picture;
    for (let i = 0; i < readyCount; i++) {
      const stage = ready[i]!;
      const cs = stageColorSpace(profile.linearHdr, i, readyCount, linearInput);
      const isFinal = i === readyCount - 1;
      const to = isFinal ? target : this.between(i, view, profile.hdrFormat);
      const bloomTex =
        stage.reader?.kind === "bloom"
          ? this.bloom.render(
              renderer,
              from,
              stage.reader,
              view.tier,
              cs === "ldr" ? 0 : cs === "hdr-in" || cs === "hdr-io" ? 1 : 2,
            )
          : undefined;
      this.stage(
        renderer,
        stage,
        from,
        to,
        bloomTex,
        view,
        cs,
        isFinal && dither && profile.dither,
      );
      from = to;
    }
  }

  /** Executes a single RenderGraph-scheduled post stage with precomputed `bloomTex` (if any). */
  runStage(
    renderer: Renderer,
    stage: PostStage,
    from: Texture,
    to: Texture,
    bloomTex: Texture | undefined,
    view: PostView,
    colorSpace: StageColorSpace,
    dither: boolean,
  ): void {
    this.stage(renderer, stage, from, to, bloomTex, view, colorSpace, dither);
  }

  /** What these stages draw with. Custom shaders that are not loaded are left out, as in `run`. */
  drawables(
    stages: readonly PostStage[],
    target: Texture,
    tier: QualityTier,
    linearInput = false,
  ): Drawable[] {
    if (!stages.length) return [];
    const ready = this.readyScratch;
    this.resolveStages(stages, ready, linearInput);
    if (!ready.length) return [this.program(EMPTY_STAGE, "ldr").into(target)];
    const profile = qualityRenderProfile(tier, this.halfFloat(), linearInput ? "3d" : "2d");
    const between =
      ready.length > 1
        ? this.between(0, { width: 1, height: 1, pixelRatio: 1 }, profile.hdrFormat)
        : target;
    return ready.flatMap((stage, i) => [
      this.program(stage, stageColorSpace(profile.linearHdr, i, ready.length, linearInput)).into(
        i === ready.length - 1 ? target : between,
      ),
      ...(stage.reader?.kind === "bloom" ? this.bloom.drawables(tier) : []),
    ]);
  }

  dispose(): void {
    for (const pass of this.programs.values()) pass.destroy();
    this.bloom.destroy();
    this.clearStageTextures();
  }

  private clearStageTextures(): void {
    for (const key in this.stageTextures) delete this.stageTextures[key];
  }

  private between(
    i: number,
    { width, height, pixelRatio }: Pick<PostView, "width" | "height" | "pixelRatio">,
    format: "rgba8unorm" | "rgba16float",
  ): Texture {
    return this.targets.get(`post${i % 2}`, {
      width,
      height,
      resolution: pixelRatio,
      format,
    });
  }

  private stage(
    renderer: Renderer,
    stage: PostStage,
    from: Texture,
    to: Texture,
    bloomTex: Texture | undefined,
    view: PostView,
    colorSpace: StageColorSpace,
    dither: boolean,
  ): void {
    const cameras = view.cameraWorld ?? this.world;
    const pass = this.program(stage, colorSpace);
    if (stage.reader?.kind === "shader" && this.globalGroup) {
      const custom = this.shaderOf(stage.reader.shader);
      if (custom?.globals) pass.setGlobalGroup(this.globalGroup(custom.globals));
    }
    const textures = this.stageTextures;
    textures["uTexture"] = from.source;
    pass.uniforms["uTime"] = view.time;
    pass.uniforms["uDither"] = dither ? 1 / 255 : 0;
    const uSize = pass.uniforms["uSize"] as Float32Array;
    uSize[0] = view.width;
    uSize[1] = view.height;
    if (colorSpace === "spatial-out") {
      // Keep the dither pattern local to the viewport when the camera moves between slots.
      const pixels = pass.uniforms["uViewPixels"] as Float32Array;
      pixels[0] = Math.round(to.frame.width * to.source.resolution);
      pixels[1] = Math.round(to.frame.height * to.source.resolution);
    }
    try {
      if (stage.reader) {
        this.setInputs(pass.uniforms, textures, stage.reader, view.camera, colorSpace, cameras);
        if (stage.reader.kind === "bloom" && bloomTex) {
          textures["uBloom"] = bloomTex.source;
        }
      }
      for (let i = 0; i < stage.colors.length; i++) {
        this.setInputs(
          pass.uniforms,
          textures,
          stage.colors[i] as PostPass,
          view.camera,
          colorSpace,
          cameras,
        );
      }
      pass.draw(renderer, textures, to);
    } finally {
      this.clearStageTextures();
    }
  }

  private setInputs(
    u: Record<string, unknown>,
    textures: Record<string, TextureSource>,
    effect: PostPass,
    camera: EntityId | undefined,
    colorSpace: StageColorSpace,
    world: World | undefined,
  ): void {
    switch (effect.kind) {
      case "pixelate":
        u["uPixelSize"] = effect.size;
        break;
      case "aberration":
        u["uAberration"] = effect.offset;
        break;
      case "bloom":
        u["uBloomIntensity"] = effect.intensity;
        writeChannels(u["uBloomTint"] as Float32Array, effect.tint, colorSpace);
        break;
      case "color": {
        const grade = u["uGrade"] as Float32Array;
        const spatial = colorSpace === "spatial-mid" || colorSpace === "spatial-out";
        grade[0] = spatial ? 1 : 2 ** effect.exposure;
        grade[1] = effect.contrast;
        grade[2] = effect.saturation;
        grade[3] = spatial ? 0 : effect.tonemap;
        writeChannels(u["uGradeTint"] as Float32Array, effect.tint, colorSpace);
        const lut = effect.lut && effect.lutStrength > 0 ? this.textureOf(effect.lut) : undefined;
        const lutInfo = u["uLutInfo"] as Float32Array;
        lutInfo[0] = lut ? bindLut(u, lut, camera, effect.lut) : 0;
        lutInfo[1] = effect.lutStrength;
        textures["uLut"] = (lut ?? Texture.EMPTY).source;
        break;
      }
      case "vignette": {
        const vignette = u["uVignette"] as Float32Array;
        writeChannels(vignette, effect.color, colorSpace);
        vignette[3] = effect.strength;
        u["uVignetteRadius"] = effect.radius;
        break;
      }
      case "crt": {
        const crt = u["uCrt"] as Float32Array;
        crt[0] = effect.curvature;
        crt[1] = effect.scanlines;
        crt[2] = effect.lineSize;
        crt[3] = effect.mask;
        break;
      }
      case "shader": {
        const custom = this.shaderOf(effect.shader);
        const paramTarget = u[paramUniformName(custom)] as Float32Array;
        if (custom && world && camera !== undefined) {
          const owner = effect.owner ?? camera;
          const published = this.postInputs?.(world, owner);
          if (published) paramTarget.set(published);
          const written =
            published?.length ??
            readShaderParamsInto(world, owner, PostShader, custom, paramTarget);
          paramTarget.fill(0, written);
        } else {
          paramTarget.fill(0);
          const n = Math.min(effect.params.length, paramTarget.length);
          for (let i = 0; i < n; i++) paramTarget[i] = effect.params[i] as number;
        }
        const map = this.textureOf(effect.map) ?? Texture.EMPTY;
        textures["uMap"] = map.source;
        u["uMapMatrix"] = map.textureMatrix.mapCoord;
        (u["uMapClamp"] as Float32Array).set(map.textureMatrix.uClampFrame);
        break;
      }
    }
  }

  private program(stage: PostStage, colorSpace: StageColorSpace): FullscreenPass {
    const key = stageKey(stage, colorSpace);
    const known = this.programs.get(key);
    if (known) return known;
    const { reader, colors } = stage;
    const custom = reader?.kind === "shader" ? this.shaderOf(reader.shader) : undefined;
    if (custom?.post?.stage === "scene" || (reader?.kind === "shader" && reader.stage === "scene"))
      throw new Error(
        "[render-pixi] " + custom?.name + ": scene programs require a Camera3D scene stage",
      );
    const kinds = colors.map((c) => c.kind);
    const inputs = [...(reader ? [reader.kind] : []), ...kinds].map((kind) => INPUTS[kind]);
    const pass = new FullscreenPass(
      {
        gl: stageFragment(reader?.kind, kinds, custom, colorSpace),
        wgsl: (code) => code.stageWgsl(reader?.kind, kinds, custom, colorSpace),
      },
      Object.assign(
        { uSize: vec(2), uTime: float(), uDither: float() },
        colorSpace === "spatial-out" ? { uViewPixels: vec(2) } : {},
        ...inputs.map((i) => i.uniforms(custom)),
      ),
      ["uTexture", ...inputs.flatMap((i) => i.textures)],
      "none",
      reader?.kind === "shader" ? custom?.globals : undefined,
    );
    this.programs.set(key, pass);
    return pass;
  }
}
