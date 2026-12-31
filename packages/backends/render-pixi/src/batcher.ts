import { multiplyColors } from "@takten/math";
import {
  Batch,
  Batcher,
  BatcherPipe,
  BindGroup,
  Buffer,
  BufferUsage,
  ExtensionType,
  extensions,
  Geometry,
  getBatchSamplersUniformGroup,
  Shader,
  State,
  Texture,
  UniformGroup,
  type BindResource,
  type BatchableElement,
  type BatchableMeshElement,
  type BatchableQuadElement,
  type BatcherAdaptor,
  type BatcherOptions,
  type BLEND_MODES,
  type Container,
  type InstructionSet,
  type Renderer,
  type RenderOptions,
  type RenderTarget,
  type TextureSource,
  type WebGLRenderer,
} from "pixi.js";

import { ColorMesh, NO_EFFECTS, type BatchEffects } from "./batchNodes";
import { cutQuads } from "./cut";
import type { Drawable } from "./device";
import { activeDiagnostic, type DiagnosticSession } from "./diagnostics";
import { canvasGroupPipe } from "./groupFade";
import { programs, webGPUCode } from "./programs";
import { TextureTables } from "./textureTables";

/**
 * Takes the place of Pixi's own batcher, so that everything drawn in batches shares one. Its vertices also hold a
 * flash and whether the sprite is additive; Pixi would start another draw call for either.
 */

/** x, y, u, v, colour, flash, and a byte each for texture, rounding, additive and outline. */
const VERTEX_SIZE = 7;
const NAME = "engine";

/**
 * The colour is linear in the picture's, so all of it is worked out per vertex: `vColor` multiplies the picture and
 * `vFlash` its alpha. A premultiplied colour without alpha in the output is added to what is behind it.
 */
const vertex = (flashing: boolean): string => `#version 300 es
in vec2 aPosition;
in vec2 aUV;
in vec4 aColor;
in vec4 aTags;
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform vec4 uWorldColorAlpha;
uniform vec2 uResolution;
uniform float uMergeAdditive;
out vec2 vUV;
out vec4 vColor;
out float vTexture;
${
  flashing
    ? `in vec4 aFlash;
uniform vec4 uViewport;
out vec3 vFlash;
out vec3 vOutlinePixel;`
    : ""
}
void main() {
  vUV = aUV;
  vTexture = aTags.x;
  vec4 color = vec4(aColor.rgb * aColor.a, aColor.a) * uWorldColorAlpha;
  vColor = vec4(color.rgb, color.a * (1.0 - aTags.z * uMergeAdditive));
  ${flashing ? "vColor.rgb *= 1.0 - aFlash.a;\n  vFlash = aFlash.rgb * aFlash.a * color.a;" : ""}
  vec2 p = (uProjectionMatrix * uWorldTransformMatrix * vec3(aPosition, 1.0)).xy;
  if (aTags.y == 1.0) p = floor((p * 0.5 + 0.5) * uResolution + 0.5) / uResolution * 2.0 - 1.0;
  gl_Position = vec4(p, 0.0, 1.0);
  ${flashing ? "vOutlinePixel = vec3(uViewport.xy + (p * 0.5 + 0.5) * uViewport.zw, aTags.w);" : ""}
}`;

const sample = (textures: number, flashing: boolean): string =>
  Array.from({ length: textures }, (_, i) => {
    const test = i < textures - 1 ? `if (vTexture < ${i}.5) ` : "";
    const read = flashing
      ? `textureGrad(uTextures[${i}], uv, dx, dy)`
      : `texture(uTextures[${i}], vUV)`;
    return `${test}c = ${read};`;
  }).join("\n  else ");

const fragment = (textures: number, flashing: boolean): string => `#version 300 es
precision highp float;
in vec2 vUV;
in vec4 vColor;
in float vTexture;
${flashing ? "in vec3 vFlash;\nin vec3 vOutlinePixel;" : ""}
uniform sampler2D uTextures[${textures}];
out vec4 finalColor;
void main() {
  vec4 c;
  ${
    flashing
      ? `// Snapping rotated vertices to the raster grid shifts the UVs of each
  // outline copy differently after trimming. Sample at the actual pixel centre.
  vec2 dx = dFdx(vUV);
  vec2 dy = dFdy(vUV);
  vec2 error = (gl_FragCoord.xy - vOutlinePixel.xy) * vOutlinePixel.z;
  vec2 uv = vUV + error.x * dx + error.y * dy;`
      : ""
  }
  ${sample(textures, flashing)}
  finalColor = c * vColor;
  ${flashing ? "finalColor.rgb += vFlash * c.a;" : ""}
}`;

