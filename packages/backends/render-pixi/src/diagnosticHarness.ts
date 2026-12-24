import {
  type Container,
  GlUboSystem,
  type Graphics,
  InstructionSet,
  Matrix,
  Rectangle,
  RenderTarget,
  Texture,
  type Batch,
  type BatcherAdaptor,
  type BatcherPipe,
  type RenderSurface,
  type TextureSource,
  type UniformGroup,
  type WebGPURenderer,
} from "pixi.js";
import { EngineBatcherPipe } from "./batcher";
import { BatchSprite, type ColorMesh } from "./batchNodes";
import type { OpenRenderer } from "./device";
import { FrameSubmit } from "./gpuFrame";
import { CanvasGroupPipe } from "./groupFade";
import {
  createMockGlobalUniforms,
  createMockRunners,
  createMockWebGPUDevice,
  createMockWebGPUPlatform,
  makeSolidTexture,
} from "./renderTestHarness";
import { ShadedSpritePipe } from "./shadedSprites";

interface MockGpuHarnessOptions {
  readonly viewport?: { width: number; height: number };
  readonly supportsTimestampQuery?: boolean;
  readonly timestampDurationNs?: bigint;
  readonly maxBatchableTextures?: number;
  readonly canvasOpaque?: boolean;
}

/**
 * Builds a mock WebGPU `Renderer` + `GPUDevice` wired with Takten's real `EngineBatcherPipe`,
 * `ShadedSpritePipe`, and `CanvasGroupPipe` so `PixiRender.frame()` executes real Pixi
 * instruction collection and draw-call execution end-to-end without a physical GPU.
 */
