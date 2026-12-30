import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { createApp } from "@takten/core";
import { World, entitySlot } from "@takten/ecs";
import { buildTestApp } from "@takten/core/testing";
import { debugPlugin } from "@takten/debug";
import { affine3D } from "@takten/math";
import { PlatformError } from "@takten/platform";
import { transformPlugin } from "@takten/transform";
import {
  DEFAULT_LAYERS,
  emptyStats,
  headlessRender,
  Render,
  RenderBase,
  SpatialLightingCapture,
  settleSpatialLighting,
  view3D,
  type GpuBackend,
  type RenderFrameDiagnostic,
  type SpatialLightingRequest,
  type SpatialLightingSample,
} from "@takten/render";
import { Effect } from "effect";

import type { PlayRun } from "../../client/api";
import type { EditorService } from "../../client/editor";
import type { EditorProvider as EditorProviderType } from "../../client/hooks";
import { Store } from "../../client/store";
import { editorStyles } from "../../styles";
import {
  cssRulesForClasses,
  installTestDom,
  loadTestCreateRoot,
  withBootTestDom,
  type MiniDomNode,
} from "../../ui/testDomHarness";
import type { FrameDebuggerView as FrameDebuggerViewType } from "./frameDebuggerView";
import type { LightingView as LightingViewType } from "./lightingView";
import type { PerformancePanel as PerformancePanelType } from "./panel";

import {
  buildFrameDebuggerSnapshot,
  filterBatchBreaks,
  formatCaptureTime,
  formatOptionalMs,
  formatResolution,
  FrameDebuggerController,
  recordedActor,
  matchingSessionRevision,
  transitionFrameDebugger,
  type FrameDebuggerState,
  type RenderDiagnosticSource,
} from "./frameDebugger";

test("a disk recording can use a clean editor snapshot but rejects draft overlays", () => {
  const clean = { revision: "session", diskRevision: "disk", files: {}, deleted: [] };
  expect(matchingSessionRevision("disk", clean)).toBe("session");
  expect(matchingSessionRevision("session", { ...clean, files: { "src/main.ts": "draft" } })).toBe(
    "session",
  );
  expect(() =>
    matchingSessionRevision("disk", { ...clean, files: { "src/main.ts": "draft" } }),
  ).toThrow("revision");
  expect(() => matchingSessionRevision("disk", { ...clean, deleted: ["map"] })).toThrow("revision");
  expect(() => matchingSessionRevision("older", clean)).toThrow("revision");
});

test("a recorded actor cannot resolve to the next occupant of its slot or to another World", () => {
  const world = new World({ maxEntities: 1 });
  const entity = world.spawn();
  const split = {
    passId: "sprites",
    drawIndex: 0,
    reason: "initial",
    detail: "",
    world: "game" as const,
    entity,
  };
  expect(recordedActor(world, split)).toBeDefined();
  expect(recordedActor(world, { ...split, world: "presentation" })).toBeUndefined();
  world.destroyImmediate(entity);
  const next = world.spawn();
  expect(entitySlot(next)).toBe(entitySlot(entity));
  expect(recordedActor(world, split)).toBeUndefined();
  expect(recordedActor(world, { ...split, entity: next })).toBeDefined();
});

class ProbeRender extends RenderBase {
  requestCalls = 0;
  consumeCalls = 0;
  diagnosticBuildCount = 0;

  constructor(backend: GpuBackend | "none" = "webgpu") {
    super(DEFAULT_LAYERS, { width: 640, height: 360, pixelRatio: 1 });
    this.backend = backend;
  }

  override textureSize() {
    return undefined;
  }

  override screenshot() {
    return Effect.fail(new PlatformError({ detail: "not implemented" }));
  }

  override requestFrameDiagnostic(...args: Parameters<RenderBase["requestFrameDiagnostic"]>) {
    this.requestCalls++;
    return super.requestFrameDiagnostic(...args);
  }

  override consumeFrameDiagnostic(): RenderFrameDiagnostic | undefined {
    this.consumeCalls++;
    return super.consumeFrameDiagnostic();
  }

  simulateFrame(produce: (lighting?: SpatialLightingRequest) => RenderFrameDiagnostic): void {
    const request = this.consumeDiagnosticRequest();
    if (!request) return;
    this.diagnosticBuildCount++;
    const diagnostic = produce(request.lighting);
    if (diagnostic.gpuUnavailable === "pending" && diagnostic.frame !== undefined)
      this.gpuTimings.beginFrame(diagnostic.frame, this.deviceGeneration, true, diagnostic);
    this.setFrameDiagnostic(diagnostic);
  }
}

function makeManualScheduler() {
  const queue: Array<() => void> = [];
  let cancelledCount = 0;
  const scheduleFrame = (cb: () => void) => {
    let active = true;
    queue.push(() => {
      if (active) cb();
    });
    return () => {
      if (active) {
        active = false;
        cancelledCount++;
      }
    };
  };
  const flushNext = () => {
    const next = queue.shift();
    if (next) next();
  };
  return {
    scheduleFrame,
    flushNext,
    pendingCount: () => queue.length,
    cancelledCount: () => cancelledCount,
  };
}

function sampleWebGpuDiagnostic(): RenderFrameDiagnostic {
  return {
    backend: "webgpu",
    tier: "high",
    stats: {
      ...emptyStats(),
      draws: 9,
      vertices: 360,
      passes: 3,
      targetBytes: 512_000,
    },
    passes: [
      {
        id: "world",
        targetName: "sceneColor",
        targetFormat: "rgba16float",
        width: 640,
        height: 360,
        draws: 5,
        vertices: 240,
        cpuMs: 1.25,
        gpuMs: 0.42,
      },
      {
        id: "light0",
        targetName: "lightMap",
        targetFormat: "rgba8unorm",
        width: 320,
        height: 180,
        draws: 3,
        vertices: 114,
        cpuMs: 0.5,
        gpuMs: 0.18,
        aliasedFrom: "normal0",
      },
      {
        id: "present",
        targetName: "canvas",
        targetFormat: "rgba8unorm",
        width: 640,
        height: 360,
        draws: 1,
        vertices: 6,
        cpuMs: 0.15,
        gpuMs: undefined,
        targetBytes: 0,
      },
    ],
    batchBreaks: [
      { passId: "world", drawIndex: 0, reason: "initial", detail: "pass world" },
      { passId: "world", drawIndex: 1, reason: "shader_change", detail: "sprite -> outline" },
      { passId: "world", drawIndex: 2, reason: "shader_change", detail: "outline -> sprite" },
      {
        passId: "light0",
        drawIndex: 0,
        reason: "material_over_16_floats",
        detail: "entity 7 (20 floats) -> MeshNode",
      },
    ],
  };
}

