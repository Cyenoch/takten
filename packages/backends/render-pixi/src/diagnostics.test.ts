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
  PhysicalResourceLedger,
  Pixelate,
  Render,
  SortGroup,
  summarizeRenderDiagnostic,
  targetTexture,
  Tonemap,
  view2D,
  type SpatialLightingCost,
} from "@takten/render";
import { Sprite as SpriteComp, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import {
  BufferImageSource,
  Container,
  Graphics,
  MeshGeometry,
  RenderTexture,
  Texture,
  type WebGPURenderer,
} from "pixi.js";

import { PixiRender } from "./backend";
import { BatchSprite, ColorMesh } from "./batchNodes";
import { createMockDiagnosticWebGPU } from "./diagnosticHarness";
import { activeDiagnostic, DiagnosticSession } from "./diagnostics";
import { GpuFrameCounter } from "./gpuStats";
import { TargetPool } from "./pool";
import { loadWebGPU } from "./programs";
import {
  createMockWebGPUDevice,
  makePixiRenderPlugin,
  makeSolidTexture,
  withHeadlessDomAdapter,
  type MockWebGPUDeviceOptions,
} from "./renderTestHarness";
import { GlFrameCounter, type TimestampReadResult } from "./stats";
import { spatialDevice } from "./three/device";
import { planeGL } from "./three/waterGL";
import { WebGLContextLost } from "./device";
import { createSpatialSampler } from "./three/deviceGL";
import {
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  NearestFilter,
  WebGLRenderTarget,
} from "three";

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

function controlledGl() {
  let queryReady = false;
  const deletedQueries: object[] = [];
  const fakeGl = {
    canvas: new EventTarget(),
    QUERY_RESULT_AVAILABLE: 0x8867,
    QUERY_RESULT: 0x8866,
    READ_FRAMEBUFFER: 0x8ca8,
    RED: 0x1903,
    RG: 0x8227,
    FLOAT: 0x1406,
    HALF_FLOAT: 0x140b,
    getExtension: () => ({ TIME_ELAPSED_EXT: 0x88bf, GPU_DISJOINT_EXT: 0x8fbb }),
    createQuery: () => ({}),
    beginQuery: () => {},
    endQuery: () => {},
    deleteQuery: (q: object) => deletedQueries.push(q),
    getQueryParameter: (_q: object, pname: number) => (pname === 0x8867 ? queryReady : 3_250_000),
    getParameter: () => false,
    drawArrays: () => {},
    drawElements: () => {},
    drawArraysInstanced: () => {},
    drawElementsInstanced: () => {},
    stencilFunc: () => {},
    scissor: () => {},
    linkProgram: () => {},
    bindFramebuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},
    compressedTexImage2D: () => {},
    texImage2D: () => {},
    texSubImage2D: () => {},
  };
  return {
    gl: fakeGl,
    deletedQueries,
    ready(value: boolean) {
      queryReady = value;
    },
  };
}