export function createMockDiagnosticWebGPU(options: MockGpuHarnessOptions = {}) {
  const {
    viewport: { width, height } = { width: 320, height: 180 },
    supportsTimestampQuery = false,
    timestampDurationNs = 500_000n,
    maxBatchableTextures = 2,
    canvasOpaque = true,
  } = options;

  let createQuerySetCalls = 0;
  let createCommandEncoderCalls = 0;
  let timestampPassCount = 0;
  let maskCalls = 0;
  let stencilMode = 0;
  const rootTexture = makeSolidTexture(1);
  rootTexture.source.pixelWidth = width;
  rootTexture.source.pixelHeight = height;
  const rootRenderTarget = new RenderTarget({ colorTextures: [rootTexture.source] });
  const surfaceToTarget = new Map<unknown, RenderTarget>([[rootTexture.source, rootRenderTarget]]);
  let activeRenderTarget = rootRenderTarget;
  let activeSurface: RenderSurface = rootTexture;
  const activeFrame = new Rectangle(0, 0, width, height);
  const viewport = new Rectangle(0, 0, width, height);
  const bindStack: Array<{ target: RenderSurface; frame: Rectangle | undefined }> = [];

  const { device, createdTimestampBuffers } = createMockWebGPUDevice({
    supportsTimestampQuery,
    timestampDurationNs,
    onCreateQuerySet: () => {
      createQuerySetCalls++;
    },
    onCreateCommandEncoder: () => {
      createCommandEncoderCalls++;
    },
    onBeginRenderPass: (descriptor) => {
      if (descriptor.timestampWrites) timestampPassCount++;
    },
  });

  const runners = createMockRunners();

  let activePassEncoder: GPURenderPassEncoder | undefined;
  const glUbo = new GlUboSystem();
  const instructionSet = new InstructionSet();
  const globalUniforms = createMockGlobalUniforms();

  const getRt = (surface: RenderSurface): RenderTarget => {
    if (surface instanceof RenderTarget) return surface;
    const src = surface instanceof Texture ? surface.source : surface;
    let rt = surfaceToTarget.get(src);
    if (!rt) {
      rt = new RenderTarget({ colorTextures: [src as TextureSource] });
      surfaceToTarget.set(src, rt);
    }
    return rt;
  };

  const renderPipes: Record<string, unknown> = {};
  const renderer = {
    name: "webgpu",
    uid: 999,
    tick: 1,
    limits: { maxBatchableTextures },
    background: {
      alpha: canvasOpaque ? 1 : 0,
      color: 0,
      colorRgba: [0, 0, 0, canvasOpaque ? 1 : 0],
    },
    view: {
      texture: rootTexture,
      renderTarget: rootRenderTarget,
    },
    gpu: { device, adapter: { info: {} } },
    texture: {
      managedTextures: [rootTexture.source] as TextureSource[],
      initSource() {},
    },
    gc: { now: 1 },
    runners,
    renderPipes,
    globalUniforms,
    ubo: {
      updateUniformGroup(group: UniformGroup) {
        glUbo.updateUniformGroup(group);
      },
    },
    buffer: {
      bind() {},
      updateBuffer() {},
    },
    colorMask: {
      _colorMaskCache: 0b1111,
      setMask(mask: number) {
        this._colorMaskCache = mask;
      },
    },
    stencil: {
      setStencilMode(mode: number) {
        stencilMode = mode;
      },
    },
    renderTarget: {
      get renderTarget() {
        return activeRenderTarget;
      },
      get viewport() {
        return viewport;
      },
      getBindState(out: {
        target: RenderSurface;
        frame: Rectangle | undefined;
        mipLevel: number;
        layer: number;
        flipY: boolean;
      }) {
        out.target = activeSurface;
        out.frame = activeFrame;
        out.mipLevel = 0;
        out.layer = 0;
        out.flipY = false;
        return out;
      },
      ensureDepthStencil() {
        activeRenderTarget._depth = true;
        activeRenderTarget._stencil = true;
      },
      clear() {},
      bind(opts: { target: RenderSurface; frame?: Rectangle }) {
        activeSurface = opts.target;
        activeRenderTarget = getRt(opts.target);
        if (opts.frame) activeFrame.copyFrom(opts.frame);
        const src = activeRenderTarget.colorTexture;
        viewport.set(0, 0, src.pixelWidth, src.pixelHeight);
        const enc = device.createCommandEncoder();
        activePassEncoder?.end();
        activePassEncoder = enc.beginRenderPass({
          colorAttachments: [{ view: {} as GPUTextureView, loadOp: "clear", storeOp: "store" }],
        });
        return activeRenderTarget;
      },
      push(opts: { target: RenderSurface; frame?: Rectangle }) {
        bindStack.push({ target: activeSurface, frame: activeFrame.clone() });
        return this.bind(opts);
      },
      pop() {
        const prev = bindStack.pop();
        if (prev) {
          activeSurface = prev.target;
          activeRenderTarget = getRt(prev.target);
          if (prev.frame) activeFrame.copyFrom(prev.frame);
        }
        return activeRenderTarget;
      },
      finishRenderPass() {
        activePassEncoder?.end();
        activePassEncoder = undefined;
      },
    },
    encoder: {
      draw(opts: {
        size?: number;
        instanceCount?: number;
        geometry?: {
          indexBuffer?: { data: { length: number } };
          indices?: { length: number };
          positions?: { length: number };
        };
      }) {
        const count =
          opts.size ??
          opts.geometry?.indexBuffer?.data.length ??
          opts.geometry?.indices?.length ??
          (opts.geometry?.positions ? Math.floor(opts.geometry.positions.length / 2) : 6);
        activePassEncoder?.drawIndexed(count, opts.instanceCount ?? 1, 0, 0, 0);
      },
    },
    resize(w: number, h: number) {
      rootTexture.source.pixelWidth = w;
      rootTexture.source.pixelHeight = h;
    },
    destroy() {},
    render(opts: {
      container: Container;
      target?: RenderSurface;
      clear?: boolean;
      clearColor?: number[];
      transform?: Matrix;
    }) {
      renderer.tick++;
      const renderOpts = {
        ...opts,
        target: opts.target ?? rootRenderTarget,
      };
      if (!opts.container.visible) return;
      runners.prerender.emit(renderOpts);
      (renderer.renderTarget as { push(o: unknown): void }).push({
        target: renderOpts.target,
      });

      const root = opts.container;
      root.enableRenderGroup();
      root.renderGroup.worldTransform.copyFrom(opts.transform ?? new Matrix());
      instructionSet.reset();
      (renderPipes.batch as BatcherPipe).buildStart(instructionSet);
      (renderPipes.blendMode as { buildStart(): void }).buildStart();
      (renderPipes.colorMask as { buildStart(): void }).buildStart();

      const visit = (c: Container, parentBlend: string): void => {
        if (!c.visible || !c.renderable) return;
        const cAny = c as Container & {
          effects?: Array<{ pipe: string }>;
          localBlendMode?: string;
        };
        const rawBlend = cAny.localBlendMode ?? c.blendMode;
        const nextBlend = rawBlend === "inherit" ? parentBlend : rawBlend;
        c.groupBlendMode = nextBlend as never;
        if (c.sortableChildren) c.sortChildren();
        const effects = cAny.effects;
        if (effects) {
          for (const eff of effects) {
            (
              renderPipes[eff.pipe] as { push?(e: unknown, c: Container, s: InstructionSet): void }
            )?.push?.(eff, c, instructionSet);
          }
        }
        if (c.renderPipeId) {
          (
            renderPipes[c.renderPipeId] as {
              addRenderable?(c: Container, s: InstructionSet): void;
            }
          )?.addRenderable?.(c, instructionSet);
        }
        for (const child of c.children) visit(child, nextBlend);
        if (effects) {
          for (let i = effects.length - 1; i >= 0; i--) {
            const eff = effects[i]!;
            (
              renderPipes[eff.pipe] as { pop?(e: unknown, c: Container, s: InstructionSet): void }
            )?.pop?.(eff, c, instructionSet);
          }
        }
      };

      visit(root, "normal");
      (renderPipes.batch as BatcherPipe).buildEnd(instructionSet);

      for (let i = 0; i < instructionSet.instructionSize; i++) {
        const instr = instructionSet.instructions[i] as { renderPipeId: string };
        (renderPipes[instr.renderPipeId] as { execute(x: unknown): void })?.execute(instr);
      }

      runners.renderEnd.emit(renderOpts);
      (renderer.renderTarget as { finishRenderPass(): void; pop(): void }).finishRenderPass();
      (renderer.renderTarget as { pop(): void }).pop();
      device.queue.submit([]);
    },
  } as unknown as WebGPURenderer & {
    renderTarget: { push(o: unknown): void; pop(): void; finishRenderPass(): void };
    encoder: { draw(o: unknown): void };
  };

  let submittedIndices = 0;
  const batchAdaptor: BatcherAdaptor = {
    start() {},
    execute(_pipe: BatcherPipe, batch: Batch) {
      submittedIndices += batch.size;
      activePassEncoder?.drawIndexed(batch.size, 1, batch.start, 0, 0);
    },
  };
  const batchPipe = new EngineBatcherPipe(renderer, batchAdaptor);
  const shadedPipe = new ShadedSpritePipe(renderer);
  const canvasGroupPipe = new CanvasGroupPipe(renderer);

  let currentBlend = "normal";
  renderPipes.batch = batchPipe;
  renderPipes.shadedSprites = shadedPipe;
  renderPipes.canvasGroup = canvasGroupPipe;
  renderPipes.sprite = {
    addRenderable(sprite: BatchSprite, set: InstructionSet) {
      const elem = {
        renderPipeId: "batch",
        batcherName: "engine",
        renderable: sprite,
        texture: sprite.texture,
        transform: sprite.groupTransform,
        bounds: { minX: 0, minY: 0, maxX: sprite.width || 16, maxY: sprite.height || 16 },
        color: 0xffffffff,
        roundPixels: 0,
        blendMode: sprite.groupBlendMode,
        topology: "triangle-strip",
        packAsQuad: true,
        attributeSize: 4,
        indexSize: 6,
      };
      batchPipe.addToBatch(elem as never, set);
    },
  };
  renderPipes.mesh = {
    addRenderable(mesh: ColorMesh, set: InstructionSet) {
      if (mesh.batched) {
        const geo = mesh.geometry;
        const elem = {
          renderPipeId: "batch",
          batcherName: "engine",
          renderable: mesh,
          texture: mesh.texture,
          transform: mesh.groupTransform,
          positions: geo.positions,
          uvs: geo.uvs,
          indices: geo.indices,
          attributeOffset: 0,
          indexOffset: 0,
          attributeSize: geo.positions.length / 2,
          indexSize: geo.indices.length,
          color: 0xffffffff,
          roundPixels: 0,
          blendMode: mesh.groupBlendMode,
          topology: "triangle-list",
          packAsQuad: false,
        };
        batchPipe.addToBatch(elem as never, set);
      } else {
        batchPipe.break(set);
        set.add(mesh);
      }
    },
    execute(mesh: ColorMesh) {
      if (!mesh.isRenderable) return;
      renderer.encoder.draw({
        geometry: mesh.geometry,
        instanceCount: 1,
      });
    },
  };
  renderPipes.blendMode = {
    buildStart() {
      currentBlend = "normal";
    },
    setBlendMode(c: Container, blend: string) {
      c.groupBlendMode = (blend === "inherit" ? currentBlend : blend) as never;
    },
    buildEnd() {},
  };
  renderPipes.colorMask = {
    buildStart() {},
    execute() {},
  };
  renderPipes.graphics = {
    addRenderable(_g: Graphics, set: InstructionSet) {
      const dummy = new BatchSprite(rootTexture);
      (
        renderPipes.sprite as { addRenderable(s: BatchSprite, set: InstructionSet): void }
      ).addRenderable(dummy, set);
    },
  };
  renderPipes.stencilMask = {
    push(mask: { mask: Container }, _c: Container, set: InstructionSet) {
      batchPipe.break(set);
      set.add({ renderPipeId: "stencilMask", action: "pushMaskBegin", mask } as never);
      const prev = mask.mask.renderable;
      mask.mask.renderable = true;
      if (mask.mask.renderPipeId) {
        (
          renderPipes[mask.mask.renderPipeId] as {
            addRenderable(c: Container, s: InstructionSet): void;
          }
        ).addRenderable(mask.mask, set);
      }
      mask.mask.renderable = prev;
      batchPipe.break(set);
      set.add({ renderPipeId: "stencilMask", action: "pushMaskEnd", mask } as never);
    },
    pop(mask: { mask: Container }, _c: Container, set: InstructionSet) {
      batchPipe.break(set);
      set.add({ renderPipeId: "stencilMask", action: "popMaskBegin", mask } as never);
      set.add({ renderPipeId: "stencilMask", action: "popMaskEnd", mask } as never);
    },
    execute(instr: { action: string }) {
      maskCalls++;
      if (instr.action === "pushMaskBegin") activePassEncoder?.setStencilReference(1);
      else if (instr.action === "pushMaskEnd") stencilMode = 1;
      else if (instr.action === "popMaskBegin") stencilMode = 0;
      else if (instr.action === "popMaskEnd") activePassEncoder?.setStencilReference(0);
    },
  };

  const opened: OpenRenderer = {
    renderer,
    backend: "webgpu",
    readsAstc: false,
    compile: async () => {},
    device,
    frameScope: new FrameSubmit(device),
  };

  const { platform, basePlatform } = createMockWebGPUPlatform({ viewport: { width, height } });

  return {
    renderer,
    device,
    opened,
    platform,
    basePlatform,
    get submittedIndices() {
      return submittedIndices;
    },
    metrics: () => ({
      createQuerySetCalls,
      createCommandEncoderCalls,
      timestampPassCount,
      maskCalls,
      stencilMode,
      createdTimestampBuffers,
    }),
  };
}
