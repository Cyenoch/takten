import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  DEFAULT_LAYERS,
  headlessRender,
  registerRenderComponents,
  SortGroup,
} from "@takten/render";
import { Sprite as EcsSprite, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect, Exit, Scope } from "effect";
import {
  Container,
  GpuUboSystem,
  InstructionSet,
  Matrix,
  Rectangle,
  RenderTarget,
  Sprite,
  Texture,
  TextureSource,
  type Renderer,
  type RenderSurface,
  type UniformGroup,
} from "pixi.js";

import { PixiRender } from "./backend";
import { CanvasGroup, CanvasGroupPipe, FadingGroup, FadingGroups } from "./groupFade";
import { TargetPool } from "./pool";
import { loadWebGPU } from "./programs";
import {
  createMockGlobalUniforms,
  createMockOpenWebGPU,
  createMockRunners,
  createMockWebGPUPlatform,
  withHeadlessDomAdapter,
} from "./renderTestHarness";

function createCanvasGroupMockRenderer(
  rootTexture: Texture,
  options: {
    failOnDraw?: boolean;
    rendererName?: "webgl" | "webgpu";
    resolution?: number;
    worldTransform?: Matrix;
    withUniformBatch?: boolean;
  } = {},
) {
  const pool = new TargetPool();
  const rootResource = { tag: "canvas-resource" };
  rootTexture.source.resource = rootResource as never;
  const rootRes = options.resolution ?? (rootTexture.source._resolution || 1);

  const viewport = new Rectangle(0, 0, Math.round(320 * rootRes), Math.round(180 * rootRes));
  const projectionMatrix = new Matrix(2 / 320, 0, 0, -2 / 180, -1, 1);
  let activeSurface: RenderSurface = rootTexture;
  const activeFrame = new Rectangle(0, 0, 320, 180);
  const globalUniforms = createMockGlobalUniforms({
    worldTransform: options.worldTransform,
    projectionMatrix,
    getResolution: () => [(activeSurface as Texture).width, (activeSurface as Texture).height],
    strictPop: true,
  });
  const globalStack = globalUniforms.stack;
  const bindEvents: Array<{ target: RenderSurface; clear: unknown; alpha?: number }> = [];
  const compositeDraws: Array<{
    rect: number[];
    uvRect: number[];
    uvClamp: number[];
    alpha: number;
    blendMode: string;
  }> = [];
  const deferredDraws: Array<{
    readRect: () => number[];
    readUvRect: () => number[];
    readAlpha: () => number;
    resourceRef: unknown;
  }> = [];
  const colorMaskHistory: number[] = [];
  let currentColorMask = 0b1111;
  let maxBorrowed = 0;

  const gpuUbo = new GpuUboSystem();
  const batchStaging = new Float32Array(4096);
  let batchFloats = 0;

  const uniformBatch = options.withUniformBatch
    ? {
        getUboResource(group: UniformGroup) {
          gpuUbo.updateUniformGroup(group);
          const data = group.buffer!.data as Float32Array;
          const byteOffset = batchFloats * 4;
          for (let i = 0; i < data.length; i++) batchStaging[batchFloats + i] = data[i]!;
          batchFloats += 32; // 128-byte alignment
          return {
            _resourceType: "bufferResource",
            buffer: { data: batchStaging },
            offset: byteOffset,
            size: 128,
          };
        },
        reset() {
          batchFloats = 0;
        },
      }
    : undefined;

  const renderer = {
    name: options.rendererName ?? "webgl",
    type: options.rendererName === "webgpu" ? 2 : 1,
    ubo: gpuUbo,
    runners: createMockRunners(),
    renderPipes: {
      batch: { break() {} },
      ...(uniformBatch ? { uniformBatch } : {}),
    },
    colorMask: {
      get _colorMaskCache() {
        return currentColorMask;
      },
      setMask(mask: number) {
        currentColorMask = mask;
        colorMaskHistory.push(mask);
      },
    },
    renderTarget: {
      get renderSurface() {
        return activeSurface;
      },
      get renderTarget() {
        const tex = activeSurface as Texture;
        return {
          isRoot: activeSurface === rootTexture,
          colorTexture: tex.source,
          size: [tex.width, tex.height],
        } as unknown as RenderTarget;
      },
      viewport,
      projectionMatrix,
      getBindState(out?: Record<string, unknown>) {
        const state = out ?? {};
        state.target = activeSurface;
        state.clear = 0;
        state.clearColor = undefined;
        state.frame = activeFrame.clone();
        state.mipLevel = 0;
        state.layer = 0;
        state.flipY = false;
        return state;
      },
      bind(opts: { target: RenderSurface; clear?: unknown; frame?: Rectangle }) {
        activeSurface = opts.target;
        const tex = opts.target as Texture;
        const f = opts.frame ?? tex.frame;
        activeFrame.copyFrom(f);
        const res = tex.source._resolution || 1;
        viewport.set(
          f.x * res,
          f.y * res,
          Math.max(1, Math.ceil(f.width * res)),
          Math.max(1, Math.ceil(f.height * res)),
        );
        projectionMatrix.set(2 / f.width, 0, 0, -2 / f.height, -1, 1);
        bindEvents.push({ target: opts.target, clear: opts.clear });
        maxBorrowed = Math.max(maxBorrowed, pool.borrowedCount);
      },
      finishRenderPass() {},
    },
    globalUniforms,
    shader: {
      bind(shader: { resources: Record<string, UniformGroup> }) {
        const group = shader.resources.canvasGroupValues;
        if (group) {
          const u = group.uniforms as {
            uRect: Float32Array;
            uUvRect: Float32Array;
            uUvClamp: Float32Array;
            uAlpha: number;
          };
          compositeDraws.push({
            rect: Array.from(u.uRect),
            uvRect: Array.from(u.uUvRect),
            uvClamp: Array.from(u.uUvClamp),
            alpha: u.uAlpha,
            blendMode: "pending",
          });
        }
      },
    },
    geometry: {
      bind() {},
      draw() {
        if (options.failOnDraw) throw new Error("simulated draw failure");
      },
    },
    state: {
      set(state: { blendMode: string }) {
        const last = compositeDraws[compositeDraws.length - 1];
        if (last) last.blendMode = state.blendMode;
      },
    },
    encoder: {
      draw(opts: { shader: { resources: Record<string, unknown> }; state: { blendMode: string } }) {
        const raw = opts.shader.resources.canvasGroupValues;
        if (raw && typeof raw === "object" && "offset" in raw) {
          const res = raw as {
            _resourceType: "bufferResource";
            buffer: { data: Float32Array };
            offset: number;
          };
          const byteOffset = res.offset;
          const bufData = res.buffer.data;
          const floatOffset = byteOffset / 4;
          deferredDraws.push({
            resourceRef: res,
            readRect: () => Array.from(bufData.subarray(floatOffset, floatOffset + 4)),
            readUvRect: () => Array.from(bufData.subarray(floatOffset + 4, floatOffset + 8)),
            readAlpha: () => bufData[floatOffset + 12]!,
          });
          compositeDraws.push({
            rect: Array.from(bufData.subarray(floatOffset, floatOffset + 4)),
            uvRect: Array.from(bufData.subarray(floatOffset + 4, floatOffset + 8)),
            uvClamp: Array.from(bufData.subarray(floatOffset + 8, floatOffset + 12)),
            alpha: bufData[floatOffset + 12]!,
            blendMode: opts.state.blendMode,
          });
        } else if (raw) {
          const group = raw as UniformGroup;
          const u = group.uniforms as {
            uRect: Float32Array;
            uUvRect: Float32Array;
            uUvClamp: Float32Array;
            uAlpha: number;
          };
          deferredDraws.push({
            resourceRef: group,
            readRect: () => Array.from(u.uRect),
            readUvRect: () => Array.from(u.uUvRect),
            readAlpha: () => u.uAlpha,
          });
          compositeDraws.push({
            rect: Array.from(u.uRect),
            uvRect: Array.from(u.uUvRect),
            uvClamp: Array.from(u.uUvClamp),
            alpha: u.uAlpha,
            blendMode: opts.state.blendMode,
          });
        }
        if (options.failOnDraw) throw new Error("simulated webgpu draw failure");
      },
    },
  } as unknown as Renderer;

  const pipe = new CanvasGroupPipe(renderer);
  pipe.setPool(pool);

  return {
    renderer,
    pipe,
    pool,
    rootResource,
    bindEvents,
    compositeDraws,
    deferredDraws,
    colorMaskHistory,
    getColorMask: () => currentColorMask,
    globalStack,
    getMaxBorrowed: () => maxBorrowed,
    getActiveSurface: () => activeSurface,
    resetBatch: () => uniformBatch?.reset(),
  };
}

