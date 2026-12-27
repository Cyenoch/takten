import type { SpatialMaterialValues, SurfaceProgram } from "@takten/render";
import {
  CustomBlending,
  OneFactor,
  OneMinusSrcAlphaFactor,
  type Camera,
  type Material,
  type RenderTarget,
  type Texture,
  type Vector2,
  type Vector4,
} from "three";

export interface DeviceProgram {
  /** Start depth and inverse fade span in the active view. */
  readonly horizon?: Vector2;
  readonly tint: Vector4;
  readonly material: Material;
  readonly shader: SurfaceProgram;
  update(
    values: SpatialMaterialValues,
    map?: Texture,
    detail?: Texture,
    layers?: Texture,
    sampling?: import("./materials").Sampling,
  ): void;
  bind(camera: Camera, width: number, height: number, capture?: RenderTarget): void;
}

export function surfaceWgsl(shader: SurfaceProgram): string {
  if (!shader.wgsl)
    throw new Error(`[render-pixi] WebGPU ${shader.sourceFile}: missing prepared WGSL surface`);
  return shader.wgsl;
}

export const surfaceSettings = {
  transparent: true,
  depthWrite: false,
  toneMapped: false,
  blending: CustomBlending,
  blendSrc: OneFactor,
  blendDst: OneMinusSrcAlphaFactor,
} as const;

export interface ProgramBinding {
  readonly sampling?: import("./materials").Sampling;
  readonly program: DeviceProgram;
  readonly material: Material;
  readonly handles: readonly number[];
  readonly values: SpatialMaterialValues;
}