class BatchShader extends Shader {
  readonly merge: UniformGroup<{
    uMergeAdditive: { value: number; type: "f32" };
    uViewport: { value: Float32Array; type: "vec4<f32>" };
  }>;

  constructor(
    maxTextures: number,
    readonly flashing: boolean,
    merging: boolean,
  ) {
    const merge = new UniformGroup({
      uMergeAdditive: { value: 1 as number, type: "f32" },
      uViewport: { value: new Float32Array(4), type: "vec4<f32>" },
    });
    const name = `engine-batch${flashing ? "-flash" : ""}${merging ? "" : "-keep"}`;
    super({
      ...programs(
        name,
        { vertex: vertex(flashing), fragment: fragment(maxTextures, flashing) },
        (code) => code.batchWgsl(maxTextures, flashing, merging),
      ),
      resources: { batchSamplers: getBatchSamplersUniformGroup(maxTextures), merge },
    });
    this.merge = merge;
  }
}

/** By flash, then by merging; WebGL uses the merging ones for both and sets `uMergeAdditive`. */
type BatchShaders = readonly [plain: MergeShaders, flash: MergeShaders];
type MergeShaders = readonly [keep: BatchShader, merge: BatchShader];

/**
 * Every layer has a batcher; they share the shaders. By number of textures, which differs between the two APIs, and by
 * whether they have WGSL: those from before WebGPU was loaded do not.
 */
const shared = new Map<string, BatchShaders>();

function shadersFor(maxTextures: number): BatchShaders {
  const key = `${maxTextures}${webGPUCode() ? "-wgsl" : ""}`;
  let shaders = shared.get(key);
  if (!shaders) {
    const kind = (flashing: boolean): MergeShaders => [
      new BatchShader(maxTextures, flashing, false),
      new BatchShader(maxTextures, flashing, true),
    ];
    shaders = [kind(false), kind(true)];
    shared.set(key, shaders);
  }
  return shaders;
}

/** For compiling what batches without a custom shader are drawn with. */
export function batchDrawables({ limits }: Renderer, target: Texture): Drawable[] {
  const geometry = batchGeometry();
  const state = State.for2d();
  return shadersFor(limits.maxBatchableTextures).map(([, merging]) => ({
    geometry,
    shader: merging,
    state,
    target,
  }));
}

/** GpuBatchAdaptor starts with normal blending, then applies the spatial sprite's overwrite. */
export function spatialBatchDrawables(
  renderer: Renderer,
  target: Texture,
  backdrop?: Texture,
): Drawable[] {
  const geometry = batchGeometry();
  const [shader, merging] = shadersFor(renderer.limits.maxBatchableTextures)[0];
  const overwrite = State.for2d();
  overwrite.blendMode = "none";
  const normal = { geometry, shader, state: State.for2d(), target };
  const drawables: Drawable[] = [];
  // An opaque canvas always merges. A transparent one can also merge after
  // an opaque clear. batchDrawables already covers the merging normal blend.
  const canvas = target === renderer.view.texture;
  if (!canvas || renderer.background.alpha !== 1)
    drawables.push(normal, { ...normal, state: overwrite });
  if (canvas) drawables.push({ ...normal, shader: merging, state: overwrite });
  if (backdrop && backdrop !== target) drawables.push({ ...normal, target: backdrop });
  return drawables;
}