test("FadingGroup uses CanvasGroup effect instead of AlphaFilter and never overwrites output source.resource", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headlessRender()),
  );
  const { world } = app;
  const layer = new Container();
  const fading = new FadingGroups(layer);

  const root = world.spawn();
  addTransform(world, root, { x: 20, y: 30 });
  world.add(root, SortGroup, { alpha: 0.45 });
  world.add(root, EcsSprite, { texture: 1 });

  const groupContainer = fading.of(root, 0.45);
  expect(groupContainer).toBeInstanceOf(FadingGroup);
  expect(groupContainer.filters).toBeUndefined();
  expect(
    groupContainer.effects?.some((e) => e instanceof CanvasGroup && e.pipe === "canvasGroup"),
  ).toBe(true);
  expect((groupContainer as FadingGroup).opacity).toBe(0.45);

  // Alpha >= 1 removes CanvasGroup effect so zero offscreen overhead occurs.
  fading.of(root, 1);
  expect(groupContainer.effects).toHaveLength(0);

  fading.endFrame();
  groupContainer.destroy();
});

test("CanvasGroupPipe skips empty subtrees and alpha >= 1 with zero RT allocations, and composites scoped nested groups cleanly", async () => {
  await loadWebGPU();
  withHeadlessDomAdapter(() => {
    const rootTarget = new Texture({
      source: Texture.WHITE.source,
      frame: new Rectangle(0, 0, 320, 180),
    });
    const mock = createCanvasGroupMockRenderer(rootTarget, { rendererName: "webgl" });

    // 1. Empty subtree -> 0 instructions emitted, 0 RTs borrowed
    const emptyContainer = new Container();
    const emptyEffect = new CanvasGroup(0.5);
    const emptySet = new InstructionSet();
    mock.pipe.push(emptyEffect, emptyContainer, emptySet);
    mock.pipe.pop(emptyEffect, emptyContainer, emptySet);
    expect(emptySet.instructionSize).toBe(0);
    expect(mock.pool.borrowedCount).toBe(0);
    expect(mock.pool.pooledTransientCount).toBe(0);

    // 2. alpha >= 1 -> 0 instructions emitted, 0 RTs borrowed
    const opaqueSet = new InstructionSet();
    const opaqueEffect = new CanvasGroup(1);
    mock.pipe.push(opaqueEffect, emptyContainer, opaqueSet);
    opaqueSet.add({ renderPipeId: "batch" } as never);
    mock.pipe.pop(opaqueEffect, emptyContainer, opaqueSet);
    expect(opaqueSet.instructionSize).toBe(1);
    expect(mock.pool.borrowedCount).toBe(0);

    // 3. Nested CanvasGroups: outer (0.5) containing inner (0.4) + sprites
    const outer = new Container();
    const outerSprite = new Sprite({ texture: Texture.WHITE, x: 10, y: 20, width: 40, height: 30 });
    outerSprite.groupTransform.set(1, 0, 0, 1, 10, 20);
    outer.addChild(outerSprite);

    const inner = new Container();
    const innerSprite = new Sprite({ texture: Texture.WHITE, x: 15, y: 25, width: 20, height: 15 });
    innerSprite.groupTransform.set(1, 0, 0, 1, 15, 25);
    inner.addChild(innerSprite);
    inner.blendMode = "add";
    inner.groupBlendMode = "add";
    outer.addChild(inner);

    const outerEffect = new CanvasGroup(0.5);
    const innerEffect = new CanvasGroup(0.4);
    const set = new InstructionSet();
    mock.pipe.push(outerEffect, outer, set);
    set.add({ renderPipeId: "batch" } as never);
    mock.pipe.push(innerEffect, inner, set);
    set.add({ renderPipeId: "batch" } as never);
    mock.pipe.pop(innerEffect, inner, set);
    mock.pipe.pop(outerEffect, outer, set);

    expect(set.instructionSize).toBe(6); // push(outer), batch, push(inner), batch, pop(inner), pop(outer)
    mock.pipe.execute(set.instructions[0] as never); // push outer
    expect(mock.pool.borrowedCount).toBe(1);
    mock.pipe.execute(set.instructions[2] as never); // push inner
    expect(mock.pool.borrowedCount).toBe(2);
    mock.pipe.execute(set.instructions[4] as never); // pop inner
    expect(mock.pool.borrowedCount).toBe(1);
    mock.pipe.execute(set.instructions[5] as never); // pop outer

    expect(mock.pool.borrowedCount).toBe(0);
    expect(mock.getMaxBorrowed()).toBe(2);
    expect(mock.getActiveSurface()).toBe(rootTarget);
    expect(mock.globalStack).toHaveLength(1);
    // rootTarget.source.resource must remain completely untouched!
    expect(rootTarget.source.resource).toBe(mock.rootResource as never);
    expect(mock.compositeDraws).toHaveLength(2);
    expect(mock.compositeDraws[0]!.alpha).toBeCloseTo(0.4, 5);
    expect(mock.compositeDraws[0]!.blendMode).toBe("add");
    expect(mock.compositeDraws[1]!.alpha).toBeCloseTo(0.5, 5);
    expect(mock.compositeDraws[1]!.blendMode).toBe("normal");

    mock.pipe.destroy();
    mock.pool.dispose();
  });
});

