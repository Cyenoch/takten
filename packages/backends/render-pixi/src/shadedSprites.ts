import type { EntityId } from "@takten/ecs";
import {
  MAX_SHADER_PARAMS,
  shaderParamSize,
  type ShaderDef,
  type BatchBreakReason,
} from "@takten/render";
import {
  Buffer,
  BufferUsage,
  ExtensionType,
  extensions,
  getAdjustedBlendModeBlend,
  Shader,
  RenderTexture,
  Sprite,
  State,
  Texture,
  UniformGroup,
  type BLEND_MODES,
  type Container,
  type Instruction,
  type InstructionSet,
  type Renderer,
  type RenderPipe,
  type TextureSource,
  type WebGLRenderer,
  type WebGPURenderer,
} from "pixi.js";

import { BatchSprite } from "./batchNodes";
import { MAX_BATCHED_SHADER_PARAMS, usesParamAttributes } from "./customUniforms";
import type { Drawable } from "./device";
import { activeDiagnostic } from "./diagnostics";
import { createGlobalUniformGroup, globalUboOf } from "./globalUbo";
import { bindQuadsAt, destroyQuads, quadInstances, type QuadInstances } from "./instances";
import { writeTrimBounds } from "./meshNode";
import { setTexture, textureResources } from "./programs";
import {
  normalUniforms,
  paramVectors,
  shadedBaseUniforms,
  shadedInstanceParamsUniforms,
  shadedLayout,
  shadedPrograms,
  shadedUniforms,
  UBO_INSTANCE_VECTORS,
} from "./shadedShader";

const NAME = "shadedSprites";

/** 32-bit words of a sprite before its parameters, see `shadedLayout`. */
const WORDS = 29;
/** Sprites that a new buffer has room for at least, half of it for growing. */
const FIRST_ROOM = 64;

/** Reserve one sampler for the auxiliary map. Limit the branch count on mobile GPUs. */
export function spriteSlots(renderer: Renderer, def: ShaderDef, surface = false): number {
  return def.spriteBatch
    ? Math.max(1, Math.min(8, renderer.limits.maxBatchableTextures - (surface ? 2 : 1)))
    : 1;
}

export class PlainSprite extends BatchSprite {
  override renderPipeId = "sprite";
  run: Run | undefined;
  sourceSlot = 0;
  def: ShaderDef | undefined;
  map = Texture.EMPTY;
  ownerEntity?: EntityId;
  ownerWorld?: "game" | "presentation";
  textureHandle?: number;

  join(program: ShadedSprite | undefined): void {
    const map = program?.map ?? Texture.EMPTY;
    if (this.def === program?.def && this.map === map) return;
    this.def = program?.def;
    this.map = map;
    this.renderPipeId = program ? NAME : "sprite";
    this.run = undefined;
    this.onViewUpdate();
    if (this.parentRenderGroup) this.parentRenderGroup.structureDidChange = true;
  }
}

/** A second draw of a shaded quad into the normal buffer. Shares the colour pass's parameters. */
export class SurfaceSprite extends Sprite {
  override readonly renderPipeId = NAME;
  run: Run | undefined;
  sourceSlot = 0;
  picture!: ShadedSprite | PlainSprite;
  normal = Texture.EMPTY;
  strength = 0;
  specular = 0;

  get def() {
    return this.picture.def;
  }
  get map() {
    return this.picture.map;
  }
  get ownerWorld() {
    return this.picture.ownerWorld;
  }
  get ownerEntity() {
    return this.picture.ownerEntity;
  }
  get textureHandle() {
    return this.picture.textureHandle;
  }

  use(picture: ShadedSprite | PlainSprite, normal: Texture): void {
    if (this.run?.def !== picture.def || this.run?.map !== picture.map || normal !== this.normal) {
      this.onViewUpdate();
    }
    this.picture = picture;
    this.normal = normal;
    this.texture = picture.texture;
    this.anchor.copyFrom(picture.anchor);
  }
}

type OrderedSprite = ShadedSprite | PlainSprite | SurfaceSprite;

function readsTarget(sprite: OrderedSprite): boolean {
  return sprite.texture instanceof RenderTexture || sprite.map instanceof RenderTexture;
}

