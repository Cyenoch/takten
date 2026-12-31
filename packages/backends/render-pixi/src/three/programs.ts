import type { SpatialMaterialValues, SurfaceProgram } from "@takten/render";
import {
  CustomBlending,
  OneFactor,
  OneMinusSrcAlphaFactor,
  type Camera,
  type Material,
  type Matrix3,
  type RenderTarget,
  type Texture,
  type Vector2,
  type Vector4,
} from "three";

export interface DeviceProgram {
  /** Start depth and inverse fade span in the active view. */
  readonly horizon?: Vector2;
  readonly tint: Vector4;
  /** WebGPU reads vertexColor() in the program, independently of Material.vertexColors. */
  readonly vertexColors: boolean;
  readonly material: Material;
  readonly shader: SurfaceProgram;
  update(
    values: SpatialMaterialValues,
    map?: Texture,
    detail?: Texture,
    layers?: Texture,
    sampling?: import("./materials").Sampling,
    imported?: Texture,
  ): void;
  bind(camera: Camera, width: number, height: number, capture?: RenderTarget): void;
  bindShadow?(camera: Camera, width: number, height: number): void;
}

/** Imported maps own the selected texture coordinate and KHR_texture_transform matrix. */
export function surfaceUV(
  matrix: Matrix3,
  sampling?: import("./materials").Sampling,
  imported?: Texture,
) {
  if (imported) {
    if (imported.matrixAutoUpdate) imported.updateMatrix();
    matrix.copy(imported.matrix);
  } else {
    matrix.set(
      sampling?.uvScaleX ?? 1,
      0,
      sampling?.uvOffsetX ?? 0,
      0,
      sampling?.uvScaleY ?? 1,
      sampling?.uvOffsetY ?? 0,
      0,
      0,
      1,
    );
  }
}

export function surfaceWgsl(shader: SurfaceProgram): string {
  if (!shader.wgsl)
    throw new Error(`[render-pixi] WebGPU ${shader.sourceFile}: missing prepared WGSL surface`);
  return shader.wgsl;
}

/** A shadow pass has no opaque scene attachments to sample. */
export function usesShadowProgram(spatial: SurfaceProgram["spatial"], masked: boolean) {
  return !spatial.color && !spatial.depth && (masked || spatial.discards !== false);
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
  readonly toon?: import("./toon").ToonProfile;
  readonly weatherMask?: number;
  readonly scattering?: import("./materials").ScatteringProfile;
  readonly imported?: Texture;
  /** Resolved images can change independently of their asset handles. */
  map?: Texture;
  detail?: Texture;
  layers?: Texture;
  readonly sampling?: import("./materials").Sampling;
  readonly program: DeviceProgram;
  readonly material: Material;
  readonly handles: readonly number[];
  readonly values: SpatialMaterialValues;
}

/** Both plain draws and per-view material variants use the same committed inputs. */
export const surfaceBindings = new WeakMap<Material, ProgramBinding>();
