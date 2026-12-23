import type { VoxelGrid } from "@takten/voxel";
import type { FaceSample } from "@takten/voxel/mesh";

import { modelViews } from "./frame";
export { modelViews };
export type ModelView = (typeof modelViews)[number];
export type EvidenceStage = "base" | "source" | "delivery";
export type EvidencePass = "albedo" | "shaded" | "silhouette" | "depth" | "part";
export type Pixel = readonly [number, number];
export type Vector = readonly [number, number, number];

export interface FrameOptions {
  width?: number;
  height?: number;
  /** Fraction of each side, defaults to 0.05. */
  padding?: number;
}
export interface ModelFrame {
  view: ModelView;
  width: number;
  height: number;
  padding: number;
  center: Vector;
  right: Vector;
  up: Vector;
  towardCamera: Vector;
  pixelsPerMeter: number;
  crop: { min: Pixel; max: Pixel };
  depth: { units: "m"; range: Pixel; miss: 0 };
}

export interface VoxelEvidenceOptions extends FrameOptions {
  base?: VoxelGrid;
  delivery?: VoxelGrid;
  /** Face-specific color sampler returned alongside a fitted delivery grid. */
  sample?: FaceSample;
  stage?: EvidenceStage;
  views?: readonly ModelView[];
  images?: "none" | "sheet" | "diff";
  pass?: EvidencePass;
  pick?: { frame: ModelFrame; stage: EvidenceStage; pixel: Pixel };
  reference?: { png: Uint8Array; view: ModelView; scale: number; offset: Pixel };
}

export interface MotionStripOptions extends FrameOptions {
  scene?: string;
  clip: string;
  times: readonly number[];
  camera?: ModelView;
  /** Optional second GLB. The upper row shows the previous result. */
  before?: Uint8Array;
  beforeClip?: string;
}

export interface PaletteImageOptions {
  /** Omit for a swatch sheet with one pixel per role. */
  maxColors?: number;
  background?: string;
  preview?: boolean;
}

export { renderVoxelEvidence } from "./voxel";
export { renderMotionStrip } from "./motion";
export { palettePng, readPalettePng } from "./palette";