/** Only bridge plain sprites bounded by compatible treatments in the established draw order. */
export class SpriteSequence {
  private readonly pending: PlainSprite[] = [];
  private previous?: ShadedSprite;
  visit(node: Container | undefined): void {
    if (
      node instanceof PlainSprite &&
      node.blendMode === "normal" &&
      !(node.texture instanceof RenderTexture)
    ) {
      if (this.previous && node.parent === this.previous.parent) this.pending.push(node);
      else node.join(undefined);
      return;
    }
    const next =
      node instanceof ShadedSprite &&
      node.def?.spriteBatch &&
      node.blendMode === "normal" &&
      !readsTarget(node)
        ? node
        : undefined;
    if (this.pending.length) {
      const prev = this.previous!;
      const program =
        next && next.def === prev.def && next.parent === prev.parent && next.map === prev.map
          ? next
          : undefined;
      for (const plain of this.pending) plain.join(program);
      this.pending.length = 0;
    }
    if (node instanceof PlainSprite) node.join(undefined);
    this.previous = next;
  }
}

/** A sprite with a custom shader. Neighbours in the draw order with the same shader and images are one draw call. */
export class ShadedSprite extends Sprite {
  override readonly renderPipeId = NAME;
  ownerEntity?: EntityId;
  ownerWorld?: "game" | "presentation";
  textureHandle?: number;
  /** 0xAABBGGRR. Its alpha is how much of the picture's colour it replaces. */
  flash = 0;
  params = new Float32Array(MAX_SHADER_PARAMS);
  /** Simulated seconds for sprites or local playback time for particle instances. */
  time = 0;
  def: ShaderDef | undefined;
  map = Texture.EMPTY;
  run: Run | undefined;
  sourceSlot = 0;

  shade(def: ShaderDef, map: Texture): void {
    const needed = shaderParamSize(def);
    if (needed > this.params.length) {
      const next = new Float32Array(Math.max(needed, MAX_BATCHED_SHADER_PARAMS));
      next.set(this.params);
      this.params = next;
    }
    if (def === this.def && map === this.map) return;
    this.def = def;
    this.map = map;
    // Program and map changes invalidate the render instructions even on a stationary sprite.
    this.onViewUpdate();
  }
}

/** Sprites that follow each other. Pixi keeps it in the list of what a layer draws. */
class Run implements Instruction {
  readonly renderPipeId = NAME;
  readonly canBundle = false;
  readonly sprites: OrderedSprite[] = [];
  readonly sources: TextureSource[] = [];
  source: TextureSource = Texture.EMPTY.source;
  boundary?: BatchBreakReason;
  normal?: Texture;
  def: ShaderDef | undefined;
  map = Texture.EMPTY;
  groupBlendMode: BLEND_MODES = "normal";
  /** Where its sprites are this time. */
  quads: RunQuads | undefined;
  first = 0;

  constructor(readonly list: InstructionSet) {}

  begin(sprite: OrderedSprite): void {
    this.sources.length = 0;
    this.sprites.length = 0;
    this.source = sprite.texture.source;
    this.normal = sprite instanceof SurfaceSprite ? sprite.normal : undefined;
    this.def = sprite.def;
    this.map = sprite.map;
    this.groupBlendMode = sprite.groupBlendMode;
  }

  split(sprite: OrderedSprite, capacity: number): BatchBreakReason | undefined {
    if (sprite.def !== this.def) return "shader_change";
    if ((sprite instanceof SurfaceSprite ? sprite.normal : undefined) !== this.normal)
      return "material_map";
    if (sprite.map !== this.map)
      return sprite.map instanceof RenderTexture || this.map instanceof RenderTexture
        ? "target_read"
        : "material_map";
    if (sprite.groupBlendMode !== this.groupBlendMode) return "blend_mode";
    const { source } = sprite.texture;
    if (this.sources.includes(source)) return;
    if (readsTarget(sprite) || readsTarget(this.sprites[0]!)) return "target_read";
    if (source.alphaMode !== this.source.alphaMode) return "texture_sampling";
    return this.sources.length >= capacity ? "texture_limit" : undefined;
  }

  add(sprite: OrderedSprite): void {
    const source = sprite.texture.source;
    const slot = this.sources.indexOf(source);
    sprite.sourceSlot = slot < 0 ? this.sources.push(source) - 1 : slot;
    this.sprites.push(sprite);
    sprite.run = this;
  }
}