function batchGeometry(): Geometry {
  const vertices = (usage: number) =>
    new Buffer({
      data: new Float32Array(1),
      usage: usage | BufferUsage.COPY_DST,
      shrinkToFit: false,
    });
  const buffer = vertices(BufferUsage.VERTEX);
  // Pixi fills in `instance` only for what the first shader reads, and would then compile all others twice.
  const each = { buffer, stride: VERTEX_SIZE * 4, instance: false };
  return new Geometry({
    attributes: {
      aPosition: { ...each, format: "float32x2", offset: 0 },
      aUV: { ...each, format: "float32x2", offset: 8 },
      aColor: { ...each, format: "unorm8x4", offset: 16 },
      aFlash: { ...each, format: "unorm8x4", offset: 20 },
      aTags: { ...each, format: "uint8x4", offset: 24 },
    },
    indexBuffer: new Buffer({
      data: new Uint32Array(1),
      usage: BufferUsage.INDEX | BufferUsage.COPY_DST,
      shrinkToFit: false,
    }),
  });
}

/** Objects of Pixi's own have none. */
const effectsOf = (element: BatchableElement): Readonly<BatchEffects> => {
  const { renderable } = element as { renderable?: Partial<BatchEffects> };
  return renderable?.flash === undefined ? NO_EFFECTS : (renderable as BatchEffects);
};

const flashes = (element: BatchableElement): boolean => effectsOf(element).flash !== 0;

const tagsOf = (
  textureId: number,
  roundPixels: number,
  additive: boolean,
  spriteOutline = false,
): number =>
  textureId | (roundPixels << 8) | (additive ? 0x10000 : 0) | (spriteOutline ? 0x1000000 : 0);

type Packed = {
  color: number;
  roundPixels: number;
  transform: Texture["textureMatrix"]["mapCoord"];
};

export class EngineBatcher extends Batcher {
  static extension = { type: [ExtensionType.Batcher], name: NAME } as const;
  readonly name = NAME;
  protected readonly vertexSize = VERTEX_SIZE;
  geometry = batchGeometry();
  shader: BatchShader;
  private readonly shaders: BatchShaders;
  /** Batches in which something flashes, or did when they were packed. */
  private readonly flashing = new Set<Batch>();
  private packedFlash = false;

  constructor(options: BatcherOptions) {
    super(options);
    this.shaders = shadersFor(options.maxTextures);
    this.shader = this.shaders[0][1];
  }

  /**
   * A flash costs every pixel of its batch some time, so batches without one have a shader without it. `variant`
   * picks by merging on WebGPU; WebGL always gets the merging one and is told by a uniform.
   */
  shaderOf(batch: Batch, warmUp: boolean, variant: boolean): BatchShader {
    const [plain, flash] = this.shaders;
    const merge = variant ? 1 : 0;
    if (warmUp) return flash[merge];
    if (!this.flashing.has(batch)) return plain[merge];
    if (batch.elements.some(flashes)) return flash[merge];
    this.flashing.delete(batch);
    return plain[merge];
  }

  override begin(): void {
    super.begin();
    this.flashing.clear();
  }

  override break(instructionSet: InstructionSet): void {
    const from = this.batchIndex;
    this.packedFlash = false;
    super.break(instructionSet);
    if (!this.packedFlash) return;
    for (let i = from; i < this.batchIndex; i++) this.flashing.add(this.batches[i] as Batch);
  }

  override updateElement(element: BatchableElement): void {
    super.updateElement(element);
    if (flashes(element)) this.flashing.add(element._batch);
  }

  /** Moves the textures of a batch that is packed but not sent yet to their places in `slots`. */
  renumber({ elements, textures }: Batch, slots: readonly TextureSource[]): void {
    const { uint32View } = this.attributeBuffer;
    const places: number[] = [];
    let same = true;
    for (let i = 0; i < textures.count; i++) {
      const source = textures.textures[i] as TextureSource;
      const slot = slots.indexOf(source);
      textures.ids[source.uid] = slot;
      places.push(slot);
      same &&= slot === i;
    }
    if (same) return;
    for (const element of elements) {
      const id = places[element._textureId] as number;
      if (id === element._textureId) continue;
      element._textureId = id;
      const end = element._attributeStart + element.attributeSize * VERTEX_SIZE;
      for (let at = element._attributeStart + 6; at < end; at += VERTEX_SIZE) {
        uint32View[at] = ((uint32View[at] as number) & ~0xff) | id;
      }
    }
  }

