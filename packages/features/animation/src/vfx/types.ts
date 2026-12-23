import type { App } from "@takten/core";
import type { BurstOptions } from "@takten/particles";
import type { TimelineTrackDoc } from "../timeline";

export const VFX_SUFFIX = ".vfx.json";
export type VfxSpace = "planar" | "spatial";
export type VfxParticleSource = { readonly recipe: string } | { readonly particle: string };
export type VfxSpatialSource =
  | {
      readonly model: string;
      readonly scene?: string;
      readonly slot?: string;
      readonly texture?: string;
      readonly alphaMode?: "opaque" | "mask" | "blend";
    }
  | { readonly plane: string; readonly alphaMode?: "opaque" | "mask" | "blend" }
  | { readonly billboard: string };
export interface VfxRing {
  readonly kind: "ring";
  readonly count: number;
  readonly radii: readonly [number, number];
  readonly phase?: number;
  readonly jitter?: number;
  readonly stagger?: number;
  readonly radial?: boolean;
}
export const VFX_CHANNELS = [
  "x",
  "y",
  "z",
  "pitch",
  "yaw",
  "roll",
  "scale",
  "scaleX",
  "scaleY",
  "scaleZ",
  "opacity",
  "cutoff",
  "tint",
] as const;
export type VfxChannel = (typeof VFX_CHANNELS)[number];
export interface VfxLayer {
  readonly id: string;
  readonly source: VfxParticleSource | VfxSpatialSource;
  readonly start: number;
  readonly duration: number;
  readonly placement?: VfxRing;
  readonly countScale?: number;
  readonly keys?: Partial<Record<VfxChannel, TimelineTrackDoc<number | string>["keys"]>>;
}
export interface VfxDoc {
  readonly formatVersion: 1;
  readonly space: VfxSpace;
  readonly layers: readonly VfxLayer[];
}
export type VfxOverride = Pick<BurstOptions, "sizeScale" | "speedScale" | "countScale" | "tint">;
export interface VfxOptions {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly seed: number;
  readonly clock?: "real" | "scaled";
  readonly layer?: number;
  readonly zIndex?: number;
  readonly placementScale?: number;
  readonly overrides?: Readonly<Record<string, VfxOverride>>;
}
export interface VfxCost {
  readonly id: string;
  readonly requested: number;
  readonly admitted: number;
  readonly particles: number;
  readonly dropped: number;
  readonly reason?: string | undefined;
  readonly triangles: number;
}
export interface VfxPreview {
  sample(seconds: number, muted?: ReadonlySet<string>): void;
  readonly costs: readonly VfxCost[];
  cancel(): void;
}
export interface SpatialPose extends Record<VfxChannel, number> {
  visible: boolean;
}
export interface SpatialCopy {
  update(pose: SpatialPose): void;
  release(): void;
  readonly triangles: number;
}
export interface SpatialOutput {
  readonly quality: import("@takten/render").QualityTier;
  /** The play must retire before a replacement model can draw against stale geometry costs. */
  captureModels(layers: readonly VfxLayer[]): () => boolean;
  readonly rejection?: string | undefined;
  validateLayer(layer: number, file: string): void;
  validate(source: VfxSpatialSource, file: string): void;
  create(source: VfxSpatialSource, layer: number): SpatialCopy | undefined;
}
export type SpatialFactory = (app: App) => SpatialOutput;