/** The runs of one list with the same shader and `map`: one buffer, which is sent before the first of them is drawn. */
export class RunQuads {
  readonly shader: Shader;
  private readonly group = new UniformGroup(shadedUniforms(), { ubo: true, isStatic: true });
  private readonly normalGroup;
  private normal = Texture.EMPTY;
  private readonly attributeMode: boolean;
  private readonly paramVecs: number;
  private readonly paramWords: number;
  private readonly chunkCapacity: number;
  private readonly uboGroup: UniformGroup | undefined;
  private readonly baseGroup: UniformGroup | undefined;
  private readonly storageBuffer: Buffer | undefined;
  private readonly quads: QuadInstances;
  private readonly state = State.for2d();
  private floats = new Float32Array(0);
  private colors = new Uint32Array(0);
  private paramFloats = new Float32Array(0);
  private map = Texture.EMPTY;
  private count = 0;
  private uploadedChunk = -1;

  private readonly sources: string[];
  constructor(
    readonly def: ShaderDef,
    slots = 1,
    private readonly surface = false,
  ) {
    this.normalGroup = surface
      ? new UniformGroup(normalUniforms(), { ubo: true, isStatic: true })
      : undefined;
    this.sources = Array.from({ length: slots }, (_, i) => (i === 0 ? "uTexture" : `uSource${i}`));
    this.attributeMode = usesParamAttributes(def);
    this.paramVecs = paramVectors(def);
    this.paramWords = this.paramVecs * 4;
    this.chunkCapacity = this.attributeMode
      ? Infinity
      : Math.max(1, Math.floor(UBO_INSTANCE_VECTORS / Math.max(1, this.paramVecs)));
    this.quads = quadInstances(shadedLayout(def, surface));
    if (!this.attributeMode) {
      this.uboGroup = new UniformGroup(shadedInstanceParamsUniforms(), {
        ubo: true,
        isStatic: true,
      });
      this.baseGroup = new UniformGroup(shadedBaseUniforms());
      this.storageBuffer = new Buffer({
        data: new Float32Array(Math.max(4, this.paramWords)),
        usage: BufferUsage.STORAGE | BufferUsage.COPY_DST,
        shrinkToFit: false,
      });
    }
    this.shader = new Shader({
      ...shadedPrograms(def, this.sources, surface),
      resources: {
        shadedValues: this.group,
        ...(surface && {
          normalValues: this.normalGroup,
          ...textureResources("uNormalMap", Texture.EMPTY.source),
        }),
        ...Object.assign(
          {},
          ...this.sources.map((name) => textureResources(name, Texture.EMPTY.source)),
        ),
        ...textureResources("uMap", Texture.EMPTY.source),
        ...(this.uboGroup && { shadedInstanceParams: this.uboGroup }),
        ...(this.baseGroup && { shadedBase: this.baseGroup }),
        ...(this.storageBuffer && { uInstanceParams: this.storageBuffer }),
        ...(def.globals && { taktenGlobals: createGlobalUniformGroup(def.globals) }),
      },
    });
  }

  bindGlobals(group: UniformGroup | undefined): void {
    if (group && this.shader.resources.taktenGlobals !== group) {
      this.shader.resources.taktenGlobals = group;
    }
  }

  get floatsBuffer(): ArrayBuffer {
    return this.floats.buffer;
  }

  get paramFloatsBuffer(): ArrayBuffer {
    return this.paramFloats.buffer;
  }

  /** For compiling it. */
  into(target: Texture): Drawable {
    return { geometry: this.quads.geometry, shader: this.shader, state: this.state, target };
  }

  takes({ def, map, normal }: Run): boolean {
    return (
      def === this.def &&
      this.surface === !!normal &&
      (this.count === 0 || (map === this.map && (!normal || normal === this.normal)))
    );
  }

  /** Makes room for a run. Call it for all of them before `write`. */
  add(run: Run): void {
    run.quads = this;
    run.first = this.count;
    this.map = run.map;
    this.normal = run.normal ?? Texture.EMPTY;
    this.count += run.sprites.length;
  }

  write({ sprites, first }: Run): void {
    const { words, buffer } = this.quads;
    const size = this.count * words;
    if (size > this.floats.length) {
      this.floats = new Float32Array(Math.max(size, FIRST_ROOM * words) * 2);
      this.colors = new Uint32Array(this.floats.buffer);
      buffer.data = this.floats;
    }
    if (!this.attributeMode) {
      const paramSize = this.count * this.paramWords;
      if (paramSize > this.paramFloats.length) {
        this.paramFloats = new Float32Array(Math.max(paramSize, FIRST_ROOM * this.paramWords) * 2);
      }
    }
    sprites.forEach((sprite, i) => this.writeSprite(sprite, first + i));
  }