describe("FrameDebuggerController zero-overhead and state transitions", () => {
  test("cancelling before the first poll disarms the requested pixel and expires an already submitted query", () => {
    for (const stop of [
      "deactivate",
      "dispose",
      "onRunChanged",
      "clear",
      "cancelCapture",
      "timeout",
    ] as const) {
      const render = new ProbeRender();
      const scheduler = makeManualScheduler();
      let now = 0;
      const controller = new FrameDebuggerController({
        isActive: () => true,
        getSource: () => render,
        getStep: () => 1,
        nowMs: () => now,
        scheduleFrame: scheduler.scheduleFrame,
      });
      controller.capture({ camera: 5, world: "game", x: 320, y: 160, shadowMap: true });
      if (stop === "timeout") {
        now = 1501;
        scheduler.flushNext();
      } else controller[stop]();
      render.simulateFrame(() => sampleWebGpuDiagnostic());
      expect(render.diagnosticBuildCount, stop).toBe(0);
    }
    const render = new ProbeRender();
    const scheduler = makeManualScheduler();
    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 1,
      scheduleFrame: scheduler.scheduleFrame,
    });
    controller.capture();
    const report: RenderFrameDiagnostic = {
      ...sampleWebGpuDiagnostic(),
      frame: 0,
      gpuUnavailable: "pending",
      passes: [],
    };
    render.simulateFrame(() => report);
    controller.deactivate();
    expect(report.gpuUnavailable).toBe("expired");
  });
  test("rejects a different backend or a different pixel returned for the same step", () => {
    const render = new ProbeRender();
    const scheduler = makeManualScheduler();
    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 2,
      scheduleFrame: scheduler.scheduleFrame,
    });
    controller.capture();
    render.simulateFrame(() => ({ ...sampleWebGpuDiagnostic(), backend: "webgl2" }));
    scheduler.flushNext();
    expect(controller.state.kind).toBe("error");
    const other = view3D({
      pose: affine3D.identity(),
      viewport: { x: 0, y: 0, width: 480, height: 320 },
      projection: { kind: "orthographic", height: 8, near: 1, far: 30 },
      clearColor: 0,
    });
    controller.capture({ world: "game", camera: other.camera, x: 260, y: 160 });
    const lighting = new SpatialLightingCapture(other, undefined, 480, 320, {
      pixel: { world: "game", camera: other.camera, x: 320, y: 160 },
    });
    lighting.sample({ encoding: "linear", color: [0, 0, 0] });
    render.simulateFrame(() => ({
      ...sampleWebGpuDiagnostic(),
      spatial: {
        instances: 0,
        geometryBytes: 0,
        textureBytes: 0,
        targetBytes: 0,
        views: [
          {
            world: "game",
            camera: other.camera,
            refreshed: true,
            instances: 0,
            draws: 1,
            lighting: lighting.report,
          },
        ],
      },
    }));
    scheduler.flushNext();
    expect(controller.state.kind).toBe("error");
    controller.dispose();
  });
  test("does zero diagnostic capture work while idle or inactive across simulated frames", () => {
    const render = new ProbeRender("webgl2");
    const scheduler = makeManualScheduler();

    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 42,
      scheduleFrame: scheduler.scheduleFrame,
    });

    expect(controller.state).toEqual({ kind: "idle" });

    for (let i = 0; i < 20; i++) {
      render.simulateFrame(() => sampleWebGpuDiagnostic());
    }
    expect(render.requestCalls).toBe(0);
    expect(render.consumeCalls).toBe(0);
    expect(render.diagnosticBuildCount).toBe(0);
    expect(scheduler.pendingCount()).toBe(0);

    // Inactive / deactivated controller refuses capture without arming renderer.
    controller.deactivate();
    controller.capture();
    expect(render.requestCalls).toBe(0);
    expect(scheduler.pendingCount()).toBe(0);

    controller.dispose();
  });

  test("captures a single frame on demand (idle -> capturing -> ready) and returns to zero-overhead steady state", () => {
    const render = new ProbeRender("webgpu");
    const scheduler = makeManualScheduler();
    let now = 1000;

    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 120,
      nowMs: () => now,
      scheduleFrame: scheduler.scheduleFrame,
    });

    controller.capture();
    expect(controller.state.kind).toBe("capturing");
    expect(render.requestCalls).toBe(1);

    // Duplicate click while capturing is a no-op.
    controller.capture();
    expect(render.requestCalls).toBe(1);

    // Next rendered frame produces diagnostic; scheduled check consumes it once.
    render.simulateFrame(() => sampleWebGpuDiagnostic());
    now = 1016;
    scheduler.flushNext();

    expect(controller.state.kind).toBe("ready");
    if (controller.state.kind === "ready") {
      expect(controller.state.snapshot.summary.backend).toBe("webgpu");
      expect(controller.state.snapshot.step).toBe(120);
      expect(controller.state.snapshot.capturedAtMs).toBe(1016);
    }
    expect(render.consumeCalls).toBe(0);
    expect(render.diagnosticBuildCount).toBe(1);
    expect(scheduler.pendingCount()).toBe(0);

    // Subsequent frames remain completely disarmed.
    for (let i = 0; i < 10; i++) {
      render.simulateFrame(() => sampleWebGpuDiagnostic());
    }
    expect(render.requestCalls).toBe(1);
    expect(render.diagnosticBuildCount).toBe(1);

    controller.dispose();
  });

  test("refreshes WebGPU ready snapshot once async mapAsync populates pass.gpuMs and bounds watch", () => {
    const render = new ProbeRender("webgpu");
    const scheduler = makeManualScheduler();
    let now = 2000;
    let step = 44;

    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => step,
      nowMs: () => now,
      gpuReadbackTimeoutMs: 250,
      scheduleFrame: scheduler.scheduleFrame,
    });

    const diag = sampleWebGpuDiagnostic();
    const mutablePasses = diag.passes.map((p) => ({
      ...p,
      gpuMs: undefined as number | undefined,
    }));
    const asyncDiag: RenderFrameDiagnostic = { ...diag, passes: mutablePasses };

    controller.capture();
    render.simulateFrame(() => asyncDiag);
    now = 2016;
    scheduler.flushNext();

    expect(controller.state.kind).toBe("ready");
    if (controller.state.kind === "ready") {
      expect(controller.state.snapshot.summary.totalGpuMs).toBeUndefined();
      expect(controller.state.snapshot.capturedAtMs).toBe(2016);
      expect(controller.state.snapshot.step).toBe(44);
    }
    // Bounded GPU readback watch is scheduled because backend === "webgpu" and all gpuMs are undefined.
    expect(scheduler.pendingCount()).toBe(1);

    // Simulate step advancing and async GPUBuffer.mapAsync() resolving on the next frame.
    step = 45;
    now = 2032;
    mutablePasses[0]!.gpuMs = 0.42;
    mutablePasses[1]!.gpuMs = 0.18;
    scheduler.flushNext();

    expect(controller.state.kind).toBe("ready");
    if (controller.state.kind === "ready") {
      expect(controller.state.snapshot.summary.totalGpuMs).toBeCloseTo(0.6, 6);
      expect(controller.state.snapshot.diagnostic.passes[0]?.gpuMs).toBeCloseTo(0.42, 6);
      // Preserves original capture timestamp & step rather than stamping the readback arrival step.
      expect(controller.state.snapshot.capturedAtMs).toBe(2016);
      expect(controller.state.snapshot.step).toBe(44);
    }
    expect(scheduler.pendingCount()).toBe(0);

    // Timeout case when timestamp readback never resolves: stops polling cleanly without error.
    const neverPasses = diag.passes.map((p) => ({ ...p, gpuMs: undefined as number | undefined }));
    const neverDiag: RenderFrameDiagnostic = { ...diag, passes: neverPasses };
    controller.capture();
    render.simulateFrame(() => neverDiag);
    now = 2100;
    scheduler.flushNext();
    expect(scheduler.pendingCount()).toBe(1);
    now = 2400;
    scheduler.flushNext();
    expect(controller.state.kind).toBe("ready");
    expect(scheduler.pendingCount()).toBe(0);

    controller.dispose();
  });

  test("a delayed WebGL frame time settles on the original capture, including a lost query", () => {
    const render = new ProbeRender("webgl2");
    const scheduler = makeManualScheduler();
    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 12,
      scheduleFrame: scheduler.scheduleFrame,
    });
    for (const result of [{ gpuMs: 0.2 }, { gpuUnavailable: "loss" }]) {
      const frame: RenderFrameDiagnostic = {
        ...sampleWebGpuDiagnostic(),
        backend: "webgl2",
        gpuUnavailable: "pending",
        passes: [],
      };
      controller.capture();
      render.simulateFrame(() => frame);
      scheduler.flushNext();
      expect(scheduler.pendingCount()).toBe(1);
      Reflect.deleteProperty(frame, "gpuUnavailable");
      Object.assign(frame, result);
      scheduler.flushNext();
      expect(scheduler.pendingCount()).toBe(0);
      expect(controller.state).toMatchObject({
        kind: "ready",
        snapshot: { step: 12, summary: { totalGpuMs: result.gpuMs } },
      });
    }
    controller.dispose();
  });

  test("an abandoned timing expires on its own renderer before another sample", () => {
    let render = new ProbeRender();
    const scheduler = makeManualScheduler();
    let now = 0;
    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 3,
      scheduleFrame: scheduler.scheduleFrame,
      nowMs: () => now,
      gpuReadbackTimeoutMs: 250,
    });
    const pending = (frame: number) => {
      const diagnostic: RenderFrameDiagnostic = {
        ...sampleWebGpuDiagnostic(),
        passes: [],
        frame,
        gpuUnavailable: "pending",
      };
      render.simulateFrame(() => diagnostic);
      return diagnostic;
    };
    controller.capture();
    const first = pending(0);
    scheduler.flushNext();
    now = 251;
    scheduler.flushNext();
    expect(first.gpuUnavailable).toBe("expired");
    expect(controller.state).toMatchObject({ kind: "ready", snapshot: { step: 3 } });
    expect(scheduler.pendingCount()).toBe(0);

    controller.capture();
    const second = render.requestFrameDiagnostic();
    const shared = pending(7);
    scheduler.flushNext();
    now += 251;
    scheduler.flushNext();
    expect(controller.state).toMatchObject({
      kind: "ready",
      snapshot: { diagnostic: { gpuUnavailable: "expired" } },
    });
    expect(second.consume()?.gpuUnavailable).toBe("pending");
    second.cancel();
    expect(shared.gpuUnavailable).toBe("expired");

    controller.capture();
    const abandoned = pending(1);
    scheduler.flushNext();
    render = new ProbeRender();
    render.requestFrameDiagnostic();
    const other = pending(1);
    controller.onRunChanged();
    expect(abandoned.gpuUnavailable).toBe("expired");
    expect(other.gpuUnavailable).toBe("pending");
    scheduler.flushNext();
    // Play can swap the renderer before the panel's effect delivers RUN_CHANGED.
    controller.capture();
    expect(other.gpuUnavailable).toBe("pending");
    render = new ProbeRender();
    render.requestFrameDiagnostic();
    const replacement = pending(2);
    scheduler.flushNext();
    expect(controller.state.kind).toBe("idle");
    expect(render.consumeFrameDiagnostic()).toBe(replacement);
    controller.dispose();
  });

  test("a table recapture is immediately ready while another observer waits for a pixel", async () => {
    const render = new ProbeRender();
    const scheduler = makeManualScheduler();
    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 2,
      scheduleFrame: scheduler.scheduleFrame,
    });
    const view = view3D({
      pose: affine3D.identity(),
      viewport: { x: 0, y: 0, width: 480, height: 320 },
      projection: { kind: "orthographic", height: 8, near: 1, far: 30 },
      clearColor: 0,
    });
    const read = Promise.withResolvers<SpatialLightingSample>();
    controller.capture();
    const other = render.requestFrameDiagnostic(undefined, {
      pixel: { world: "game", camera: view.camera, x: 260, y: 160, shadowMap: true },
    });
    render.simulateFrame((request) => {
      const capture = new SpatialLightingCapture(view, undefined, 480, 320, request!);
      capture.sample(read.promise);
      return {
        ...sampleWebGpuDiagnostic(),
        spatial: {
          instances: 1,
          geometryBytes: 4,
          textureBytes: 0,
          targetBytes: 300,
          views: [
            {
              camera: view.camera,
              world: "game",
              draws: 1,
              instances: 1,
              refreshed: true,
              lighting: capture.report,
            },
          ],
        },
      };
    });
    scheduler.flushNext();
    expect(controller.state.kind).toBe("ready");
    if (controller.state.kind !== "ready") throw new Error("Capture unavailable");
    const tables = controller.state.snapshot.diagnostic.spatial!.views[0]!.lighting!;
    expect(tables.width).toBe(480);
    expect(tables).not.toHaveProperty("pixel");
    const frame = other.consume()!;
    read.resolve({ color: [0, 1, 0], encoding: "linear" });
    await settleSpatialLighting(frame);
    expect(frame.spatial?.views[0]?.lighting?.pixel).toMatchObject({ x: 260, status: "measured" });
    expect(tables).not.toHaveProperty("pixel");
    controller.dispose();
  });

  test("a pending inspection keeps the displayed step and camera and cannot replace a newer run", async () => {
    const render = new ProbeRender("webgl2");
    const scheduler = makeManualScheduler();
    let now = 0;
    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 103,
      scheduleFrame: scheduler.scheduleFrame,
      nowMs: () => now,
      timeoutMs: 500,
    });
    const view = view3D({
      seat: 2,
      pose: affine3D.identity(),
      viewport: { x: 80, y: 0, width: 64, height: 32 },
      projection: { kind: "orthographic", near: 1, far: 20, height: 5 },
      clearColor: 0,
    });
    const start = () => {
      const readback = Promise.withResolvers<SpatialLightingSample>();
      let frame: RenderFrameDiagnostic;
      const pixel = {
        world: "presentation",
        camera: view.camera,
        seat: 2,
        target: 3,
        x: 31,
        y: 5,
      } as const;
      controller.capture(pixel);
      render.simulateFrame((request) => {
        const capture = new SpatialLightingCapture(view, 3, 64, 32, request!, pixel.world);
        capture.sample(readback.promise);
        frame = {
          ...sampleWebGpuDiagnostic(),
          backend: "webgl2",
          frame: render.diagnosticBuildCount,
          gpuUnavailable: "pending",
          passes: [],
          step: 101,
          spatial: {
            geometryBytes: 4,
            textureBytes: 0,
            targetBytes: 128,
            instances: 1,
            views: [
              {
                camera: view.camera,
                world: pixel.world,
                target: 3,
                seat: 2,
                draws: 1,
                instances: 1,
                refreshed: true,
                lighting: capture.report,
              },
            ],
          },
        };
        return frame;
      });
      scheduler.flushNext();
      expect(controller.state.kind).toBe("capturing");
      return async () => {
        readback.resolve({ color: [0, 1, 0], encoding: "linear" });
        await settleSpatialLighting(frame);
        scheduler.flushNext();
        return frame.gpuUnavailable;
      };
    };
    const finish = start();
    expect(await finish()).toBe("pending");
    expect(controller.state).toMatchObject({
      kind: "ready",
      snapshot: {
        step: 101,
        diagnostic: {
          spatial: {
            views: [{ lighting: { pixel: { x: 31, y: 5, status: "measured", color: [0, 1, 0] } } }],
          },
        },
      },
    });
    now = 251;
    scheduler.flushNext();
    const missing = start();
    now = 752;
    scheduler.flushNext();
    expect(controller.state).toMatchObject({ kind: "error", previous: { step: 101 } });
    const stale = start();
    controller.onRunChanged();
    expect(await missing()).toBe("expired");
    expect(await stale()).toBe("expired");
    expect(controller.state).toEqual({ kind: "idle" });
    expect(scheduler.pendingCount()).toBe(0);
    controller.dispose();
  });

  test("a new capture leaves an earlier observer’s completed report available", () => {
    const render = new ProbeRender("webgl2");
    const scheduler = makeManualScheduler();
    let step = 10;

    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => step,
      scheduleFrame: scheduler.scheduleFrame,
    });

    // 1. User clicks Capture, then switches tabs/deactivates before the frame renders.
    controller.capture();
    controller.deactivate();

    // 2. Another observer owns the next frame.
    const staleDiag = sampleWebGpuDiagnostic();
    const freshDiag: RenderFrameDiagnostic = {
      ...sampleWebGpuDiagnostic(),
      backend: "webgl2",
      stats: { ...emptyStats(), draws: 3, vertices: 18, passes: 1, targetBytes: 0 },
      passes: [
        {
          id: "freshPass",
          targetName: "canvas",
          targetFormat: "rgba8unorm",
          width: 800,
          height: 600,
          draws: 3,
          vertices: 18,
          cpuMs: 0.3,
          gpuMs: undefined,
        },
      ],
      batchBreaks: [],
    };
    const other = render.requestFrameDiagnostic();
    render.simulateFrame(() => staleDiag);

    // 3. Much later at step 500, user re-activates and triggers a fresh capture.
    step = 500;
    controller.activate();
    controller.capture();

    expect(other.consume()?.stats.draws).toBe(staleDiag.stats.draws);
    scheduler.flushNext();
    expect(controller.state.kind).toBe("capturing");

    // Once the step 500 frame renders, capture completes with freshDiag and step 500.
    render.simulateFrame(() => freshDiag);
    scheduler.flushNext();
    expect(controller.state.kind).toBe("ready");
    if (controller.state.kind === "ready") {
      expect(controller.state.snapshot.step).toBe(500);
      expect(controller.state.snapshot.diagnostic.passes[0]?.id).toBe("freshPass");
    }

    controller.dispose();
  });

  test("cancels pending poll immediately when deactivated or disposed mid-capture", () => {
    const render = new ProbeRender("webgl2");
    const scheduler = makeManualScheduler();

    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 5,
      scheduleFrame: scheduler.scheduleFrame,
    });

    controller.capture();
    expect(controller.state.kind).toBe("capturing");
    expect(scheduler.pendingCount()).toBe(1);

    controller.deactivate();
    expect(controller.state).toEqual({ kind: "idle" });
    expect(scheduler.cancelledCount()).toBe(1);

    // Flushing cancelled frame callback does nothing.
    render.simulateFrame(() => sampleWebGpuDiagnostic());
    scheduler.flushNext();
    expect(render.diagnosticBuildCount).toBe(0);
    expect(controller.state).toEqual({ kind: "idle" });

    controller.dispose();
  });

  test("reports explicit unavailable states for not-running, missing Render, and headlessRender without faking data", () => {
    const scheduler = makeManualScheduler();

    const stopped = new FrameDebuggerController({
      isActive: () => false,
      getSource: () => new ProbeRender("webgl2"),
      getStep: () => null,
      scheduleFrame: scheduler.scheduleFrame,
    });
    expect(stopped.state).toEqual({ kind: "unavailable", reason: "not-running" });
    stopped.capture();
    expect(stopped.state).toEqual({ kind: "unavailable", reason: "not-running" });
    stopped.dispose();

    const noRender = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => null,
      getStep: () => 1,
      scheduleFrame: scheduler.scheduleFrame,
    });
    expect(noRender.state).toEqual({ kind: "unavailable", reason: "no-renderer" });
    noRender.dispose();

    // Real headlessRender() from @takten/render has backend === "none".
    const app = buildTestApp(createApp().use(headlessRender()));
    const headless = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => app.get(Render),
      getStep: () => 0,
      scheduleFrame: scheduler.scheduleFrame,
    });
    expect(headless.state).toEqual({ kind: "unavailable", reason: "headless" });
    headless.capture();
    expect(headless.state).toEqual({ kind: "unavailable", reason: "headless" });
    expect(scheduler.pendingCount()).toBe(0);
    headless.dispose();
  });

  test("transitions to error on capture throw or timeout, and preserves previous snapshot across failed recapture", () => {
    const scheduler = makeManualScheduler();
    let now = 0;
    let shouldThrowRequest = false;
    let shouldThrowConsume = false;
    let readyDiag: RenderFrameDiagnostic | undefined;
    const render: RenderDiagnosticSource = {
      diagnosticBackend: "webgl2",
      deviceGeneration: 0,
      requestFrameDiagnostic() {
        if (shouldThrowRequest) throw new Error("hook failed");
        return {
          cancel() {},
          consume() {
            if (shouldThrowConsume) throw new Error("consume failed");
            const out = readyDiag;
            readyDiag = undefined;
            return out;
          },
        };
      },
    };

    const controller = new FrameDebuggerController({
      isActive: () => true,
      getSource: () => render,
      getStep: () => 10,
      nowMs: () => now,
      timeoutMs: 500,
      timeoutMessage: "capture timed out",
      scheduleFrame: scheduler.scheduleFrame,
    });

    // 1. Timeout from idle (previous: null).
    controller.capture();
    now = 600;
    scheduler.flushNext();
    expect(controller.state).toEqual({
      kind: "error",
      message: "capture timed out",
      previous: null,
    });

    // 2. Request throw from error (previous: null).
    shouldThrowRequest = true;
    controller.capture();
    expect(controller.state).toEqual({
      kind: "error",
      message: "hook failed",
      previous: null,
    });

    // 3. Initial successful capture establishes previous snapshot.
    shouldThrowRequest = false;
    now = 1000;
    controller.capture();
    readyDiag = {
      ...sampleWebGpuDiagnostic(),
      backend: "webgl2",
      passes: sampleWebGpuDiagnostic().passes.map((p) => ({ ...p, gpuMs: undefined })),
    };
    scheduler.flushNext();
    expect(controller.state.kind).toBe("ready");
    if (controller.state.kind !== "ready") throw new Error("expected ready state");
    const initialSnapshot = controller.state.snapshot;

    // 4. Failed recapture via timeout preserves previous snapshot.
    controller.capture();
    const capturingTimeout = controller.state as FrameDebuggerState;
    expect(capturingTimeout.kind).toBe("capturing");
    if (capturingTimeout.kind === "capturing") {
      expect(capturingTimeout.previous).toBe(initialSnapshot);
    }
    now = 1600;
    scheduler.flushNext();
    expect(controller.state as FrameDebuggerState).toEqual({
      kind: "error",
      message: "capture timed out",
      previous: initialSnapshot,
    });

    // 5. Failed recapture via consumeFrameDiagnostic() throw preserves previous snapshot.
    controller.capture();
    shouldThrowConsume = true;
    scheduler.flushNext();
    expect(controller.state as FrameDebuggerState).toEqual({
      kind: "error",
      message: "consume failed",
      previous: initialSnapshot,
    });

    // 6. Cancelling a recapture restores ready with preserved previous snapshot.
    shouldThrowConsume = false;
    controller.capture();
    expect((controller.state as FrameDebuggerState).kind).toBe("capturing");
    controller.cancelCapture();
    expect(controller.state as FrameDebuggerState).toEqual({
      kind: "ready",
      snapshot: initialSnapshot,
    });

    controller.dispose();
  });

  test("transitionFrameDebugger ignores stale requestId completions and clears on RUN_CHANGED", () => {
    const snapshot = buildFrameDebuggerSnapshot(sampleWebGpuDiagnostic(), {
      capturedAtMs: 2000,
      step: 77,
    });

    let state: FrameDebuggerState = { kind: "idle" };
    state = transitionFrameDebugger(state, {
      type: "REQUEST_CAPTURE",
      requestId: 2,
      startedAtMs: 100,
    });
    // Stale completion for requestId 1 must be ignored.
    state = transitionFrameDebugger(state, {
      type: "CAPTURE_SUCCEEDED",
      requestId: 1,
      snapshot,
    });
    expect(state.kind).toBe("capturing");

    state = transitionFrameDebugger(state, {
      type: "CAPTURE_SUCCEEDED",
      requestId: 2,
      snapshot,
    });
    expect(state.kind).toBe("ready");

    state = transitionFrameDebugger(state, { type: "RUN_CHANGED" });
    expect(state).toEqual({ kind: "idle" });
  });
});

