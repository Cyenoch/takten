import { describe, expect, test } from "bun:test";
import { createApp, type App } from "@takten/core";
import { affine3D } from "@takten/math";
import { buildTestApp } from "@takten/core/testing";
import { PlatformError } from "@takten/platform";
import { Effect } from "effect";

import {
  DEFAULT_LAYERS,
  FrameSubmissions,
  emptyRenderResources,
  PhysicalResourceLedger,
  Render,
  RenderBase,
  view3D,
  headlessRender,
  rankSpatialGroups,
  summarizeRenderDiagnostic,
  type RenderFrameDiagnostic,
} from "./index";
import { emptyStats } from "./stats";

class ProbeRender extends RenderBase {
  override textureSize() {
    return undefined;
  }

  override screenshot() {
    return Effect.fail(new PlatformError({ detail: "not implemented" }));
  }

  simulateFrame(
    produce: (request: {
      submissions?: FrameSubmissions;
      lighting?: import("./lightingDiagnostic").SpatialLightingRequest;
    }) => RenderFrameDiagnostic,
  ): void {
    const request = this.consumeDiagnosticRequest();
    if (request) this.setFrameDiagnostic(produce(request));
  }

  submit(app: App, frame: number, report: RenderFrameDiagnostic) {
    this.beginRenderFrameMetrics(frame, app);
    this.publishCanvas();
    this.simulateFrame(() => report);
  }
}