  send(isWebGPU: boolean): void {
    if (this.count === 0) return;
    this.quads.buffer.update(this.count * this.quads.words * 4);
    const { uniforms } = this.group;
    const { mapCoord, uClampFrame } = this.map.textureMatrix;
    uniforms.uMapMatrix = mapCoord;
    uniforms.uMapClamp.set(uClampFrame);
    this.group.update();
    if (this.normalGroup) {
      const { uniforms } = this.normalGroup;
      uniforms.uNormalMatrix = this.normal.textureMatrix.mapCoord;
      uniforms.uNormalLimits.set(this.normal.textureMatrix.uClampFrame);
      this.normalGroup.update();
      setTexture(this.shader, "uNormalMap", this.normal.source);
    }
    setTexture(this.shader, "uMap", this.map.source);
    if (this.attributeMode) return;
    if (isWebGPU) {
      const sb = this.storageBuffer!;
      const activeFloats = this.count * this.paramWords;
      if (sb.data !== this.paramFloats) sb.setDataWithSize(this.paramFloats, activeFloats, true);
      else sb.update(activeFloats * 4, 0);
      return;
    }
    const ubo = this.uboGroup!;
    const count0 = Math.min(this.count, this.chunkCapacity);
    const floats0 = count0 * this.paramWords;
    if (ubo.buffer) {
      const dst = ubo.buffer.data as Float32Array;
      for (let i = 0; i < floats0; i++) dst[i] = this.paramFloats[i] as number;
      ubo.buffer.update(floats0 * 4, 0);
    } else {
      const dst = ubo.uniforms.uInstanceParams as Float32Array;
      for (let i = 0; i < floats0; i++) dst[i] = this.paramFloats[i] as number;
      ubo.update();
    }
    this.uploadedChunk = 0;
  }

  draw(renderer: Renderer, { sprites, source, sources, groupBlendMode, first }: Run): void {
    const { shader, state, quads } = this;
    const { geometry } = quads;
    for (let i = 0; i < this.sources.length; i++)
      setTexture(shader, this.sources[i]!, sources[i] ?? Texture.EMPTY.source);
    state.blendMode = this.surface ? "normal" : getAdjustedBlendModeBlend(groupBlendMode, source);
    const instanceCount = sprites.length;
    const { bindGroup } = renderer.globalUniforms;
    if (renderer.name === "webgpu") {
      shader.groups[0] = bindGroup;
      const draw = { geometry, shader, state, instanceCount, firstInstance: first };
      (renderer as WebGPURenderer).encoder.draw(draw);
      return;
    }
    const webgl = renderer as WebGLRenderer;
    shader.groups[100] = bindGroup;
    if (this.attributeMode) {
      webgl.shader.bind(shader);
      bindQuadsAt(webgl, quads, shader, first);
      webgl.state.set(state);
      webgl.geometry.draw(geometry.topology, undefined, undefined, instanceCount);
      return;
    }
    const baseGroup = this.baseGroup!;
    const firstChunkStart = Math.floor(first / this.chunkCapacity) * this.chunkCapacity;
    baseGroup.uniforms.uBaseInstance = first - firstChunkStart;
    webgl.shader.bind(shader);
    webgl.geometry.bind(geometry, shader.glProgram);
    webgl.state.set(state);
    let cursor = first;
    const end = first + instanceCount;
    let chunkCalls = 0;
    const diag = activeDiagnostic(renderer);
    while (cursor < end) {
      const chunkIndex = Math.floor(cursor / this.chunkCapacity);
      const chunkStart = chunkIndex * this.chunkCapacity;
      const chunkEnd = Math.min(end, chunkStart + this.chunkCapacity);
      const sliceCount = chunkEnd - cursor;
      if (chunkIndex !== this.uploadedChunk) {
        this.uploadGlChunk(webgl, chunkIndex, chunkStart);
      }
      if (chunkCalls > 0 && diag) diag.onShadedChunkSplit(this.def, sprites[cursor - first]);
      baseGroup.uniforms.uBaseInstance = cursor - chunkStart;
      webgl.shader.updateUniformGroup(baseGroup);
      bindQuadsAt(webgl, quads, shader, cursor);
      webgl.geometry.draw(geometry.topology, undefined, undefined, sliceCount);
      cursor = chunkEnd;
      chunkCalls++;
    }
  }

