import {
  Box2,
  LinearMipmapLinearFilter,
  type Material,
  type RenderTarget,
  type Texture,
} from "three";
import type { TargetFactory } from "./hiz";
import { bytesOf } from "./measure";

export type OpaqueFilter = "none" | "hardware" | "filtered";

export const transmissionInputs = new WeakMap<Material, (image: Texture, lod: number) => void>();

/** Level zero is the unfiltered opaque snapshot. */
export function opaqueMaxLod(width: number, height: number) {
  return Math.min(6, Math.floor(Math.log2(Math.max(width, height))));
}

export interface OpaqueReducer<T extends RenderTarget> {
  draw(source: Texture, level: number, target: T, region: Box2): void;
  dispose(): void;
}

/** One half-size scratch image keeps every read disjoint from the active attachment. */
export class OpaquePyramid<T extends RenderTarget> {
  readonly scratch: T;
  readonly bytes: number;
  private readonly region = new Box2();

  constructor(
    Target: TargetFactory<T>,
    private readonly color: Texture,
  ) {
    const { width, height, type } = color;
    this.scratch = new Target(Math.max(1, width >> 1), Math.max(1, height >> 1), {
      type,
      depthBuffer: false,
    });
    this.region.min.set(0, 0);
    color.minFilter = LinearMipmapLinearFilter;
    const levels: { width: number; height: number }[] = color.mipmaps;
    const last = opaqueMaxLod(width, height);
    let bytes = bytesOf(this.scratch.texture);
    for (let i = 0; i <= last; i++) {
      const w = Math.max(1, width >> i);
      const h = Math.max(1, height >> i);
      levels.push({ width: w, height: h });
      if (i) bytes += bytesOf(color, w, h);
    }
    this.bytes = bytes;
  }

  build(reducer: OpaqueReducer<T>) {
    const levels = this.color.mipmaps;
    for (let level = 1; level < levels.length; level++) {
      const { width, height } = levels[level]!;
      this.scratch.viewport.set(0, 0, width, height);
      this.region.max.set(width, height);
      reducer.draw(this.color, level - 1, this.scratch, this.region);
    }
  }
}

// Clamp a single firefly against the other three samples. Constant HDR fields retain
// their exact energy and the filter treats all four directions identically.
export function opaqueKernel(language: "glsl" | "wgsl") {
  const gpu = language === "wgsl";
  const local = gpu ? "let" : "vec4";
  const sample = (x: number, y: number) => {
    const uv = "p + delta * " + (gpu ? "vec2f" : "vec2") + "(" + x + ".0," + y + ".0)";
    return gpu
      ? "textureSampleLevel(image, s, " + uv + ", lod)"
      : "textureLod(image, " + uv + ", lod)";
  };
  const vec = gpu ? "vec4f" : "vec4";
  return `
    ${local} a = clamp(${sample(-1, -1)}, ${vec}(0.0), ${vec}(65504.0));
    ${local} b = clamp(${sample(1, -1)}, ${vec}(0.0), ${vec}(65504.0));
    ${local} c = clamp(${sample(-1, 1)}, ${vec}(0.0), ${vec}(65504.0));
    ${local} d = clamp(${sample(1, 1)}, ${vec}(0.0), ${vec}(65504.0));
    ${local} sum = a + b + c + d;
    ${local} peak = max(max(a,b), max(c,d));
    ${local} rest = sum - peak;
    return (rest + min(peak, max(${vec}(64.0), rest * 4.0))) * 0.25;`;
}
