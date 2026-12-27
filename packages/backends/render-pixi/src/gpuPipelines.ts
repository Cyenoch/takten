import { logger } from "@takten/log";
import type { WebGPURenderer } from "pixi.js";

import type { Drawable } from "./device";

const log = logger("render-pixi");
const NOTED = new Error("[render-pixi] only the descriptor was wanted");

export interface GpuPipelineFailure {
  readonly shader: string;
  readonly error: Error;
}

/**
 * Compiles pipelines before they are drawn with. Pixi makes them in the frame that needs them, which then waits for the
 * compiler. Its cache has no other way in than asking for a pipeline, so this asks twice: the first time only to see
 * what Pixi wants, and again when the GPU has it.
 */
export class GpuPipelines {
  private noting = false;
  private noted: GPURenderPipelineDescriptor | undefined;
  private finished: GPURenderPipeline | undefined;
  private readonly recordedFailures: GpuPipelineFailure[] = [];

  constructor(
    private readonly renderer: WebGPURenderer,
    private readonly device: GPUDevice,
  ) {
    // Not bound: tools may stand in front of the prototype later.
    const api = Object.getPrototypeOf(device) as GPUDevice;
    device.createRenderPipeline = (descriptor) => {
      if (this.noting) {
        this.noted = descriptor;
        throw NOTED;
      }
      return this.finished ?? api.createRenderPipeline.call(device, descriptor);
    };
  }

  /** Recorded shader pipeline compilation failures in order of occurrence. */
  get failures(): readonly GpuPipelineFailure[] {
    return this.recordedFailures;
  }

  /** Most recent pipeline compilation failure, if any. */
  get lastError(): Error | undefined {
    return this.recordedFailures.at(-1)?.error;
  }

  /** Not within a frame. */
  async compile(what: Drawable, current: () => boolean): Promise<void> {
    const descriptor = this.note(what);
    if (!descriptor) return;
    let pipeline: GPURenderPipeline;
    try {
      pipeline = await this.device.createRenderPipelineAsync(descriptor);
    } catch (cause: unknown) {
      const shader = what.shader.gpuProgram?.name ?? "unknown";
      const error = new Error(
        `[render-pixi] WebGPU: shader "${shader}" pipeline compilation failed`,
        { cause },
      );
      this.recordedFailures.push({ shader, error });
      log.error("WebGPU pipeline compilation failed for {shader}", { shader, error });
      throw error;
    }
    // A cancelled preparation or a lost device can release targets before Pixi shuts down.
    if (!pipeline || !current() || !this.renderer.pipeline) return;
    this.finished = pipeline;
    try {
      this.ask(what);
    } finally {
      // Never for another one.
      this.finished = undefined;
    }
  }

  /** Undefined if Pixi has the pipeline. */
  private note(what: Drawable): GPURenderPipelineDescriptor | undefined {
    this.noting = true;
    this.noted = undefined;
    try {
      this.ask(what);
    } catch (error) {
      if (error !== NOTED) throw error;
    } finally {
      this.noting = false;
    }
    return this.noted;
  }

  /** Every render pass sets its own target again. */
  private ask({ geometry, shader, state, target }: Drawable): void {
    const { pipeline, renderTarget } = this.renderer;
    pipeline.setRenderTarget(renderTarget.getRenderTarget(target));
    pipeline.getPipeline(geometry, shader.gpuProgram, state);
  }
}
