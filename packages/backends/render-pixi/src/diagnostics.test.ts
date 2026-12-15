import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp, type Plugin } from "@takten/core";
import { AmbientLight2D, light2dPlugin, PointLight2D } from "@takten/light2d";
import {
  Bloom,
  ChromaticAberration,
  ColorAdjust,
  Crt,
  defineShader,
  Material,
  Pixelate,
  Render,
  SortGroup,
  summarizeRenderDiagnostic,
  Tonemap,
  view2D,
} from "@takten/render";
import { Sprite as SpriteComp, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import {
  Container,
  GlUboSystem,
  Graphics,
  InstructionSet,
  Matrix,
  MeshGeometry,
  Rectangle,
  RenderTarget,
  RenderTexture,
  Texture,
  type Batch,
  type BatcherAdaptor,
  type BatcherPipe,
  type RenderSurface,
  type TextureSource,
  type UniformGroup,
  type WebGPURenderer,
} from "pixi.js";

import { PixiRender } from "./backend";
import { EngineBatcherPipe } from "./batcher";
import { BatchSprite, ColorMesh } from "./batchNodes";
import type { OpenRenderer } from "./device";
import { activeDiagnostic, DiagnosticSession } from "./diagnostics";
import { FrameSubmit } from "./gpuFrame";
import { GpuFrameCounter } from "./gpuStats";
import { CanvasGroupPipe } from "./groupFade";
import { loadWebGPU } from "./programs";
import {
  createMockGlobalUniforms,
  createMockRunners,
  createMockWebGPUDevice,
  createMockWebGPUPlatform,
  makePixiRenderPlugin,
  makeSolidTexture,
  withHeadlessDomAdapter,
  type MockWebGPUDeviceOptions,
} from "./renderTestHarness";
import { ShadedSpritePipe } from "./shadedSprites";

function makePixiTestPlugin(
  mock: ReturnType<typeof createMockDiagnosticWebGPU>,
): Plugin<never, Assets, Render> {
  return makePixiRenderPlugin({
    platform: mock.platform,
    requires: ["transform", "assets", "sprite"],
    open: async () => mock.opened,
  }) as unknown as Plugin<never, Assets, Render>;
}

function makeTimestampCounter(options: MockWebGPUDeviceOptions) {
  const { device } = createMockWebGPUDevice({ supportsTimestampQuery: true, ...options });
  const renderer = {
    name: "webgpu",
    gpu: { device },
    texture: { managedTextures: [] },
    view: { texture: { source: {} } },
  } as unknown as WebGPURenderer;
  return { device, counter: new GpuFrameCounter(renderer) };
}

interface MockGpuHarnessOptions {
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
function createMockDiagnosticWebGPU(options: MockGpuHarnessOptions = {}) {
  const {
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
  rootTexture.source.pixelWidth = 320;
  rootTexture.source.pixelHeight = 180;
  const rootRenderTarget = new RenderTarget({ colorTextures: [rootTexture.source] });
  const surfaceToTarget = new Map<unknown, RenderTarget>([[rootTexture.source, rootRenderTarget]]);
  let activeRenderTarget = rootRenderTarget;
  let activeSurface: RenderSurface = rootTexture;
  const activeFrame = new Rectangle(0, 0, 320, 180);
  const viewport = new Rectangle(0, 0, 320, 180);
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

  const batchAdaptor: BatcherAdaptor = {
    start() {},
    execute(_pipe: BatcherPipe, batch: Batch) {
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

  const { platform } = createMockWebGPUPlatform();

  return {
    renderer,
    device,
    opened,
    platform,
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

describe("PixiRender on-demand RenderFrameDiagnostic", () => {
  test("steady-state frames have zero diagnostic overhead and leave capture disarmed", async () => {
    await loadWebGPU();
    await withHeadlessDomAdapter(async () => {
      const mock = createMockDiagnosticWebGPU({ supportsTimestampQuery: true });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(makePixiTestPlugin(mock)),
            );
            const render = app.get(Render) as PixiRender;

            const tex = makeSolidTexture(10);
            const e = app.world.spawn();
            addTransform(app.world, e, { x: 10, y: 10 });
            app.world.add(e, SpriteComp, { texture: 1 });
            (
              render as unknown as { textures: { get(h: number): Texture; release(): void } }
            ).textures = {
              get: (h: number) => (h === 1 ? tex : undefined) as Texture,
              release() {},
            };

            const origMeshExec = (mock.renderer.renderPipes as { mesh: { execute: unknown } }).mesh
              .execute;

            // 5 steady-state frames without arming diagnostics.
            for (let i = 0; i < 5; i++) {
              app.step();
              render.frame(1, 1 / 60);
            }

            expect(render.consumeFrameDiagnostic()).toBeUndefined();
            expect(activeDiagnostic(mock.renderer)).toBeUndefined();
            expect(mock.metrics().createQuerySetCalls).toBe(0);
            expect(render.stats.draws).toBe(0);
            expect((mock.renderer.renderPipes as { mesh: { execute: unknown } }).mesh.execute).toBe(
              origMeshExec,
            );

            // Arm diagnostic for a single frame.
            render.requestFrameDiagnostic();
            app.step();
            render.frame(1, 1 / 60);

            const diag = render.consumeFrameDiagnostic();
            expect(diag).toBeDefined();
            expect(diag!.backend).toBe("webgpu");
            expect(diag!.stats.draws).toBeGreaterThanOrEqual(1);
            expect(render.consumeFrameDiagnostic()).toBeUndefined();
            // Steady-state stats remained untouched because collectStats() wasn't active.
            expect(render.stats.draws).toBe(0);
            // Hooks were restored immediately after the captured frame.
            expect(activeDiagnostic(mock.renderer)).toBeUndefined();
            expect((mock.renderer.renderPipes as { mesh: { execute: unknown } }).mesh.execute).toBe(
              origMeshExec,
            );

            // Next frame goes right back to steady-state zero overhead.
            const encodersBefore = mock.metrics().createCommandEncoderCalls;
            const querySetsBefore = mock.metrics().createQuerySetCalls;
            app.step();
            render.frame(1, 1 / 60);
            expect(render.consumeFrameDiagnostic()).toBeUndefined();
            expect(mock.metrics().createQuerySetCalls).toBe(querySetsBefore);
            expect(mock.metrics().createCommandEncoderCalls).toBeGreaterThanOrEqual(encodersBefore);
          }),
        ),
      );
    });
  });

  test("captures multi-pass RenderGraph with TargetPool aliasing, cpuMs, optional gpuMs, and AX summary", async () => {
    await loadWebGPU();
    await withHeadlessDomAdapter(async () => {
      const mockNoTs = createMockDiagnosticWebGPU({ supportsTimestampQuery: false });
      const mockWithTs = createMockDiagnosticWebGPU({
        supportsTimestampQuery: true,
        timestampDurationNs: 750_000n,
      });

      for (const [label, mock, expectGpu] of [
        ["without timestamp-query", mockNoTs, false],
        ["with timestamp-query", mockWithTs, true],
      ] as const) {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const app = yield* buildApp(
                createApp({ maxEntities: 32 })
                  .use(transformPlugin)
                  .use(assetsPlugin)
                  .use(spritePlugin)
                  .use(light2dPlugin)
                  .use(makePixiTestPlugin(mock)),
              );
              const render = app.get(Render) as PixiRender;

              // Add two non-overlapping RenderFeatures that share identical transient specs -> TargetPool must alias!
              let disposedFeatures = false;
              const removeFeatureA = render.addFeature({
                id: "feature-a",
                hook: "afterWorld",
                isActive: () => true,
                record(builder, ctx) {
                  const bufA = builder.createTexture("fxBufA", {
                    width: 160,
                    height: 90,
                    resolution: 1,
                    format: "rgba8unorm",
                  });
                  builder.declarePass({
                    name: "fxPassA",
                    reads: [ctx.colorTarget],
                    writes: [bufA],
                    execute: () => {},
                  });
                  builder.declarePass({
                    name: "fxResolveA",
                    reads: [bufA],
                    writes: [ctx.colorTarget],
                    execute: () => {},
                  });
                },
              });
              const removeFeatureB = render.addFeature({
                id: "feature-b",
                hook: "afterPost",
                isActive: () => true,
                record(builder, ctx) {
                  const bufB = builder.createTexture("fxBufB", {
                    width: 160,
                    height: 90,
                    resolution: 1,
                    format: "rgba8unorm",
                  });
                  builder.declarePass({
                    name: "fxPassB",
                    reads: [ctx.outputTarget],
                    writes: [bufB],
                    execute: () => {},
                  });
                  builder.declarePass({
                    name: "fxResolveB",
                    reads: [bufB],
                    writes: [ctx.outputTarget],
                    execute: () => {},
                  });
                },
              });

              const amb = app.world.spawn();
              app.world.add(amb, AmbientLight2D, { color: 0x334455, energy: 1 });
              const lamp = app.world.spawn();
              addTransform(app.world, lamp, { x: 10, y: 10 });
              app.world.add(lamp, PointLight2D, { range: 80, color: 0xffaa44 });

              const cam = app.world.spawn();
              app.world.add(cam, Bloom, { intensity: 1.0 });
              app.world.add(cam, ColorAdjust, { tonemap: Tonemap.AgX, exposure: 0.25 });
              render.setViews([
                view2D({
                  camera: cam,
                  x: 0,
                  y: 0,
                  zoom: 1,
                  rotation: 0,
                  viewport: { x: 0, y: 0, width: 320, height: 180 },
                  clearColor: 0x000000,
                }),
              ]);

              const tex = makeSolidTexture(5);
              const sprite = app.world.spawn();
              addTransform(app.world, sprite, { x: 20, y: 20 });
              app.world.add(sprite, SpriteComp, { texture: 1 });
              (
                render as unknown as { textures: { get(h: number): Texture; release(): void } }
              ).textures = {
                get: (h: number) => (h === 1 ? tex : undefined) as Texture,
                release() {},
              };

              render.requestFrameDiagnostic();
              app.step();
              render.frame(1, 1 / 60);

              if (expectGpu) {
                // Allow timestamp readback promise microtasks to settle.
                yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
              }

              const diag = render.consumeFrameDiagnostic();
              expect(diag, label).toBeDefined();
              const d = diag!;

              const passIds = d.passes.map((p) => p.id);
              expect(passIds).toContain("worldGroup0");
              expect(passIds).toContain("fxPassA");
              expect(passIds).toContain("fxPassB");
              expect(passIds).toContain("postStage0");

              const fxPassB = d.passes.find((p) => p.id === "fxPassB");
              expect(fxPassB?.targetName).toBe("fxBufB");
              expect(fxPassB?.aliasedFrom).toBe("fxBufA");

              for (const pass of d.passes) {
                expect(pass.cpuMs).toBeGreaterThanOrEqual(0);
                expect(pass.width).toBeGreaterThan(0);
                expect(pass.height).toBeGreaterThan(0);
                if (!expectGpu) expect(pass.gpuMs).toBeUndefined();
              }

              if (expectGpu) {
                const worldPass = d.passes.find((p) => p.id === "worldGroup0");
                expect(worldPass?.gpuMs).toBeCloseTo(0.75, 4);
              }

              const summary = summarizeRenderDiagnostic(d);
              const json = JSON.parse(JSON.stringify(summary)) as typeof summary;
              expect(json.aliasedTargetBytes).toBeGreaterThanOrEqual(160 * 90 * 4);
              expect(json.totalTargetBytes).toBeGreaterThan(json.aliasedTargetBytes);

              if (!disposedFeatures) {
                removeFeatureA();
                removeFeatureB();
                disposedFeatures = true;
              }
            }),
          ),
        );
      }
    });
  });

  test("records exact BatchBreakReason transitions across batcher, shaded sprites, >16/64 float fallback, fading group, and masks", async () => {
    await loadWebGPU();
    await withHeadlessDomAdapter(async () => {
      const mock = createMockDiagnosticWebGPU({
        maxBatchableTextures: 2,
        canvasOpaque: false, // enables non_opaque_additive splitting inside EngineBatcherPipe
      });

      const smallShader = defineShader({
        name: "tintWave",
        uniforms: { strength: "float" },
        fragment: "vec4 effect(vec2 uv) { return source(uv) * strength; }",
        wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * strength; }",
      });
      const hugeShader = defineShader({
        name: "hugeShockwave",
        uniforms: { weights: { type: "vec4[]", length: 17 } },
        fragment: "vec4 effect(vec2 uv) { return source(uv) + weights[0]; }",
        wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + weights[0]; }",
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ maxEntities: 64 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(makePixiTestPlugin(mock)),
            );
            const render = app.get(Render) as PixiRender;

            const tex1 = makeSolidTexture(11);
            const tex2 = makeSolidTexture(12);
            const tex3 = makeSolidTexture(13);
            const offscreenRt = RenderTexture.create({ width: 320, height: 180 });
            (
              render as unknown as { textures: { get(h: number): Texture; release(): void } }
            ).textures = {
              get: (h: number) =>
                (h === 1
                  ? tex1
                  : h === 2
                    ? tex2
                    : h === 3
                      ? tex3
                      : h === 99
                        ? offscreenRt
                        : undefined) as Texture,
              release() {},
            };
            (
              render as unknown as { shaders: { get(h: number): unknown; release(): void } }
            ).shaders = {
              get: (h: number) => (h === 10 ? smallShader : h === 20 ? hugeShader : undefined),
              release() {},
            };
            const mainView = view2D({
              x: 0,
              y: 0,
              zoom: 1,
              rotation: 0,
              viewport: { x: 0, y: 0, width: 320, height: 180 },
              clearColor: 0x000000,
            });
            render.setViews(
              [mainView],
              [{ texture: 99, view: mainView, everyFrames: 1, clearAlpha: 0 }],
            );

            const spawnSprite = (
              z: number,
              texHandle: number,
              extra?: { blend?: number; shader?: number; alpha?: number },
            ) => {
              const e = app.world.spawn();
              addTransform(app.world, e, { x: z * 10, y: 0 });
              app.world.add(e, SpriteComp, { texture: texHandle, zIndex: z });
              if (extra?.shader !== undefined) {
                app.world.add(e, Material, { shader: extra.shader });
              }
              if (extra?.blend !== undefined) {
                if (!app.world.has(e, Material)) app.world.add(e, Material, {});
                app.world.setField(e, Material, "blend", extra.blend);
              }
              if (extra?.alpha !== undefined) {
                app.world.add(e, SortGroup, { alpha: extra.alpha, zIndex: z });
              }
              return e;
            };

            // 1. initial + texture_limit (maxBatchableTextures = 2 -> 3rd texture breaks batch)
            spawnSprite(1, 1);
            spawnSprite(2, 2);
            spawnSprite(3, 3);
            // 2. non_opaque_additive (batch sprite with additive blend on non-opaque target)
            spawnSprite(4, 3, { blend: 1 });
            // 3. blend_mode (multiply breaks batch)
            spawnSprite(5, 3, { blend: 2 });
            // 4. shader_change (ShadedSprite)
            spawnSprite(6, 1, { shader: 10 });
            // 5. material_over_16_floats (68-float shader falls back to MeshNode)
            const hugeEntity = spawnSprite(7, 1, { shader: 20 });
            // 6. fading_group_filter (SortGroup alpha < 1 -> CanvasGroup)
            spawnSprite(8, 1, { alpha: 0.5 });
            // 7. pipeline_switch (plain batch sprite after CanvasGroup composite)
            spawnSprite(9, 1);

            // 8. mask_switch (attach a stencil mask to a layer node)
            const maskShape = new Graphics().rect(0, 0, 16, 16).fill(0xffffff);
            const maskedChild = new BatchSprite(tex2);
            maskedChild.zIndex = 999;
            maskedChild.mask = maskShape;
            const worldLayer = (render as unknown as { layerContainers: Container[] })
              .layerContainers[0]!;
            worldLayer.addChild(maskShape);
            worldLayer.addChild(maskedChild);

            render.requestFrameDiagnostic();
            app.step();
            render.frame(1, 1 / 60);

            const diag = render.consumeFrameDiagnostic();
            expect(diag).toBeDefined();
            const reasons = new Set(diag!.batchBreaks.map((b) => b.reason));

            expect(reasons.has("initial")).toBe(true);
            expect(reasons.has("pipeline_switch")).toBe(true);
            expect(reasons.has("texture_limit")).toBe(true);
            expect(reasons.has("non_opaque_additive")).toBe(true);
            expect(reasons.has("blend_mode")).toBe(true);
            expect(reasons.has("shader_change")).toBe(true);
            expect(reasons.has("material_over_16_floats")).toBe(true);
            expect(reasons.has("fading_group_filter")).toBe(true);
            expect(reasons.has("mask_switch")).toBe(true);
            expect(reasons.has("render_target_switch")).toBe(true);

            offscreenRt.destroy(true);

            const summary = summarizeRenderDiagnostic(diag!);
            expect(summary.over16FloatFallbacks).toHaveLength(1);
            expect(summary.over16FloatFallbacks[0]).toContain(`entity ${hugeEntity}`);
            expect(summary.over16FloatFallbacks[0]).toContain("hugeShockwave");
            expect(summary.over16FloatFallbacks[0]).toContain("MeshNode");
            expect(summary.topBatchBreaks[0]!.count).toBeGreaterThanOrEqual(
              summary.topBatchBreaks.at(-1)!.count,
            );
          }),
        ),
      );
    });
  });

  test("GpuFrameCounter readTimestamps tolerates lost/rejected mapAsync cleanly", async () => {
    const { device, counter } = makeTimestampCounter({
      createBuffer: () => ({
        mapState: "unmapped",
        destroy() {},
        mapAsync: () => Promise.reject(new Error("device lost")),
      }),
    });
    counter.beginTimestamps();
    const enc = device.createCommandEncoder();
    enc.beginRenderPass({ colorAttachments: [] });
    counter.finishTimestamps();
    const passes = [
      {
        id: "world",
        targetName: "canvas",
        targetFormat: "rgba8unorm",
        width: 100,
        height: 100,
        draws: 1,
        vertices: 6,
        cpuMs: 0.1,
        gpuMs: undefined,
      },
    ];
    counter.readTimestamps(passes, [{ passIndex: 0, startSlot: 0, endSlot: 1 }]);
    counter.stop();
    await Promise.resolve();
    expect(passes[0]!.gpuMs).toBeUndefined();
  });

  test("GpuFrameCounter readTimestamps catches getMappedRange errors after mapAsync resolves without unhandled rejections", async () => {
    let unmapCalls = 0;
    let destroyCalls = 0;
    const mappedBuffer = {
      mapState: "unmapped" as GPUBufferMapState,
      destroy() {
        destroyCalls++;
      },
      async mapAsync() {
        mappedBuffer.mapState = "mapped";
      },
      getMappedRange() {
        throw new Error("OperationError: device lost after mapAsync");
      },
      unmap() {
        unmapCalls++;
        mappedBuffer.mapState = "unmapped";
      },
    };
    const { device, counter } = makeTimestampCounter({
      onDestroyQuerySet: () => {
        destroyCalls++;
      },
      createBuffer: ({ usage }) =>
        (usage & 0x0001) !== 0
          ? mappedBuffer
          : {
              destroy() {
                destroyCalls++;
              },
            },
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      counter.beginTimestamps();
      const enc = device.createCommandEncoder();
      enc.beginRenderPass({ colorAttachments: [] });
      counter.finishTimestamps();
      const passes = [
        {
          id: "world",
          targetName: "canvas",
          targetFormat: "rgba8unorm",
          width: 100,
          height: 100,
          draws: 1,
          vertices: 6,
          cpuMs: 0.1,
          gpuMs: undefined,
        },
      ];
      counter.readTimestamps(passes, [{ passIndex: 0, startSlot: 0, endSlot: 1 }]);
      await new Promise((r) => setTimeout(r, 10));

      expect(unhandled).toHaveLength(0);
      expect(unmapCalls).toBe(1);
      expect(mappedBuffer.mapState).toBe("unmapped");
      expect(passes[0]!.gpuMs).toBeUndefined();

      // State was reset cleanly so subsequent timestamp arming works.
      counter.beginTimestamps();
      expect((counter as unknown as { timestampsArmed: boolean }).timestampsArmed).toBe(true);
      counter.stop();
      expect(destroyCalls).toBeGreaterThanOrEqual(2);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("GpuFrameCounter readTimestamps reads unsigned u64 counters accurately across bit-63 boundary", async () => {
    const raw = new BigUint64Array(4);
    raw[0] = 0x7fff_ffff_fff8_5ee0n; // 2^63 - 500_000
    raw[1] = 0x8000_0000_0007_a120n; // 2^63 + 500_000 -> delta = 1_000_000 ns = 1.0 ms
    const readBuf = {
      mapState: "unmapped" as GPUBufferMapState,
      destroy() {},
      async mapAsync() {
        readBuf.mapState = "mapped";
      },
      getMappedRange(_offset = 0, byteLength = raw.byteLength) {
        return raw.buffer.slice(0, byteLength);
      },
      unmap() {
        readBuf.mapState = "unmapped";
      },
    };
    const { device, counter } = makeTimestampCounter({
      createBuffer: ({ usage }) => ((usage & 0x0001) !== 0 ? readBuf : { destroy() {} }),
    });
    counter.beginTimestamps();
    const enc = device.createCommandEncoder();
    enc.beginRenderPass({ colorAttachments: [] });
    counter.finishTimestamps();
    const passes = [
      {
        id: "world",
        targetName: "canvas",
        targetFormat: "rgba8unorm",
        width: 100,
        height: 100,
        draws: 1,
        vertices: 6,
        cpuMs: 0.1,
        gpuMs: undefined,
      },
    ];
    counter.readTimestamps(passes, [{ passIndex: 0, startSlot: 0, endSlot: 1 }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(passes[0]!.gpuMs).toBeCloseTo(1.0, 6);
    counter.stop();
  });

  test("throwing drawFrame during diagnostic capture with collectStats active disarms timestamps for subsequent steady-state frames", async () => {
    await loadWebGPU();
    await withHeadlessDomAdapter(async () => {
      const mock = createMockDiagnosticWebGPU({ supportsTimestampQuery: true });
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(makePixiTestPlugin(mock)),
            );
            const render = app.get(Render) as PixiRender;
            const stopStats = render.collectStats();

            let shouldThrow = true;
            const removeFaulty = render.addFeature({
              id: "faulty-pass",
              hook: "afterWorld",
              isActive: () => shouldThrow,
              record(builder, ctx) {
                builder.declarePass({
                  name: "boom",
                  reads: [ctx.colorTarget],
                  writes: [ctx.colorTarget],
                  execute() {
                    throw new Error("mid-frame draw failure");
                  },
                });
              },
            });

            render.requestFrameDiagnostic();
            app.step();
            expect(() => render.frame(1, 1 / 60)).toThrow("mid-frame draw failure");
            // Diagnostic hooks were cleaned up immediately and no stale diagnostic was published.
            expect(activeDiagnostic(mock.renderer)).toBeUndefined();
            expect(render.consumeFrameDiagnostic()).toBeUndefined();

            // Even before the next frame() call, an out-of-frame draw (e.g. screenshot) must not inject timestamps.
            shouldThrow = false;
            const beforeScreenshot = mock.metrics().timestampPassCount;
            (render as unknown as { draw(): void }).draw();
            expect(mock.metrics().timestampPassCount).toBe(beforeScreenshot);

            // Subsequent steady-state frames with collectStats() active must NOT inject timestamp queries.
            const beforeSteady = mock.metrics().timestampPassCount;
            for (let i = 0; i < 3; i++) {
              app.step();
              render.frame(1, 1 / 60);
            }
            expect(mock.metrics().timestampPassCount).toBe(beforeSteady);

            removeFaulty();
            stopStats();
          }),
        ),
      );
    });
  });

  test("GpuFrameCounter beginTimestamps skips arming while readingTimestamps is true", () => {
    let resolveMap!: () => void;
    const mapPromise = new Promise<void>((resolve) => {
      resolveMap = resolve;
    });
    const readBuf = {
      mapState: "unmapped" as GPUBufferMapState,
      destroy() {},
      mapAsync: () => mapPromise,
      getMappedRange: () => new ArrayBuffer(16),
      unmap() {
        readBuf.mapState = "unmapped";
      },
    };
    const { device, counter } = makeTimestampCounter({
      createBuffer: ({ usage }) => ((usage & 0x0001) !== 0 ? readBuf : { destroy() {} }),
    });
    counter.beginTimestamps();
    device.createCommandEncoder().beginRenderPass({ colorAttachments: [] });
    counter.finishTimestamps();
    counter.readTimestamps(
      [
        {
          id: "world",
          targetName: "canvas",
          targetFormat: "rgba8unorm",
          width: 100,
          height: 100,
          draws: 1,
          vertices: 6,
          cpuMs: 0.1,
          gpuMs: undefined,
        },
      ],
      [{ passIndex: 0, startSlot: 0, endSlot: 1 }],
    );

    // readBuf.mapState is still "unmapped" in this mock, but readingTimestamps is true: must not arm!
    counter.beginTimestamps();
    expect((counter as unknown as { timestampsArmed: boolean }).timestampsArmed).toBe(false);

    resolveMap();
    counter.stop();
  });

  test("DiagnosticSession skips empty ParticleContainer, non-renderable customRender, and non-Sprite ColorMesh (ownerEntity === 0)", () => {
    const hugeShader = defineShader({
      name: "shapeWave",
      uniforms: { weights: { type: "vec4[]", length: 17 } },
      fragment: "vec4 effect(vec2 uv) { return source(uv) + weights[0]; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + weights[0]; }",
    });

    const pipes = {
      particle: { execute: (_c: unknown) => {} },
      customRender: { execute: (_c: unknown) => {} },
      mesh: { execute: (_m: unknown) => {} },
    };
    const mockRenderer = {
      renderPipes: pipes,
    } as unknown as WebGPURenderer;

    const session = new DiagnosticSession(mockRenderer, undefined);
    session.beginPass("world", "picture", "rgba8unorm", 320, 180, 0, undefined, undefined);

    // 1. Empty ParticleContainer must emit zero draws / batchBreaks.
    pipes.particle.execute({ particleChildren: [], groupBlendMode: "normal" });
    // 2. Non-renderable RenderContainer must emit zero draws / batchBreaks.
    pipes.customRender.execute({ isRenderable: false });

    // 3. Non-Sprite ColorMesh (ownerEntity === 0) with >16 float shader must NOT emit entity 0 material_over_16_floats.
    const nonSpriteMesh = new ColorMesh({
      geometry: new MeshGeometry({
        positions: new Float32Array([0, 0, 1, 0, 0, 1]),
        uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2]),
      }),
    });
    nonSpriteMesh.renderable = true;
    nonSpriteMesh.customShaderDef = hugeShader;
    // ownerEntity defaults to 0 (shapes / slices / skinnedMeshes)
    pipes.mesh.execute(nonSpriteMesh);

    session.endPass();
    const diag = session.finish("webgpu", "high", {
      drawn: 0,
      culled: 0,
      draws: 1,
      vertices: 3,
      passes: 1,
      targetSwitches: 0,
      maskSwitches: 0,
      uploadBytes: 0,
      programsCompiled: 0,
      textureBytes: 0,
      targetBytes: 0,
    });
    session.dispose();

    expect(diag.passes[0]!.draws).toBe(1);
    expect(diag.batchBreaks).toHaveLength(1);
    expect(diag.batchBreaks[0]!.reason).toBe("initial");
    expect(diag.batchBreaks.some((b) => b.reason === "material_over_16_floats")).toBe(false);
    expect(diag.batchBreaks.some((b) => b.detail.includes("entity 0"))).toBe(false);
  });

  test("PixiRender preserves diagnostic request while renderer is unavailable and clears counter, request, and snapshot on dispose", async () => {
    await loadWebGPU();
    await withHeadlessDomAdapter(async () => {
      const mock = createMockDiagnosticWebGPU();
      let capturedRender: PixiRender | undefined;
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(makePixiTestPlugin(mock)),
            );
            const render = app.get(Render) as PixiRender;
            capturedRender = render;

            // Simulate transient !this.renderer (e.g. WebGPU device-loss recovery).
            const internal = render as unknown as {
              renderer: unknown;
              counter: unknown;
              diagnosticArmed: boolean;
            };
            const savedRenderer = internal.renderer;
            internal.renderer = undefined;

            render.requestFrameDiagnostic();
            app.step();
            render.frame(1, 1 / 60);
            expect(render.consumeFrameDiagnostic()).toBeUndefined();
            expect(internal.diagnosticArmed).toBe(true);

            // Once renderer recovers, the preserved request executes on the next frame.
            internal.renderer = savedRenderer;
            app.step();
            render.frame(1, 1 / 60);
            expect(internal.diagnosticArmed).toBe(false);

            // Leave both a populated frameDiagnostic snapshot, an active counter, and a new pending request before scope exit (dispose).
            const stopStats = render.collectStats();
            app.step();
            render.frame(1, 1 / 60);
            expect(internal.counter).toBeDefined();
            render.requestFrameDiagnostic();
            expect(internal.diagnosticArmed).toBe(true);
            stopStats();
          }),
        ),
      );

      const postDispose = capturedRender as unknown as {
        counter: unknown;
        diagnosticArmed: boolean;
        consumeFrameDiagnostic(): unknown;
      };
      expect(postDispose.counter).toBeUndefined();
      expect(postDispose.diagnosticArmed).toBe(false);
      expect(postDispose.consumeFrameDiagnostic()).toBeUndefined();
    });
  });

  test("4-stage post chain assigns distinct post0/post1/post2 names with post2 aliasing post0 and accurate target byte summary", async () => {
    await loadWebGPU();
    await withHeadlessDomAdapter(async () => {
      const mock = createMockDiagnosticWebGPU();
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(makePixiTestPlugin(mock)),
            );
            const render = app.get(Render) as PixiRender;

            const cam = app.world.spawn();
            app.world.add(cam, Pixelate, { size: 4 });
            app.world.add(cam, ChromaticAberration, { offset: 2 });
            app.world.add(cam, Bloom, { intensity: 1.0 });
            app.world.add(cam, Crt, { scanlines: 0.2 });
            render.setViews([
              view2D({
                camera: cam,
                x: 0,
                y: 0,
                zoom: 1,
                rotation: 0,
                viewport: { x: 0, y: 0, width: 320, height: 180 },
                clearColor: 0x000000,
              }),
            ]);

            render.requestFrameDiagnostic();
            app.step();
            render.frame(1, 1 / 60);

            const diag = render.consumeFrameDiagnostic();
            expect(diag).toBeDefined();
            const d = diag!;

            const picturePass = d.passes.find((p) => p.targetName === "picture");
            const post0 = d.passes.find((p) => p.id === "postStage0");
            const post1 = d.passes.find((p) => p.id === "postStage1");
            const post2 = d.passes.find((p) => p.id === "postStage2");
            const post3 = d.passes.find((p) => p.id === "postStage3");

            expect(picturePass?.targetName).toBe("picture");
            expect(post0?.targetName).toBe("post0");
            expect(post0?.aliasedFrom).toBeUndefined();
            expect(post1?.targetName).toBe("post1");
            // picture's last read is postStage0, so post1 aliases picture (same full-screen HDR spec).
            expect(post1?.aliasedFrom).toBe("picture");
            expect(post2?.targetName).toBe("post2");
            // post0's last read is postStage1, so post2 aliases post0 (not self-aliasing post0 -> post0).
            expect(post2?.aliasedFrom).toBe("post0");
            expect(post3?.targetName).toBe("canvas");

            for (const p of d.passes) {
              if (p.aliasedFrom !== undefined) {
                expect(p.aliasedFrom).not.toBe(p.targetName);
              }
            }

            const summary = summarizeRenderDiagnostic(d);
            const pictureBytes = picturePass!.targetBytes!;
            const post0Bytes = post0!.targetBytes!;
            const post1Bytes = post1!.targetBytes!;
            const post2Bytes = post2!.targetBytes!;
            expect(post0Bytes).toBe(pictureBytes);
            expect(post1Bytes).toBe(pictureBytes);
            expect(post2Bytes).toBe(pictureBytes);
            // picture + post0 are distinct physical full-screen RTs; post1 and post2 alias them.
            expect(summary.totalTargetBytes).toBeGreaterThanOrEqual(
              pictureBytes + post0Bytes + post1Bytes + post2Bytes,
            );
            expect(summary.aliasedTargetBytes).toBeGreaterThanOrEqual(post1Bytes + post2Bytes);
            expect(summary.totalTargetBytes - summary.aliasedTargetBytes).toBeGreaterThanOrEqual(
              pictureBytes + post0Bytes,
            );
          }),
        ),
      );
    });
  });
});