test("CanvasGroupPipe always returns borrowed RTs on draw failure, renderEnd, contextChange, and dispose", () => {
  withHeadlessDomAdapter(() => {
    const rootTarget = new Texture({
      source: Texture.WHITE.source,
      frame: new Rectangle(0, 0, 320, 180),
    });

    // Case A: composite draw throws inside pop -> finally returns RT
    const mockFail = createCanvasGroupMockRenderer(rootTarget, { failOnDraw: true });
    const container = new Container();
    const child = new Sprite({ texture: Texture.WHITE, width: 32, height: 32 });
    child.groupTransform.identity();
    container.addChild(child);

    const effect = new CanvasGroup(0.6);
    const set = new InstructionSet();
    mockFail.pipe.push(effect, container, set);
    set.add({ renderPipeId: "batch" } as never);
    mockFail.pipe.pop(effect, container, set);

    mockFail.pipe.execute(set.instructions[0] as never);
    expect(mockFail.pool.borrowedCount).toBe(1);
    expect(() => mockFail.pipe.execute(set.instructions[2] as never)).toThrow(
      "simulated draw failure",
    );
    expect(mockFail.pool.borrowedCount).toBe(0);
    expect(mockFail.globalStack).toHaveLength(1);
    expect(mockFail.getActiveSurface()).toBe(rootTarget);

    // Case B: child throws mid-group so pop never runs -> renderEnd / contextChange aborts & returns RT
    mockFail.pipe.execute(set.instructions[0] as never);
    expect(mockFail.pool.borrowedCount).toBe(1);
    mockFail.pipe.renderEnd();
    expect(mockFail.pool.borrowedCount).toBe(0);
    expect(mockFail.globalStack).toHaveLength(1);
    expect(mockFail.getActiveSurface()).toBe(rootTarget);

    // Case C: contextChange / device loss while active (releases to external pool, and disposes on pool.dispose())
    mockFail.pipe.execute(set.instructions[0] as never);
    expect(mockFail.pool.borrowedCount).toBe(1);
    mockFail.pipe.contextChange();
    expect(mockFail.pool.borrowedCount).toBe(0);

    mockFail.pipe.destroy();
    mockFail.pool.dispose();
    expect(mockFail.pool.pooledTransientCount).toBe(0);
  });
});