  /** The `render` has drawn everything. Nothing keeps a texture that the game may unload. */
  end(): void {
    if (this.count === 0) return;
    this.count = 0;
    this.uploadedChunk = -1;
    this.map = this.normal = Texture.EMPTY;
    if (this.surface) setTexture(this.shader, "uNormalMap", Texture.EMPTY.source);
    for (const name of this.sources) setTexture(this.shader, name, Texture.EMPTY.source);
    setTexture(this.shader, "uMap", Texture.EMPTY.source);
  }

  destroy(): void {
    destroyQuads(this.quads);
    this.shader.destroy();
    this.group.buffer?.destroy();
    this.normalGroup?.buffer?.destroy();
    this.uboGroup?.buffer?.destroy();
    this.storageBuffer?.destroy();
  }

  private uploadGlChunk(webgl: WebGLRenderer, chunkIndex: number, chunkStart: number): void {
    const uboBuffer = this.uboGroup?.buffer;
    if (!uboBuffer) {
      this.uploadedChunk = chunkIndex;
      return;
    }
    const dst = uboBuffer.data as Float32Array;
    const count = Math.min(this.count, chunkStart + this.chunkCapacity) - chunkStart;
    const floats = count * this.paramWords;
    const srcOffset = chunkStart * this.paramWords;
    for (let i = 0; i < floats; i++) dst[i] = this.paramFloats[srcOffset + i] as number;
    uboBuffer.update(floats * 4, 0);
    webgl.buffer.updateBuffer(uboBuffer);
    this.uploadedChunk = chunkIndex;
  }

  private writeSprite(sprite: OrderedSprite, index: number): void {
    const { floats, colors } = this;
    const base = index * this.quads.words;
    let at = base;
    const { a, b, c, d, tx, ty } = sprite.groupTransform;
    const { texture, anchor } = sprite;
    const { orig, trim, textureMatrix } = texture;
    const origW = orig.width;
    const origH = orig.height;
    const trimX = trim ? trim.x : 0;
    const trimY = trim ? trim.y : 0;
    const quadW = trim ? trim.width : origW;
    const quadH = trim ? trim.height : origH;
    const x0 = trimX - anchor.x * origW;
    const y0 = trimY - anchor.y * origH;
    const uv = textureMatrix.mapCoord;
    const limits = textureMatrix.uClampFrame;
    floats[at] = a * quadW;
    floats[at + 1] = b * quadW;
    floats[at + 2] = c * quadH;
    floats[at + 3] = d * quadH;
    floats[at + 4] = tx + a * x0 + c * y0;
    floats[at + 5] = ty + b * x0 + d * y0;
    floats[at + 6] = origW;
    floats[at + 7] = origH;
    const picture = sprite instanceof SurfaceSprite ? sprite.picture : sprite;
    if (sprite instanceof SurfaceSprite) {
      floats[at + 8] = sprite.normal === Texture.EMPTY ? 0 : 1;
      floats[at + 9] = sprite.strength;
      floats[at + 10] = sprite.specular;
      floats[at + 11] = sprite.alpha;
      // Four surface floats take the place of two packed colours.
      at += 2;
    } else {
      colors[at + 8] = sprite.groupColorAlpha;
      colors[at + 9] = sprite.flash;
    }
    floats[at + 10] = uv.a;
    floats[at + 11] = uv.b;
    floats[at + 12] = uv.c;
    floats[at + 13] = uv.d;
    floats[at + 14] = uv.tx;
    floats[at + 15] = uv.ty;
    for (let i = 0; i < 4; i++) floats[at + 16 + i] = limits[i] as number;
    floats[at + 20] = origW > 0 ? trimX / origW : 0;
    floats[at + 21] = origH > 0 ? trimY / origH : 0;
    floats[at + 22] = origW > 0 ? quadW / origW : 1;
    floats[at + 23] = origH > 0 ? quadH / origH : 1;
    writeTrimBounds(texture, floats, at + 24);
    const plain = picture instanceof PlainSprite;
    floats[at + 28] = plain ? 0 : picture.time;
    let start = WORDS;
    if (this.def.spriteBatch) {
      // Magnitude is the one-based texture slot. Negative selects the plain treatment.
      floats[at + start++] = (sprite.sourceSlot + 1) * (plain ? -1 : 1);
    }
    if (plain) {
      floats.fill(0, at + start, base + this.quads.words);
      return;
    }
    if (this.attributeMode) {
      for (let i = 0; i < this.paramWords; i++) floats[at + start + i] = picture.params[i]!;
      return;
    }
    const pAt = index * this.paramWords;
    for (let i = 0; i < this.paramWords; i++) {
      this.paramFloats[pAt + i] = (picture.params[i] as number | undefined) ?? 0;
    }
  }
}