  override packAttributes(
    element: BatchableMeshElement & Packed,
    float32: Float32Array,
    uint32: Uint32Array,
    index: number,
    textureId: number,
  ): void {
    const { a, b, c, d, tx, ty } = element.transform;
    const { flash, additive, cut, spriteOutline } = effectsOf(element);
    if (flash !== 0) this.packedFlash = true;
    const { attributeSize } = element;
    let { positions, uvs, attributeOffset } = element;
    if (cut) {
      const { worldTransform } = (element as unknown as { renderable: Container }).renderable;
      const from = { positions, uvs, start: attributeOffset, vertices: attributeSize };
      ({ positions, uvs } = cutQuads(from, cut, worldTransform));
      attributeOffset = 0;
    }
    const tint = element.color >>> 0;
    const tags = tagsOf(textureId, element.roundPixels, additive, spriteOutline);
    const colors = ColorMesh.colorsOf(element);
    const end = attributeOffset + attributeSize;
    for (let i = attributeOffset, at = index; i < end; i++, at += VERTEX_SIZE) {
      const x = positions[2 * i] as number;
      const y = positions[2 * i + 1] as number;
      float32[at] = a * x + c * y + tx;
      float32[at + 1] = b * x + d * y + ty;
      float32[at + 2] = uvs[2 * i] as number;
      float32[at + 3] = uvs[2 * i + 1] as number;
      uint32[at + 4] =
        colors === undefined
          ? tint
          : tint === 0xffffffff
            ? (colors[i] as number)
            : multiplyColors(colors[i] as number, tint);
      uint32[at + 5] = flash;
      uint32[at + 6] = tags;
    }
  }

  override packQuadAttributes(
    element: BatchableQuadElement & Packed,
    float32: Float32Array,
    uint32: Uint32Array,
    index: number,
    textureId: number,
  ): void {
    const { a, b, c, d, tx, ty } = element.transform;
    const { minX, minY, maxX, maxY } = element.bounds;
    const { uvs } = element.texture;
    const { flash, additive } = effectsOf(element);
    if (flash !== 0) this.packedFlash = true;
    const color = element.color;
    const tags = tagsOf(textureId, element.roundPixels, additive);
    float32[index] = a * minX + c * minY + tx;
    float32[index + 1] = b * minX + d * minY + ty;
    float32[index + 2] = uvs.x0;
    float32[index + 3] = uvs.y0;
    uint32[index + 4] = color;
    uint32[index + 5] = flash;
    uint32[index + 6] = tags;
    float32[index + 7] = a * maxX + c * minY + tx;
    float32[index + 8] = b * maxX + d * minY + ty;
    float32[index + 9] = uvs.x1;
    float32[index + 10] = uvs.y1;
    uint32[index + 11] = color;
    uint32[index + 12] = flash;
    uint32[index + 13] = tags;
    float32[index + 14] = a * maxX + c * maxY + tx;
    float32[index + 15] = b * maxX + d * maxY + ty;
    float32[index + 16] = uvs.x2;
    float32[index + 17] = uvs.y2;
    uint32[index + 18] = color;
    uint32[index + 19] = flash;
    uint32[index + 20] = tags;
    float32[index + 21] = a * minX + c * maxY + tx;
    float32[index + 22] = b * minX + d * maxY + ty;
    float32[index + 23] = uvs.x3;
    float32[index + 24] = uvs.y3;
    uint32[index + 25] = color;
    uint32[index + 26] = flash;
    uint32[index + 27] = tags;
  }
}

/**
 * The textures of a batch on WebGPU. Pixi has one cache of these for the whole page, which keeps every combination of
 * textures there ever was, and warns about each that is destroyed. A destroyed one only makes room here.
 */
class BatchTextures extends BindGroup {
  private batch: Batch | undefined;

  /** `slots` can have more textures than the batch draws. */
  set(batch: Batch, slots: readonly (TextureSource | null)[], size: number): void {
    this.batch = batch;
    for (let i = 0; i < size; i++) {
      const source = slots[i] ?? Texture.EMPTY.source;
      this.setResource(source, 2 * i);
      this.setResource(source.style, 2 * i + 1);
    }
  }