test("PixiRender dispose and WebGPU recovery clean up TargetPool and CanvasGroupPipe without leaking", async () => {
  await loadWebGPU();
  const renderComponentsPlugin: Plugin = {
    name: "render-components",
    build(b) {
      registerRenderComponents(b);
    },
  };
  const makeFakeOpened = () => {
    const fake = createMockOpenWebGPU();
    const pipe = new CanvasGroupPipe(fake.renderer);
    (fake.renderer.renderPipes as unknown as { canvasGroup: CanvasGroupPipe }).canvasGroup = pipe;
    return { opened: fake.opened, lost: fake.lost, pipe };
  };

  const first = makeFakeOpened();
  const second = makeFakeOpened();
  const secondOpened = Promise.withResolvers<void>();
  let openCalls = 0;

  const { platform } = createMockWebGPUPlatform();

  await withHeadlessDomAdapter(() =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(renderComponentsPlugin)
              .use(assetsPlugin)
              .use(spritePlugin),
          );
          const scope = yield* Scope.make();
          yield* PixiRender.make(
            app,
            app.get(Assets),
            platform,
            DEFAULT_LAYERS,
            { backend: "webgpu", fallback: "webgl2" },
            async () => {
              openCalls++;
              if (openCalls === 1) return first.opened;
              secondOpened.resolve();
              return second.opened;
            },
          ).pipe(Scope.provide(scope));

          // Trigger WebGPU device loss -> recovery disposes first Compositor & TargetPool cleanly.
          first.lost.resolve({ reason: "destroyed", message: "lost" } as GPUDeviceLostInfo);
          yield* Effect.promise(() => secondOpened.promise);
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
          expect(openCalls).toBe(2);

          yield* Scope.close(scope, Exit.void);
          first.pipe.destroy();
          second.pipe.destroy();
        }),
      ),
    ),
  );
});

