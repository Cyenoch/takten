import { DataReader } from "@takten/assets";
import type { App } from "@takten/core";
import type { Vec3 } from "@takten/math";
import { Render, type RenderApi } from "@takten/render";
import {
  planFluidField,
  type FluidFieldLimits,
  type FluidFieldOptions,
  type FluidFieldPlan,
  type FluidInjection,
} from "./plan";

export interface FluidVolumeOptions {
  readonly field: FluidFieldOptions & { readonly depth: number };
  readonly limits?: FluidFieldLimits;
  /** World-space lower corner and positive extents. */
  readonly min: Vec3;
  readonly size: Vec3;
  readonly layer: number;
  /** Linear-light coefficients. Colors are sRGB hex. */
  readonly fire: number;
  readonly smoke: number;
  readonly emission: number;
  readonly extinction: number;
  readonly lighting: number;
  readonly samples: number;
  /** Maximum work per sample, including device reconstruction. */
  readonly maxSteps: number;
  readonly onOverflow: "reset" | "error";
}

export interface FluidVolumeSource {
  /** Change this key whenever an earlier injection changes. */
  readonly revision: string;
  /** Pure 60 Hz input, starting at tick 1. */
  injection(tick: number): FluidInjection | undefined;
}

export interface FluidRecovery {
  readonly reason: "device" | "source" | "seek" | "gap";
  readonly action: "reconstruct" | "reset";
  readonly tick: number;
  readonly revision: string;
  readonly steps: number;
}

export interface FluidVolumeBinding {
  readonly plan: FluidFieldPlan;
  readonly options: FluidVolumeOptions;
  tick: number;
  source?: FluidVolumeSource;
  recovery?: FluidRecovery;
  /** Last tick consumed by a device, retained across device replacement. */
  published?: { tick: number; revision: string };
}

export interface FluidVolume {
  readonly plan: FluidFieldPlan & {
    readonly samples: number;
    readonly maxSteps: number;
    readonly maxWork: number;
  };
  readonly recovery: FluidRecovery | undefined;
  /** A permanent switch away from volume rendering retires this binding and ignores later samples. */
  sample(tick: number, source: FluidVolumeSource): void;
  release(): void;
}

/** Returns undefined on a profile without qualified volume drawing. */
export function bindFluidVolume(app: App, options: FluidVolumeOptions): FluidVolume | undefined {
  const render = app.get(Render) as RenderApi & { readonly fluidVolumes?: Set<FluidVolumeBinding> };
  const registry = render.fluidVolumes;
  if (!registry) return;
  const { field, limits, maxSteps, samples } = options;
  const r = new DataReader(options, "volume").only(
    "field",
    "limits",
    "min",
    "size",
    "layer",
    "fire",
    "smoke",
    "emission",
    "extinction",
    "lighting",
    "samples",
    "maxSteps",
    "onOverflow",
  );
  const plan = planFluidField("webgpu", field, limits);
  if (plan.depth < 2) r.at("field").at("depth").fail("volume requires at least two slices");
  for (const axis of ["x", "y", "z"]) {
    r.at("min").at(axis).number(-1e6, 1e6);
    r.at("size").at(axis).number(0.001, 1e6);
  }
  r.at("layer").integer(0, 255);
  for (const key of ["fire", "smoke"]) r.at(key).integer(0, 0xffffff);
  for (const key of ["emission", "extinction", "lighting"]) r.at(key).number(0, 64);
  r.at("samples").integer(1, 128);
  r.at("maxSteps").integer(1, 128);
  r.at("onOverflow").oneOf(["reset", "error"]);
  let bytes = plan.residentBytes,
    work = maxSteps * plan.work,
    reads = samples;
  for (const active of registry) {
    bytes += active.plan.residentBytes;
    work += active.options.maxSteps * active.plan.work;
    reads += active.options.samples;
  }
  if (bytes > 128 * 1024 * 1024 || work > 67108864 || reads > 256)
    r.fail("combined volumes exceed 128 MiB, 67108864 cell visits or 256 samples per pixel");
  const binding: FluidVolumeBinding = {
    plan,
    options: { ...options, min: { ...options.min }, size: { ...options.size } },
    tick: 0,
  };
  registry.add(binding);
  return {
    plan: Object.freeze({ ...plan, samples, maxSteps, maxWork: maxSteps * plan.work }),
    get recovery() {
      return binding.recovery;
    },
    sample(tick, source) {
      if (render.fluidVolumes !== registry) return;
      if (!registry.has(binding)) throw new Error("volume: released");
      if (!Number.isSafeInteger(tick) || tick < 0)
        throw new RangeError("volume: invalid tick " + tick);
      if (!source.revision) throw new Error("volume: missing source revision");
      binding.tick = tick;
      binding.source = source;
    },
    release() {
      registry.delete(binding);
    },
  };
}