  /** Pixi frees what nothing draws for a while, and a spare image is not drawn. */
  override _touch(now: number): void {
    const { textures, count } = (this.batch as Batch).textures;
    for (let i = 0; i < count; i++) (textures[i] as TextureSource)._gcLastUsed = now;
  }

  protected override onResourceChange(resource: BindResource): void {
    if (!resource.destroyed && !this.isSpare(resource)) {
      super.onResourceChange(resource);
      return;
    }
    const { source } = Texture.EMPTY;
    for (const [at, bound] of Object.entries(this.resources)) {
      if (bound === resource) this.setResource(Number(at) % 2 ? source.style : source, Number(at));
    }
  }

  /** An image that the batch does not draw. If it leaves the GPU, binding it would send it again. */
  private isSpare(resource: BindResource): boolean {
    const { textures, count } = (this.batch as Batch).textures;
    for (let i = 0; i < count; i++) {
      const source = textures[i] as TextureSource;
      if (resource === source || resource === source.style) return false;
    }
    return true;
  }
}

const erases = (instruction: object): boolean => {
  const { blendMode, groupBlendMode } = instruction as Partial<
    Record<"blendMode" | "groupBlendMode", BLEND_MODES>
  >;
  return blendMode === "erase" || groupBlendMode === "erase";
};

/**
 * Sends everything to the batcher above. An additive sprite leaves the alpha behind it alone when it is merged, while
 * the GPU's additive blending raises it. Merge on opaque targets and inside fading groups, where alpha measures
 * how much of the backdrop the group occludes. On other targets each additive run gets its own draw call.
 */
export class EngineBatcherPipe extends BatcherPipe {
  private readonly adaptor: BatcherAdaptor;
  /** Targets without a transparent pixel: their last clear left none, and nothing has been erased since. */
  private readonly filled = new WeakMap<TextureSource, boolean>();
  /** The instruction sets that can make a filled target transparent again. */
  private readonly erasing = new Set<number>();
  /** What is being drawn to; undefined is a canvas without transparency. */
  private target: TextureSource | undefined;
  private merging = true;
  private bound: Shader | undefined;
  /** Batches are reused, and so are these. */
  private readonly textures = new Map<Batch, BatchTextures>();
  private readonly tables = new TextureTables();
  /** Whether WebGL has drawn with the flash shader: some drivers only finish it then, and `prepare` does not draw. */
  private warm = false;

  constructor(renderer: Renderer, adaptor: BatcherAdaptor) {
    super(renderer, adaptor);
    this.adaptor = adaptor;
    renderer.runners.prerender.add(this);
    renderer.runners.contextChange.add(this);
  }

  contextChange(): void {
    this.warm = false;
  }

  prerender({ target, clear, clearColor }: RenderOptions): void {
    const { view } = this.renderer;
    const source =
      target === undefined || target === view.renderTarget
        ? view.texture.source
        : ((target as Texture).source ?? (target as RenderTarget).colorTexture);
    if (clear) this.filled.set(source, ((clearColor as number[] | undefined)?.[3] ?? 0) === 1);
    // The canvas has no alpha channel unless its background is transparent.
    const opaque = source === view.texture.source && this.renderer.background.alpha === 1;
    this.target = opaque ? undefined : source;
  }

  override addToBatch(element: BatchableElement, instructionSet: InstructionSet): void {
    if (element.batcherName === "default") element.batcherName = NAME;
    super.addToBatch(element, instructionSet);
  }

  override buildEnd(instructionSet: InstructionSet): void {
    super.buildEnd(instructionSet);
    const { instructions, instructionSize, uid } = instructionSet;
    const gpu = this.renderer.name === "webgpu";
    if (gpu) this.tables.clean();
    this.erasing.delete(uid);
    for (let i = 0; i < instructionSize; i++) {
      const instruction = instructions[i] as object;
      if (erases(instruction)) this.erasing.add(uid);
      if (gpu && instruction instanceof Batch) this.bindTextures(instruction);
    }
  }

  override destroyInstructionSet(instructionSet: InstructionSet): void {
    super.destroyInstructionSet(instructionSet);
    this.erasing.delete(instructionSet.uid);
  }

  override destroy(): void {
    for (const textures of this.textures.values()) textures.destroy();
    this.textures.clear();
    super.destroy();
  }