describe("FrameDebugger view-model formatting, summarization & filtering", () => {
  test("summarizes WebGPU diagnostic with aliased passes, triangles, target bytes, and filters batch breaks", () => {
    const diag = sampleWebGpuDiagnostic();
    const snapshot = buildFrameDebuggerSnapshot(diag, { capturedAtMs: 123456, step: 88 });

    expect(snapshot.summary.backend).toBe("webgpu");
    expect(snapshot.summary.tier).toBe("high");
    expect(snapshot.summary.draws).toBe(9);
    expect(snapshot.summary.vertices).toBe(360);
    expect(snapshot.triangles).toBe(120);
    expect(snapshot.summary.passes).toBe(3);
    expect(snapshot.batchBreakCount).toBe(4);
    expect(snapshot.passIds).toEqual(["world", "light0", "present"]);
    // sceneColor: 640*360*8 = 1843200; lightMap (aliased): 320*180*4 = 230400; canvas: 0
    expect(snapshot.targetBytes).toBe(1_843_200 + 230_400);
    expect(snapshot.summary.aliasedTargetBytes).toBe(230_400);
    expect(snapshot.reasonCounts).toEqual([
      { reason: "shader_change", count: 2 },
      { reason: "initial", count: 1 },
      { reason: "material_over_16_floats", count: 1 },
    ]);

    expect(filterBatchBreaks(diag.batchBreaks, { reason: "all", passId: "all" })).toHaveLength(4);
    expect(
      filterBatchBreaks(diag.batchBreaks, { reason: "shader_change", passId: "all" }),
    ).toHaveLength(2);
    expect(filterBatchBreaks(diag.batchBreaks, { reason: "all", passId: "light0" })).toEqual([
      {
        passId: "light0",
        drawIndex: 0,
        reason: "material_over_16_floats",
        detail: "entity 7 (20 floats) -> MeshNode",
      },
    ]);
    expect(
      filterBatchBreaks(diag.batchBreaks, { reason: "shader_change", passId: "light0" }),
    ).toEqual([]);
  });

  test("handles WebGL2 undefined gpuMs, empty batchBreaks, and non-finite formatting cleanly", () => {
    const webglDiag: RenderFrameDiagnostic = {
      backend: "webgl2",
      tier: "medium",
      stats: { ...emptyStats(), draws: 2, vertices: 12, passes: 1, targetBytes: 4096 },
      passes: [
        {
          id: "main",
          targetName: "canvas",
          targetFormat: "rgba8unorm",
          width: 1280,
          height: 720,
          draws: 2,
          vertices: 12,
          cpuMs: 0.45,
          gpuMs: undefined,
        },
      ],
      batchBreaks: [],
    };

    const snapshot = buildFrameDebuggerSnapshot(webglDiag, { capturedAtMs: 0, step: null });
    expect(snapshot.batchBreakCount).toBe(0);
    expect(snapshot.triangles).toBe(4);
    expect(snapshot.targetBytes).toBe(4096);
    expect(snapshot.summary.totalGpuMs).toBeUndefined();

    expect(formatOptionalMs(undefined)).toBe("-");
    expect(formatOptionalMs(Number.NaN)).toBe("-");
    expect(formatOptionalMs(0.45)).toBe("0.45");
    expect(formatResolution(1280, 720)).toBe("1280 × 720");
    expect(formatResolution(Number.NaN, -10)).toBe("0 × 0");
    expect(formatCaptureTime(new Date(2026, 0, 1, 9, 5, 3).getTime())).toBe("09:05:03");
  });
});