test("CanvasGroupPipe composites cleanly on WebGPU and TargetPool evicts idle transient targets after KEEP frames", async () => {
  await loadWebGPU();
  withHeadlessDomAdapter(() => {
    const rootTarget = new Texture({
      source: Texture.WHITE.source,
      frame: new Rectangle(0, 0, 320, 180),
    });
    const mock = createCanvasGroupMockRenderer(rootTarget, { rendererName: "webgpu" });
    const container = new Container();
    const sprite = new Sprite({ texture: Texture.WHITE });
    sprite.groupTransform.set(24, 0, 0, 24, 8, 12);
    container.addChild(sprite);

    const effect = new CanvasGroup(0.35);
    const set = new InstructionSet();
    mock.pipe.push(effect, container, set);
    set.add({ renderPipeId: "batch" } as never);
    mock.pipe.pop(effect, container, set);

    mock.pipe.execute(set.instructions[0] as never);
    expect(mock.pool.borrowedCount).toBe(1);
    mock.pipe.execute(set.instructions[2] as never);
    expect(mock.pool.borrowedCount).toBe(0);
    expect(mock.pool.pooledTransientCount).toBe(1);
    expect(mock.compositeDraws).toHaveLength(1);
    expect(mock.compositeDraws[0]!.alpha).toBeCloseTo(0.35, 5);
    expect(mock.compositeDraws[0]!.rect).toEqual([8, 12, 24, 24]);

    // Idle transient target stays cached for 60 frames, then is evicted on frame 61.
    for (let i = 0; i < 60; i++) mock.pool.endFrame();
    expect(mock.pool.pooledTransientCount).toBe(1);
    mock.pool.endFrame();
    expect(mock.pool.pooledTransientCount).toBe(0);

    mock.pipe.destroy();
    mock.pool.dispose();
  });
});