describe("PixiRender on-demand RenderFrameDiagnostic", () => {
  test("GL splits nested stages and rejects all pending frames on one disjoint notification", () => {
    const timer = controlledGl();
    let disjoint = false;
    const counter = new GlFrameCounter({
      gl: {
        ...timer.gl,
        getParameter() {
          const latched = disjoint;
          disjoint = false;
          return latched;
        },
      },
    } as never);
    const results: TimestampReadResult[] = [];
    function capture(frame: number) {
      counter.beginTimestamps();
      const startSlot = counter.beginTimedPass();
      const middle = counter.currentTimestampSlot();
      const endSlot = counter.endTimedPass();
      counter.finishTimestamps();
      counter.readTimestamps(
        [{} as import("@takten/render").RenderPassRecord],
        [
          { passIndex: 0, startSlot, endSlot },
          { passIndex: 0, startSlot: middle, endSlot, stage: "postProcess" },
        ],
        (sample) => results.push(sample),
        frame,
      );
    }
    capture(1);
    disjoint = true;
    capture(2);
    counter.pollTimestamps();
    expect(results).toEqual([{ disjoint: true }, { disjoint: true }]);
    // A clock change while no frame was being measured cannot invalidate the next sample.
    disjoint = true;
    timer.ready(true);
    capture(3);
    expect(results[2]?.passGpuMs?.get(0)).toBe(6.5);
    expect(results[2]?.stageGpuMs?.get(0)?.postProcess).toBe(3.25);
    expect(results[2]?.gpuMs).toBe(6.5);
    expect(timer.deletedQueries).toHaveLength(6);
    counter.stop();
  });

  test("a GL shadow and its stage share one interval within the world pass", () => {
    const timer = controlledGl();
    timer.ready(true);
    const renderer = { gl: timer.gl, renderPipes: {} } as never;
    const counter = new GlFrameCounter(renderer);
    const session = new DiagnosticSession(renderer, counter);
    const cost: SpatialLightingCost = {};
    try {
      counter.beginTimestamps();
      session.beginPass("world3D", "screen", "rgba8", 32, 32, 0, undefined, undefined);
      const start = session.timestampSlot();
      session.recordStage("shadowAtlas", start, cost);
      session.endPass();
      counter.finishTimestamps();
      const results: TimestampReadResult[] = [];
      counter.readTimestamps(session.passes, session.passTimestampRanges, (sample) =>
        results.push(sample),
      );
      const sample = results[0]!;
      expect(sample.stageGpuMs?.get(0)?.shadowAtlas).toBe(3.25);
      expect(sample.shadowGpuMs?.get(cost)).toBe(3.25);
      expect(sample.gpuMs).toBe(9.75);
      expect(timer.deletedQueries).toHaveLength(3);
    } finally {
      session.dispose();
      counter.stop();
    }
  });

  test("app frames keep a one-shot WebGL timer alive until it completes", async () => {
    await loadWebGPU();
    await withHeadlessDomAdapter(async () => {
      const mock = createMockDiagnosticWebGPU();
      const timer = controlledGl();
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform: mock.platform,
                    withFrame: true,
                    open: async () => mock.opened,
                  }),
                ),
            );
            const render = app.get(Render);
            Object.assign(mock.renderer, {
              name: "webgl",
              gl: timer.gl,
              context: { isLost: false, extensions: {} },
            });
            expect(render.gpuTimingSupported).toBe(true);
            const samples: (string | number | undefined)[] = [];
            render.onGpuTiming((sample) => samples.push(sample.gpuMs ?? sample.unavailable));
            for (const delay of [0, 3]) {
              samples.length = 0;
              timer.ready(false);
              render.requestFrameDiagnostic();
              app.frame(1 / 60);
              const report = render.consumeFrameDiagnostic()!;
              for (let i = 0; i < delay; i++) app.frame(1 / 60);
              expect(samples).toEqual(["pending"]);
              timer.ready(true);
              app.frame(1 / 60);
              expect(samples).toEqual(["pending", 3.25]);
              expect(report.gpuMs).toBe(3.25);
              expect(render.gpuTimingSupported).toBe(true);
              expect(report.gpuUnavailable).toBeUndefined();
              expect(render.consumeFrameDiagnostic()).toBeUndefined();
            }
            timer.ready(false);
            const completed = new Promise<number>((resolve) => {
              const stop = render.onGpuTiming((sample) => {
                if (sample.gpuMs === undefined) return;
                stop();
                resolve(sample.gpuMs);
              });
            });
            render.requestFrameDiagnostic();
            app.frame(1 / 60);
            const idleReport = render.consumeFrameDiagnostic()!;
            timer.ready(true);
            expect(yield* Effect.promise(() => completed)).toBe(3.25);
            expect(idleReport.gpuMs).toBe(3.25);
            expect(timer.deletedQueries).toHaveLength(3);

            timer.ready(false);
            samples.length = 0;
            const outstanding = [1, 2].map(() => {
              render.requestFrameDiagnostic();
              app.frame(1 / 60);
              return render.consumeFrameDiagnostic()!;
            });
            timer.gl.canvas.dispatchEvent(new Event("webglcontextlost"));
            expect(outstanding.map((frame) => frame.gpuUnavailable)).toEqual(["loss", "loss"]);
            mock.renderer.runners.contextChange.emit(timer.gl as never);
            expect(timer.deletedQueries).toHaveLength(3);
            expect(samples).toEqual(["pending", "pending", "loss", "loss"]);
            timer.ready(true);
            render.requestFrameDiagnostic();
            app.frame(1 / 60);
            expect(render.consumeFrameDiagnostic()?.gpuMs).toBe(3.25);
            expect(timer.deletedQueries).toHaveLength(4);

            timer.ready(false);
            const waiting = render.requestFrameDiagnostic(undefined, {
              pixel: { world: "game", camera: 991, x: 2, y: 3 },
            });
            app.frame(1 / 60);
            const missed = waiting.consume()!;
            expect(missed.pixelError).toContain("not refreshed");
            samples.length = 0;
            const cancelled = render.requestFrameDiagnostic();
            render.onPresented(render.views[0]!, cancelled.cancel);
            app.frame(1 / 60);
            expect(cancelled.consume()).toBeUndefined();
            expect(samples).toEqual([]);
            expect(missed.gpuUnavailable).toBe("pending");
            waiting.cancel();
            expect(missed.gpuUnavailable).toBe("expired");
            timer.ready(true);
            app.frame(1 / 60);
            expect(samples).toEqual(["expired"]);
            expect(timer.deletedQueries).toHaveLength(6);
          }),
        ),
      );
    });
  });

  test("WebGPU completion, busy skip and cancellation settle consumed reports once", async () => {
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
                .use(
                  makePixiRenderPlugin({
                    platform: mock.platform,
                    withFrame: true,
                    open: async () => mock.opened,
                  }),
                ),
            );
            const render = app.get(Render);
            const capture = () => {
              render.requestFrameDiagnostic();
              app.frame(1 / 60);
              return render.consumeFrameDiagnostic()!;
            };
            const first = capture();
            const second = capture();
            const third = capture();
            expect(second.gpuUnavailable).toBe("pending");
            expect(third.gpuUnavailable).toBe("pending");
            expect(capture().gpuUnavailable).toBe("busy_skipped");
            yield* Effect.promise(() => Promise.resolve());
            expect(first.gpuMs).toBeGreaterThan(0);
            expect(first.gpuUnavailable).toBeUndefined();
            const expired = capture();
            render.expireGpuTiming?.(expired.frame!);
            const next = capture();
            yield* Effect.promise(() => Promise.resolve());
            expect(expired.gpuUnavailable).toBe("expired");
            expect(expired.gpuMs).toBeUndefined();
            expect(next.gpuMs).toBeGreaterThan(0);
            const paused = capture();
            render.cancelPendingGpuTimings?.();
            yield* Effect.promise(() => Promise.resolve());
            expect(paused.gpuUnavailable).toBe("interrupted");
            expect(paused.passes.every((pass) => pass.gpuMs === undefined)).toBe(true);

            const events: (number | string | undefined)[] = [];
            const cancelled = render.requestFrameDiagnostic();
            const stop = render.onGpuTiming((event) => {
              events.push(event.gpuMs ?? event.unavailable);
              if (event.unavailable === "pending") cancelled.cancel();
            });
            app.frame(1 / 60);
            yield* Effect.promise(() => Promise.resolve());
            stop();
            expect(events).toEqual(["pending", "expired"]);
            expect(cancelled.consume()).toBeUndefined();
            const missing = render.requestFrameDiagnostic(undefined, {
              pixel: { world: "game", camera: 991, x: 1, y: 2 },
            });
            const table = render.requestFrameDiagnostic(undefined, {});
            app.frame(1 / 60);
            const failedPixel = missing.consume()!;
            const shared = table.consume()!;
            expect(failedPixel.captureError).toBeUndefined();
            expect(failedPixel.pixelError).toContain("not refreshed");
            expect(shared.pixelError).toBeUndefined();
            yield* Effect.promise(() => Promise.resolve());
            expect(failedPixel.gpuMs).toBeGreaterThan(0);
            expect(failedPixel.gpuMs).toBe(shared.gpuMs);
            expect(failedPixel.gpuUnavailable).toBeUndefined();
          }),
        ),
      );
    });
  });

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
            const querySetsBefore = mock.metrics().createQuerySetCalls;
            app.step();
            render.frame(1, 1 / 60);
            expect(render.consumeFrameDiagnostic()).toBeUndefined();
            expect(mock.metrics().createQuerySetCalls).toBe(querySetsBefore);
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
    const unmapped = Promise.withResolvers<void>();
    const passDescriptors: GPURenderPassDescriptor[] = [];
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
        unmapped.resolve();
      },
    };
    const { device, counter } = makeTimestampCounter({
      onBeginRenderPass: (descriptor) => {
        passDescriptors.push(descriptor);
      },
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
      await unmapped.promise;

      expect(unhandled).toHaveLength(0);
      expect(unmapCalls).toBe(1);
      expect(mappedBuffer.mapState).toBe("unmapped");
      expect(passes[0]!.gpuMs).toBeUndefined();

      // State was reset cleanly so subsequent timestamp arming attaches timestampWrites.
      passDescriptors.length = 0;
      counter.beginTimestamps();
      device.createCommandEncoder().beginRenderPass({ colorAttachments: [] });
      expect(passDescriptors).toHaveLength(1);
      expect(passDescriptors[0]?.timestampWrites).toBeDefined();
      counter.stop();
      expect(destroyCalls).toBeGreaterThanOrEqual(2);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("GPU time counts overlapping timestamp intervals once per pass and once per frame", async () => {
    // Native render passes can start out of encoding order. Keep nanoseconds exact across bit 63.
    const origin = (1n << 63n) - 500_000n;
    const raw = new BigUint64Array(
      [
        [6, 8],
        [0, 4],
        [1, 2],
        [2, 5], // world covers [0, 5] and [6, 8]
        [3, 5],
        [7, 10],
        [9, 9],
        [13, 12], // fx covers [3, 5] and [7, 10]
        [10, 20], // unassigned work
        [0, 0], // empty query
      ]
        .flat()
        .map((ms) => origin + BigInt(ms) * 1_000_000n),
    );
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
    for (let i = 0; i < raw.length / 2; i++) enc.beginRenderPass({ colorAttachments: [] }).end();
    counter.finishTimestamps();
    const passes = ["world", "fx", "empty"].map((id) => ({
      id,
      targetName: "canvas",
      targetFormat: "rgba8unorm",
      width: 100,
      height: 100,
      draws: 1,
      vertices: 6,
      cpuMs: 0.1,
      gpuMs: undefined,
    }));
    const first: SpatialLightingCost = {};
    const second: SpatialLightingCost = {};
    const result = await new Promise<TimestampReadResult>((resolve) =>
      counter.readTimestamps(
        passes,
        [
          { shadow: first, startSlot: 0, endSlot: 1 },
          { shadow: first, startSlot: 2, endSlot: 4 },
          { shadow: second, startSlot: 4, endSlot: 5 },
          { passIndex: 0, stage: "opaque", startSlot: 0, endSlot: 4 },
          { passIndex: 0, stage: "shadowAtlas", startSlot: 0, endSlot: 1 },
          { passIndex: 0, stage: "hizSsr", startSlot: 2, endSlot: 4 },
          { passIndex: 0, startSlot: 0, endSlot: 4 },
          { passIndex: 1, startSlot: 4, endSlot: 5 },
          { passIndex: 1, startSlot: 5, endSlot: 8 },
          { passIndex: 2, startSlot: 9, endSlot: 10 },
        ],
        resolve,
      ),
    );
    counter.stop();
    expect(result.passGpuMs).toEqual(
      new Map([
        [0, 7],
        [1, 5],
        [2, 0],
      ]),
    );
    expect(result.stageGpuMs?.get(0)).toEqual({ opaque: 4, shadowAtlas: 2, hizSsr: 4 });
    // The gap from 5 to 6 ms and the unassigned slot are outside the measured passes.
    expect(result.gpuMs).toBe(9);
    expect(result.shadowGpuMs?.get(first)).toBe(6);
    expect(result.shadowGpuMs?.get(second)).toBe(2);
    expect(first.shadowGpuMs).toBeUndefined();
  });

  test("a partial WebGPU timestamp range cannot be reported as a complete shadow measurement", () => {
    const { device, counter } = makeTimestampCounter({});
    counter.beginTimestamps();
    const encoder = device.createCommandEncoder();
    for (let i = 0; i < 135; i++) encoder.beginRenderPass({ colorAttachments: [] }).end();
    counter.finishTimestamps();
    const results: TimestampReadResult[] = [];
    counter.readTimestamps(
      [],
      [{ shadow: {}, startSlot: 0, endSlot: counter.currentTimestampSlot() }],
      (result) => results.push(result),
    );
    counter.stop();
    expect(results).toEqual([{ unavailable: "incomplete" }]);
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

            const active = new Set<number>();
            render.onGpuTiming((sample) => {
              if (sample.unavailable === "pending") active.add(sample.frame);
              else active.delete(sample.frame);
            });
            for (let i = 0; i < 3; i++) {
              render.requestFrameDiagnostic();
              app.step();
              expect(() => render.frame(1, 1 / 60)).toThrow("mid-frame draw failure");
              expect(active.size).toBe(0);
            }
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

  test("three pending readbacks resolve out of order and the fourth skips without blocking", async () => {
    const reads: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
    const { device, counter } = makeTimestampCounter({
      createBuffer({ usage }) {
        if (!(usage & 1)) return { destroy() {} };
        const read = Promise.withResolvers<void>();
        const duration = BigInt(reads.length + 1) * 1_000_000n;
        reads.push(read);
        return {
          mapState: "unmapped",
          mapAsync: () => read.promise,
          getMappedRange: () => new BigUint64Array([0n, duration]).buffer,
          destroy() {},
        };
      },
    });
    const results: Array<[number, string | number | undefined]> = [];
    for (let frame = 0; frame < 4; frame++) {
      counter.beginTimestamps();
      device.createCommandEncoder().beginRenderPass({ colorAttachments: [] });
      counter.finishTimestamps();
      counter.readTimestamps(
        [{} as import("@takten/render").RenderPassRecord],
        [{ passIndex: 0, startSlot: 0, endSlot: 1 }],
        (result) => results.push([frame, result.gpuMs ?? result.unavailable]),
        frame,
      );
    }
    expect(reads).toHaveLength(3);
    expect(results).toEqual([[3, "busy_skipped"]]);
    counter.cancelTimestamp(1);
    for (const index of [2, 1, 0]) reads[index]!.resolve();
    await Promise.resolve();
    expect(results).toEqual([
      [3, "busy_skipped"],
      [2, 3],
      [0, 1],
    ]);
    expect(counter.hasPendingTimestamps).toBe(false);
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

  test("PixiRender defers diagnostics until recovery and clears an unread snapshot on dispose", async () => {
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
            };
            const savedRenderer = internal.renderer;
            internal.renderer = undefined;

            render.requestFrameDiagnostic();
            app.step();
            render.frame(1, 1 / 60);
            expect(render.consumeFrameDiagnostic()).toBeUndefined();

            // Once renderer recovers, the preserved request executes on the next frame.
            internal.renderer = savedRenderer;
            app.step();
            render.frame(1, 1 / 60);
            expect(render.consumeFrameDiagnostic()).toBeDefined();

            // Leave the next snapshot unread when the scope closes.
            render.requestFrameDiagnostic();
            app.step();
            render.frame(1, 1 / 60);
            render.requestFrameDiagnostic();
          }),
        ),
      );

      expect(capturedRender!.consumeFrameDiagnostic()).toBeUndefined();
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

  test("two HDR views and the screen UI sample one published camera attachment", async () => {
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
                .use(
                  makePixiRenderPlugin({
                    platform: mock.platform,
                    withFrame: true,
                    open: async () => mock.opened,
                  }),
                ),
            );
            const render = app.get(Render);
            render.setQuality("high");
            const assets = app.get(Assets);
            const texture = targetTexture(assets, "portrait");
            yield* assets.whenLoaded([texture]);
            const camera = (seat: number, width: number) => {
              const id = app.world.spawn();
              if (seat) app.world.add(id, Bloom, { intensity: 1 });
              return view2D({
                camera: id,
                seat,
                x: 0,
                y: 0,
                zoom: 1,
                rotation: 0,
                clearColor: 0,
                viewport: { x: 0, y: 0, width, height: 64 },
              });
            };
            const left = camera(1, 160),
              right = camera(2, 128);
            render.setViews(
              [left, right],
              [{ view: camera(0, 64), texture, everyFrames: 1, clearAlpha: 1 }],
            );
            for (const layer of [0, 1]) {
              const sprite = app.world.spawn();
              addTransform(app.world, sprite, { x: 10, y: 10 });
              app.world.add(sprite, SpriteComp, { texture, layer });
            }
            app.frame(1 / 60);
            expect(render.renderResources().targets.created).toBe(0);
            const stop = render.collectStats();
            app.frame(1 / 60);
            const steady = render.renderResources();
            expect(steady.targets.live).toBeGreaterThan(1);
            expect(steady.views.map((v) => v.hdr)).toEqual([false, true, true]);
            expect(mock.metrics().createQuerySetCalls).toBe(0);
            render.requestFrameDiagnostic();
            app.frame(1 / 60);
            const report = render.consumeFrameDiagnostic()!;
            expect(report.resources!.views).toEqual(steady.views);
            const output = report.passes.find((p) => p.view?.destination === texture)!;
            expect(output.physicalId).toBeDefined();
            expect(output.readers).toHaveLength(3);
            for (const view of [left, right]) {
              const read = report.passes.find(
                (p) => p.view?.entity === view.camera && p.reads?.includes(output.physicalId!),
              );
              expect(read?.view?.seat).toBe(view.seat);
            }
            expect(report.passes.find((p) => p.uiGroup === "screen-ui")?.reads).toContain(
              output.physicalId!,
            );
            expect(summarizeRenderDiagnostic(report).uniquePhysicalTargetBytes).toBe(
              steady.targets.estimatedBytes,
            );
            stop();
          }),
        ),
      );
    });
  });

  test("dual cameras of different sizes and seats preserve distinct ViewCost entries across diagnostic and renderResources()", async () => {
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
            render.resize(1280, 720, 2);
            const camA = app.world.spawn();
            const camB = app.world.spawn();
            app.world.flush();

            render.setViews([
              view2D({
                x: 0,
                y: 0,
                zoom: 1,
                rotation: 0,
                camera: camA,
                seat: 1,
                viewport: { x: 0, y: 0, width: 800, height: 600 },
                clearColor: 0x000000,
              }),
              view2D({
                x: 0,
                y: 0,
                zoom: 1,
                rotation: 0,
                camera: camB,
                seat: 2,
                viewport: { x: 800, y: 0, width: 320, height: 180 },
                clearColor: 0x000000,
              }),
            ]);

            render.requestFrameDiagnostic();
            app.step();
            render.frame(1, 1 / 60);

            const diag = render.consumeFrameDiagnostic();
            expect(diag?.resources?.views).toHaveLength(2);
            const views = diag!.resources!.views;
            expect(views[0]!.view.entity).toBe(camA);
            expect(views[0]!.view.seat).toBe(1);
            expect(views[0]!.physicalWidth).toBe(1600);
            expect(views[0]!.physicalHeight).toBe(1200);
            expect(views[1]!.view.entity).toBe(camB);
            expect(views[1]!.view.seat).toBe(2);
            expect(views[1]!.physicalWidth).toBe(640);
            expect(views[1]!.physicalHeight).toBe(360);

            // renderResources() retains the delivered frame's per-view costs (never wiped by no-arg snapshot).
            expect(render.renderResources().views).toHaveLength(2);
            expect(render.renderResources().views[1]!.view.seat).toBe(2);
          }),
        ),
      );
    });
  });

  test("TargetPool invalidates lost physical IDs on device generation change and re-registers fresh IDs", () => {
    const ledger = new PhysicalResourceLedger(1);
    const pool = new TargetPool(ledger);

    const rt1 = pool.get("post", { width: 16, height: 16, format: "rgba8unorm" });
    const id1 = pool.physicalIdOf(rt1.source);
    expect(id1).toBe(1);
    expect(ledger.snapshot().targets.live).toBe(1);
    expect(ledger.snapshot().targets.estimatedBytes).toBe(16 * 16 * 4);

    // Simulate device loss gen 1 -> gen 2.
    ledger.loseGeneration(1, 2);
    pool.onDeviceGenerationChanged();
    expect(pool.physicalIdOf(rt1.source)).toBeUndefined();
    expect(ledger.snapshot().targets.live).toBe(0);
    expect(ledger.snapshot().targets.estimatedBytes).toBe(0);

    // Requesting the same spec in gen 2 allocates a fresh physical ID in gen 2!
    const rt2 = pool.get("post", { width: 16, height: 16, format: "rgba8unorm" });
    const id2 = pool.physicalIdOf(rt2.source);
    expect(id2).toBeDefined();
    expect(id2).not.toBe(id1);
    expect(ledger.snapshot().targets.live).toBe(1);
    expect(ledger.snapshot().targets.estimatedBytes).toBe(16 * 16 * 4);

    pool.dispose();
    expect(ledger.snapshot().targets.live).toBe(0);
  });

  test("spatial sampler allocation distinguishes lost contexts from allocation failures", () => {
    const gl = { isContextLost: () => true, createSampler: () => null };
    for (const storage of [undefined, {} as WebGLTexture]) {
      expect(() => createSpatialSampler(gl, storage)).toThrow(WebGLContextLost);
    }
    gl.isContextLost = () => false;
    expect(() => createSpatialSampler(gl, undefined)).toThrow("missing WebGL2 spatial texture");
    expect(() => createSpatialSampler(gl, {} as WebGLTexture)).toThrow(
      "cannot create WebGL2 spatial sampler",
    );
  });

  function coverageDevice(maxAnisotropy: number, bindSampler = () => ({ dispose() {} })) {
    const ledger = new PhysicalResourceLedger(1);
    const pixiStub = {
      name: "webgl",
      render: () => {},
      renderTarget: { bind: () => {} },
      view: { texture: Texture.EMPTY },
    } as unknown as import("pixi.js").Renderer;
    const device = spatialDevice({
      pixi: pixiStub,
      caps: () => ({
        halfFloatTargets: false,
        reversedZ: false,
        maxTextureImageUnits: 16,
        maxTextureSize: 8192,
        float32Filterable: false,
        timestampQuery: false,
        parallelShaderCompile: false,
        multiDraw: false,
        drawBuffersIndexed: false,
        depthStencilTexture: true,
        mobile: false,
        maxAnisotropy,
        limits: { maxTextureDimension2D: 8192, maxTextureArrayLayers: 256 },
      }),
      samples: 1,
      Target: WebGLRenderTarget,
      createPlane: planeGL,
      createRipples() {
        throw new Error("unexpected water pass");
      },
      createOptics() {
        throw new Error("unexpected optical pass");
      },
      createSurface() {
        throw new Error("unexpected spatial prepass");
      },
      createDepthReducer() {
        throw new Error("unexpected depth pyramid");
      },
      createScattering() {
        throw new Error("unexpected subsurface pass");
      },
      createSnapshot() {
        throw new Error("unexpected spatial snapshot");
      },
      createDestination() {
        throw new Error("unexpected destination reader");
      },
      renderSplit() {
        throw new Error("unexpected split color pass");
      },
      available: true,
      renderer: {} as never,
      createProgram: () => {
        throw new Error("unused");
      },
      createFilter: () => ({ fromEquirectangular: () => ({}) as never, dispose: () => {} }),
      bind: () => {},
      publish: () => ({ texture: Texture.EMPTY, update: () => {}, dispose: () => {} }),
      borrow: () => ({}) as never,
      bindSampler,
      decode: () => {},
      encode: () => {},
      beginFrame: () => {},
      enter: () => {},
      leave: () => {},
      dispose: () => {},
    });
    device.attachLedger?.(ledger);
    return { device, ledger };
  }

  function staticImage(width: number, height: number) {
    return new Texture({
      source: new BufferImageSource({
        width,
        height,
        format: "rgba8unorm",
        resource: new Uint8Array(width * height * 4),
      }),
    });
  }

  const tiling = {
    wrapU: "repeat",
    wrapV: "mirror",
    uvScaleX: 2,
    uvScaleY: 2,
    uvOffsetX: 0,
    uvOffsetY: 0,
    anisotropy: 2,
  } as const;

  test("a failed sampler rolls back a new conversion and leaves other bindings usable until idle", () => {
    let available = false;
    const { device, ledger } = coverageDevice(8, () => {
      if (!available) throw new Error("sampler unavailable");
      return { dispose() {} };
    });
    const image = staticImage(16, 16);
    const tiled = () => device.sample(image, "color", tiling);
    device.beginFrame(0, "high");
    expect(() => device.sample(image)).toThrow("sampler unavailable");
    expect(device.textureCosts!().conversionBytes).toBe(0);
    available = true;
    const view = tiled();
    available = false;
    expect(() => device.sample(image)).toThrow("sampler unavailable");
    expect(tiled()).toBe(view);
    available = true;
    const release = device.retainCoverage(view)!;
    image.source.update();
    expect(tiled()).not.toBe(view);
    expect(device.textureCosts!().retiredBytes).toBe(1364);
    release();
    device.beginFrame(0, "high");
    device.beginFrame(0, "high");
    expect(device.textureCosts!().conversionBytes).toBe(0);
    expect(ledger.snapshot().textures.live).toBe(0);
    image.destroy(true);
    device.dispose();
  });

  test("frozen transformed coverage pins one old NPOT chain across filter changes and idle frames", () => {
    const { device, ledger } = coverageDevice(4);
    const image = staticImage(5, 3);
    device.beginFrame(0, "high");
    const active = device.sample(image);
    const tiled = device.sample(image, "color", tiling);
    expect(active.anisotropy).toBe(4);
    expect(tiled.anisotropy).toBe(2);
    expect(device.textureCosts!().conversionBytes).toBe(72);
    expect(ledger.snapshot().textures.live).toBe(1);
    const release = device.retainCoverage(tiled)!;
    let disposed = 0;
    tiled.addEventListener("dispose", () => disposed++);
    image.source.scaleMode = "nearest";
    image.source.style.update();
    const nearest = device.sample(image);
    expect(nearest.minFilter).toBe(NearestFilter);
    expect(nearest.magFilter).toBe(NearestFilter);
    expect(nearest.anisotropy).toBe(1);
    expect(nearest.generateMipmaps).toBe(false);
    device.beginFrame(0, "low");
    device.beginFrame(0, "low");
    expect(disposed).toBe(0);
    expect(device.textureCosts!()).toMatchObject({ retiredBytes: 72, conversionBytes: 132 });
    release();
    release();
    expect(disposed).toBe(1);
    expect(device.textureCosts!()).toMatchObject({ retiredBytes: 0, conversionBytes: 60 });
    image.destroy(true);
    expect(ledger.snapshot().textures.live).toBe(0);
    device.dispose();
  });

  test("linear static images still mip without anisotropy and nearest mip selection stays explicit", () => {
    const image = staticImage(4, 4);
    const { device } = coverageDevice(1);
    device.beginFrame(0, "high");
    const linear = device.sample(image);
    expect(linear.anisotropy).toBe(1);
    expect(linear.minFilter).toBe(LinearMipmapLinearFilter);
    expect(linear.generateMipmaps).toBe(true);
    expect(device.textureCosts!().conversionBytes).toBe(84);
    image.source.mipmapFilter = "nearest";
    image.source.style.update();
    const discrete = device.sample(image);
    expect(discrete.minFilter).toBe(LinearMipmapNearestFilter);
    expect(discrete.anisotropy).toBe(1);
    expect(device.textureCosts!().conversionBytes).toBe(84);
    image.destroy(true);
    device.dispose();
  });

  test("a live target drops its optional mip chain when only ordinary reads remain", () => {
    const { device } = coverageDevice(8);
    const source = RenderTexture.create({ width: 16, height: 16 });
    device.beginFrame(0, "high");
    const ordinary = device.sample(source);
    const tiled = device.sample(source, "color", { ...tiling, anisotropy: 0 });
    expect(tiled.anisotropy).toBe(8);
    expect(ordinary.generateMipmaps).toBe(false);
    expect(device.textureCosts!().conversionBytes).toBe(2388);
    device.beginFrame(0, "high");
    expect(device.sample(source)).toBe(ordinary);
    device.beginFrame(0, "high");
    expect(device.textureCosts!().conversionBytes).toBe(1024);
    source.destroy(true);
    device.dispose();
  });

  test("spatialDevice retainCoverage only marks retired on producer exit with surviving readers, not normal reader release", () => {
    const { device, ledger } = coverageDevice(1);

    const srcTex = RenderTexture.create({ width: 16, height: 16 });
    const sampled = device.sample(srcTex);
    expect(sampled.generateMipmaps).toBe(false);
    expect(ledger.snapshot().textures.live).toBe(1);
    expect(ledger.snapshot().textures.retired).toBe(0);

    // Reader 1 acquires and releases while producer (srcTex) stays live -> NOT retired!
    const releaseReader1 = device.retainCoverage(sampled)!;
    expect(releaseReader1).toBeDefined();
    releaseReader1();
    expect(ledger.snapshot().textures.live).toBe(1);
    expect(ledger.snapshot().textures.retired).toBe(0);

    // Reader 2 & Reader 3 acquire (unique IDs), then producer exits -> NOW retired with surviving readers!
    const releaseReader2 = device.retainCoverage(sampled)!;
    ledger.tracking = false;
    const releaseReader3 = device.retainCoverage(sampled)!;
    ledger.tracking = true;
    device.backfillResources?.();
    srcTex.destroy(true);
    expect(ledger.snapshot().textures.live).toBe(1);
    expect(ledger.snapshot().textures.retired).toBe(1);
    const recMid = ledger.reconcile();
    const readers = [...recMid.outstandingReaders.values()][0] ?? [];
    expect(readers).toHaveLength(2);
    expect(new Set(readers).size).toBe(2);

    // Releasing remaining readers performs terminal release!
    releaseReader2();
    expect(ledger.snapshot().textures.retired).toBe(1);
    releaseReader3();
    expect(ledger.snapshot().textures.live).toBe(0);
    expect(ledger.snapshot().textures.retired).toBe(0);
    expect(ledger.snapshot().textures.released).toBe(1);

    device.dispose();
  });

  test("empty captures are not requested and idle GL readbacks finish or cancel", async () => {
    const { counter: gpuCounter } = makeTimestampCounter({});
    gpuCounter.beginTimestamps();
    const emptyResults: TimestampReadResult[] = [];
    gpuCounter.readTimestamps([], [], (result) => emptyResults.push(result));
    expect(emptyResults[0]?.unavailable).toBe("not_requested");
    gpuCounter.stop();

    // WebGL counter bounded async completion & cancelTimestamp
    const timer = controlledGl();
    const { gl: fakeGl, deletedQueries } = timer;
    const glCounter = new GlFrameCounter({
      gl: fakeGl,
      texture: { managedTextures: [] },
    } as never);
    glCounter.beginTimestamps();
    glCounter.finishTimestamps();
    const glResults: TimestampReadResult[] = [];
    glCounter.readTimestamps([], [], (r) => glResults.push(r), 42);
    expect(glCounter.hasPendingTimestamps).toBe(true);
    expect(glResults).toHaveLength(0);

    timer.ready(true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(glResults).toHaveLength(1);
    expect(glResults[0]?.gpuMs).toBeCloseTo(3.25, 4);
    expect(glCounter.hasPendingTimestamps).toBe(false);

    timer.ready(false);
    glCounter.beginTimestamps();
    glCounter.finishTimestamps();
    glCounter.readTimestamps([], [], () => {}, 99);
    const deletedBefore = deletedQueries.length;
    glCounter.cancelTimestamp(99);
    expect(deletedQueries.length).toBe(deletedBefore + 1);
    expect(glCounter.hasPendingTimestamps).toBe(false);
    glCounter.stop();
  });
});
