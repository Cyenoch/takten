import type { PhysicalResourceLedger, View3D } from "@takten/render";
import {
  AddEquation,
  CustomBlending,
  HalfFloatType,
  Matrix3,
  Matrix4,
  NearestFilter,
  OneFactor,
  Vector4,
  type Camera,
  type RenderTarget,
  type Scene,
  type Texture,
} from "three";
import type { PixiRenderOptions, SpatialSSR } from "../backend";
import { DepthPyramid, type DepthReducer, type TargetFactory } from "./hiz";
import { bytesOf } from "./measure";

export type ReflectionSettings = Required<SpatialSSR>;

export function reflectionSettings(
  option: NonNullable<PixiRenderOptions["ssr"]>,
  view: View3D,
  destination?: number,
): ReflectionSettings | undefined {
  const selected = typeof option === "function" ? option(view, destination) : option;
  if (!selected) return;
  const { maxRoughness = 0.65, maxDistance = 24, thickness = 0.15 } = selected;
  if (
    !(maxRoughness > 0 && maxRoughness <= 1) ||
    !(maxDistance > 0 && Number.isFinite(maxDistance)) ||
    !(thickness > 0 && Number.isFinite(thickness))
  )
    throw new Error(
      "[render-pixi] camera " +
        view.camera +
        " ssr requires maxRoughness in (0,1] and positive finite maxDistance and thickness",
    );
  return { maxRoughness, maxDistance, thickness };
}

/** Signed RGB correction, zero alpha. Preserve per-sample coverage, depth and alpha. */
export const resolveBlend = {
  transparent: true,
  blending: CustomBlending,
  blendEquation: AddEquation,
  blendSrc: OneFactor,
  blendDst: OneFactor,
} as const;

export class ReflectionUniforms {
  readonly project = new Matrix4();
  readonly inverse = new Matrix4();
  readonly world = new Matrix3();
  readonly trace = new Vector4();
  readonly environment = new Vector4();

  set(camera: Camera, scene: Scene, settings: ReflectionSettings, levels: number) {
    this.project.copy(camera.projectionMatrix);
    this.inverse.copy(camera.projectionMatrixInverse);
    this.world.setFromMatrix4(camera.matrixWorld);
    this.trace.set(settings.maxRoughness, settings.maxDistance, settings.thickness, levels);
    const map = scene.environment;
    this.environment.set(
      map ? scene.environmentIntensity : 0,
      map ? Math.max(0, map.mipmaps.length - 1) : 0,
      Number(camera.reversedDepth),
      this.project.elements[15],
    );
  }
}

export interface ReflectionPipeline<T extends RenderTarget = RenderTarget> extends DepthReducer<T> {
  readonly uniforms: ReflectionUniforms;
  trace(targets: ReflectionTargets<T>, surface: T, color: Texture): void;
  resolve(target: T, surface: T, trace: Texture, color: Texture, sky: Texture | null): void;
  dispose(): void;
}

export class ReflectionTargets<T extends RenderTarget> {
  readonly depth: DepthPyramid<T>;
  readonly trace: T;
  readonly bytes: number;
  private id?: number;

  constructor(
    Target: TargetFactory<T>,
    width: number,
    height: number,
    type: DepthReducer<T>["type"],
  ) {
    this.depth = new DepthPyramid(Target, width, height, type);
    this.trace = new Target(Math.ceil(width / 2), Math.ceil(height / 2), {
      type: HalfFloatType,
      depthBuffer: false,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
    });
    this.bytes = this.depth.bytes + bytesOf(this.trace.texture);
  }

  track(ledger: PhysicalResourceLedger) {
    this.depth.track(ledger);
    if (!ledger.isLive(this.id))
      this.id = ledger.create({
        resourceClass: "target",
        owner: "spatial.view.reflections",
        pass: "world3D",
        bytes: bytesOf(this.trace.texture),
      });
  }

  dispose(ledger?: PhysicalResourceLedger) {
    if (this.id !== undefined) ledger?.release(this.id);
    this.depth.dispose(ledger);
    this.trace.dispose();
  }
}
