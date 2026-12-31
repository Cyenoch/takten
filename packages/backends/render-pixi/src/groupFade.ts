import type { UiNode } from "@takten/ui";
import type { EntityId } from "@takten/ecs";
import {
  Bounds,
  Container,
  ExtensionType,
  extensions,
  Geometry,
  getAdjustedBlendModeBlend,
  Matrix,
  Rectangle,
  Shader,
  State,
  Texture,
  UniformGroup,
  type BindState,
  type DestroyOptions,
  type Effect,
  type Instruction,
  type InstructionPipe,
  type InstructionSet,
  type Renderer,
  type RenderTexture,
  type TextureSource,
  type WebGLRenderer,
  type WebGPURenderer,
} from "pixi.js";

import { boundsOf, hasMeasure } from "./bounds";
import type { Drawable } from "./device";
import { activeDiagnostic } from "./diagnostics";
import { unitQuad } from "./pass";
import { attachmentBytes, TargetPool } from "./pool";
import { programs, setTexture, textureResources } from "./programs";

const NAME = "canvasGroup";
const TRANSPARENT: [number, number, number, number] = [0, 0, 0, 0];

const VERTEX = `#version 300 es
in vec2 aPosition;
uniform mat3 uProjectionMatrix;
layout(std140) uniform canvasGroupValues {
  vec4 uRect;
  vec4 uUvRect;
  vec4 uUvClamp;
  float uAlpha;
};
out vec2 vUv;
void main() {
  vec2 p = uRect.xy + aPosition * uRect.zw;
  vUv = mix(uUvRect.xy, uUvRect.zw, aPosition);
  gl_Position = vec4((uProjectionMatrix * vec3(p, 1.0)).xy, 0.0, 1.0);
}`;