function resolveCssProp(css: string, rules: string, prop: string): string | null {
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = rules.match(new RegExp(`${escaped}:([^;}]+)`));
  if (!match) return null;
  const raw = match[1]!;
  const varMatch = raw.match(/^var\((--[\w-]+)\)$/);
  if (!varMatch) return raw;
  const def = css.match(new RegExp(`${varMatch[1]}:([^;}]+)`));
  return def ? def[1]! : raw;
}

function installScrollDom(clientHeight: number, scrollHeight: number) {
  return installTestDom({
    clientWidth: () => 600,
    clientHeight: (el: MiniDomNode) => (el.hasAttribute("data-scroll-fade") ? clientHeight : 26),
    scrollWidth: () => 600,
    scrollHeight: (el: MiniDomNode) => (el.hasAttribute("data-scroll-fade") ? scrollHeight : 26),
    getComputedStyle: () => ({ overflowX: "hidden", overflowY: "auto" }),
  });
}

describe("PerformancePanel & FrameDebuggerView UI polish", () => {
  let tempDir = "";
  let createRoot: typeof import("react-dom/client").createRoot;
  let compiled: {
    readonly FrameDebuggerView: typeof FrameDebuggerViewType;
    readonly LightingView: typeof LightingViewType;
    readonly PerformancePanel: typeof PerformancePanelType;
    readonly EditorProvider: typeof EditorProviderType;
    readonly css: string;
  };
  const spies: Array<ReturnType<typeof spyOn>> = [];

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    spies.length = 0;
  });

  beforeAll(async () => {
    createRoot = await loadTestCreateRoot();
    tempDir = await mkdtemp(join(tmpdir(), "takten-perf-ui-test-"));
    const perfDir = import.meta.dir;
    const hooksPath = join(perfDir, "..", "..", "client", "hooks.ts");
    const entry = join(tempDir, "entry.ts");
    await Bun.write(
      entry,
      `export { FrameDebuggerView } from ${JSON.stringify(join(perfDir, "frameDebuggerView.tsx"))};
export { PerformancePanel } from ${JSON.stringify(join(perfDir, "panel.tsx"))};
export { LightingView } from ${JSON.stringify(join(perfDir, "lightingView.tsx"))};
export { EditorProvider } from ${JSON.stringify(hooksPath)};\n`,
    );
    const styles = editorStyles();
    const resolveExternal: import("bun").BunPlugin = {
      name: "resolve-perf-ui-externals",
      setup(build) {
        build.onResolve({ filter: /^\.\/frameDebugger$/ }, () => ({
          path: join(perfDir, "frameDebugger.ts"),
          external: true,
        }));
        build.onResolve(
          {
            filter:
              /^(?:effect(?:\/.*)?|@takten\/.*|react(?:-dom)?(?:\/.*)?|@base-ui\/react(?:\/.*)?|@tanstack\/.*)$/,
          },
          (args) => ({
            path: Bun.resolveSync(args.path, perfDir),
            external: true,
          }),
        );
      },
    };
    const built = await Bun.build({
      entrypoints: [entry],
      outdir: tempDir,
      naming: "bundle.mjs",
      target: "bun",
      plugins: [resolveExternal, styles.plugin],
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
    if (!outFile) throw new Error("missing compiled perf UI entry");
    const imported = (await withBootTestDom(() => import(outFile))) as Omit<typeof compiled, "css">;
    compiled = { ...imported, css: await styles.css() };
  });

  afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

  test("camera work reports final effects and fallbacks without carrying them into a held target", () => {
    const diagnostic: RenderFrameDiagnostic = {
      ...sampleWebGpuDiagnostic(),
      backend: "native",
      spatial: {
        instances: 4,
        geometryBytes: 256,
        textureBytes: 128,
        targetBytes: 1024,
        particleOutputs: {
          particles: 8,
          lights: 0,
          trailPoints: 0,
          layers: [
            {
              layer: 2,
              emitter: "spray",
              kind: "billboard",
              requested: 8,
              admitted: 4,
              reason: "triangles",
            },
          ],
        },
        views: [
          {
            camera: 77,
            world: "presentation",
            seat: 2,
            target: 9,
            refreshed: true,
            instances: 4,
            draws: 3,
            quality: {
              tier: "medium",
              samples: 1,
              hdr: true,
              requestedAA: "auto",
              aa: "smaa",
              effects: [
                { kind: "lut", status: "applied" },
                { kind: "dof", status: "skipped", reason: "orthographic" },
              ],
            },
            surfaces: {
              materials: ["lit", "managedLit"],
              particles: 3,
              decals: [
                { world: "game", entity: 7, status: "normal" },
                { world: "presentation", entity: 7, status: "color", reason: "unlit" },
              ],
            },
            skippedSceneInputs: ["softParticles"],
          },
        ],
      },
    };
    const render = (data: RenderFrameDiagnostic) =>
      renderToStaticMarkup(
        createElement(compiled.LightingView, { diagnostic: data, busy: false, sample: () => {} }),
      );
    const text = render(diagnostic);
    for (const value of [
      "Auto → SMAA",
      "1× HDR",
      "LUT",
      "Orthographic",
      "Managed PBR",
      "Game #7",
      "Presentation #7",
      "Unlit receiver",
      "spray",
      "4/8",
      "Triangle limit",
      "Soft particles",
    ])
      expect(text).toContain(value);
    const held = render({
      ...diagnostic,
      spatial: {
        ...diagnostic.spatial!,
        views: [
          {
            camera: 77,
            world: "presentation",
            seat: 2,
            target: 9,
            refreshed: false,
            instances: 0,
            draws: 0,
          },
        ],
      },
    });
    expect(held).toContain("Held image");
    expect(held).not.toContain("SMAA");
    expect(held).not.toContain("spray");
  });

  test("lighting presents candidate counts separately from measured shadow visibility", () => {
    const view = view3D({
      pose: affine3D.identity(),
      viewport: { x: 0, y: 0, width: 64, height: 32 },
      projection: { kind: "orthographic", near: 1, far: 20, height: 5 },
      clearColor: 0,
    });
    const light = { domain: 0, entity: 25 };
    const capture = new SpatialLightingCapture(view, undefined, 64, 32, {
      pixel: { camera: view.camera, world: "game", x: 32, y: 16, light },
    });
    capture.light(
      {},
      { ...light, kind: "spot", priority: 3, decision: "admitted", shadow: "mapped" },
    );
    capture.light(
      {},
      { domain: 1, entity: 25, kind: "spot", priority: 3, decision: "invalid-direction" },
    );
    capture.shadow({ ...light, size: 512, faces: 1, static: "reused", dynamic: "redrawn" });
    capture.probe({ entity: 26, source: "hall", decision: "degenerate" });
    const diagnostic: RenderFrameDiagnostic = {
      ...sampleWebGpuDiagnostic(),
      spatial: {
        instances: 1,
        geometryBytes: 0,
        targetBytes: 0,
        textureBytes: 0,
        views: [
          {
            camera: view.camera,
            world: "game",
            draws: 1,
            instances: 1,
            refreshed: true,
            lighting: capture.report,
          },
        ],
      },
    };
    const render = () =>
      renderToStaticMarkup(
        createElement(compiled.LightingView, { diagnostic, busy: false, sample: () => {} }),
      );
    const ready = render();
    expect(ready).toContain("Tile candidates");
    expect(ready).toContain("Degenerate direction");
    expect(ready).toContain("Degenerate transform");
    expect(ready).toContain(">1/2</span>");
    expect(ready).toContain("reused");
    expect(ready).not.toContain("Visible fraction");
    capture.sample({
      encoding: "linear",
      color: [0.2, 0, 0],
      withoutLight: [0.2, 0, 0],
      withoutShadow: [1, 0, 0],
      shadowMap: { size: 2, faces: [[0, 1, 2, 3]] },
    });
    const measured = render();
    expect(measured).toContain("Visible fraction");
    expect(measured).toContain(">0%</span>");
    expect(measured).toContain("<canvas");
  });

  test("uses inset sticky-header scroll fade, opaque 26px sticky headings, selectable pass metrics, and selectable first capture error", async () => {
    const { FrameDebuggerView, PerformancePanel, EditorProvider, css } = compiled;
    const editor = {
      connection: new Store({ documents: new Map(), data: new Map(), assets: [] }),
      ui: new Store({ file: null, selection: [], propertySearch: "" }),
      view: new Store({ current: null }),
    } as unknown as EditorService;

    // 1. First failed capture error message is selectable inside role="alert".
    const failingRender = new ProbeRender("webgpu");
    failingRender.requestFrameDiagnostic = () => {
      throw new Error("GPU capture failed");
    };
    const failingApp = {
      tryGet: (svc: unknown) => (svc === Render ? failingRender : null),
    };
    const failingRun = {
      app: failingApp,
      isDisposed: false,
      state: new Store({ mode: "paused", step: 5, first: 0, end: 5 }),
    } as unknown as PlayRun;

    const origSync = FrameDebuggerController.prototype.syncAvailability;
    let triggered = false;
    const errSpy = spyOn(FrameDebuggerController.prototype, "syncAvailability").mockImplementation(
      function (this: FrameDebuggerController) {
        origSync.call(this);
        if (!triggered) {
          triggered = true;
          this.capture();
        }
      },
    );
    spies.push(errSpy);

    const errHtml = renderToStaticMarkup(
      createElement(
        EditorProvider,
        { value: editor },
        createElement(FrameDebuggerView, { run: failingRun }),
      ),
    );
    const errLeaf = errHtml.match(
      /<div role="alert">[\s\S]*?<span data-selectable="true" class="([^"]+)">GPU capture failed<\/span>/,
    );
    expect(errLeaf).not.toBeNull();
    expect(cssRulesForClasses(css, errLeaf![1]!)).toContain("user-select:text");
    errSpy.mockRestore();

    // 2. Populated capture: inset scroll fade, opaque 26px sticky headers, selectable CPU/GPU metrics, unselectable "-" fallback.
    const diag: RenderFrameDiagnostic = {
      backend: "webgpu",
      tier: "high",
      stats: { ...emptyStats(), draws: 15, vertices: 420 },
      passes: [
        {
          id: "main",
          targetName: "scene",
          targetFormat: "rgba16float",
          width: 640,
          height: 360,
          draws: 12,
          vertices: 360,
          cpuMs: 1.25,
          gpuMs: 0.85,
        },
        {
          id: "post",
          targetName: "backbuffer",
          targetFormat: "bgra8unorm",
          width: 640,
          height: 360,
          draws: 3,
          vertices: 60,
          cpuMs: 0.45,
          gpuMs: undefined,
        },
      ],
      batchBreaks: [
        {
          passId: "main",
          drawIndex: 7,
          reason: "render_target_switch",
          detail: "scene -> backbuffer",
        },
      ],
    };
    const readySnapshot = buildFrameDebuggerSnapshot(diag, { capturedAtMs: 1000, step: 12 });
    const readyApp = buildTestApp(createApp().use(headlessRender()));
    const readyRun = {
      app: readyApp,
      isDisposed: false,
      state: new Store({ mode: "paused", step: 12, first: 0, end: 12 }),
    } as unknown as PlayRun;

    const readySpy = spyOn(
      FrameDebuggerController.prototype,
      "syncAvailability",
    ).mockImplementation(function (this: FrameDebuggerController) {
      this.store.set({ value: { kind: "ready", snapshot: readySnapshot } });
    });
    spies.push(readySpy);

    const dbgHtml = renderToStaticMarkup(
      createElement(
        EditorProvider,
        { value: editor },
        createElement(FrameDebuggerView, { run: readyRun }),
      ),
    );

    const toolbarMatch = dbgHtml.match(/<div role="group"[^>]*class="([^"]+)">/);
    expect(toolbarMatch).not.toBeNull();
    expect(cssRulesForClasses(css, toolbarMatch![1]!)).toContain("min-height:36px");

    const scrollFadeMatch = dbgHtml.match(/data-scroll-fade="inset" class="([^"]+)"/);
    expect(scrollFadeMatch).not.toBeNull();
    const scrollBodyCss = cssRulesForClasses(css, scrollFadeMatch![1]!);
    expect(scrollBodyCss).toContain("overflow-y:auto");
    expect(resolveCssProp(css, scrollBodyCss, "--fade-top-inset")).toBe("26px");

    // Verify mounted ScrollFade toggles data-fade-top / data-fade-bottom on real scroll events while preserving inset.
    const dom = installScrollDom(160, 400);
    let root: Root | null = null;
    try {
      const container = dom.doc.createElement("div");
      dom.doc.body.appendChild(container);
      root = createRoot(container as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(FrameDebuggerView, { run: readyRun }),
          ),
        );
      });

      const scrollEl = container.querySelector('[data-scroll-fade="inset"]')!;
      expect(scrollEl).not.toBeNull();
      expect(scrollEl.hasAttribute("data-fade-top")).toBe(false);
      expect(scrollEl.hasAttribute("data-fade-bottom")).toBe(true);

      await act(async () => {
        scrollEl.scrollTop = 32;
        scrollEl.dispatchEvent({ type: "scroll" });
      });
      expect(scrollEl.hasAttribute("data-fade-top")).toBe(true);
      expect(scrollEl.hasAttribute("data-fade-bottom")).toBe(true);
    } finally {
      if (root) {
        await act(async () => {
          root!.unmount();
        });
      }
      dom.cleanup();
    }

    const thMatches = [...dbgHtml.matchAll(/<th scope="col" class="([^"]+)">/g)];
    expect(thMatches.length).toBeGreaterThanOrEqual(8);
    for (const m of thMatches) {
      const thCss = cssRulesForClasses(css, m[1]!);
      expect(thCss).toContain("position:sticky");
      expect(resolveCssProp(css, thCss, "height")).toBe("26px");
      expect(thCss).toContain("background-color:var(");
      expect(thCss).not.toContain("cursor:pointer");
    }

    for (const metricText of ["640 × 360", "12", "360", "1.25", "0.85", "0.45"]) {
      const cellMatch = dbgHtml.match(
        new RegExp(`<td data-selectable="true" class="([^"]+)">${metricText}<\\/td>`),
      );
      expect(cellMatch).not.toBeNull();
      expect(cssRulesForClasses(css, cellMatch![1]!)).toContain("user-select:text");
    }
    expect(dbgHtml).toMatch(/<td class="[^"]+">-<\/td>/);
    readySpy.mockRestore();

    // 3. PerformancePanel uses shared PanelToolbar and inset sticky table header.
    const perfApp = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(headlessRender())
        .use(
          debugPlugin({
            platform: { clock: { now: () => 0, requestFrame: () => 0, cancelFrame: () => {} } },
          }),
        ),
    );
    perfApp.step();
    perfApp.frame(1 / 60);
    const perfRun = {
      app: perfApp,
      isDisposed: false,
      state: new Store({ mode: "paused", step: 1, first: 0, end: 1 }),
    } as unknown as PlayRun;
    const perfHtml = renderToStaticMarkup(
      createElement(
        EditorProvider,
        { value: editor },
        createElement(PerformancePanel, { play: { state: new Store({ run: perfRun }) } as never }),
      ),
    );
    const perfToolbarMatch = perfHtml.match(/<div role="group"[^>]*class="([^"]+)">/);
    expect(perfToolbarMatch).not.toBeNull();
    expect(cssRulesForClasses(css, perfToolbarMatch![1]!)).toContain("min-height:36px");
    const perfScrollMatch = perfHtml.match(/data-scroll-fade="inset" class="([^"]+)"/);
    expect(perfScrollMatch).not.toBeNull();
    expect(
      resolveCssProp(css, cssRulesForClasses(css, perfScrollMatch![1]!), "--fade-top-inset"),
    ).toBe("26px");
    expect(perfHtml).toContain('role="tablist"');
  });

  test("renders all 6 DiagnosticSession UI metrics and highlights uiStencilMasks > 0 or uiCanvasGroups > 0", () => {
    const { FrameDebuggerView, EditorProvider } = compiled;
    const editor = {
      ui: new Store({}),
    } as unknown as EditorService;

    const diagWithUi: RenderFrameDiagnostic = {
      ...sampleWebGpuDiagnostic(),
      ui: {
        sdfDraws: 7,
        textDraws: 3,
        stencilMasks: 2,
        canvasGroups: 1,
        backdropBlurs: 0,
        backdropBlurPasses: 0,
        placements: 4,
        syncMs: 0.35,
      },
    };
    const snap = buildFrameDebuggerSnapshot(diagWithUi, {
      capturedAtMs: 1_700_000_000_000,
      step: 9,
    });
    expect(snap.uiAttribution).toEqual({
      uiSdfDraws: 7,
      uiTextDraws: 3,
      uiStencilMasks: 2,
      uiCanvasGroups: 1,
      uiPlacements: 4,
      uiSyncMs: 0.35,
      hasStencilMaskWarning: true,
      hasCanvasGroupWarning: true,
    });

    const readySpy = spyOn(
      FrameDebuggerController.prototype,
      "syncAvailability",
    ).mockImplementation(function (this: FrameDebuggerController) {
      this.store.set({ value: { kind: "ready", snapshot: snap } });
    });
    try {
      const html = renderToStaticMarkup(
        createElement(
          EditorProvider,
          { value: editor },
          createElement(FrameDebuggerView, {
            run: {
              isDisposed: false,
              app: { tryGet: () => null },
              state: new Store({ step: 9 }),
            } as unknown as PlayRun,
          }),
        ),
      );
      expect(html).toContain("data-frame-ui-attribution");
      for (const metric of [
        "uiSdfDraws",
        "uiTextDraws",
        "uiStencilMasks",
        "uiCanvasGroups",
        "uiPlacements",
        "uiSyncMs",
      ]) {
        expect(html).toContain(`data-ui-metric="${metric}"`);
      }
      expect(html).toContain("0.35");
      expect(html).toMatch(/data-ui-metric="uiStencilMasks"[^>]*>.*?data-warn="true"/);
      expect(html).toMatch(/data-ui-metric="uiCanvasGroups"[^>]*>.*?data-warn="true"/);
    } finally {
      readySpy.mockRestore();
    }
  });
});