  override execute(batch: Batch): void {
    const shader = this.start(batch);
    const diag = activeDiagnostic(this.renderer);
    if (this.merging || batch.blendMode !== "normal") {
      diag?.onBatcherExecute(batch, shader);
      this.adaptor.execute(this, batch);
    } else this.executeRuns(batch, shader, diag);
  }

  private bindTextures(batch: Batch): void {
    const { batcher, textures: own } = batch;
    const size = this.renderer.limits.maxBatchableTextures;
    let slots: readonly (TextureSource | null)[] = own.textures;
    if (batcher instanceof EngineBatcher) {
      const shared = this.tables.withAll(own.textures, own.count, size);
      if (shared) batcher.renumber(batch, (slots = shared));
    }
    let textures = this.textures.get(batch);
    if (!textures) this.textures.set(batch, (textures = new BatchTextures()));
    textures.set(batch, slots, size);
    batch.bindGroup = textures;
  }

  /** The batches of one `break` are drawn right after each other and share the geometry. */
  private start(batch: Batch): Shader {
    const { batcher } = batch;
    const first = batch.action === "startBatch";
    if (first) this.merging = this.canMerge();
    const gpu = this.renderer.name === "webgpu";
    const shader =
      batcher instanceof EngineBatcher
        ? batcher.shaderOf(batch, !gpu && !this.warm, !gpu || this.merging)
        : batcher.shader;
    this.warm = true;
    if (!first && shader === this.bound) return shader;
    this.bound = shader;
    this.adaptor.start(this, batcher.geometry, shader);
    if (!gpu && shader instanceof BatchShader) this.uploadBatchUniforms(shader);
    return shader;
  }

  /** Not in `prerender`: only now is it known whether this frame erases. */
  private canMerge(): boolean {
    const { target } = this;
    const active = this.renderer.renderTarget.renderTarget?.colorTexture;
    if (active && active !== (target ?? this.renderer.view.texture.source)) {
      return (
        canvasGroupPipe(this.renderer)?.isGroupTarget(active) || this.filled.get(active) === true
      );
    }
    if (!target) return true;
    if (this.erasing.size > 0) this.filled.set(target, false);
    return this.filled.get(target) === true;
  }

  private uploadBatchUniforms({ merge, flashing }: BatchShader): void {
    merge.uniforms.uMergeAdditive = this.merging ? 1 : 0;
    if (flashing) {
      const { viewport, renderTarget } = this.renderer.renderTarget;
      const rect = merge.uniforms.uViewport;
      // Pixi flips the root viewport's origin when it calls gl.viewport.
      rect[0] = viewport.x;
      rect[1] = renderTarget.isRoot
        ? renderTarget.pixelHeight - viewport.y - viewport.height
        : viewport.y;
      rect[2] = viewport.width;
      rect[3] = viewport.height;
    }
    (this.renderer as WebGLRenderer).shader.updateUniformGroup(merge);
  }

  private executeRuns(batch: Batch, shader: Shader, diag?: DiagnosticSession): void {
    const { elements, start, size } = batch;
    const end = start + size;
    let from = start;
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i] as BatchableElement;
      const next = elements[i + 1];
      const { additive } = effectsOf(element);
      if (next && effectsOf(next).additive === additive) continue;
      const to = next ? next._indexStart : end;
      batch.start = from;
      batch.size = to - from;
      batch.blendMode = additive ? "add" : "normal";
      // The first run can itself be additive on a transparent target.
      diag?.onBatcherExecute(batch, shader, from !== start);
      this.adaptor.execute(this, batch);
      from = to;
    }
    batch.start = start;
    batch.size = size;
    batch.blendMode = "normal";
  }
}

/**
 * Pixi takes the first pipe of a name and makes its own batcher by class, so a batcher alone cannot replace it. Only a
 * renderer whose code has run forgets Pixi's pipe, so `gpuDevice` calls this again: releases load that code later.
 */
export function replaceBatcherPipe(): void {
  extensions.remove(BatcherPipe);
  extensions.add(EngineBatcherPipe);
}

extensions.add(EngineBatcher);
replaceBatcherPipe();