export const CANVAS_GROUP_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTexture;
uniform vec4 uWorldColorAlpha;
layout(std140) uniform canvasGroupValues {
  vec4 uRect;
  vec4 uUvRect;
  vec4 uUvClamp;
  float uAlpha;
};
out vec4 finalColor;
void main() {
  vec4 c = texture(uTexture, clamp(vUv, uUvClamp.xy, uUvClamp.zw));
  finalColor = c * uAlpha * uWorldColorAlpha;
}`;

const canvasGroupUniforms = () => ({
  uRect: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uUvRect: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uUvClamp: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uAlpha: { value: 1, type: "f32" as const },
});

function nextBucketPixels(pixels: number): number {
  let size = 32;
  while (size < pixels) size <<= 1;
  return size;
}

/**
 * Lightweight scoped group effect that renders a subtree once into a pooled `RenderTexture` and composites it
 * back as a single quad multiplied by `alpha`, avoiding Pixi `AlphaFilter` / `FilterSystem` overhead and
 * `source.resource` mutation.
 */
export class CanvasGroup implements Effect {
  readonly pipe = NAME;
  readonly priority = 1;

  owner?: UiNode;
  reason = "";
  constructor(public alpha = 1) {}

  destroy(): void {}
}

interface CanvasGroupInstruction extends Instruction {
  readonly renderPipeId: typeof NAME;
  readonly action: "push" | "pop";
  readonly effect: CanvasGroup;
  readonly container: Container;
}

export interface BackdropGroupLayer {
  outerSource: TextureSource | undefined;
  outerOffsetX: number;
  outerOffsetY: number;
  outerVpX: number;
  outerVpY: number;
  outerVpW: number;
  outerVpH: number;
  outerRes: number;
  rt: RenderTexture | undefined;
  offsetX: number;
  offsetY: number;
  w: number;
  h: number;
}

interface ActiveSlot {
  readonly savedBindState: BindState;
  readonly subFrame: Rectangle;
  readonly offset: { x: number; y: number };
  rt: RenderTexture | undefined;
  skipped: boolean;
  muted: boolean;
  pushedUniforms: boolean;
  boundTarget: boolean;
  dstX: number;
  dstY: number;
  w: number;
  h: number;
  outerSource: TextureSource | undefined;
  outerOffsetX: number;
  outerOffsetY: number;
  outerVpX: number;
  outerVpY: number;
  outerVpW: number;
  outerVpH: number;
  outerRes: number;
}

function collectSubtreeBounds(
  node: Container,
  groupToOuter: Matrix,
  outBounds: Bounds,
  scratch: Matrix,
  matrixPool: Matrix[],
  depth: number,
): void {
  if (!node.visible || !node.renderable || !node.measurable || !node.includeInBuild) return;
  let nextGroupToOuter = groupToOuter;
  if (node.renderGroup) {
    const m = (matrixPool[depth] ??= new Matrix());
    m.appendFrom(node.relativeGroupTransform, groupToOuter);
    nextGroupToOuter = m;
    depth++;
  }
  if (node.boundsArea) {
    scratch.appendFrom(node.groupTransform, nextGroupToOuter);
    outBounds.addRect(node.boundsArea, scratch);
    return;
  }
  if (node.renderPipeId || hasMeasure(node)) {
    const rect = boundsOf(node);
    if (rect) {
      scratch.appendFrom(node.groupTransform, nextGroupToOuter);
      outBounds.addFrame(rect.x, rect.y, rect.x + rect.width, rect.y + rect.height, scratch);
    }
  }
  const { children } = node;
  for (let i = 0; i < children.length; i++) {
    collectSubtreeBounds(children[i]!, nextGroupToOuter, outBounds, scratch, matrixPool, depth);
  }
}

/** Dedicated Pixi `RenderPipe` for `CanvasGroup` effects backed by `TargetPool`. */
export class CanvasGroupPipe implements InstructionPipe<CanvasGroupInstruction> {
  static extension = {
    type: [ExtensionType.WebGLPipes, ExtensionType.WebGPUPipes],
    name: NAME,
  } as const;

  private readonly buildStack: number[] = [];
  private readonly activeStack: ActiveSlot[] = [];
  private readonly slotPool: ActiveSlot[] = [];
  private readonly bounds = new Bounds();
  private readonly scratchMatrix = new Matrix();
  private readonly groupMatrices: Matrix[] = [];
  private readonly state = State.for2d();
  private readonly uniformGroup = new UniformGroup(canvasGroupUniforms(), { ubo: true });
  private readonly uniformGroupPool: UniformGroup[] = [];
  private uniformCursor = 0;
  private muteDepth = 0;
  private savedColorMask = 0b1111;
  private externalPool: TargetPool | undefined;
  private ownPool: TargetPool | undefined;
  private geometry: Geometry | undefined;
  private shader: Shader | undefined;

  constructor(private readonly renderer: Renderer) {
    renderer.runners.renderEnd.add(this);
    renderer.runners.contextChange?.add(this);
  }

  /** Shares the `Compositor`'s `TargetPool` across world and UI renders. */
  setPool(pool: TargetPool | undefined): void {
    this.externalPool = pool;
  }

  /** Warmup drawable for `Compositor.prepare`. */
  into(target: Texture): Drawable {
    const { geometry, shader } = this.ensureComposite();
    return { geometry, shader, state: this.state, target };
  }

  push(effect: Effect, container: Container, instructionSet: InstructionSet): void {
    const group = effect as CanvasGroup;
    if (group.alpha >= 1) {
      this.buildStack.push(-1);
      return;
    }
    this.renderer.renderPipes.batch.break(instructionSet);
    this.buildStack.push(instructionSet.instructionSize);
    instructionSet.add({
      renderPipeId: NAME,
      action: "push",
      effect: group,
      container,
      canBundle: false,
    } as CanvasGroupInstruction);
  }

  pop(effect: Effect, container: Container, instructionSet: InstructionSet): void {
    const startIndex = this.buildStack.pop() ?? -1;
    if (startIndex < 0) return;
    this.renderer.renderPipes.batch.break(instructionSet);
    // Empty subtree: remove the push instruction so zero RTs are ever borrowed.
    if (instructionSet.instructionSize === startIndex + 1) {
      instructionSet.instructionSize = startIndex;
      return;
    }
    instructionSet.add({
      renderPipeId: NAME,
      action: "pop",
      effect: effect as CanvasGroup,
      container,
      canBundle: false,
    } as CanvasGroupInstruction);
  }

  execute(instruction: CanvasGroupInstruction): void {
    if (instruction.action === "push") {
      this.pushGroup(instruction);
    } else {
      this.popGroup(instruction);
    }
  }

  /** Unwinds any active scopes after an interrupted or failed render so RTs and masks never leak. */
  abort(): void {
    while (this.activeStack.length > 0) {
      const slot = this.activeStack.pop()!;
      try {
        if (slot.pushedUniforms) {
          this.renderer.renderTarget.finishRenderPass();
          this.renderer.globalUniforms.pop();
        }
        if (slot.boundTarget) {
          this.renderer.renderTarget.bind(slot.savedBindState);
        }
      } finally {
        if (slot.rt) this.activePool().release(slot.rt);
        this.unmuteScope(slot);
        this.releaseSlot(slot);
      }
    }
    this.uniformCursor = 0;
  }

  renderEnd(): void {
    this.abort();
  }

  contextChange(): void {
    this.abort();
    this.ownPool?.dispose();
    this.ownPool = undefined;
  }

  destroy(): void {
    this.abort();
    this.ownPool?.dispose();
    this.ownPool = undefined;
    this.externalPool = undefined;
    this.geometry?.destroy(true);
    this.geometry = undefined;
    this.shader?.destroy();
    this.shader = undefined;
    this.uniformGroup.buffer?.destroy();
    for (const group of this.uniformGroupPool) {
      group.buffer?.destroy();
    }
    this.uniformGroupPool.length = 0;
    this.uniformCursor = 0;
  }

  isGroupTarget(source: TextureSource): boolean {
    for (let i = this.activeStack.length - 1; i >= 0; i--) {
      const rt = this.activeStack[i]!.rt;
      if (rt) return rt.source === source;
    }
    return false;
  }

  fillActiveBackdropLayers(out: BackdropGroupLayer[]): number {
    let n = 0;
    for (let i = 0; i < this.activeStack.length; i++) {
      const s = this.activeStack[i]!;
      if (s.skipped || !s.rt || !s.outerSource) continue;
      let dst = out[n];
      if (!dst) {
        dst = {
          outerSource: undefined,
          outerOffsetX: 0,
          outerOffsetY: 0,
          outerVpX: 0,
          outerVpY: 0,
          outerVpW: 0,
          outerVpH: 0,
          outerRes: 1,
          rt: undefined,
          offsetX: 0,
          offsetY: 0,
          w: 0,
          h: 0,
        };
        out[n] = dst;
      }
      dst.outerSource = s.outerSource;
      dst.outerOffsetX = s.outerOffsetX;
      dst.outerOffsetY = s.outerOffsetY;
      dst.outerVpX = s.outerVpX;
      dst.outerVpY = s.outerVpY;
      dst.outerVpW = s.outerVpW;
      dst.outerVpH = s.outerVpH;
      dst.outerRes = s.outerRes;
      dst.rt = s.rt;
      dst.offsetX = s.offset.x;
      dst.offsetY = s.offset.y;
      dst.w = s.w;
      dst.h = s.h;
      n++;
    }
    return n;
  }

  private activePool(): TargetPool {
    return (this.externalPool ??= this.ownPool ?? (this.ownPool = new TargetPool()));
  }

  private borrowSlot(): ActiveSlot {
    return (
      this.slotPool.pop() ?? {
        savedBindState: {
          target: Texture.EMPTY,
          frame: new Rectangle(),
          mipLevel: 0,
          layer: 0,
          flipY: false,
        },
        subFrame: new Rectangle(),
        offset: { x: 0, y: 0 },
        rt: undefined,
        skipped: true,
        muted: false,
        pushedUniforms: false,
        boundTarget: false,
        dstX: 0,
        dstY: 0,
        w: 0,
        h: 0,
        outerSource: undefined,
        outerOffsetX: 0,
        outerOffsetY: 0,
        outerVpX: 0,
        outerVpY: 0,
        outerVpW: 0,
        outerVpH: 0,
        outerRes: 1,
      }
    );
  }

  private releaseSlot(slot: ActiveSlot): void {
    slot.rt = undefined;
    slot.outerSource = undefined;
    slot.skipped = true;
    slot.muted = false;
    slot.pushedUniforms = false;
    slot.boundTarget = false;
    this.slotPool.push(slot);
  }

  private muteScope(slot: ActiveSlot): void {
    const colorMaskPipe = (
      this.renderer as unknown as {
        colorMask?: { _colorMaskCache?: number; setMask(mask: number): void };
      }
    ).colorMask;
    if (this.muteDepth === 0) {
      this.savedColorMask = colorMaskPipe?._colorMaskCache ?? 0b1111;
      colorMaskPipe?.setMask(0);
    }
    this.muteDepth++;
    slot.muted = true;
  }

  private unmuteScope(slot: ActiveSlot): void {
    if (!slot.muted) return;
    slot.muted = false;
    this.muteDepth = Math.max(0, this.muteDepth - 1);
    if (this.muteDepth === 0) {
      (
        this.renderer as unknown as { colorMask?: { setMask(mask: number): void } }
      ).colorMask?.setMask(this.savedColorMask);
    }
  }

  private ensureComposite(): { readonly geometry: Geometry; readonly shader: Shader } {
    if (this.geometry && this.shader) {
      return { geometry: this.geometry, shader: this.shader };
    }
    const uniforms = canvasGroupUniforms();
    this.geometry = new Geometry({
      attributes: { aPosition: { buffer: unitQuad(), format: "float32x2" } },
      topology: "triangle-strip",
    });
    this.shader = new Shader({
      ...programs(NAME, { vertex: VERTEX, fragment: CANVAS_GROUP_FRAGMENT }, (code) =>
        code.canvasGroupWgsl(uniforms),
      ),
      resources: {
        canvasGroupValues: this.uniformGroup,
        ...textureResources("uTexture", Texture.EMPTY.source),
      },
    });
    return { geometry: this.geometry, shader: this.shader };
  }

  private pushGroup(instruction: CanvasGroupInstruction): void {
    const { renderer } = this;
    const slot = this.borrowSlot();
    if (this.muteDepth > 0) {
      this.muteScope(slot);
      this.activeStack.push(slot);
      return;
    }
    if (instruction.effect.alpha >= 1) {
      this.activeStack.push(slot);
      return;
    }
    if (instruction.effect.alpha <= 0) {
      this.muteScope(slot);
      this.activeStack.push(slot);
      return;
    }

    const outerGlobal = renderer.globalUniforms.globalUniformData;
    const outerOffsetX = outerGlobal.offset.x;
    const outerOffsetY = outerGlobal.offset.y;
    const outerViewport = renderer.renderTarget.viewport;
    const outerVpX = outerViewport.x;
    const outerVpY = outerViewport.y;
    const outerVpW = outerViewport.width;
    const outerVpH = outerViewport.height;
    const outerTarget = renderer.renderTarget.renderTarget;
    const outerSource = outerTarget.colorTexture;
    const resolution = outerSource._resolution || 1;
    const format = outerSource.format;
    const outerLogicalW = outerVpW / resolution;
    const outerLogicalH = outerVpH / resolution;

    this.bounds.clear();
    collectSubtreeBounds(
      instruction.container,
      outerGlobal.worldTransformMatrix,
      this.bounds,
      this.scratchMatrix,
      this.groupMatrices,
      0,
    );

    if (!this.bounds.isValid) {
      this.muteScope(slot);
      this.activeStack.push(slot);
      return;
    }

    const minX = Math.max(outerOffsetX, this.bounds.minX);
    const minY = Math.max(outerOffsetY, this.bounds.minY);
    const maxX = Math.min(outerOffsetX + outerLogicalW, this.bounds.maxX);
    const maxY = Math.min(outerOffsetY + outerLogicalH, this.bounds.maxY);
    const x0 = Math.floor(minX * resolution) / resolution;
    const y0 = Math.floor(minY * resolution) / resolution;
    const x1 = Math.ceil(maxX * resolution) / resolution;
    const y1 = Math.ceil(maxY * resolution) / resolution;
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) {
      this.muteScope(slot);
      this.activeStack.push(slot);
      return;
    }

    const texW = nextBucketPixels(Math.ceil(w * resolution)) / resolution;
    const texH = nextBucketPixels(Math.ceil(h * resolution)) / resolution;
    const pool = this.activePool();
    const rt = pool.acquire({
      width: texW,
      height: texH,
      resolution,
      format,
      antialias: outerSource.antialias,
    });
    try {
      const { owner, reason } = instruction.effect;
      if (owner) {
        const { pixelWidth: width, pixelHeight: height, format } = rt.source;
        const allocation = {
          nodeId: owner.id,
          reason,
          width,
          height,
          format,
          bytes: attachmentBytes(width, height, rt.source),
        };
        owner.ui.recordGroup(allocation);
        activeDiagnostic(renderer)?.recordUiGroup(allocation);
      }
      renderer.renderTarget.getBindState(slot.savedBindState);
      slot.subFrame.set(0, 0, w, h);
      renderer.renderTarget.bind({
        target: rt,
        frame: slot.subFrame,
        clear: true,
        clearColor: TRANSPARENT,
      });
      slot.boundTarget = true;
      slot.offset.x = x0;
      slot.offset.y = y0;
      renderer.globalUniforms.push({ offset: slot.offset, worldColor: 0xffffffff });
      slot.pushedUniforms = true;
      slot.rt = rt;
      slot.skipped = false;
      slot.dstX = x0 - outerOffsetX;
      slot.dstY = y0 - outerOffsetY;
      slot.w = w;
      slot.h = h;
      slot.outerSource = outerSource;
      slot.outerOffsetX = outerOffsetX;
      slot.outerOffsetY = outerOffsetY;
      slot.outerVpX = outerVpX;
      slot.outerVpY = outerVpY;
      slot.outerVpW = outerVpW;
      slot.outerVpH = outerVpH;
      slot.outerRes = resolution;
      activeDiagnostic(renderer)?.onCanvasGroupPush(instruction.effect.alpha, w, h);
      this.activeStack.push(slot);
    } catch (error) {
      if (slot.pushedUniforms) {
        renderer.renderTarget.finishRenderPass();
        renderer.globalUniforms.pop();
      }
      if (slot.boundTarget) {
        renderer.renderTarget.bind(slot.savedBindState);
      }
      pool.release(rt);
      this.releaseSlot(slot);
      throw error;
    }
  }

  private popGroup(instruction: CanvasGroupInstruction): void {
    const slot = this.activeStack.pop();
    if (!slot) return;
    if (slot.skipped || !slot.rt) {
      this.unmuteScope(slot);
      this.releaseSlot(slot);
      return;
    }
    const { renderer } = this;
    const pool = this.activePool();
    const rt = slot.rt;
    try {
      if (slot.pushedUniforms) {
        renderer.renderTarget.finishRenderPass();
        renderer.globalUniforms.pop();
        slot.pushedUniforms = false;
      }
      if (slot.boundTarget) {
        renderer.renderTarget.bind(slot.savedBindState);
        slot.boundTarget = false;
      }
      this.composite(slot, rt, instruction);
    } finally {
      pool.release(rt);
      this.unmuteScope(slot);
      this.releaseSlot(slot);
    }
  }

  private composite(
    slot: ActiveSlot,
    rt: RenderTexture,
    instruction: CanvasGroupInstruction,
  ): void {
    const { renderer, state } = this;
    const { geometry, shader } = this.ensureComposite();
    const isWebGpu = renderer.name === "webgpu";
    const uniformBatch = isWebGpu
      ? (
          renderer.renderPipes as unknown as {
            uniformBatch?: { getUboResource(group: UniformGroup): unknown };
          }
        ).uniformBatch
      : undefined;
    // WebGPU encodes draw commands before queue submission, so every composite in a frame needs its own UBO slice.
    const activeGroup =
      isWebGpu && !uniformBatch
        ? (this.uniformGroupPool[this.uniformCursor++] ??= new UniformGroup(canvasGroupUniforms(), {
            ubo: true,
          }))
        : this.uniformGroup;

    const u1 = slot.w / rt.width;
    const v1 = slot.h / rt.height;
    const texelX = 0.5 / Math.max(1, rt.source.pixelWidth);
    const texelY = 0.5 / Math.max(1, rt.source.pixelHeight);
    const uniforms = activeGroup.uniforms as {
      uRect: Float32Array;
      uUvRect: Float32Array;
      uUvClamp: Float32Array;
      uAlpha: number;
    };
    uniforms.uRect[0] = slot.dstX;
    uniforms.uRect[1] = slot.dstY;
    uniforms.uRect[2] = slot.w;
    uniforms.uRect[3] = slot.h;
    uniforms.uUvRect[0] = 0;
    uniforms.uUvRect[1] = 0;
    uniforms.uUvRect[2] = u1;
    uniforms.uUvRect[3] = v1;
    uniforms.uUvClamp[0] = Math.min(texelX, u1 * 0.5);
    uniforms.uUvClamp[1] = Math.min(texelY, v1 * 0.5);
    uniforms.uUvClamp[2] = Math.max(u1 - texelX, u1 * 0.5);
    uniforms.uUvClamp[3] = Math.max(v1 - texelY, v1 * 0.5);
    uniforms.uAlpha = Math.max(0, Math.min(1, instruction.effect.alpha));
    activeGroup.update();

    setTexture(shader, "uTexture", rt.source);
    state.blendMode = getAdjustedBlendModeBlend(instruction.container.groupBlendMode, rt.source);
    activeDiagnostic(renderer)?.onCanvasGroupComposite(instruction.effect.alpha, slot.w, slot.h);
    const { bindGroup } = renderer.globalUniforms;
    try {
      if (isWebGpu) {
        if (uniformBatch) {
          shader.resources.canvasGroupValues = uniformBatch.getUboResource(activeGroup);
        } else if (activeGroup !== this.uniformGroup) {
          shader.resources.canvasGroupValues = activeGroup;
        }
        shader.groups[0] = bindGroup;
        (renderer as WebGPURenderer).encoder.draw({ geometry, shader, state });
        return;
      }
      const webgl = renderer as WebGLRenderer;
      shader.groups[100] = bindGroup;
      webgl.shader.bind(shader);
      webgl.geometry.bind(geometry, shader.glProgram);
      webgl.state.set(state);
      webgl.geometry.draw(geometry.topology);
    } finally {
      if (isWebGpu) {
        shader.resources.canvasGroupValues = this.uniformGroup;
      }
      setTexture(shader, "uTexture", Texture.EMPTY.source);
    }
  }
}

extensions.add(CanvasGroupPipe);

/** Returns the `CanvasGroupPipe` registered on `renderer`, if present. */
export function canvasGroupPipe(renderer: Renderer): CanvasGroupPipe | undefined {
  return (renderer.renderPipes as unknown as { canvasGroup?: CanvasGroupPipe } | undefined)
    ?.canvasGroup;
}

/** The nodes of a `SortGroup` with `alpha < 1`, drawn as one scoped `CanvasGroup`. */
export class FadingGroup extends Container {
  private readonly group = new CanvasGroup(1);
  private attached = false;
  /** Whether it has nodes this frame. */
  used = false;
  private empty = true;

  constructor() {
    super({ sortableChildren: true });
  }

  get opacity(): number {
    return this.group.alpha;
  }

  use(alpha: number): void {
    if (!this.used) {
      this.used = true;
      this.empty = true;
    }
    this.group.alpha = alpha;
    const active = alpha > 0 && alpha < 1;
    if (active && !this.attached) {
      this.attached = true;
      this.addEffect(this.group);
    } else if (!active && this.attached) {
      this.attached = false;
      this.removeEffect(this.group);
    }
  }

  /** From back to front: the group is where its hindmost part is. */
  add(_node: Container, rank: number): void {
    if (this.empty) this.zIndex = rank;
    this.empty = false;
  }

  endFrame(): void {
    this.used = false;
  }

  override destroy(options?: DestroyOptions): void {
    if (this.attached) {
      this.removeEffect(this.group);
      this.attached = false;
    }
    this.group.destroy();
    super.destroy(options);
  }
}

/** The groups of one layer whose `SortGroup.alpha` is between 0 and 1. */
export class FadingGroups {
  private readonly groups = new Map<EntityId, FadingGroup>();

  constructor(private readonly layer: Container) {}

  /** The container for nodes of the group this frame. */
  of(root: EntityId, alpha: number): Container {
    let group = this.groups.get(root);
    if (!group) {
      group = new FadingGroup();
      this.groups.set(root, group);
      this.layer.addChild(group);
    }
    group.use(alpha);
    return group;
  }

  /** Call it for every node of the layer, from back to front. */
  ranked(node: Container, rank: number): void {
    if (node.parent instanceof FadingGroup) node.parent.add(node, rank);
  }

  endFrame(): void {
    for (const [root, group] of this.groups) {
      if (group.used) group.endFrame();
      else {
        this.groups.delete(root);
        group.destroy();
      }
    }
  }
}