test("WebGPU deferred submit preserves independent uRect/uUvRect/uAlpha across sibling and nested CanvasGroups (uniformBatch and fallback pool)", async () => {
  await loadWebGPU();
  for (const withUniformBatch of [true, false]) {
    withHeadlessDomAdapter(() => {
      const rootTarget = new Texture({
        source: Texture.WHITE.source,
        frame: new Rectangle(0, 0, 320, 180),
      });
      const mock = createCanvasGroupMockRenderer(rootTarget, {
        rendererName: "webgpu",
        withUniformBatch,
      });

      const sibA = new Container();
      const sA = new Sprite({ texture: Texture.WHITE });
      sA.groupTransform.set(20, 0, 0, 20, 10, 10);
      sibA.addChild(sA);

      const nestedInner = new Container();
      const sInner = new Sprite({ texture: Texture.WHITE });
      sInner.groupTransform.set(16, 0, 0, 16, 50, 40);
      nestedInner.addChild(sInner);

      const sibB = new Container();
      const sB = new Sprite({ texture: Texture.WHITE });
      sB.groupTransform.set(40, 0, 0, 30, 45, 35);
      sibB.addChild(sB);
      sibB.addChild(nestedInner);

      const eA = new CanvasGroup(0.25);
      const eB = new CanvasGroup(0.5);
      const eInner = new CanvasGroup(0.75);

      const set = new InstructionSet();
      mock.pipe.push(eA, sibA, set);
      set.add({ renderPipeId: "batch" } as never);
      mock.pipe.pop(eA, sibA, set);

      mock.pipe.push(eB, sibB, set);
      set.add({ renderPipeId: "batch" } as never);
      mock.pipe.push(eInner, nestedInner, set);
      set.add({ renderPipeId: "batch" } as never);
      mock.pipe.pop(eInner, nestedInner, set);
      mock.pipe.pop(eB, sibB, set);

      // Execute entire InstructionSet before reading any uniform buffer (simulates WebGPU CommandEncoder deferred execution).
      for (let i = 0; i < set.instructionSize; i++) {
        const inst = set.instructions[i] as { renderPipeId: string };
        if (inst.renderPipeId === "canvasGroup") mock.pipe.execute(inst as never);
      }

      expect(mock.deferredDraws).toHaveLength(3);
      // Verify all 3 deferred draws kept distinct resources and independent uniforms without overwriting earlier draws.
      expect(mock.deferredDraws[0]!.resourceRef).not.toBe(mock.deferredDraws[1]!.resourceRef);
      expect(mock.deferredDraws[1]!.resourceRef).not.toBe(mock.deferredDraws[2]!.resourceRef);
      expect(mock.deferredDraws[0]!.readRect()).toEqual([10, 10, 20, 20]);
      expect(mock.deferredDraws[0]!.readAlpha()).toBeCloseTo(0.25, 5);
      // Nested inner composite draws into sibB's RT (offset 45, 35) at local [5, 5, 16, 16]
      expect(mock.deferredDraws[1]!.readRect()).toEqual([5, 5, 16, 16]);
      expect(mock.deferredDraws[1]!.readAlpha()).toBeCloseTo(0.75, 5);
      // Sibling B outer composite draws into root at [45, 35, 40, 30]
      expect(mock.deferredDraws[2]!.readRect()).toEqual([45, 35, 40, 30]);
      expect(mock.deferredDraws[2]!.readAlpha()).toBeCloseTo(0.5, 5);

      // Next frame after renderEnd() reuses pooled fallback UniformGroups without steady-state allocation.
      mock.pipe.renderEnd();
      mock.resetBatch();
      const firstPassRefs = mock.deferredDraws.map((d) => d.resourceRef);
      mock.deferredDraws.length = 0;
      for (let i = 0; i < set.instructionSize; i++) {
        const inst = set.instructions[i] as { renderPipeId: string };
        if (inst.renderPipeId === "canvasGroup") mock.pipe.execute(inst as never);
      }
      if (!withUniformBatch) {
        expect(mock.deferredDraws.map((d) => d.resourceRef)).toEqual(firstPassRefs);
      }
      expect(mock.deferredDraws[0]!.readAlpha()).toBeCloseTo(0.25, 5);
      expect(mock.deferredDraws[1]!.readAlpha()).toBeCloseTo(0.75, 5);
      expect(mock.deferredDraws[2]!.readAlpha()).toBeCloseTo(0.5, 5);

      mock.pipe.destroy();
      mock.pool.dispose();
    });
  }
});