/** Pixi's way to teach a renderer a new kind of node. */
export class ShadedSpritePipe implements RenderPipe<OrderedSprite> {
  static extension = {
    type: [ExtensionType.WebGLPipes, ExtensionType.WebGPUPipes],
    name: NAME,
  } as const;
  private readonly lists = new Map<InstructionSet, { tick: number; readonly quads: RunQuads[] }>();

  constructor(private readonly renderer: Renderer) {
    renderer.runners.renderEnd.add(this);
  }

  renderEnd(): void {
    for (const { quads } of this.lists.values()) for (const q of quads) q.end();
  }

  addRenderable(sprite: OrderedSprite, instructions: InstructionSet): void {
    this.renderer.renderPipes.batch.break(instructions);
    const at = instructions.instructionSize;
    const last = at > 0 ? instructions.instructions[at - 1] : undefined;
    const boundary =
      last instanceof Run
        ? last.split(
            sprite,
            spriteSlots(this.renderer, sprite.def!, sprite instanceof SurfaceSprite),
          )
        : undefined;
    if (last instanceof Run && !boundary) {
      last.add(sprite);
      return;
    }
    // The list keeps what it had in this place before it was built again.
    const old = instructions.instructions[at];
    const run = old instanceof Run ? old : new Run(instructions);
    run.boundary = boundary;
    run.begin(sprite);
    run.add(sprite);
    instructions.add(run);
  }

  updateRenderable(): void {}

  validateRenderable(sprite: OrderedSprite): boolean {
    const { run } = sprite;
    return (
      !run ||
      run.sources[sprite.sourceSlot] !== sprite.texture.source ||
      !!run.split(sprite, run.sources.length)
    );
  }

  execute(run: Run): void {
    const { renderer } = this;
    let list = this.lists.get(run.list);
    if (!list) this.lists.set(run.list, (list = { tick: -1, quads: [] }));
    if (list.tick !== renderer.tick) {
      list.tick = renderer.tick;
      this.prepare(run.list, list.quads);
    }
    const diagnostic = activeDiagnostic(renderer);
    if (diagnostic) for (const source of run.sources) diagnostic.read(source);
    diagnostic?.read(run.map.source);
    if (run.normal) diagnostic?.read(run.normal.source);
    if (diagnostic) {
      const targetRead = readsTarget(run.sprites[0]!);
      diagnostic.onShadedExecute(
        run.def,
        run.groupBlendMode,
        run.sprites.length,
        run.sprites[0],
        targetRead ? "target_read" : run.boundary,
        spriteSlots(renderer, run.def!, !!run.normal),
        targetRead ? "target_read" : run.def?.spriteBatch ? undefined : "independent_program",
      );
    }
    (run.quads as RunQuads).draw(renderer, run);
  }

  destroyInstructionSet(instructions: InstructionSet): void {
    for (const quads of this.lists.get(instructions)?.quads ?? []) quads.destroy();
    this.lists.delete(instructions);
  }

  destroy(): void {
    for (const { quads } of this.lists.values()) for (const q of quads) q.destroy();
    this.lists.clear();
  }

  /** Sends the sprites of all runs in the list. */
  private prepare({ instructions, instructionSize }: InstructionSet, all: RunQuads[]) {
    for (let i = 0; i < instructionSize; i++) {
      const run = instructions[i];
      if (!(run instanceof Run)) continue;
      let quads = all.find((q) => q.takes(run));
      if (!quads)
        all.push(
          (quads = new RunQuads(
            run.def!,
            spriteSlots(this.renderer, run.def!, !!run.normal),
            !!run.normal,
          )),
        );
      quads.add(run);
    }
    for (let i = 0; i < instructionSize; i++) {
      const run = instructions[i];
      if (run instanceof Run) (run.quads as RunQuads).write(run);
    }
    const isWebGPU = this.renderer.name === "webgpu";
    const globalUbo = globalUboOf(this.renderer);
    for (const quads of all) {
      if (quads.def.globals && globalUbo) {
        quads.bindGlobals(globalUbo.groupFor(quads.def.globals));
      }
      quads.send(isWebGPU);
    }
  }
}

extensions.add(ShadedSpritePipe);
