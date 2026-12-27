import { afterEach, describe, expect, test } from "bun:test";
import { configureLogging, ringSink } from "@takten/log";
import type { Geometry, Shader, State, Texture, WebGPURenderer } from "pixi.js";

import type { Drawable } from "./device";
import { GpuPipelines } from "./gpuPipelines";

function makeMockHarness(options: {
  readonly pipelineRejects?: Error;
  readonly dropPipelineDuringCompile?: boolean;
}) {
  const descriptor = { label: "mock-pipeline" } as GPURenderPipelineDescriptor;
  const compiledPipeline = { label: "compiled" } as GPURenderPipeline;
  const suppliedPipelines: GPURenderPipeline[] = [];
  let hasPipelineSystem = true;

  const deviceProto = {
    createRenderPipeline(desc: GPURenderPipelineDescriptor): GPURenderPipeline {
      void desc;
      return compiledPipeline;
    },
  };
  const device = Object.create(deviceProto) as GPUDevice & {
    createRenderPipelineAsync: (desc: GPURenderPipelineDescriptor) => Promise<GPURenderPipeline>;
  };
  device.createRenderPipelineAsync = async () => {
    if (options.dropPipelineDuringCompile) {
      hasPipelineSystem = false;
    }
    if (options.pipelineRejects) {
      throw options.pipelineRejects;
    }
    return compiledPipeline;
  };

  const renderer = {
    get pipeline() {
      if (!hasPipelineSystem) return undefined;
      return {
        setRenderTarget() {},
        getPipeline() {
          const created = device.createRenderPipeline(descriptor);
          suppliedPipelines.push(created);
          return created;
        },
      };
    },
    renderTarget: {
      getRenderTarget: (target: Texture) => target,
    },
  } as unknown as WebGPURenderer;

  const drawable = {
    geometry: {} as Geometry,
    shader: { gpuProgram: { name: "water-ripple" } } as unknown as Shader,
    state: {} as State,
    target: {} as Texture,
  } satisfies Drawable;

  return { renderer, device, drawable, compiledPipeline, suppliedPipelines };
}

afterEach(() => {
  configureLogging({ level: "warning" });
});

describe("GpuPipelines", () => {
  test("surfaces async pipeline creation rejections via promise rejection, structured log, and failure state", async () => {
    const recent = ringSink();
    configureLogging({ level: "debug", sinks: [recent] });

    const rootCause = new Error("WGSL validation error at line 12");
    const h = makeMockHarness({ pipelineRejects: rootCause });
    const pipelines = new GpuPipelines(h.renderer, h.device);

    let caught: unknown;
    try {
      await pipelines.compile(h.drawable, () => true);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("water-ripple");
    expect((caught as Error).cause).toBe(rootCause);
    expect(pipelines.failures).toHaveLength(1);
    expect(pipelines.failures[0]!.shader).toBe("water-ripple");
    expect(pipelines.lastError).toBe(caught as Error);

    const errors = recent.records().filter((r) => r.level === "error");
    expect(errors.length).toBe(1);
    expect(errors[0]!.properties).toMatchObject({
      shader: "water-ripple",
      error: caught,
    });
  });

  test("still surfaces rejections when a superseded request loses its renderer mid-compile", async () => {
    const recent = ringSink();
    configureLogging({ level: "debug", sinks: [recent] });

    const rootCause = new Error("device lost");
    const h = makeMockHarness({
      pipelineRejects: rootCause,
      dropPipelineDuringCompile: true,
    });
    const pipelines = new GpuPipelines(h.renderer, h.device);

    await expect(pipelines.compile(h.drawable, () => false)).rejects.toThrow(/water-ripple/);
    expect(pipelines.failures).toHaveLength(1);
    expect(recent.records().some((r) => r.level === "error")).toBe(true);
  });

  test("supplies compiled pipeline on completion without recording failures", async () => {
    const h = makeMockHarness({});
    const pipelines = new GpuPipelines(h.renderer, h.device);

    await pipelines.compile(h.drawable, () => true);

    expect(pipelines.failures).toHaveLength(0);
    expect(pipelines.lastError).toBeUndefined();
    expect(h.suppliedPipelines).toEqual([h.compiledPipeline]);
  });
});