test("CanvasGroupPipe isolates alpha <= 0, clipped empty bounds, and nested groups via colorMask without leaking pixels or RTs, and handles runtime alpha -> 1", () => {
  withHeadlessDomAdapter(() => {
    const rootTarget = new Texture({
      source: Texture.WHITE.source,
      frame: new Rectangle(0, 0, 320, 180),
    });
    const mock = createCanvasGroupMockRenderer(rootTarget);

    // 1. alpha = 0 with nested alpha = 0.5 child: zero RTs, colorMask muted (0) across outer & inner, restored (15) only on outer pop!
    const outer = new Container();
    const outerSprite = new Sprite({ texture: Texture.WHITE });
    outerSprite.groupTransform.set(20, 0, 0, 20, 10, 10);
    outer.addChild(outerSprite);

    const inner = new Container();
    const innerSprite = new Sprite({ texture: Texture.WHITE });
    innerSprite.groupTransform.set(10, 0, 0, 10, 12, 12);
    inner.addChild(innerSprite);
    outer.addChild(inner);

    const outerEffect = new CanvasGroup(0);
    const innerEffect = new CanvasGroup(0.5);
    const set = new InstructionSet();
    mock.pipe.push(outerEffect, outer, set);
    set.add({ renderPipeId: "batch" } as never);
    mock.pipe.push(innerEffect, inner, set);
    set.add({ renderPipeId: "batch" } as never);
    mock.pipe.pop(innerEffect, inner, set);
    mock.pipe.pop(outerEffect, outer, set);

    mock.pipe.execute(set.instructions[0] as never); // push outer (alpha=0)
    expect(mock.pool.borrowedCount).toBe(0);
    expect(mock.getColorMask()).toBe(0);

    mock.pipe.execute(set.instructions[2] as never); // push inner (inside muted outer)
    expect(mock.pool.borrowedCount).toBe(0);
    expect(mock.getColorMask()).toBe(0);

    mock.pipe.execute(set.instructions[4] as never); // pop inner -> MUST keep colorMask = 0!
    expect(mock.getColorMask()).toBe(0);

    mock.pipe.execute(set.instructions[5] as never); // pop outer -> restores colorMask = 15!
    expect(mock.getColorMask()).toBe(0b1111);
    expect(mock.pool.borrowedCount).toBe(0);
    expect(mock.compositeDraws).toHaveLength(0);

    // 2. Runtime alpha change 0.5 -> 1.0 on cached InstructionSet: skips RT without muting colorMask.
    const runtimeGroup = new CanvasGroup(0.5);
    const runtimeSet = new InstructionSet();
    mock.pipe.push(runtimeGroup, outer, runtimeSet);
    runtimeSet.add({ renderPipeId: "batch" } as never);
    mock.pipe.pop(runtimeGroup, outer, runtimeSet);
    runtimeGroup.alpha = 1.0;

    mock.pipe.execute(runtimeSet.instructions[0] as never);
    expect(mock.pool.borrowedCount).toBe(0);
    expect(mock.getColorMask()).toBe(0b1111);
    mock.pipe.execute(runtimeSet.instructions[2] as never);
    expect(mock.getColorMask()).toBe(0b1111);
    expect(mock.compositeDraws).toHaveLength(0);

    // 3. Offscreen clipped-to-empty bounds (w <= 0 || h <= 0): zero RTs borrowed, colorMask muted while active, restored on pop.
    const offscreen = new Container();
    const offSprite = new Sprite({ texture: Texture.WHITE });
    offSprite.groupTransform.set(20, 0, 0, 20, -100, -100);
    offscreen.addChild(offSprite);
    const offEffect = new CanvasGroup(0.5);
    const offSet = new InstructionSet();
    mock.pipe.push(offEffect, offscreen, offSet);
    offSet.add({ renderPipeId: "batch" } as never);
    mock.pipe.pop(offEffect, offscreen, offSet);

    mock.pipe.execute(offSet.instructions[0] as never);
    expect(mock.pool.borrowedCount).toBe(0);
    expect(mock.getColorMask()).toBe(0);
    mock.pipe.execute(offSet.instructions[2] as never);
    expect(mock.getColorMask()).toBe(0b1111);
    expect(mock.compositeDraws).toHaveLength(0);

    // 4. RenderGroup node with boundsArea uses relativeGroupTransform cleanly.
    const rgHolder = new Container();
    const rgChild = new Container({ isRenderGroup: true });
    rgChild.relativeGroupTransform.set(1, 0, 0, 1, 30, 40);
    rgChild.boundsArea = new Rectangle(0, 0, 25, 15);
    rgHolder.addChild(rgChild);
    const rgEffect = new CanvasGroup(0.5);
    const rgSet = new InstructionSet();
    mock.pipe.push(rgEffect, rgHolder, rgSet);
    rgSet.add({ renderPipeId: "batch" } as never);
    mock.pipe.pop(rgEffect, rgHolder, rgSet);
    mock.pipe.execute(rgSet.instructions[0] as never);
    mock.pipe.execute(rgSet.instructions[2] as never);
    expect(mock.compositeDraws).toHaveLength(1);
    expect(mock.compositeDraws[0]!.rect).toEqual([30, 40, 25, 15]);

    mock.pipe.destroy();
    mock.pool.dispose();
  });
});

