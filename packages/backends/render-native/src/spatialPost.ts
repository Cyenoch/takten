import {
  bloomLevels,
  planPostInto,
  resolveSpatialAA,
  spatialCameraPost,
  spatialQualityDiagnostic,
  worldOfCamera,
  type MutablePostStage,
  type PostPass,
  type PostPassScratchPool,
  type PostStage,
  type SpatialQualityDiagnostic,
  type View3D,
} from "@takten/render";
import type { CameraOutput, NativeRender, NativeTextureEntry } from "./backend";
import type { NativeBatchBuffer } from "./batch";
import { color, type NativeSpatialGpu } from "./spatialGpu";
import { postPrograms } from "./spatialPost.wgsl";

export interface NativePostSettings {
  readonly grade?: PostPass<"color">;
  readonly block?: Uint32Array;
}

const COLOR = 1;
const VIGNETTE = 2;
const VIGNETTE_FIRST = 4;
const TRANSFER = 8;
const DISPLAY = 48;

function lookup(
  render: NativeRender,
  view: View3D,
  grade: PostPass<"color"> | undefined,
  output?: CameraOutput,
): NativeTextureEntry | undefined {
  if (!grade?.lut || grade.lutStrength <= 0) return;
  const image = render.spatialImage(grade.lut);
  if (!image) return;
  output?.canSample(image.texId, "ColorAdjust.lut");
  const { frameWidth, frameHeight } = image;
  const width = Math.round((image.u1 - image.u0) * image.pageWidth);
  const height = Math.round((image.v1 - image.v0) * image.pageHeight);
  if (
    image.materialKind === "layers" ||
    height < 2 ||
    width !== height * height ||
    frameWidth !== image.width ||
    frameHeight !== image.height ||
    image.trimX !== 0 ||
    image.trimY !== 0
  )
    throw new Error(
      `[render-native] camera ${view.camera} ColorAdjust.lut ${grade.lut}: expected an untrimmed n² × n strip (n >= 2), got ${width}x${height}, frame ${frameWidth}x${frameHeight}`,
    );
  return image;
}

/** One settings slot per submitted camera. All storage below is scratch for the next camera. */
export class NativeCameraPost {
  private readonly stages: PostStage[] = [];
  private readonly stagePool: MutablePostStage[] = [];
  private readonly passes: PostPass[] = [];
  private readonly pool: PostPassScratchPool = {};
  private readonly values = new Float32Array(64);
  private readonly words = new Uint32Array(this.values.buffer);
  settings?: NativePostSettings;
  quality?: SpatialQualityDiagnostic;
  extraPasses = 0;
  bytes = 0;

  constructor(private readonly gpu: NativeSpatialGpu) {}

  private plan(render: NativeRender, view: View3D) {
    const world = worldOfCamera(view, render.app.world);
    planPostInto(
      world,
      view.camera,
      render.quality,
      this.stagePool,
      this.stages,
      this.passes,
      this.pool,
      true,
    );
  }

  prepare(render: NativeRender) {
    const warm = (view: View3D) => {
      this.plan(render, view);
      for (const { reader } of this.stages) {
        if (reader?.kind !== "shader") continue;
        const shader = render.resolveShader(reader.shader);
        if (shader) this.gpu.postShader(shader);
      }
    };
    for (const view of render.views) if (view.kind === "3d") warm(view);
    for (const { view } of render.targetViews) if (view.kind === "3d") warm(view);
  }

