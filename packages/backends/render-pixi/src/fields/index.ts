import {
  planFluidField,
  type FluidFieldOptions,
  type FluidFieldLimits,
  type FluidField2D,
} from "@takten/particles";
import { WebGPUError } from "@takten/render";
import { Effect } from "effect";
import { BufferImageSource, type WebGPURenderer } from "pixi.js";

import type { PixiSyncContext } from "../backend";
import { allocateField } from "./compute";

export type { ComputeFluidField } from "./compute";

/** Bind the two RGBA planes to planar shader resources. Refresh once before presentation. */
export function fluidTextures(field: FluidField2D) {
  const { width, height } = field.plan;
  function plane(resource: Float32Array) {
    return new BufferImageSource({
      width,
      height,
      resource,
      format: "rgba32float",
      scaleMode: "nearest",
      alphaMode: "no-premultiply-alpha",
    });
  }
  const velocity = plane(field.velocity),
    material = plane(field.material);
  let revision = field.revision;
  return {
    velocity,
    material,
    update() {
      if (revision === field.revision) return;
      velocity.update();
      material.update();
      revision = field.revision;
    },
    dispose() {
      velocity.destroy();
      material.destroy();
    },
  };
}

/** Called inside the renderer owner's scope, after Pixi has qualified the shared device. */
export function openComputeField(
  renderer: PixiSyncContext["renderer"],
  options: FluidFieldOptions,
  limits?: FluidFieldLimits,
) {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const plan = planFluidField("webgpu", options, limits);
        const pixi = renderer();
        if (pixi?.name !== "webgpu") throw new Error("fluid: requires the active WebGPU renderer");
        const { device } = (pixi as WebGPURenderer).gpu;
        const owned: (GPUBuffer | GPUTexture)[] = [];
        function dispose() {
          for (const resource of owned) resource.destroy();
          owned.length = 0;
        }
        try {
          device.pushErrorScope("validation");
          let qualification;
          let validation;
          try {
            const { qualify } = allocateField(
              device,
              plan,
              owned,
              () => owned.length > 0 && renderer() === pixi,
            );
            qualification = qualify();
          } finally {
            validation = device.popErrorScope();
          }
          const [error, field] = await Promise.all([validation, qualification]);
          if (error) throw new Error("fluid: " + error.message);
          return { field, dispose };
        } catch (error) {
          dispose();
          throw error;
        }
      },
      catch: (cause) =>
        new WebGPUError({ reason: cause instanceof Error ? cause.message : String(cause), cause }),
    }),
    (owner) => Effect.sync(owner.dispose),
  ).pipe(Effect.map((owner) => owner.field));
}