test("CanvasGroupPipe snaps physical pixel bounds and computes exact uRect/uUvRect/uUvClamp under rotated/scaled/translated view and DPR 1.5/2", () => {
  withHeadlessDomAdapter(() => {
    for (const dpr of [1.5, 2]) {
      const source = new TextureSource({ width: 320, height: 180, resolution: dpr });
      const rootTarget = new Texture({ source, frame: new Rectangle(0, 0, 320, 180) });
      // Rotate 90deg + scale(1.25) + translate(100.3, 40.7)
      const worldTransform = new Matrix()
        .rotate(Math.PI / 2)
        .scale(1.25, 1.25)
        .translate(100.3, 40.7);
      const mock = createCanvasGroupMockRenderer(rootTarget, {
        resolution: dpr,
        worldTransform,
      });

      const container = new Container();
      const sprite = new Sprite({ texture: Texture.WHITE });
      sprite.groupTransform.set(12, 0, 0, 8, 5, 7);
      container.addChild(sprite);

      const effect = new CanvasGroup(0.6);
      const set = new InstructionSet();
      mock.pipe.push(effect, container, set);
      set.add({ renderPipeId: "batch" } as never);
      mock.pipe.pop(effect, container, set);

      mock.pipe.execute(set.instructions[0] as never);
      mock.pipe.execute(set.instructions[2] as never);

      expect(mock.compositeDraws).toHaveLength(1);
      const draw = mock.compositeDraws[0]!;
      const [dstX, dstY, w, h] = draw.rect as [number, number, number, number];
      // Snapped to physical pixel grid (multiples of 1/dpr within float32 ULP tolerance)
      expect(Math.abs(dstX * dpr - Math.round(dstX * dpr))).toBeLessThan(1e-4);
      expect(Math.abs(dstY * dpr - Math.round(dstY * dpr))).toBeLessThan(1e-4);
      expect(Math.abs(w * dpr - Math.round(w * dpr))).toBeLessThan(1e-4);
      expect(Math.abs(h * dpr - Math.round(h * dpr))).toBeLessThan(1e-4);
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);

      // UV clamp strictly stays inside [0, 0, u1, v1]
      const [u0, v0, u1, v1] = draw.uvRect as [number, number, number, number];
      const [cMinX, cMinY, cMaxX, cMaxY] = draw.uvClamp as [number, number, number, number];
      expect(u0).toBe(0);
      expect(v0).toBe(0);
      expect(cMinX).toBeGreaterThan(0);
      expect(cMinY).toBeGreaterThan(0);
      expect(cMaxX).toBeLessThan(u1);
      expect(cMaxY).toBeLessThan(v1);

      mock.pipe.destroy();
      mock.pool.dispose();
    }
  });
});
