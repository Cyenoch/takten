import { describe, expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { PlatformError } from "@takten/platform";
import { Effect } from "effect";

import {
  DEFAULT_LAYERS,
  emptyRenderResources,
  Render,
  RenderBase,
  headlessRender,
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

  simulateFrame(produce: () => RenderFrameDiagnostic): void {
    if (!this.consumeDiagnosticRequest()) return;
    this.setFrameDiagnostic(produce());
  }
}

describe("RenderFrameDiagnostic contract & summarizeRenderDiagnostic", () => {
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