describe("RenderFrameDiagnostic contract & summarizeRenderDiagnostic", () => {
  test("inspection ranks submitted rows independently and keeps the capture in submission order", () => {
    const base = { instances: 4, capacity: 4, reallocations: 0 };
    const batches = [
      { ...base, key: "z", draws: 2, uploadedBytes: 0, fallback: "skinning" },
      { ...base, key: "b", draws: 1, uploadedBytes: 128, model: "house.glb" },
      { ...base, key: "a", draws: 1, uploadedBytes: 128 },
      { ...base, key: "culled", draws: 0, uploadedBytes: 512 },
      { ...base, key: "c", draws: 1, uploadedBytes: 256 },
    ];
    const view = {
      world: "presentation" as const,
      camera: 7,
      seat: 1,
      target: 42,
      refreshed: true,
      batches,
    };
    const result = rankSpatialGroups(view);
    expect(result.byDraws.map((row) => row.key)).toEqual(["z", "a", "b", "c"]);
    expect(result.byUploadedBytes.map((row) => row.key)).toEqual(["c", "a", "b"]);
    expect(result.byDraws[0]).toMatchObject({ fallback: "skinning", draws: 2 });
    expect(result.byUploadedBytes[2]).toMatchObject({ model: "house.glb", instances: 4, draws: 1 });
    expect(batches.map((row) => row.key)).toEqual(["z", "b", "a", "culled", "c"]);
    expect(rankSpatialGroups({ ...view, refreshed: false })).toMatchObject({
      world: "presentation",
      camera: 7,
      seat: 1,
      target: 42,
      byDraws: [],
      byUploadedBytes: [],
    });
  });

  test("a capture checks the frame, displayed game camera, step and device at submission", () => {
    const app = buildTestApp(createApp());
    const render = new ProbeRender(DEFAULT_LAYERS, { width: 80, height: 60, pixelRatio: 1 });
    render.backend = "webgl2";
    const camera = app.world.spawn();
    render.setViews([
      view3D({
        camera,
        cameraWorld: app.world,
        seat: 1,
        pose: affine3D.identity(),
        viewport: { x: 0, y: 0, width: 80, height: 60 },
        projection: { kind: "orthographic", height: 8, near: 1, far: 30 },
        clearColor: 0,
      }),
    ]);
    const row = {
      world: "game" as const,
      camera,
      seat: 1,
      draws: 1,
      instances: 0,
      refreshed: true,
    };
    const spatial = {
      geometryBytes: 0,
      textureBytes: 0,
      targetBytes: 0,
      instances: 0,
      views: [row],
    };
    const report = {
      backend: "webgl2" as const,
      tier: "high" as const,
      frame: 3,
      step: app.stepIndex,
      deviceGeneration: render.deviceGeneration,
      stats: emptyStats(),
      passes: [],
      batchBreaks: [],
      spatial,
    };
    const submit = (sample: RenderFrameDiagnostic) => {
      const capture = render.requestFrameDiagnostic();
      render.submit(app, 3, sample);
      return capture.consume()!;
    };
    expect(submit(report).captureError).toBeUndefined();
    for (const change of [
      { frame: 2 },
      { step: app.stepIndex + 1 },
      { deviceGeneration: 1 },
      { backend: "webgpu" as const },
    ]) {
      expect(submit({ ...report, ...change }).captureError).toBeDefined();
    }
    for (const change of [{ world: "presentation" as const }, { seat: 2 }, { target: 8 }]) {
      expect(
        submit({ ...report, spatial: { ...spatial, views: [{ ...row, ...change }] } }).captureError,
      ).toContain("camera");
    }
  });
  test("each observer owns a single frame, preserves the requested pixel and releases only its own work", () => {
    const render = new ProbeRender(DEFAULT_LAYERS, { width: 320, height: 180, pixelRatio: 1 });
    const submissions = new FrameSubmissions(buildTestApp(createApp()).world);
    const pixel = {
      camera: 5,
      world: "game" as const,
      x: 260,
      y: 90,
      light: { domain: 0, entity: 8 },
    };
    const capture = render.requestFrameDiagnostic(undefined, { pixel });
    const same = render.requestFrameDiagnostic(undefined, { pixel: { ...pixel, seat: 0 } });
    const frameOnly = render.requestFrameDiagnostic();
    const auto = render.requestFrameDiagnostic(undefined, {
      pixel: { ...pixel, light: undefined },
    });
    pixel.light.entity = 9;
    pixel.x = 320;
    render.requestFrameDiagnostic(submissions, { pixel });
    const frame = {
      backend: "none",
      tier: "low",
      stats: emptyStats(),
      passes: [],
      batchBreaks: [],
      spatial: {
        geometryBytes: 0,
        textureBytes: 0,
        targetBytes: 0,
        instances: 1,
        views: [
          {
            world: "game",
            camera: 5,
            refreshed: true,
            instances: 1,
            draws: 1,
            lighting: {
              width: 320,
              height: 180,
              projection: { kind: "orthographic", near: 1, far: 20, height: 5 },
              lights: [],
              shadows: [],
              probes: [],
              cost: {},
              pixel: {
                x: 260,
                y: 90,
                light: { domain: 0, entity: 8 },
                status: "measured",
                encoding: "linear",
                color: [0, 0, 0],
              },
            },
          },
        ],
      },
    } as const;
    render.simulateFrame((request) => {
      expect(request.submissions).toBe(submissions);
      expect(request.lighting?.pixel).toMatchObject({ x: 260, light: { entity: 8 } });
      return frame;
    });
    const conflict = render.consumeFrameDiagnostic()!;
    expect(conflict.pixelError).toContain("differs");
    expect(conflict.captureError).toBeUndefined();
    expect(conflict.spatial?.views[0]?.lighting).not.toHaveProperty("pixel");
    expect(frameOnly.consume()?.spatial?.views[0]).not.toHaveProperty("lighting");
    expect(same.consume()).toBe(frame);
    expect(auto.consume()?.pixelError).toBeDefined();
    render.requestFrameDiagnostic();
    render.simulateFrame(() => ({ ...frame }));
    expect(capture.consume()).toBe(frame);
    expect(capture.consume()).toBeUndefined();
    const discard = render.requestFrameDiagnostic(undefined, { pixel });
    render.requestFrameDiagnostic(submissions);
    discard.cancel();
    render.simulateFrame((request) => {
      expect(request.submissions).toBe(submissions);
      expect(request.lighting).toBeUndefined();
      return frame;
    });
  });
  test("the tracked peak counts simultaneous allocations across classes and resets with the frame and device", () => {
    const ledger = new PhysicalResourceLedger();
    const target = ledger.create({ resourceClass: "target", owner: "depth", bytes: 128 });
    ledger.retire(target);
    const rows = ledger.create({ resourceClass: "buffer", owner: "lights", bytes: 16 });
    ledger.release(target);
    ledger.create({ resourceClass: "texture", owner: "probes", bytes: 64 });
    expect(ledger.snapshot().estimatedPeakBytes).toBe(144);
    ledger.setFrame(1);
    ledger.release(rows);
    expect(ledger.snapshot().estimatedPeakBytes).toBe(80);
    ledger.loseGeneration();
    ledger.create({ resourceClass: "buffer", owner: "lights", bytes: 8 });
    expect(ledger.snapshot().estimatedPeakBytes).toBe(8);
    expect(emptyRenderResources().estimatedPeakBytes).toBeUndefined();
  });

  test("only the last collector resets indirect draws and releases texture upload details", () => {
    const render = new ProbeRender(DEFAULT_LAYERS, { width: 80, height: 60, pixelRatio: 1 });
    const stats = render.stats;
    const first = render.collectStats();
    const second = render.collectStats();
    const uploads = [{ owner: "atlas", bytes: 64, id: 1 }];
    Object.assign(stats, { draws: 3, indirectDraws: 2, uploadBytes: 64, textureUploads: uploads });
    first();
    first();
    expect(stats.indirectDraws).toBe(2);
    expect(stats.textureUploads).toBe(uploads);
    second();
    expect(render.stats).toBe(stats);
    expect(stats.indirectDraws).toBe(0);
    expect(stats).not.toHaveProperty("textureUploads");
    expect(Object.values(stats).every((value) => value === 0)).toBe(true);
  });

  test("steady-state frames do not arm or allocate diagnostics unless requested", () => {
    const render = new ProbeRender(DEFAULT_LAYERS, { width: 320, height: 180, pixelRatio: 1 });
    let built = 0;

    for (let i = 0; i < 5; i++) {
      render.simulateFrame(() => {
        built++;
        return {
          backend: "webgl2",
          tier: "medium",
          stats: emptyStats(),
          passes: [],
          batchBreaks: [],
        };
      });
    }
    expect(built).toBe(0);
    expect(render.consumeFrameDiagnostic()).toBeUndefined();

    render.requestFrameDiagnostic();
    render.simulateFrame(() => {
      built++;
      return {
        backend: "webgl2",
        tier: "medium",
        stats: emptyStats(),
        passes: [],
        batchBreaks: [],
      };
    });
    expect(built).toBe(1);
    const first = render.consumeFrameDiagnostic();
    expect(first).toBeDefined();
    expect(first?.backend).toBe("webgl2");
    expect(render.consumeFrameDiagnostic()).toBeUndefined();

    // Subsequent frame is back to disarmed zero-overhead steady state.
    render.simulateFrame(() => {
      built++;
      return {
        backend: "webgl2",
        tier: "medium",
        stats: emptyStats(),
        passes: [],
        batchBreaks: [],
      };
    });
    expect(built).toBe(1);
    expect(render.consumeFrameDiagnostic()).toBeUndefined();
  });

  test("headlessRender fulfills on-demand frame diagnostic only when requested", () => {
    const app = buildTestApp(createApp().use(headlessRender()));
    const render = app.get(Render);

    app.frame(1 / 60);
    expect(render.consumeFrameDiagnostic()).toBeUndefined();

    render.requestFrameDiagnostic();
    app.frame(1 / 60);
    const diag = render.consumeFrameDiagnostic();
    expect(diag).toEqual({
      backend: "none",
      tier: "low",
      deviceGeneration: 0,
      gpuUnavailable: "unsupported",
      stats: emptyStats(),
      passes: [],
      batchBreaks: [],
      resources: emptyRenderResources(0),
    });
    expect(render.consumeFrameDiagnostic()).toBeUndefined();

    app.frame(1 / 60);
    expect(render.consumeFrameDiagnostic()).toBeUndefined();
  });

  test("summarizeRenderDiagnostic aggregates sorted top batch breaks, >16 float fallbacks, target bytes, and stays JSON-serializable", () => {
    const diag: RenderFrameDiagnostic = {
      backend: "webgpu",
      tier: "high",
      stats: {
        ...emptyStats(),
        draws: 12,
        vertices: 480,
        passes: 4,
        targetBytes: 2_000_000,
      },
      passes: [
        {
          id: "world",
          targetName: "picture",
          targetFormat: "rgba16float",
          width: 640,
          height: 360,
          draws: 6,
          vertices: 240,
          cpuMs: 1.25,
          gpuMs: 0.4,
        },
        {
          id: "normal0",
          targetName: "normal0",
          targetFormat: "rgba8unorm",
          width: 320,
          height: 180,
          draws: 3,
          vertices: 120,
          cpuMs: 0.5,
          gpuMs: 0.2,
        },
        {
          id: "light0",
          targetName: "light0",
          targetFormat: "rgba8unorm",
          width: 320,
          height: 180,
          draws: 2,
          vertices: 60,
          cpuMs: 0.35,
          gpuMs: 0.15,
          aliasedFrom: "normal0",
        },
        {
          id: "post0",
          targetName: "canvas",
          targetFormat: "rgba8unorm",
          width: 640,
          height: 360,
          draws: 1,
          vertices: 6,
          cpuMs: 0.2,
          gpuMs: undefined,
          targetBytes: 0,
        },
      ],
      batchBreaks: [
        { passId: "world", drawIndex: 0, reason: "initial", detail: "pass world" },
        { passId: "world", drawIndex: 1, reason: "shader_change", detail: "shader A -> B" },
        { passId: "world", drawIndex: 2, reason: "blend_mode", detail: "normal -> multiply" },
        { passId: "world", drawIndex: 3, reason: "shader_change", detail: "shader B -> C" },
        {
          passId: "world",
          drawIndex: 4,
          reason: "material_over_16_floats",
          detail: "entity 42 (Material:shockwave, 68 floats) -> MeshNode",
        },
        { passId: "world", drawIndex: 5, reason: "shader_change", detail: "MeshNode -> batch" },
      ],
    };

    const summary = summarizeRenderDiagnostic(diag);
    const parsed = JSON.parse(JSON.stringify(summary)) as typeof summary;

    expect(parsed.backend).toBe("webgpu");
    expect(parsed.tier).toBe("high");
    expect(parsed.draws).toBe(12);
    expect(parsed.vertices).toBe(480);
    expect(parsed.passes).toBe(4);
    expect(parsed.totalCpuMs).toBeCloseTo(2.3, 6);
    expect(parsed.totalGpuMs).toBeCloseTo(0.75, 6);
    expect(parsed.timing).toEqual({ scope: "shared-passes", cpu: "measured", gpu: "partial" });
    // Concurrent passes each report their active time. Only the frame knows their overlap.
    const measured = { ...diag, passes: diag.passes.slice(0, 3), gpuMs: 0.52 };
    expect(summarizeRenderDiagnostic(measured).totalGpuMs).toBe(0.52);
    expect(summarizeRenderDiagnostic({ ...measured, gpuMs: 0 }).totalGpuMs).toBe(0);
    expect(summarizeRenderDiagnostic({ ...measured, gpuMs: Number.NaN }).totalGpuMs).toBeCloseTo(
      0.75,
    );
    const missing = summarizeRenderDiagnostic({
      ...diag,
      passes: diag.passes.map((pass) => ({ ...pass, gpuMs: undefined })),
    });
    expect(missing.totalGpuMs).toBeUndefined();
    expect(missing.timing.gpu).toBe("unavailable");
    const aggregateOnly = summarizeRenderDiagnostic({
      ...diag,
      backend: "webgl2",
      gpuMs: 1.5,
      passes: diag.passes.map((pass) => ({ ...pass, gpuMs: undefined })),
    });
    expect(aggregateOnly.totalGpuMs).toBe(1.5);
    expect(aggregateOnly.timing.gpu).toBe("unavailable");
    expect(parsed.topBatchBreaks).toEqual([
      { reason: "shader_change", count: 3 },
      { reason: "blend_mode", count: 1 },
      { reason: "initial", count: 1 },
      { reason: "material_over_16_floats", count: 1 },
    ]);
    expect(parsed.over16FloatFallbacks).toEqual([
      "entity 42 (Material:shockwave, 68 floats) -> MeshNode",
    ]);
    // picture: 640*360*8 = 1843200; normal0: 320*180*4 = 230400; light0 (aliased): 230400; canvas: 0
    expect(parsed.totalTargetBytes).toBe(1_843_200 + 230_400 + 230_400);
    expect(parsed.aliasedTargetBytes).toBe(230_400);
  });

  test("summarizeRenderDiagnostic normalizes NaN, Infinity, and negative numeric inputs to 0 without JSON null coercion", () => {
    const diag: RenderFrameDiagnostic = {
      backend: "webgpu",
      tier: "medium",
      stats: {
        ...emptyStats(),
        draws: Number.NaN,
        vertices: Number.POSITIVE_INFINITY,
      },
      passes: [
        {
          id: "bad-explicit-bytes",
          targetName: "rt0",
          targetFormat: "rgba8unorm",
          width: 100,
          height: 100,
          draws: 1,
          vertices: 6,
          cpuMs: Number.NaN,
          gpuMs: Number.POSITIVE_INFINITY,
          targetBytes: Number.NaN,
        },
        {
          id: "bad-dims",
          targetName: "rt1",
          targetFormat: "rgba8unorm",
          width: Number.POSITIVE_INFINITY,
          height: -50,
          draws: 2,
          vertices: 12,
          cpuMs: Number.NEGATIVE_INFINITY,
          gpuMs: -1.5,
          aliasedFrom: "rt0",
        },
        {
          id: "valid",
          targetName: "rt2",
          targetFormat: "rgba8unorm",
          width: 10,
          height: 20,
          draws: 1,
          vertices: 6,
          cpuMs: 0.75,
          gpuMs: 0.25,
        },
      ],
      batchBreaks: [],
    };

    const summary = summarizeRenderDiagnostic(diag);
    const parsed = JSON.parse(JSON.stringify(summary)) as typeof summary;

    expect(parsed.draws).toBe(0);
    expect(parsed.vertices).toBe(0);
    expect(parsed.totalCpuMs).toBeCloseTo(0.75, 6);
    expect(parsed.totalGpuMs).toBeCloseTo(0.25, 6);
    expect(parsed.totalTargetBytes).toBe(10 * 20 * 4);
    expect(parsed.aliasedTargetBytes).toBe(0);
  });
});