  resolve(
    render: NativeRender,
    batch: NativeBatchBuffer,
    view: View3D,
    width: number,
    height: number,
    output: CameraOutput | undefined,
    time: number,
    measure: boolean,
  ) {
    this.plan(render, view);
    const world = render.app.world;
    const tier = render.quality;
    const policy = this.gpu.aa;
    const requestedAA =
      typeof policy === "function" ? policy(view, output?.target.texture) : policy;
    const aa = resolveSpatialAA(requestedAA, tier, 1);
    const {
      bloom,
      color: grade,
      vignette,
      vignetteFirst,
      dof,
    } = spatialCameraPost(world, view, tier, height, true, this.passes);
    const lut = lookup(render, view, grade, output);
    const values = this.values;
    const words = this.words;
    words.fill(0);
    const pixels = width * height;
    this.extraPasses = 0;
    this.bytes = 0;
    values[6] = Number(tier === "high");
    values[7] = tier === "low" ? 1 / 255 : 0;
    values[8] = view.viewport.width;
    values[9] = view.viewport.height;
    if (dof) {
      values[16] = dof.focusDistance;
      values[17] = dof.cocScale;
      values[18] = dof.maxBlurRadius;
      values[19] = 1;
      values[20] = dof.near;
      values[21] = dof.far;
      words[47] = 1;
      this.extraPasses++;
    }
    if (bloom) {
      const { scale, levels } = bloomLevels[tier];
      let count = 0;
      for (let size = scale; count < levels; size /= 2) {
        const w = Math.max(1, Math.round(width * size));
        const h = Math.max(1, Math.round(height * size));
        if (count && Math.min(w, h) < 4) break;
        if (!count) {
          values[0] = 1 / w;
          values[1] = 1 / h;
        }
        this.bytes += w * h * 8;
        count++;
      }
      values[2] = bloom.threshold;
      values[3] = bloom.knee;
      values[4] = 0.3 + 0.7 * bloom.spread;
      values[5] = 2;
      color(values, 24, bloom.tint, bloom.intensity);
      words[41] = count;
      words[42] = 1 / scale;
      this.extraPasses += 2 * count - 1;
    }
    if (vignette) {
      color(values, 28, vignette.color, vignette.strength);
      values[36] = vignette.radius;
    }
    if (lut && grade) {
      values[32] = Math.round(lut.u0 * lut.pageWidth);
      values[33] = Math.round(lut.v0 * lut.pageHeight);
      values[34] = Math.round((lut.v1 - lut.v0) * lut.pageHeight);
      values[35] = grade.lutStrength;
      words[40] = lut.texId;
    }
    if (aa) {
      words[43] = aa === "smaa" ? 2 : 1;
      this.extraPasses += aa === "smaa" ? 3 : 1;
      if (aa === "smaa") this.bytes += 6 * pixels;
    }

    // A point-only stage joins the tone pass. Missing readers still leave
    // any following point operations attached to the last valid source.
    let stage = DISPLAY;
    let loading = false;
    for (const { reader, colors } of this.stages) {
      if (reader && reader.kind !== "bloom") {
        switch (reader.kind) {
          case "pixelate":
            values[10] = reader.size;
            break;
          case "aberration":
            values[11] = reader.offset;
            break;
          case "crt":
            values[12] = reader.curvature;
            values[13] = reader.scanlines;
            values[14] = reader.lineSize;
            values[15] = reader.mask;
            break;
          case "shader": {
            const shader = render.resolveShader(reader.shader);
            if (!shader) {
              loading = true;
              break;
            }
            words[44] = this.gpu.postShader(shader);
            const uniforms = render.writePostUniforms(batch, view, shader, reader.map, time);
            words[45] = uniforms.offset;
            words[46] = uniforms.map;
            break;
          }
        }
        if (reader.kind !== "shader" || !loading) words[++stage] = postPrograms[reader.kind] << 4;
      }
      for (const effect of colors) {
        const bit = effect.kind === "color" ? COLOR : VIGNETTE;
        words[stage] = words[stage]! | bit;
      }
      if (vignetteFirst) words[stage] = words[stage]! | VIGNETTE_FIRST;
    }
    words[stage] = words[stage]! | TRANSFER;
    const readers = stage - DISPLAY;
    let displayPasses = readers;
    // A game shader writes linear pixels. A trailing point pass performs
    // color operations or the final transfer outside the authored shader.
    for (let i = DISPLAY + 1; i <= stage; i++) {
      const entry = words[i]!;
      if (entry >>> 4 === postPrograms.shader && entry & (COLOR | VIGNETTE | TRANSFER))
        displayPasses++;
    }
    words[53] = readers;
    this.extraPasses += displayPasses;
    const scratch = Math.min(2, Number(!!dof) + displayPasses + Number(!!aa));
    this.bytes += 8 * pixels * scratch;
    const block = this.extraPasses || lut || vignette ? words : undefined;
    this.settings = grade || block ? { grade, block } : undefined;
    this.quality = measure
      ? spatialQualityDiagnostic(world, view, {
          tier,
          hdr: true,
          samples: 1,
          requestedAA,
          depth: true,
          lutReady: !!lut,
          skips: loading ? { shader: "loading" } : undefined,
        })
      : undefined;
  }
}
