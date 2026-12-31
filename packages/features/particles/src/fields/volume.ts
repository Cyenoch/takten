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

interface VolumeAppearance {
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
  /** Henyey–Greenstein asymmetry for the primary sun. Defaults to 0, clamped to [-0.95, 0.95]. */
  readonly anisotropy?: number;
  readonly samples: number;
}

export interface FluidVolumeOptions extends VolumeAppearance {
  readonly field: FluidFieldOptions & { readonly depth: number };
  readonly limits?: FluidFieldLimits;
  /** Maximum work per sample, including device reconstruction. */
  readonly maxSteps: number;
  readonly onOverflow: "reset" | "error";
}

export interface VolumeTextureOptions extends VolumeAppearance {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  /** Linear RGBA8 in X, Y, Z order, X fastest. Green is heat and blue is density. */
  readonly data: Uint8Array;
}

export interface VolumeTextureBinding {
  readonly options: VolumeTextureOptions;
  revision: number;
}

export interface VolumeTexture {
  /** Copy all voxels atomically. The last update survives device replacement. */
  update(data: Uint8Array): void;
  release(): void;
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

interface VolumeRenderer extends RenderApi {
  readonly fluidVolumes?: Set<FluidVolumeBinding>;
  readonly volumeTextures?: Set<VolumeTextureBinding>;
}

function appearance<T extends VolumeAppearance>(options: T, r: DataReader, ...keys: string[]): T {
  r.only(
    ...keys,
    "min",
    "size",
    "layer",
    "fire",
    "smoke",
    "emission",
    "extinction",
    "lighting",
    "anisotropy",
    "samples",
  );
  for (const axis of ["x", "y", "z"]) {
    r.at("min").at(axis).number(-1e6, 1e6);
    r.at("size").at(axis).number(0.001, 1e6);
  }
  r.at("layer").integer(0, 255);
  for (const key of ["fire", "smoke"]) r.at(key).integer(0, 0xffffff);
  for (const key of ["emission", "extinction", "lighting"]) r.at(key).number(0, 64);
  r.at("samples").integer(1, 128);
  const g = r.optional("anisotropy", (v) => v.number(), 0);
  return {
    ...options,
    min: { ...options.min },
    size: { ...options.size },
    anisotropy: Math.max(-0.95, Math.min(0.95, g)),
  };
}

function checkBudget(
  render: VolumeRenderer,
  r: DataReader,
  reads: number,
  bytes: number,
  work: number,
) {
  if (render.fluidVolumes)
    for (const active of render.fluidVolumes) {
      bytes += active.plan.residentBytes;
      work += active.options.maxSteps * active.plan.work;
      reads += active.options.samples;
    }
  if (render.volumeTextures)
    for (const { options } of render.volumeTextures) {
      bytes += 2 * options.data.byteLength;
      reads += options.samples;
    }
  if (bytes > 128 * 1024 * 1024 || work > 67108864 || reads > 256)
    r.fail("combined volumes exceed 128 MiB, 67108864 cell visits or 256 samples per pixel");
}

/** Present a supplied grid through a spatial camera on WebGL2 or WebGPU. */
export function bindVolumeTexture(
  app: App,
  options: VolumeTextureOptions,
): VolumeTexture | undefined {
  const render: VolumeRenderer = app.get(Render);
  const registry = render.volumeTextures;
  if (!registry) return;
  const r = new DataReader(options, "volume");
  const style = appearance(options, r, "width", "height", "depth", "data");
  // OpenGL ES 3.0 guarantees 256 in each dimension, including on a replacement WebGL2 device.
  const width = r.at("width").integer(1, 256);
  const height = r.at("height").integer(1, 256);
  const depth = r.at("depth").integer(2, 256);
  const cells = width * height * depth;
  if (cells > 1048576) r.fail("volume texture exceeds 1048576 cells");
  function validate(data: Uint8Array) {
    if (!(data instanceof Uint8Array) || data.byteLength !== cells * 4)
      throw new RangeError("volume.data: expected " + cells * 4 + " RGBA8 bytes");
  }
  validate(options.data);
  // One retained CPU copy and one uncompressed, single-level device texture.
  checkBudget(render, r, options.samples, cells * 8, 0);
  let binding: VolumeTextureBinding | undefined = {
    options: { ...style, data: new Uint8Array(options.data) },
    revision: 0,
  };
  registry.add(binding);
  return {
    update(next) {
      if (!binding || !registry.has(binding)) throw new Error("volume: released");
      validate(next);
      binding.options.data.set(next);
      binding.revision++;
    },
    release() {
      if (!binding) return;
      registry.delete(binding);
      binding = undefined;
    },
  };
}

/** Returns undefined on a profile without qualified WebGPU fluid compute. */
export function bindFluidVolume(app: App, options: FluidVolumeOptions): FluidVolume | undefined {
  const render: VolumeRenderer = app.get(Render);
  const registry = render.fluidVolumes;
  if (!registry) return;
  const { field, limits, maxSteps, samples } = options;
  const r = new DataReader(options, "volume");
  const style = appearance(options, r, "field", "limits", "maxSteps", "onOverflow");
  const plan = planFluidField("webgpu", field, limits);
  if (plan.depth < 2) r.at("field").at("depth").fail("volume requires at least two slices");
  r.at("maxSteps").integer(1, 128);
  r.at("onOverflow").oneOf(["reset", "error"]);
  checkBudget(render, r, samples, plan.residentBytes, maxSteps * plan.work);
  const binding: FluidVolumeBinding = {
    plan,
    options: style,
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
