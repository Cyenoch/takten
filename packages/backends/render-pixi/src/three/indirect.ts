import type { PhysicalResourceLedger, View3D } from "@takten/render";
import {
  HalfFloatType,
  Matrix4,
  NearestFilter,
  Vector4,
  type Camera,
  type RenderTarget,
  type Texture,
} from "three";
import type { PixiRenderOptions, SpatialSSIL } from "../backend";
import type { TargetFactory } from "./hiz";
import { bytesOf, ViewAttachments } from "./measure";
import type { SurfaceTargets } from "./surface";

export type IndirectSettings = Required<Omit<SpatialSSIL, "enabled">>;

export function indirectSettings(
  option: PixiRenderOptions["ssil"],
  view: View3D,
  destination?: number,
): IndirectSettings | undefined {
  const selected = typeof option === "function" ? option(view, destination) : option;
  if (!selected || selected.enabled === false) return;
  const { radius = 2, thickness = 0.2, intensity = 1 } = selected;
  if (
    !(radius > 0 && Number.isFinite(radius)) ||
    !(thickness > 0 && Number.isFinite(thickness)) ||
    !(intensity >= 0 && Number.isFinite(intensity))
  )
    throw new Error(
      `[render-pixi] camera ${view.camera} ssil requires positive finite radius and thickness and nonnegative finite intensity`,
    );
  return intensity > 0 ? { radius, thickness, intensity } : undefined;
}

/** Ping-pong at half resolution. The second filter replaces the raw frame in place. */
export class IndirectTargets<T extends RenderTarget> {
  readonly bounce: T;
  readonly horizontal: T;
  private readonly attachments = new ViewAttachments();

  constructor(Target: TargetFactory<T>, width: number, height: number) {
    const create = () =>
      new Target(Math.ceil(width / 2), Math.ceil(height / 2), {
        type: HalfFloatType,
        depthBuffer: false,
        minFilter: NearestFilter,
        magFilter: NearestFilter,
      });
    this.bounce = create();
    this.horizontal = create();
    this.attachments.add("spatial.view.ssil", bytesOf(this.bounce.texture));
    this.attachments.add("spatial.view.ssil.horizontal", bytesOf(this.horizontal.texture));
  }

  get bytes() {
    return this.attachments.bytes;
  }

  track(ledger: PhysicalResourceLedger) {
    this.attachments.track(ledger);
  }

  dispose(ledger?: PhysicalResourceLedger) {
    this.attachments.release(ledger);
    this.bounce.dispose();
    this.horizontal.dispose();
  }
}

export class IndirectUniforms {
  readonly projection = new Matrix4();
  readonly inverse = new Matrix4();
  readonly settings = new Vector4();
  readonly grid = new Vector4();

  set(camera: Camera, settings: IndirectSettings, maxLod: number) {
    this.projection.copy(camera.projectionMatrix);
    this.inverse.copy(camera.projectionMatrixInverse);
    this.settings.set(settings.radius, settings.thickness, settings.intensity, maxLod);
    this.grid.set(Number(camera.reversedDepth), 0, 0, 0);
  }
}

export interface IndirectPipeline<T extends RenderTarget = RenderTarget> {
  readonly uniforms: IndirectUniforms;
  draw(
    targets: IndirectTargets<T>,
    surface: SurfaceTargets<T>,
    opaque: Texture,
    linear: T,
    reuse: boolean,
  ): void;
  dispose(): void;
}
